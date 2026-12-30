import * as dc from 'node:diagnostics_channel';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import {
  NativeAttachment,
  NativeTransaction,
  createDatabase,
  createPool,
  type NativePool,
  type NativePoolOptions,
} from '../src/index.js';
import { AUTH, EMBEDDED, SERVERS, SKIP, embeddedDbPath, remoteDbPath } from './env.js';

interface Target {
  label: string;
  embedded: boolean;
  options: (database: string) => NativePoolOptions;
  newPath: () => string;
}

const targets: Target[] = SERVERS.map((s) => ({
  label: `remote ${s.name}`,
  embedded: false,
  options: (database) => ({ ...AUTH, host: s.host, port: s.port, database }),
  newPath: () => remoteDbPath(s.port),
}));
if (EMBEDDED) {
  targets.push({ label: 'embedded', embedded: true, options: (database) => ({ ...AUTH, database }), newPath: embeddedDbPath });
}

describe.skipIf(SKIP).each(targets)('native pool: $label', (t) => {
  let owner: NativeAttachment;
  let base: NativePoolOptions;

  beforeAll(async () => {
    const path = t.newPath();
    owner = await createDatabase(t.options(path));
    await owner.execute('create table p_items (id integer not null primary key, name varchar(30))');
    await owner.execute("insert into p_items values (1, 'one')");
    base = t.options(path);
  });

  afterAll(async () => {
    await owner?.dropDatabase();
  });

  it('acquire returns a NativeAttachment; release parks it for LIFO reuse', async () => {
    await using pool = await createPool({ ...base, max: 2 });
    expectTypeOf(pool).toEqualTypeOf<NativePool>();
    const c = await pool.acquire();
    expectTypeOf(c).toEqualTypeOf<NativeAttachment>();
    expect(c).toBeInstanceOf(NativeAttachment);
    expect(await c.queryOne<{ NAME: string }>('select name from p_items where id = ?', [1])).toEqual({ NAME: 'one' });
    expect(pool.stats()).toEqual({ total: 1, idle: 0, inUse: 1, pending: 0 });
    pool.release(c);
    expect(pool.stats()).toEqual({ total: 1, idle: 1, inUse: 0, pending: 0 });
    expect(await pool.acquire()).toBe(c);
  });

  it('warms up to min and closes every connection', async () => {
    const pool = await createPool({ ...base, min: 2, max: 4 });
    expect(pool.stats()).toEqual({ total: 2, idle: 2, inUse: 0, pending: 0 });
    const a = await pool.acquire();
    await pool.close();
    expect(a.isAlive).toBe(false);
    await expect(pool.acquire()).rejects.toThrow(/Pool is closed/);
  });

  it('query / queryOne / run / execute / transaction / executeBatch through the pool', async () => {
    await using pool = await createPool({ ...base, max: 2 });
    expect(await pool.query('select id from p_items where id = 1')).toEqual([{ ID: 1 }]);
    expect(await pool.queryOne('select name from p_items where id = 1')).toEqual({ NAME: 'one' });
    const n = await pool.transaction(async (tx) => {
      expectTypeOf(tx).toEqualTypeOf<NativeTransaction>();
      expect(tx).toBeInstanceOf(NativeTransaction);
      return tx.execute("insert into p_items values (2, 'two')");
    });
    expect(n).toBe(1);
    expect((await pool.run('update p_items set name = ? where id = 2', ['TWO'])).rowsAffected).toBe(1);
    expect(await pool.execute('delete from p_items where id = 2')).toBe(1);
    const batch = await pool.executeBatch('insert into p_items values (?, ?)', [
      [10, 'a'],
      [11, 'b'],
    ]);
    expect(batch.rowsAffected).toBe(2);
    expect(await pool.execute('delete from p_items where id >= 10')).toBe(2);
    expect(pool.stats().inUse).toBe(0);
  });

  it('map runs in parallel on distinct connections, bounded by max', async () => {
    await using pool = await createPool({ ...base, max: 3 });
    const ids = await pool.map([1, 2, 3, 4, 5, 6], async (conn) => {
      const r = await conn.queryOne<{ ID: number }>('select current_connection as id from rdb$database');
      return r!.ID;
    });
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBeLessThanOrEqual(3);
    expect(pool.stats().total).toBeLessThanOrEqual(3);
  });

  it('waiters get the next released connection; acquire times out at capacity', async () => {
    await using pool = await createPool({ ...base, max: 1, acquireTimeoutMs: 300 });
    const c = await pool.acquire();
    await expect(pool.acquire()).rejects.toThrow(/Timed out acquiring/);
    const waiting = pool.acquire();
    pool.release(c);
    const d = await waiting;
    expect(d).toBe(c);
    pool.release(d);
  });

  it("statementCache 'clear-on-release' frees cached statements so DDL elsewhere proceeds", async () => {
    await using pool = await createPool({ ...base, max: 1, statementCache: 'clear-on-release' });
    await owner.execute('create table p_ddl (id integer)');
    await pool.query('select * from p_ddl');
    // The released connection's prepared statement is freed: the owner can drop the table.
    await new Promise((r) => setTimeout(r, 50));
    await owner.execute('drop table p_ddl');
    expect(await pool.query('select count(*) as n from p_items')).toHaveLength(1);
  });

  it('clearStatementCaches resolves on idle and busy connections', async () => {
    await using pool = await createPool({ ...base, max: 2 });
    await pool.query('select 1 as x from rdb$database');
    const busy = await pool.acquire();
    await pool.clearStatementCaches();
    expect(await busy.queryOne('select 2 as x from rdb$database')).toEqual({ X: 2 });
    pool.release(busy);
  });

  it('resetOnRelease is refused (native has no resetSession yet)', async () => {
    await using pool = await createPool({ ...base, resetOnRelease: true });
    await expect(pool.acquire()).rejects.toThrow(/resetOnRelease is not supported by this connection type/);
    expect(pool.stats().total).toBe(0);
  });

  it('validateOnAcquire pings a connection idle past validateAfterIdleMs', async () => {
    await using pool = await createPool({ ...base, max: 1, validateAfterIdleMs: 0 });
    const c = await pool.acquire();
    pool.release(c);
    expect(await pool.acquire()).toBe(c); // ping succeeded: same connection
    pool.release(c);
  });

  it.skipIf(t.embedded)('a connection killed server-side is discarded and replaced', async () => {
    await using pool = await createPool({ ...base, max: 1, validateOnAcquire: false });
    const c = await pool.acquire();
    const id = (await c.queryOne<{ ID: number }>('select current_connection as id from rdb$database'))!.ID;
    await owner.execute('delete from mon$attachments where mon$attachment_id = ?', [id]);
    await expect(c.query('select 1 from rdb$database')).rejects.toThrow();
    expect(c.isAlive).toBe(false);
    pool.release(c);
    const d = await pool.acquire();
    expect(d).not.toBe(c);
    expect(await d.queryOne('select 1 as x from rdb$database')).toEqual({ X: 1 });
    pool.release(d);
  });

  it('pool:acquire / pool:release diagnostics fire with the connection described from the options', async () => {
    await using pool = await createPool({ ...base, max: 1 });
    const ends: { database: string; host: string; connection?: { database: string; protocolVersion: number } }[] = [];
    const releases: { connection: { database: string; host: string; protocolVersion: number }; heldMs?: number }[] = [];
    const endCh = dc.channel('tracing:fast-firebird:pool:acquire:asyncEnd');
    const relCh = dc.channel('fast-firebird:pool:release');
    const onEnd = (m: unknown) => ends.push(m as (typeof ends)[number]);
    const onRel = (m: unknown) => releases.push(m as (typeof releases)[number]);
    endCh.subscribe(onEnd);
    relCh.subscribe(onRel);
    try {
      const c = await pool.acquire();
      pool.release(c);
    } finally {
      endCh.unsubscribe(onEnd);
      relCh.unsubscribe(onRel);
    }
    expect(ends).toHaveLength(1);
    expect(ends[0]!.database).toBe(base.database);
    expect(ends[0]!.host).toBe(base.host ?? '');
    expect(ends[0]!.connection).toMatchObject({ database: base.database, protocolVersion: 0 });
    expect(releases).toHaveLength(1);
    expect(releases[0]!.connection.database).toBe(base.database);
    expect(releases[0]!.heldMs).toBeGreaterThanOrEqual(0);
  });
});
