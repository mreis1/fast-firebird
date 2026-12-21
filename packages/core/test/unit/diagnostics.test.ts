import * as dc from 'node:diagnostics_channel';
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DIAGNOSTICS_CHANNELS,
  Tracer,
  queryTracer,
  traceQuery,
  traceStream,
  type TracedAttachment,
} from '../../src/api/diagnostics.js';

const EVENTS = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'] as const;

/** Subscribe to all five `tracing:<name>:*` channels by NAME (works for both modes). */
function record(name: string): { log: Array<[string, Record<string, unknown>]>; off: () => void } {
  const log: Array<[string, Record<string, unknown>]> = [];
  const subs = EVENTS.map((ev) => {
    const fn = (msg: unknown) => log.push([ev, { ...(msg as Record<string, unknown>) }]);
    dc.subscribe(`tracing:${name}:${ev}`, fn);
    return () => dc.unsubscribe(`tracing:${name}:${ev}`, fn);
  });
  return { log, off: () => subs.forEach((u) => u()) };
}

function fakeAtt(includeParams = false): TracedAttachment & { trips: number } {
  return {
    trips: 0,
    get roundTrips() {
      return this.trips;
    },
    diagnosticsInfo: { database: '/db.fdb', host: 'h', port: 1, user: 'U', protocolVersion: 16 },
    options: { diagnosticsIncludeParams: includeParams },
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('Tracer', () => {
  for (const useTracing of [true, false]) {
    const mode = useTracing ? 'TracingChannel' : 'plain-channel fallback';
    it(`${mode}: publishes start, end, asyncStart, asyncEnd with one context`, async () => {
      const name = `ff-test:${mode}:ok`;
      const t = new Tracer<{ x: number; result?: unknown }>(name, useTracing);
      expect(t.hasSubscribers).toBe(false);
      const r = record(name);
      cleanup = r.off;
      expect(t.hasSubscribers).toBe(true);
      const out = await t.tracePromise(async () => 42, { x: 1 });
      expect(out).toBe(42);
      expect(r.log.map((e) => e[0])).toEqual(['start', 'end', 'asyncStart', 'asyncEnd']);
      expect(r.log[3]![1]).toMatchObject({ x: 1, result: 42 });
    });

    it(`${mode}: publishes error then asyncStart/asyncEnd on rejection`, async () => {
      const name = `ff-test:${mode}:err`;
      const t = new Tracer<{ result?: unknown; error?: unknown }>(name, useTracing);
      const r = record(name);
      cleanup = r.off;
      const boom = new Error('boom');
      await expect(t.tracePromise(async () => Promise.reject(boom), {})).rejects.toBe(boom);
      expect(r.log.map((e) => e[0])).toEqual(['start', 'end', 'error', 'asyncStart', 'asyncEnd']);
      expect(r.log[2]![1].error).toBe(boom);
    });
  }

  it('TracingChannel mode binds AsyncLocalStorage stores across the operation', async () => {
    const name = 'ff-test:als';
    const t = new Tracer<{ id: number }>(name, true);
    const als = new AsyncLocalStorage<string>();
    const tc = dc.tracingChannel(name);
    tc.start.bindStore(als, (ctx) => `span-${(ctx as { id: number }).id}`);
    const noop = () => undefined;
    tc.subscribe({ start: noop, end: noop, asyncStart: noop, asyncEnd: noop, error: noop });
    cleanup = () => {
      tc.unsubscribe({ start: noop, end: noop, asyncStart: noop, asyncEnd: noop, error: noop });
      tc.start.unbindStore(als);
    };
    const seen = await t.tracePromise(async () => {
      await new Promise((r) => setTimeout(r, 1));
      return als.getStore();
    }, { id: 7 });
    expect(seen).toBe('span-7');
  });
});

describe('traceQuery', () => {
  it('fills rowCount, rowsAffected and roundTrips before asyncStart; params excluded by default', async () => {
    const r = record(DIAGNOSTICS_CHANNELS.query);
    cleanup = r.off;
    const att = fakeAtt();
    expect(queryTracer.hasSubscribers).toBe(true);
    await traceQuery(att, 'query', 'select 1', [123], 9, async () => {
      att.trips += 3;
      return { rows: [{}, {}], rowsAffected: 0, columns: [] };
    });
    const [, end] = r.log.find((e) => e[0] === 'asyncStart')!;
    expect(end).toMatchObject({
      operation: 'query',
      sql: 'select 1',
      transactionId: 9,
      rowCount: 2,
      rowsAffected: 0,
      roundTrips: 3,
      connection: { database: '/db.fdb', host: 'h', port: 1, user: 'U', protocolVersion: 16 },
    });
    expect('params' in end).toBe(false);
    expect('password' in (end.connection as object)).toBe(false);
  });

  it('includes params when opted in, and sets roundTrips on the error path', async () => {
    const r = record(DIAGNOSTICS_CHANNELS.query);
    cleanup = r.off;
    const att = fakeAtt(true);
    await expect(
      traceQuery(att, 'query', 'x', { id: 1 }, undefined, async () => {
        att.trips += 1;
        throw new Error('bad');
      }),
    ).rejects.toThrow('bad');
    const [, err] = r.log.find((e) => e[0] === 'error')!;
    expect(err).toMatchObject({ params: { id: 1 }, roundTrips: 1 });
    expect('transactionId' in err).toBe(false);
  });

  it('batch results report rowCount from the batch', async () => {
    const r = record(DIAGNOSTICS_CHANNELS.query);
    cleanup = r.off;
    await traceQuery(fakeAtt(), 'batch', 'insert', undefined, undefined, async () => ({
      rowCount: 5,
      rowsAffected: 5,
      updateCounts: [],
      errors: [],
    }));
    expect(r.log.at(-1)![1]).toMatchObject({ rowCount: 5, rowsAffected: 5 });
  });
});

describe('traceStream', () => {
  async function* rows(n: number, failAt = -1): AsyncGenerator<number> {
    for (let i = 0; i < n; i++) {
      if (i === failAt) throw new Error('stream failed');
      yield i;
    }
  }

  it('fires start lazily and asyncEnd when the stream completes', async () => {
    const r = record(DIAGNOSTICS_CHANNELS.query);
    cleanup = r.off;
    const s = traceStream(fakeAtt(), 'select', [], undefined, rows(3));
    expect(r.log).toHaveLength(0); // nothing until iteration starts
    const got: number[] = [];
    for await (const x of s) got.push(x);
    expect(got).toEqual([0, 1, 2]);
    expect(r.log.map((e) => e[0])).toEqual(['start', 'end', 'asyncStart', 'asyncEnd']);
    expect(r.log[3]![1]).toMatchObject({ operation: 'stream', rowCount: 3 });
    expect('closedEarly' in r.log[3]![1]).toBe(false);
  });

  it('marks an early break as closedEarly', async () => {
    const r = record(DIAGNOSTICS_CHANNELS.query);
    cleanup = r.off;
    for await (const x of traceStream(fakeAtt(), 'select', [], undefined, rows(10))) if (x === 1) break;
    const last = r.log.at(-1)!;
    expect(last[0]).toBe('asyncEnd');
    expect(last[1]).toMatchObject({ closedEarly: true, rowCount: 2 });
  });

  it('publishes error before asyncStart/asyncEnd on failure', async () => {
    const r = record(DIAGNOSTICS_CHANNELS.query);
    cleanup = r.off;
    const consume = async () => {
      for await (const _ of traceStream(fakeAtt(), 'select', [], undefined, rows(5, 2))) void _;
    };
    await expect(consume()).rejects.toThrow('stream failed');
    expect(r.log.map((e) => e[0])).toEqual(['start', 'end', 'error', 'asyncStart', 'asyncEnd']);
    expect(r.log[2]![1]).toMatchObject({ rowCount: 2 });
  });
});

describe('no subscribers', () => {
  it('every tracer reports no subscribers by default', async () => {
    const d = await import('../../src/api/diagnostics.js');
    expect(d.queryTracer.hasSubscribers).toBe(false);
    expect(d.connectTracer.hasSubscribers).toBe(false);
    expect(d.transactionTracer.hasSubscribers).toBe(false);
    expect(d.poolAcquireTracer.hasSubscribers).toBe(false);
    expect(d.poolReleaseChannel.hasSubscribers).toBe(false);
  });
});

