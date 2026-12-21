import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Attachment } from '../../src/api/attachment.js';

const connectMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/api/attachment.js', () => ({ connect: connectMock }));
const { Pool } = await import('../../src/pool/pool.js');

class FakeConnection {
  isAlive = true;
  disconnected = false;
  supportsSessionReset = true;
  protocolVersion = 16;
  ping = vi.fn(async () => undefined);
  clearStatementCache = vi.fn(async () => undefined);
  resetSession = vi.fn(async (_opts?: { clearStatementCache?: boolean }) => undefined);
  session = { cache: { clear: vi.fn() } };
  async disconnect(): Promise<void> {
    this.isAlive = false;
    this.disconnected = true;
  }
}
const fake = (c: Attachment) => c as unknown as FakeConnection;
const OPTS = { database: 'x', user: 'u', password: 'p', acquireTimeoutMs: 500, idleTimeoutMs: 0, resetOnRelease: true };
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('pool resetOnRelease', () => {
  beforeEach(() => {
    connectMock.mockImplementation(async () => new FakeConnection());
  });
  afterEach(() => {
    connectMock.mockReset();
  });

  it('resets every released connection before it can be borrowed again', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    let finishReset!: () => void;
    fake(c).resetSession.mockImplementationOnce(() => new Promise<undefined>((r) => (finishReset = () => r(undefined))));
    pool.release(c);
    expect(fake(c).resetSession).toHaveBeenCalledTimes(1);
    // Still resetting: counts as in use, and a borrower waits for it.
    expect(pool.stats()).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    let got: Attachment | null = null;
    const waiting = pool.acquire().then((x) => (got = x));
    await tick();
    expect(got).toBeNull();
    finishReset();
    await waiting;
    expect(got).toBe(c);
    // The reset proved it alive: no borrow ping on top of it.
    expect(fake(c).ping).not.toHaveBeenCalled();
    pool.release(c);
    await tick();
    expect(fake(c).resetSession).toHaveBeenCalledTimes(2);
    expect(pool.stats()).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    await pool.close();
  });

  it('a failed reset (e.g. a transaction left open) discards the connection', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    fake(c).resetSession.mockRejectedValueOnce(new Error('There are open transactions (1 active)'));
    const waiting = pool.acquire();
    pool.release(c);
    const next = await waiting;
    expect(next).not.toBe(c);
    expect(fake(c).disconnected).toBe(true);
    expect(pool.stats()).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    pool.release(next);
    await pool.close();
  });

  it('double release while resetting starts only one reset', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    pool.release(c);
    pool.release(c);
    await tick();
    expect(fake(c).resetSession).toHaveBeenCalledTimes(1);
    expect(pool.stats().idle).toBe(1);
    await pool.close();
  });

  it("with statementCache 'clear-on-release' the cache clear rides the reset (no extra ping)", async () => {
    const pool = new Pool({ ...OPTS, max: 1, statementCache: 'clear-on-release' });
    const c = await pool.acquire();
    pool.release(c);
    await tick();
    expect(fake(c).resetSession).toHaveBeenCalledWith({ clearStatementCache: true });
    expect(fake(c).clearStatementCache).not.toHaveBeenCalled();
    await pool.close();
  });

  it('a fresh connection opened for a waiter is not reset', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    const waiting = pool.acquire();
    fake(c).isAlive = false; // dies → discarded → a new one is opened for the waiter
    pool.release(c);
    const next = await waiting;
    expect(fake(next).resetSession).not.toHaveBeenCalled();
    pool.release(next);
    await pool.close();
  });

  it('close() also closes connections whose reset is running', async () => {
    const pool = new Pool({ ...OPTS, max: 1 });
    const c = await pool.acquire();
    fake(c).resetSession.mockImplementationOnce(() => new Promise<undefined>((r) => setTimeout(() => r(undefined), 20)));
    pool.release(c);
    await pool.close();
    expect(fake(c).disconnected).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(pool.stats()).toEqual({ total: 0, idle: 0, inUse: 0, pending: 0 });
  });

  it('refuses Firebird 3 servers at connect time instead of leaking session state', async () => {
    const fb3 = new FakeConnection();
    fb3.supportsSessionReset = false;
    fb3.protocolVersion = 15;
    connectMock.mockImplementationOnce(async () => fb3);
    const pool = new Pool({ ...OPTS, max: 1 });
    await expect(pool.acquire()).rejects.toThrow(/resetOnRelease needs Firebird 4/);
    await tick();
    expect(fb3.disconnected).toBe(true);
    expect(pool.stats().total).toBe(0);
    await pool.close();
  });

  it('is off by default', async () => {
    const pool = new Pool({ ...OPTS, resetOnRelease: undefined, max: 1 });
    const c = await pool.acquire();
    pool.release(c);
    await tick();
    expect(fake(c).resetSession).not.toHaveBeenCalled();
    await pool.close();
  });
});
