import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createPool, type Attachment, type Pool } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, dropDatabaseAt, freshDb } from './env.js';

const GET_CTX = "select rdb$get_context('USER_SESSION', 'TENANT') as t from rdb$database";
const SET_CTX = "select rdb$set_context('USER_SESSION', 'TENANT', 'acme') as r from rdb$database";
const ATT_ID = 'select current_connection as id from rdb$database';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function attId(c: Attachment): Promise<number> {
  return (await c.query<{ ID: number }>(ATT_ID))[0]!.ID;
}

describe.each(FB_SERVERS.filter((s) => s.version >= 4))('pool resetOnRelease on Firebird $version', ({ port }) => {
  let dbPath: string;
  let pool: Pool;
  beforeAll(async () => {
    const db = await freshDb(port);
    dbPath = db.options.database;
    await ddl(db, 'create global temporary table scratch (v integer) on commit preserve rows');
    await db.disconnect();
    pool = await createPool({ ...FB_BASE, port, database: dbPath, max: 1, resetOnRelease: true });
  }, HOOK_TIMEOUT);
  afterAll(async () => {
    await pool?.close();
    if (dbPath) await dropDatabaseAt(port, dbPath);
  }, HOOK_TIMEOUT);

  it('session context variables do not leak to the next borrower', async () => {
    const first = await pool.use(async (c) => {
      await c.query(SET_CTX);
      expect(await c.query(GET_CTX)).toEqual([{ T: 'acme' }]);
      return attId(c);
    });
    await pool.use(async (c) => {
      expect(await attId(c)).toBe(first); // same physical connection (max 1)
      expect(await c.query(GET_CTX)).toEqual([{ T: null }]);
    });
  });

  it('session GTT rows do not leak either', async () => {
    await pool.use((c) => c.execute('insert into scratch (v) values (1)'));
    expect(await pool.query('select count(*) as n from scratch')).toEqual([{ N: 0 }]);
  });

  it('cached statements survive the reset: a warm query stays warm', async () => {
    const sql = 'select count(*) as n from rdb$relations where rdb$relation_id >= ?';
    await pool.use((c) => c.query(sql, [0])); // prepare + cache
    const cost = await pool.use(async (c) => {
      const before = c.roundTrips;
      await c.query(sql, [0]);
      return c.roundTrips - before;
    });
    // start tx + (execute+fetch) + commit — no re-prepare after the reset.
    expect(cost).toBe(3);
  });

  it('the reset costs one round trip per release, off the borrower path', async () => {
    let conn!: Attachment;
    let before = 0;
    await pool.use(async (c) => {
      conn = c;
      before = c.roundTrips;
    });
    await delay(50); // the background reset settles
    expect(conn.roundTrips - before).toBe(1);
    expect(pool.stats()).toMatchObject({ idle: 1, inUse: 0 });
  });

  it('a connection released with an open transaction is discarded, not reused', async () => {
    const leaked = await pool.use(async (c) => {
      await c.startTransaction(); // never committed
      return attId(c);
    });
    await delay(50);
    const next = await pool.use((c) => attId(c));
    expect(next).not.toBe(leaked);
  });

  it('Attachment.resetSession() refuses while a transaction is open and leaves the session intact', async () => {
    const db = await connect({ ...FB_BASE, port, database: dbPath });
    try {
      await db.query(SET_CTX);
      const tx = await db.startTransaction();
      await expect(db.resetSession()).rejects.toMatchObject({ gdsCode: 335545206 }); // isc_ses_reset_err
      expect(db.isAlive).toBe(true);
      expect(await tx.query(GET_CTX)).toEqual([{ T: 'acme' }]);
      await tx.commit();
      await db.resetSession();
      expect(await db.query(GET_CTX)).toEqual([{ T: null }]);
    } finally {
      await db.disconnect();
    }
  });

  it('without the option the same state does leak (control)', async () => {
    const plain = await createPool({ ...FB_BASE, port, database: dbPath, max: 1 });
    try {
      await plain.use((c) => c.query(SET_CTX));
      expect(await plain.query(GET_CTX)).toEqual([{ T: 'acme' }]);
    } finally {
      await plain.close();
    }
  });
});

describe.each(FB_SERVERS.filter((s) => s.version === 3))('pool resetOnRelease on Firebird $version', ({ port }) => {
  it('is refused with a clear error instead of silently leaking session state', async () => {
    const pool = await createPool({ ...FB_BASE, port, max: 1, resetOnRelease: true });
    try {
      await expect(pool.query('select 1 from rdb$database')).rejects.toThrow(/resetOnRelease needs Firebird 4/);
      expect(pool.stats().total).toBe(0);
    } finally {
      await pool.close();
    }
  });
});
