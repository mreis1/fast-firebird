import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Attachment } from '../../src/api/attachment.js';

const connectMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/api/attachment.js', () => ({ connect: connectMock }));
const { Pool } = await import('../../src/pool/pool.js');

class FakeConnection {
  isAlive = true;
  ping = vi.fn(async () => undefined);
  session = { cache: null };
  async disconnect(): Promise<void> {
    this.isAlive = false;
  }
}
const fake = (c: Attachment) => c as unknown as FakeConnection;
const OPTS = { database: 'x', user: 'u', password: 'p', acquireTimeoutMs: 500, idleTimeoutMs: 0 };

describe('pool: ping on acquire only after the connection sat idle', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    connectMock.mockImplementation(async () => new FakeConnection());
  });
  afterEach(() => {
    vi.useRealTimers();
    connectMock.mockReset();
  });

  it('a connection released just now is handed out without a ping (default 1000ms)', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    pool.release(c);
    vi.advanceTimersByTime(999);
    expect(await pool.acquire()).toBe(c);
    expect(fake(c).ping).not.toHaveBeenCalled();
    await pool.close();
  });

  it('a connection idle for the window or longer is pinged', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    pool.release(c);
    vi.advanceTimersByTime(1000);
    expect(await pool.acquire()).toBe(c);
    expect(fake(c).ping).toHaveBeenCalledTimes(1);
    await pool.close();
  });

  it('a failed ping after the window still discards and replaces the connection', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    fake(c).ping.mockRejectedValueOnce(new Error('gone'));
    pool.release(c);
    vi.advanceTimersByTime(5000);
    const next = await pool.acquire();
    expect(next).not.toBe(c);
    expect(fake(c).isAlive).toBe(false);
    await pool.close();
  });

  it('validateAfterIdleMs: 0 pings on every acquire (the old behavior)', async () => {
    const pool = new Pool({ ...OPTS, max: 1, validateAfterIdleMs: 0 });
    const c = await pool.acquire();
    pool.release(c);
    await pool.acquire();
    expect(fake(c).ping).toHaveBeenCalledTimes(1);
    await pool.close();
  });

  it('validateOnAcquire: false never pings', async () => {
    const pool = new Pool({ ...OPTS, max: 1, validateOnAcquire: false });
    const c = await pool.acquire();
    pool.release(c);
    vi.advanceTimersByTime(60_000);
    await pool.acquire();
    expect(fake(c).ping).not.toHaveBeenCalled();
    await pool.close();
  });

  it('a connection whose socket already closed is never handed out, ping or not', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    pool.release(c);
    fake(c).isAlive = false;
    const next = await pool.acquire();
    expect(next).not.toBe(c);
    await pool.close();
  });
});
