import * as dc from 'node:diagnostics_channel';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { Pool, createPool, type Attachment, type PoolableConnection, type Transaction } from '../../src/index.js';
import { DIAGNOSTICS_CHANNELS, type PoolReleaseMessage } from '../../src/api/diagnostics.js';

/** A connection type the pool knows nothing about: no session, no resetSession, no diagnosticsInfo. */
class FakeTx {
  readonly kind = 'fake-tx' as const;
}
class FakeConn {
  isAlive = true;
  disconnected = false;
  ping = vi.fn(async () => undefined);
  clearStatementCache = vi.fn(async () => undefined);
  async disconnect(): Promise<void> {
    this.isAlive = false;
    this.disconnected = true;
  }
  async query<T>(sql: string): Promise<T[]> {
    return [{ sql } as T];
  }
  async queryOne<T>(sql: string): Promise<T | undefined> {
    return { sql } as T;
  }
  async run<T>(): Promise<{ rows: T[]; rowsAffected: number; columns: never[] }> {
    return { rows: [], rowsAffected: 3, columns: [] };
  }
  async execute(): Promise<number> {
    return 7;
  }
  async executeBatch(sql: string, rows: Iterable<unknown[]>): Promise<{ sql: string; n: number }> {
    return { sql, n: [...rows].length };
  }
  async startTransaction(): Promise<FakeTx> {
    return new FakeTx();
  }
  async transaction<T>(fn: (tx: FakeTx) => Promise<T>): Promise<T> {
    return fn(new FakeTx());
  }
  /** Not part of the interface: proves acquire() returns the concrete type. */
  fakeOnly(): string {
    return 'mine';
  }
}

