import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import {
  FirebirdCancelledError,
  FirebirdError,
  FirebirdStatementTimeoutError,
  ZonedDate,
  createDatabase,
  type NativeAttachment,
} from '../src/index.js';
import { AUTH, EMBEDDED, SERVERS, SKIP, embeddedDbPath, remoteDbPath } from './env.js';

interface Target {
  label: string;
  version: number;
  open: (extra?: Record<string, unknown>) => Promise<NativeAttachment>;
  connectSame: (db: string, extra?: Record<string, unknown>) => Promise<NativeAttachment>;
  embedded: boolean;
}

const targets: Target[] = SERVERS.map((s) => ({
  label: `remote ${s.name}`,
  version: s.version,
  embedded: false,
  open: (extra = {}) => createDatabase({ ...AUTH, host: s.host, port: s.port, database: remoteDbPath(s.port), ...extra }),
  connectSame: async (database, extra = {}) =>
    (await import('../src/index.js')).connect({ ...AUTH, host: s.host, port: s.port, database, ...extra }),
}));
if (EMBEDDED) {
  targets.push({
    label: 'embedded',
    version: 5,
    embedded: true,
    open: (extra = {}) => createDatabase({ ...AUTH, database: embeddedDbPath(), ...extra }),
    connectSame: async (database, extra = {}) => (await import('../src/index.js')).connect({ ...AUTH, database, ...extra }),
  });
}

