import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Attachment } from '../../src/api/attachment.js';

const connectMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/api/attachment.js', () => ({ connect: connectMock }));
const { Pool } = await import('../../src/pool/pool.js');

class FakeConnection {
  isAlive = true;
  disconnected = false;
  ping = vi.fn(async () => undefined);
  session = { cache: null };
  async disconnect(): Promise<void> {
    this.isAlive = false;
    this.disconnected = true;
  }
}
const fake = (c: Attachment) => c as unknown as FakeConnection;
const OPTS = { database: 'x', user: 'u', password: 'p', acquireTimeoutMs: 500, idleTimeoutMs: 0 };

describe('pool waiters when a slot frees without a connection coming back', () => {
  beforeEach(() => {
    // Braces matter: Vitest runs a function returned from beforeEach as cleanup.
    connectMock.mockImplementation(async () => new FakeConnection());
  });
  afterEach(() => {
    connectMock.mockReset();
  });

  it('releasing a dead connection opens a fresh one for the waiter', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const first = await pool.acquire();
    const waiting = pool.acquire();
    fake(first).isAlive = false;
    pool.release(first);
    const second = await waiting;
    expect(second).not.toBe(first);
    expect(pool.stats()).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    pool.release(second);
    await pool.close();
  });

  it('serves every waiter and never exceeds max', async () => {
    const pool = new Pool({ ...OPTS, max: 2 });
    const held = [await pool.acquire(), await pool.acquire()];
    let peak = 0;
    const jobs = Array.from({ length: 6 }, () =>
      pool.use(async () => {
        peak = Math.max(peak, pool.stats().inUse);
        await new Promise((r) => setTimeout(r, 5));
      }),
    );
    for (const c of held) {
      fake(c).isAlive = false;
      pool.release(c);
    }
    await Promise.all(jobs);
    expect(peak).toBeLessThanOrEqual(2);
    expect(connectMock).toHaveBeenCalledTimes(4); // 2 original + 2 replacements
    await pool.close();
  });

  it('rejects waiters with the real cause when replacements cannot connect', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const first = await pool.acquire();
    const waiting = Promise.allSettled([pool.acquire(), pool.acquire()]);
    connectMock.mockRejectedValue(new Error('server is down'));
    fake(first).isAlive = false;
    pool.release(first);
    const results = await waiting;
    expect(results.map((r) => (r.status === 'rejected' ? (r.reason as Error).message : 'ok'))).toEqual([
      'server is down',
      'server is down',
    ]);
    expect(pool.stats().total).toBe(0);
    await pool.close();
  });

  it('a failed connect in acquire() hands its slot to a waiter', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    connectMock.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 20));
      throw new Error('transient');
    });
    const failing = pool.acquire();
    const waiting = pool.acquire();
    await expect(failing).rejects.toThrow('transient');
    pool.release(await waiting);
    await pool.close();
  });

  it('a connection that finishes opening after close() is not leaked', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const late = new FakeConnection();
    connectMock.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return late;
    });
    const acquiring = expect(pool.acquire()).rejects.toThrow('Pool is closed');
    await pool.close();
    await acquiring;
    expect(late.disconnected).toBe(true);
  });
});