const OPTS = { database: 'fake.db', acquireTimeoutMs: 500, idleTimeoutMs: 0 };
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('pool with an injected connector', () => {
  const pools: Pool<FakeConn, typeof OPTS & { max?: number; statementCache?: 'keep' | 'clear-on-release'; resetOnRelease?: boolean }>[] = [];
  afterEach(async () => {
    await Promise.all(pools.splice(0).map((p) => p.close()));
  });

  function make(extra: { max?: number; statementCache?: 'keep' | 'clear-on-release'; resetOnRelease?: boolean } = {}) {
    const opened: FakeConn[] = [];
    const connector = vi.fn(async (_o: typeof OPTS) => {
      const c = new FakeConn();
      opened.push(c);
      return c;
    });
    const pool = new Pool({ ...OPTS, ...extra }, connector);
    pools.push(pool);
    return { pool, connector, opened };
  }

  it('opens connections through the connector, with the whole options object', async () => {
    const { pool, connector } = make({ max: 2 });
    const c = await pool.acquire();
    expect(c).toBeInstanceOf(FakeConn);
    expect(c.fakeOnly()).toBe('mine');
    expect(connector).toHaveBeenCalledWith(expect.objectContaining({ database: 'fake.db', max: 2 }));
    pool.release(c);
    expect(pool.stats()).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    // LIFO reuse, no new connect.
    expect(await pool.acquire()).toBe(c);
    expect(connector).toHaveBeenCalledTimes(1);
  });

  it('createPool(options, connect) warms up to min through the connector', async () => {
    const connector = vi.fn(async () => new FakeConn());
    const pool = await createPool({ ...OPTS, min: 2 }, connector);
    expect(connector).toHaveBeenCalledTimes(2);
    expect(pool.stats().idle).toBe(2);
    const c = await pool.acquire();
    expectTypeOf(c).toEqualTypeOf<FakeConn>();
    pool.release(c);
    await pool.close();
  });

  it('convenience methods forward to the connection with its own types', async () => {
    const { pool } = make();
    expect(await pool.query<{ sql: string }>('select 1')).toEqual([{ sql: 'select 1' }]);
    expect(await pool.queryOne<{ sql: string }>('select 2')).toEqual({ sql: 'select 2' });
    expect((await pool.run('x')).rowsAffected).toBe(3);
    expect(await pool.execute('x')).toBe(7);
    const batch = await pool.executeBatch('ins', [[1], [2]]);
    expectTypeOf(batch).toEqualTypeOf<{ sql: string; n: number }>();
    expect(batch).toEqual({ sql: 'ins', n: 2 });
    const kind = await pool.transaction(async (tx) => {
      expectTypeOf(tx).toEqualTypeOf<FakeTx>();
      return tx.kind;
    });
    expect(kind).toBe('fake-tx');
    expect(pool.stats()).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
  });

  it('validates with ping and replaces a connection whose ping fails', async () => {
    const { pool, opened } = make();
    const c = await pool.acquire();
    pool.release(c);
    // Pretend it has been idle long enough to need validation.
    (pool as unknown as { idle: { since: number }[] }).idle[0]!.since = 0;
    c.ping.mockRejectedValueOnce(new Error('dead'));
    const d = await pool.acquire();
    expect(c.ping).toHaveBeenCalledTimes(1);
    expect(c.disconnected).toBe(true);
    expect(d).not.toBe(c);
    expect(opened).toHaveLength(2);
  });

  it('discards a connection that is no longer alive at release', async () => {
    const { pool } = make();
    const c = await pool.acquire();
    c.isAlive = false;
    pool.release(c);
    await tick();
    expect(c.disconnected).toBe(true);
    expect(pool.stats().total).toBe(0);
  });

  it("statementCache 'clear-on-release' uses the connection's async clear (idle and hand-off)", async () => {
    const { pool } = make({ max: 1, statementCache: 'clear-on-release' });
    const c = await pool.acquire();
    pool.release(c); // parked idle
    expect(c.clearStatementCache).toHaveBeenCalledTimes(1);
    const again = await pool.acquire();
    const waiting = pool.acquire();
    pool.release(again); // handed to the waiter
    expect(await waiting).toBe(c);
    expect(c.clearStatementCache).toHaveBeenCalledTimes(2);
    await pool.clearStatementCaches(); // in use: lazy clear, still the async method
    expect(c.clearStatementCache).toHaveBeenCalledTimes(3);
    pool.release(c);
  });

  it('resetOnRelease is refused for connections without resetSession()', async () => {
    const { pool, opened } = make({ resetOnRelease: true });
    await expect(pool.acquire()).rejects.toThrow(/resetOnRelease is not supported by this connection type/);
    expect(opened[0]!.disconnected).toBe(true);
    expect(pool.stats().total).toBe(0);
  });

  it('diagnostics describe a connection without diagnosticsInfo from the pool options', async () => {
    const { pool } = make();
    const releases: PoolReleaseMessage[] = [];
    const starts: { host: string; port: number; connection?: { protocolVersion: number } }[] = [];
    const onRelease = (m: unknown) => releases.push(m as PoolReleaseMessage);
    const onEnd = (m: unknown) => starts.push(m as (typeof starts)[number]);
    const relCh = dc.channel(DIAGNOSTICS_CHANNELS.poolRelease);
    const endCh = dc.channel(`tracing:${DIAGNOSTICS_CHANNELS.poolAcquire}:asyncEnd`);
    relCh.subscribe(onRelease);
    endCh.subscribe(onEnd);
    try {
      const c = await pool.acquire();
      pool.release(c);
    } finally {
      relCh.unsubscribe(onRelease);
      endCh.unsubscribe(onEnd);
    }
    expect(starts).toHaveLength(1);
    // No host in the options of a custom connector: local, not 127.0.0.1:3050.
    expect(starts[0]).toMatchObject({ host: '', port: 0, connection: { database: 'fake.db', protocolVersion: 0 } });
    expect(releases).toHaveLength(1);
    expect(releases[0]!.connection).toEqual({ database: 'fake.db', host: '', port: 0, user: '', protocolVersion: 0 });
    expect(releases[0]!.heldMs).toBeGreaterThanOrEqual(0);
  });

  it('type level: core pools keep their types; snapshot is core-only', () => {
    // Never executed — compile-time assertions only.
    const check = (core: Pool, fake: Pool<FakeConn, typeof OPTS>) => {
      expectTypeOf(core.acquire()).resolves.toEqualTypeOf<Attachment>();
      void core.transaction(async (tx) => expectTypeOf(tx).toEqualTypeOf<Transaction>());
      void core.snapshot(async () => 1);
      // @ts-expect-error — shared snapshots need core (wire) connections
      void fake.snapshot(async () => 1);
      // @ts-expect-error — a fake pool is not a core pool
      const asCore: Pool = fake;
      void asCore;
      expectTypeOf<Attachment>().toMatchTypeOf<PoolableConnection>();
    };
    void check;
  });
});
