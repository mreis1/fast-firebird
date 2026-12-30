import * as dc from 'node:diagnostics_channel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool, type PoolSettings } from '../../src/index.js';
import { DIAGNOSTICS_CHANNELS, type PoolAcquireTraceContext } from '../../src/api/diagnostics.js';

/** A deferred ping: resolve/reject it by hand, or never. */
interface Pending {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
}
function pending(): Pending {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let seq = 0;
class FakeConn {
  readonly id = ++seq;
  isAlive = true;
  /** Next pings (FIFO); empty → answers at once. */
  pings: Pending[] = [];
  resets: Pending[] = [];
  ping = vi.fn(() => this.pings.shift()?.promise ?? Promise.resolve());
  resetSession = vi.fn(() => this.resets.shift()?.promise ?? Promise.resolve());
  destroy = vi.fn(() => {
    this.isAlive = false;
  });
  disconnect = vi.fn(async () => {
    this.isAlive = false;
  });
  clearStatementCache = vi.fn(async () => undefined);
  supportsSessionReset = true;
  async query<T>(): Promise<T[]> {
    return [];
  }
  async queryOne<T>(): Promise<T | undefined> {
    return undefined;
  }
  async run<T>(): Promise<{ rows: T[]; rowsAffected: number; columns: never[] }> {
    return { rows: [], rowsAffected: 0, columns: [] };
  }
  async execute(): Promise<number> {
    return 0;
  }
  async executeBatch(): Promise<void> {}
  async startTransaction(): Promise<void> {}
  async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    return fn(undefined);
  }
}

type Opts = PoolSettings & { database: string };
const BASE: Opts = { database: 'fake.db', idleTimeoutMs: 0, validateAfterIdleMs: 0, acquireTimeoutMs: 60_000 };

function make(extra: Partial<Opts> = {}, factory: () => FakeConn = () => new FakeConn()) {
  const opened: FakeConn[] = [];
  const pool = new Pool<FakeConn, Opts>({ ...BASE, ...extra }, async () => {
    const c = factory();
    opened.push(c);
    return c;
  });
  return { pool, opened };
}

/** Borrow n connections, then return them all (they end up idle). */
async function warm(pool: Pool<FakeConn, Opts>, n: number): Promise<FakeConn[]> {
  const conns = await Promise.all(Array.from({ length: n }, () => pool.acquire()));
  for (const c of conns) pool.release(c);
  return conns;
}

/** Track whether a promise settled, without awaiting it. */
function track<T>(p: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  p.then(
    (v) => Object.assign(state, { done: true, value: v }),
    (e: unknown) => Object.assign(state, { done: true, error: e }),
  );
  return state;
}