describe.skipIf(SKIP).each(targets)('native backend: $label', (t) => {
  let db: NativeAttachment;
  let dbPath: string;

  beforeAll(async () => {
    db = await t.open();
    dbPath = (db as unknown as { raw: { database: string } }).raw.database;
    await db.execute(`create table t_all (
      id integer not null primary key,
      name varchar(60),
      fixed char(10),
      qty bigint,
      price numeric(9,2),
      big numeric(18,4),
      ratio double precision,
      flag boolean,
      born date,
      wake time,
      created timestamp,
      notes blob sub_type text,
      payload blob)`);
  });

  afterAll(async () => {
    await db?.dropDatabase();
  });

  it('reports a server version', async () => {
    expect(await db.serverVersion()).toMatch(/^\d+\.\d+/);
  });

  it('selects literals with core row shapes and column info', async () => {
    const r = await db.run("select 1 as a, cast(2 as bigint) as b, 'x' as c, cast(null as integer) as n from rdb$database");
    expect(r.rows).toEqual([{ A: 1, B: 2, C: 'x', N: null }]);
    expect(r.columns.map((c) => [c.name, c.type])).toEqual([
      ['A', 'INTEGER'],
      ['B', 'BIGINT'],
      ['C', 'CHAR'],
      ['N', 'INTEGER'],
    ]);
    const arr = await db.query('select 1 as a, 2 as a from rdb$database', [], { rowMode: 'array' });
    expect(arr).toEqual([[1, 2]]);
  });

  it('round-trips every common type through parameters', async () => {
    const created = new Date(2024, 5, 15, 12, 34, 56, 789);
    const born = new Date(1985, 2, 3);
    const notes = 'blob text: ação é € — ok';
    const payload = Buffer.from([0, 1, 2, 250, 251, 252]);
    const n = await db.execute(
      'insert into t_all (id, name, fixed, qty, price, big, ratio, flag, born, wake, created, notes, payload) values (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [1, 'Alice é €', 'FIX', 9007199254740993n, 1234.56, '12345678901234.5678', 0.5, true, born, created, created, notes, payload],
    );
    expect(n).toBe(1);
    const r = (await db.queryOne<Record<string, unknown>>('select * from t_all where id = ?', [1]))!;
    expect(r.NAME).toBe('Alice é €');
    expect(r.FIXED).toBe('FIX');
    expect(r.QTY).toBe(9007199254740993n);
    expect(r.PRICE).toBe(1234.56);
    expect(r.RATIO).toBe(0.5);
    expect(r.FLAG).toBe(true);
    expect((r.BORN as Date).getTime()).toBe(born.getTime());
    expect((r.CREATED as Date).getTime()).toBe(created.getTime());
    expect((r.WAKE as Date).getHours()).toBe(12);
    expect(r.NOTES).toBe(notes);
    expect(r.PAYLOAD).toEqual(payload);
    const exact = await db.queryOne<{ BIG: string }>('select big from t_all where id = 1', [], { numerics: 'string' });
    expect(exact!.BIG).toBe('12345678901234.5678');
  });

  it('dates modes: string', async () => {
    const r = await db.queryOne<Record<string, string>>(
      "select date '2024-02-29' d, time '13:14:15.1234' t, timestamp '2024-02-29 13:14:15.1234' ts from rdb$database",
      [],
      { dates: 'string' },
    );
    expect(r).toEqual({ D: '2024-02-29', T: '13:14:15.1234', TS: '2024-02-29 13:14:15.1234' });
  });

  it.skipIf(t.version < 4)('FB4+ types: DECFLOAT, INT128, TIME ZONE', async () => {
    const r = (await db.queryOne<Record<string, unknown>>(
      "select cast('1.5' as decfloat(16)) d16, cast('-123456789012345678901234.5678901' as decfloat(34)) d34, " +
        "cast('170141183460469231731687303715884105727' as int128) i128, " +
        "timestamp '2024-01-02 03:04:05.6789 Europe/Lisbon' tz from rdb$database",
      [],
      { dates: 'string' },
    ))!;
    expect(r.D16).toBe('1.5');
    expect(r.D34).toBe('-123456789012345678901234.5678901');
    expect(r.I128).toBe(170141183460469231731687303715884105727n);
    expect(r.TZ).toBe('2024-01-02 03:04:05.6789 Europe/Lisbon');
    const p = (await db.queryOne<Record<string, unknown>>(
      'select cast(? as decfloat(34)) d, cast(? as int128) i, cast(? as timestamp with time zone) z from rdb$database',
      ['0.1', '-170141183460469231731687303715884105728', new ZonedDate(new Date(Date.UTC(2024, 0, 2, 3, 4, 5)), 'America/New_York')],
    ))!;
    expect(p.D).toBe('0.1');
    expect(p.I).toBe(-170141183460469231731687303715884105728n);
    expect((p.Z as Date).toISOString()).toBe('2024-01-02T03:04:05.000Z');
  });

  it('named parameters, including the empty object', async () => {
    const r = await db.queryOne<{ X: number }>('select cast(@a as integer) + cast(@b as integer) as x from rdb$database', { a: 2, b: 3 });
    expect(r!.X).toBe(5);
    const e = await db.queryOne<{ X: number }>('select 1 as x from rdb$database', {});
    expect(e!.X).toBe(1);
  });

  it('transactions commit, roll back and nest with savepoints', async () => {
    await db.transaction(async (tx) => {
      await tx.execute('insert into t_all (id, name) values (?, ?)', [10, 'kept']);
      await tx
        .transaction(async () => {
          await tx.execute('insert into t_all (id, name) values (?, ?)', [11, 'undone']);
          throw new Error('inner');
        })
        .catch(() => undefined);
    });
    await db
      .transaction(async (tx) => {
        await tx.execute('insert into t_all (id, name) values (?, ?)', [12, 'rolled back']);
        throw new Error('outer');
      })
      .catch(() => undefined);
    const ids = (await db.query<{ ID: number }>('select id from t_all where id between 10 and 12 order by id')).map((r) => r.ID);
    expect(ids).toEqual([10]);
  });

  it('prepared statements re-execute across transactions', async () => {
    const ps = await db.prepare('insert into t_all (id, name) values (@id, @name)');
    for (let i = 0; i < 5; i++) await ps.execute({ id: 100 + i, name: `p${i}` });
    await ps.close();
    const sel = await db.prepare('select count(*) c from t_all where id >= ?');
    expect((await sel.queryOne<{ C: number }>([100]))!.C).toBe(5);
    await sel.close();
  });

  it('emulated executeBatch', async () => {
    const r = await db.executeBatch('insert into t_all (id, name) values (?, ?)', [
      [200, 'a'],
      [201, 'b'],
      [202, 'c'],
    ]);
    expect(r.rowsAffected).toBe(3);
  });

  it('large blobs: write from a stream, read back eagerly', async () => {
    const big = Buffer.alloc(300_000);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    await db.execute('insert into t_all (id, payload) values (?, ?)', [300, Readable.from([big.subarray(0, 100_000), big.subarray(100_000)])]);
    const text = 'é€'.repeat(50_000);
    await db.execute('insert into t_all (id, notes) values (?, ?)', [301, text]);
    expect((await db.queryOne<{ P: Buffer }>('select payload p from t_all where id = 300'))!.P.equals(big)).toBe(true);
    expect((await db.queryOne<{ N: string }>('select notes n from t_all where id = 301'))!.N).toBe(text);
  });

  it('streams rows batch by batch', async () => {
    let count = 0;
    let sum = 0;
    for await (const r of db.queryStream<{ N: number }>(
      'select first 5000 a.rdb$type as n from rdb$types a cross join rdb$types b',
      [],
      { fetchSize: 300 },
    )) {
      count++;
      sum += r.N;
    }
    expect(count).toBe(5000);
    expect(sum).toBeGreaterThan(0);
  });

  it('maps server errors to FirebirdError with recovered codes', async () => {
    const err = await db.execute('insert into t_all (id) values (1)').catch((e) => e);
    expect(err).toBeInstanceOf(FirebirdError);
    expect(err.gdsCode).toBe(335544665);
    expect(err.message).toMatch(/PRIMARY or UNIQUE KEY/);
  });

  it('executes scripts with SET TERM through core\'s script runner', async () => {
    const res = await db.executeScript(`
      create table t_script (id integer);
      set term ^ ;
      create procedure p_script returns (x integer) as begin x = 42; suspend; end^
      set term ; ^
      commit;
      insert into t_script values (1);
    `);
    expect(res.statements.length).toBeGreaterThanOrEqual(3);
    expect((await db.queryOne<{ X: number }>('select x from p_script'))!.X).toBe(42);
  });

  it('cancels a running statement with an AbortSignal', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('stop')), 300);
    const err = await db
      .query('select count(*) from rdb$types a cross join rdb$types b cross join rdb$types c cross join rdb$types d', [], { signal: ac.signal })
      .catch((e) => e);
    expect(err).toBeInstanceOf(FirebirdCancelledError);
    expect((await db.queryOne<{ A: number }>('select 1 a from rdb$database'))!.A).toBe(1);
  });

  it('enforces statementTimeoutMs (emulated with a cancel)', async () => {
    const err = await db
      .query('select count(*) from rdb$types a cross join rdb$types b cross join rdb$types c cross join rdb$types d', [], { statementTimeoutMs: 300 })
      .catch((e) => e);
    expect(err).toBeInstanceOf(FirebirdStatementTimeoutError);
  });

  it('CHARSET NONE + charsetNoneEncoding win1252 round-trips € and smart quotes', async () => {
    const none = await t.connectSame(dbPath, { charset: 'NONE', charsetNoneEncoding: 'win1252' });
    try {
      await none.execute('create table t_none (s varchar(40) character set none)');
      const s = 'Preço 10€ “quoted” – dash';
      await none.execute('insert into t_none values (?)', [s]);
      expect((await none.queryOne<{ S: string }>('select s from t_none'))!.S).toBe(s);
      const raw = await none.queryOne<{ B: string }>('select cast(s as varchar(40) character set octets) b from t_none');
      expect(Buffer.isBuffer(raw!.B)).toBe(true);
      expect((raw!.B as unknown as Buffer).includes(0x80)).toBe(true); // € is 0x80 in win1252
    } finally {
      await none.disconnect();
    }
  });

  it('disconnect() with an open transaction rolls it back and detaches, like core', async () => {
    await db.execute('create table t_open_tx (id integer)');
    const other = await t.connectSame(dbPath);
    const tx = await other.startTransaction();
    await tx.execute('insert into t_open_tx values (1)');
    await expect(other.disconnect()).resolves.toBeUndefined();
    expect(tx.isFinished).toBe(true);
    expect(other.isAlive).toBe(false);
    expect(Number((await db.queryOne<{ C: number }>('select count(*) as c from t_open_tx'))!.C)).toBe(0);
    // The client attachment is really gone (fbclient refuses to detach with open transactions).
    const left = await db.queryOne<{ N: number }>(
      'select count(*) as n from mon$attachments where mon$attachment_id <> current_connection and mon$system_flag = 0',
    );
    expect(Number(left!.N)).toBe(0);
  });

  it('receives POST_EVENT notifications', async () => {
    const ev = await db.events(['native_evt']);
    const got = new Promise<number>((resolve) => ev.on('native_evt', (count: number) => resolve(count)));
    await db.execute("execute block as begin post_event 'native_evt'; end");
    const count = await Promise.race([got, new Promise<number>((_, rej) => setTimeout(() => rej(new Error('no event')), 10_000))]);
    expect(count).toBeGreaterThanOrEqual(1);
    await ev.close();
  });
});
