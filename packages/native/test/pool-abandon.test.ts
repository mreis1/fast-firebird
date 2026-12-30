/**
 * Unit level (no client library, no server): a NativeAttachment whose
 * native ping never answers, pooled through createPool's core Pool.
 * Documents the abandon behaviour of `validateTimeoutMs` for native.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from '@fast-firebird/core';
import { NativeAttachment, type NativePoolOptions } from '../src/index.js';

interface FakeHandle {
  pingAsync: ReturnType<typeof vi.fn>;
  detachAsync: ReturnType<typeof vi.fn>;
}

/** A NativeAttachment built around a fake IAttachment (the constructor needs a real client). */
function fakeAttachment(): { att: NativeAttachment; handle: FakeHandle } {
  const handle: FakeHandle = {
    pingAsync: vi.fn(async () => undefined),
    detachAsync: vi.fn(async () => undefined),
  };
  const att = Object.create(NativeAttachment.prototype) as NativeAttachment;
  Object.assign(att, {
    detached: false,
    broken: false,
    gone: false,
    opChain: Promise.resolve(),
    cache: new Map(),
    openTx: new Set(),
    status: {},
    handle,
    generationNo: 0,
  });
  return { att, handle };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const OPTS = { database: 'fake.fdb', idleTimeoutMs: 0, validateAfterIdleMs: 0, validateTimeoutMs: 100, max: 1 } as NativePoolOptions;

describe('native pool: a ping that never answers is abandoned', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['resolves', 'rejects'] as const)(
    'the connection is never lent; the detach runs only once the blocked ping %s',
    async (outcome) => {
      const made: ReturnType<typeof fakeAttachment>[] = [];
      const pool = new Pool<NativeAttachment, NativePoolOptions>(OPTS, async () => {
        const f = fakeAttachment();
        made.push(f);
        return f.att;
      });
      const first = await pool.acquire();
      pool.release(first);
      const blocked = deferred();
      made[0]!.handle.pingAsync.mockImplementationOnce(() => blocked.promise);

      let lent: NativeAttachment | undefined;
      void pool.acquire().then((c) => (lent = c));
      await vi.advanceTimersByTimeAsync(100);

      // Abandoned: no longer alive, a fresh connection was lent instead…
      expect(lent).toBe(made[1]!.att);
      expect(first.isAlive).toBe(false);
      // …but the detach cannot overtake the fbclient call still running.
      expect(made[0]!.handle.detachAsync).not.toHaveBeenCalled();

      if (outcome === 'resolves') blocked.resolve();
      else blocked.reject(new Error('Error writing data to the connection.'));
      await vi.advanceTimersByTimeAsync(0);
      expect(made[0]!.handle.detachAsync).toHaveBeenCalledTimes(1);

      // The late answer did not bring it back.
      pool.release(lent!);
      expect(await pool.acquire()).toBe(made[1]!.att);
      await pool.close();
    },
  );
});