describe('pool: validateTimeoutMs bounds the liveness checks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('default 5000ms: an unanswered ping drops the connection hard and acquire opens a new one (C2)', async () => {
    const { pool, opened } = make({ max: 1 });
    const [dead] = await warm(pool, 1);
    dead!.pings.push(pending()); // never answers

    const got = track(pool.acquire());
    await vi.advanceTimersByTimeAsync(4999);
    expect(got.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(got.done).toBe(true);
    expect(got.value).toBe(opened[1]);
    expect(got.value).not.toBe(dead);
    // Hard destroy, not the graceful disconnect that would queue behind the ping.
    expect(dead!.destroy).toHaveBeenCalledTimes(1);
    expect(dead!.disconnect).not.toHaveBeenCalled();
    expect(pool.stats()).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    await pool.close();
  });

  it('a ping answering after the limit never lends that connection and throws nothing (C3, C4)', async () => {
    const { pool } = make({ max: 2, validateTimeoutMs: 100 });
    const [lateOk, lateFail] = await warm(pool, 2);
    const p1 = pending();
    const p2 = pending();
    lateFail!.pings.push(p2); // popped first (LIFO)
    lateOk!.pings.push(p1);

    const a = track(pool.acquire());
    const b = track(pool.acquire());
    await vi.advanceTimersByTimeAsync(100);
    expect(a.done && b.done).toBe(true);

    p1.resolve(); // late success
    p2.reject(new Error('Connection closed')); // late failure: must not be unhandled
    await vi.advanceTimersByTimeAsync(10);

    const lent = [a.value, b.value];
    expect(lent).not.toContain(lateOk);
    expect(lent).not.toContain(lateFail);
    // Neither comes back later through the idle list either.
    for (const c of lent) pool.release(c!);
    const again = await Promise.all([pool.acquire(), pool.acquire()]);
    expect(again).not.toContain(lateOk);
    expect(again).not.toContain(lateFail);
    expect(pool.stats().total).toBe(2);
    await pool.close();
  });

  it('several dead idle connections are skipped one after the other', async () => {
    const { pool, opened } = make({ max: 3, validateTimeoutMs: 1000 });
    const conns = await warm(pool, 3);
    for (const c of conns) c.pings.push(pending());

    const got = track(pool.acquire());
    await vi.advanceTimersByTimeAsync(2999);
    expect(got.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(got.value).toBe(opened[3]);
    for (const c of conns) expect(c.destroy).toHaveBeenCalledTimes(1);
    expect(pool.stats()).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    await pool.close();
  });

  it('pool at max with a waiter: slots freed by timed-out pings are reused and the waiter is served (C5)', async () => {
    const { pool, opened } = make({ max: 2, validateTimeoutMs: 1000 });
    const conns = await warm(pool, 2);
    for (const c of conns) c.pings.push(pending());

    const a = track(pool.acquire());
    const b = track(pool.acquire());
    const waiter = track(pool.acquire()); // at capacity: queued
    expect(pool.stats()).toMatchObject({ inUse: 2, pending: 1 });

    await vi.advanceTimersByTimeAsync(1000);
    expect(a.done && b.done).toBe(true);
    expect([a.value, b.value].sort((x, y) => x!.id - y!.id)).toEqual([opened[2], opened[3]]);
    expect(waiter.done).toBe(false);
    expect(pool.stats()).toEqual({ total: 2, idle: 0, inUse: 2, pending: 1 });

    pool.release(a.value!);
    await vi.advanceTimersByTimeAsync(0);
    expect(waiter.value).toBe(a.value);
    expect(opened).toHaveLength(4); // never above max
    await pool.close();
  });

  it('a waiter queued behind a hung reset is served once the reset times out', async () => {
    const { pool, opened } = make({ max: 1, validateTimeoutMs: 500, resetOnRelease: true });
    const c = await pool.acquire();
    c.resets.push(pending()); // the reset never answers
    pool.release(c);
    const waiter = track(pool.acquire());

    await vi.advanceTimersByTimeAsync(499);
    expect(waiter.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(c.destroy).toHaveBeenCalledTimes(1);
    expect(waiter.value).toBe(opened[1]);
    expect(pool.stats()).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    await pool.close();
  });

  it('validateTimeoutMs: 0 waits for the ping however long it takes', async () => {
    const { pool } = make({ max: 1, validateTimeoutMs: 0 });
    const [c] = await warm(pool, 1);
    const p = pending();
    c!.pings.push(p);
    const got = track(pool.acquire());
    await vi.advanceTimersByTimeAsync(600_000);
    expect(got.done).toBe(false);
    p.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(got.value).toBe(c);
    expect(c!.destroy).not.toHaveBeenCalled();
    await pool.close();
  });

  it('a healthy ping lends the same connection and leaves no timer behind', async () => {
    const { pool } = make({ max: 1 });
    const [c] = await warm(pool, 1);
    const got = await pool.acquire();
    expect(got).toBe(c);
    expect(c!.ping).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await pool.close();
  });

  it('a connection without destroy() falls back to a background disconnect', async () => {
    const { pool, opened } = make({ max: 1, validateTimeoutMs: 100 }, () => {
      const c = new FakeConn();
      (c as { destroy?: unknown }).destroy = undefined;
      return c;
    });
    const [c] = await warm(pool, 1);
    c!.pings.push(pending());
    const got = track(pool.acquire());
    await vi.advanceTimersByTimeAsync(100);
    expect(got.value).toBe(opened[1]);
    expect(c!.disconnect).toHaveBeenCalledTimes(1);
    await pool.close();
  });

  it('pool closed during a hung ping: the acquire rejects once the limit is reached', async () => {
    const { pool } = make({ max: 1, validateTimeoutMs: 100 });
    const [c] = await warm(pool, 1);
    c!.pings.push(pending());
    const got = track(pool.acquire());
    await vi.advanceTimersByTimeAsync(10);
    void pool.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(got.error).toBeInstanceOf(Error);
    expect((got.error as Error).message).toBe('Pool is closed');
  });

  it('the acquire trace context counts the timed-out validations', async () => {
    const { pool } = make({ max: 2, validateTimeoutMs: 100 });
    const conns = await warm(pool, 2);
    for (const c of conns) c.pings.push(pending());
    const seen: PoolAcquireTraceContext[] = [];
    const onEnd = (m: unknown) => seen.push(m as PoolAcquireTraceContext);
    const endCh = dc.channel(`tracing:${DIAGNOSTICS_CHANNELS.poolAcquire}:asyncEnd`);
    endCh.subscribe(onEnd);
    try {
      const got = track(pool.acquire());
      await vi.advanceTimersByTimeAsync(200);
      expect(got.done).toBe(true);
    } finally {
      endCh.unsubscribe(onEnd);
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]!.validateTimeouts).toBe(2);
    await pool.close();
  });
});
