import { describe, expect, it, vi } from 'vitest';
import { keepAlive } from '../src/binding.js';
import { AUTH, SERVERS, SKIP } from './env.js';

/**
 * Guards for two use-after-free bugs in node-firebird-native-api 3.3.0
 * (scripts/repro-gc-uaf.cjs, plans/native.md "GC-related crashes"):
 *
 * 1. the addon formats every async error through a raw pointer to the first
 *    Master it ever saw — a collected Master crashes the next error;
 * 2. `*Async` methods do not keep the receiver/argument wrappers alive.
 *
 * The native vitest configs run with --expose-gc.
 */
const gc = (globalThis as { gc?: () => void }).gc;
const tick = () => new Promise((r) => setImmediate(r));

async function collect(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    gc?.();
    await tick();
  }
}

describe('keepAlive', () => {
  it.skipIf(!gc)('keeps its refs reachable until the promise settles', async () => {
    const finalized: string[] = [];
    const registry = new FinalizationRegistry<string>((tag) => finalized.push(tag));
    let resolve!: () => void;
    const pending = new Promise<void>((r) => (resolve = r));
    const p = (() => {
      const obj = { big: new Array(1000).fill(0) };
      registry.register(obj, 'pinned');
      return keepAlive(pending, obj);
    })();
    await collect();
    expect(finalized).toEqual([]);
    resolve();
    await p;
  });

  it('passes the value and the rejection through', async () => {
    await expect(keepAlive(Promise.resolve(7), {})).resolves.toBe(7);
    await expect(keepAlive(Promise.reject(new Error('x')), {})).rejects.toThrow('x');
  });
});

describe.skipIf(SKIP)('one Master per process', () => {
  it('module re-evaluation (test runners, hot reload) reuses the loaded client', async () => {
    const first = (await import('../src/binding.js')).getClient();
    vi.resetModules();
    const again = (await import('../src/binding.js')).getClient();
    expect(again).not.toBe(undefined);
    expect(again.master).toBe(first.master);
  });

  // Smoke check: whether the unfixed addon actually faults here depends on its map order and heap reuse
  // (scripts/repro-gc-uaf.cjs --mode=master is the deterministic repro); the identity test above is the guard.
  it.skipIf(!gc)('an async error after re-evaluations and a GC is reported, not a crash', async () => {
    for (let i = 0; i < 4; i++) {
      vi.resetModules();
      (await import('../src/binding.js')).getClient();
    }
    await collect();
    vi.resetModules();
    const { connect } = await import('../src/attachment.js');
    const s = SERVERS[0]!;
    // The error is formatted on the worker thread by the addon (the crash site).
    await expect(connect({ ...AUTH, host: s.host, port: s.port, database: '/nonexistent/gc-safety.fdb' })).rejects.toThrow(/I\/O error|nonexistent/i);
  });
});
