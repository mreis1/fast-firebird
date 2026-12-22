import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createDatabase, type NativeAttachment } from '../src/index.js';
import type { ColumnInfo } from '@fast-firebird/core';
import { AUTH, SERVERS, SKIP, remoteDbPath } from './env.js';

/**
 * QueryResult.columns over the native backend: the same shape as core's
 * (core's derivation, fed from IMessageMetadata), and `columnMetadata:
 * 'catalog'` running in the caller's transaction.
 */
describe.skipIf(SKIP).each(SERVERS)('native column metadata: $name', (s) => {
  let db: NativeAttachment;
  let dbPath: string;
  const fb4 = s.version >= 4;
  const byName = (cols: ColumnInfo[]) => Object.fromEntries(cols.map((c) => [c.name, c]));

  beforeAll(async () => {
    dbPath = remoteDbPath(s.port);
    db = await createDatabase({ ...AUTH, host: s.host, port: s.port, database: dbPath });
    await db.execute('create domain d_money as numeric(12,3)');
    await db.execute(`create table t_meta (
      id integer not null primary key,
      name varchar(50) character set utf8,
      legacy varchar(20) character set win1252,
      raw char(10) character set none,
      bin char(16) character set octets,
      price numeric(10,2),
      amount decimal(18,4),
      cash d_money,
      memo blob sub_type text character set win1252,
      payload blob,
      flag boolean
      ${fb4 ? ', big int128, df decfloat(34), ts timestamp with time zone' : ''})`);
    await db.execute('create view v_meta as select id, price from t_meta');
  });

  afterAll(async () => {
    await db?.dropDatabase();
  });

  it('describe-only metadata matches core', async () => {
    const c = byName((await db.run('select * from t_meta where 1=0')).columns);
    expect(c.ID).toMatchObject({ type: 'INTEGER', sqlType: 'INTEGER', length: 4, scale: 0, nullable: false, relation: 'T_META', field: 'ID' });
    expect(c.ID!.owner).toBe('SYSDBA');
    expect(c.NAME).toMatchObject({ sqlType: 'VARCHAR(50)', charset: 'UTF8', length: 200, charLength: 50 });
    expect(c.LEGACY).toMatchObject({ sqlType: 'VARCHAR(20)', charset: 'UTF8', charLength: 20 });
    expect(c.RAW).toMatchObject({ sqlType: 'CHAR(10)', charset: 'NONE', length: 10 });
    expect(c.BIN).toMatchObject({ sqlType: 'CHAR(16)', charset: 'OCTETS' });
    expect(c.PRICE).toMatchObject({ type: 'NUMERIC', sqlType: 'NUMERIC(?,2)', scale: 2, length: 8 });
    expect(c.AMOUNT).toMatchObject({ type: 'DECIMAL', sqlType: 'DECIMAL(?,4)', scale: 4 });
    expect(c.MEMO).toMatchObject({ sqlType: 'BLOB SUB_TYPE TEXT', charset: 'UTF8', subType: 1 });
    expect(c.PAYLOAD).toMatchObject({ type: 'BLOB', sqlType: 'BLOB SUB_TYPE BINARY' });
    expect(c.PAYLOAD!.charset).toBeUndefined();
    expect(c.FLAG).toMatchObject({ sqlType: 'BOOLEAN' });
    if (fb4) {
      expect(c.BIG).toMatchObject({ sqlType: 'INT128', scale: 0, length: 16 });
      expect(c.DF).toMatchObject({ sqlType: 'DECFLOAT(34)', precision: 34 });
      expect(c.TS).toMatchObject({ sqlType: 'TIMESTAMP WITH TIME ZONE' });
    }
    const e = byName((await db.run("select price * 2 as dbl, cast('x' as varchar(7)) as s from t_meta where 1=0")).columns);
    expect(e.DBL!.relation).toBeFalsy();
    expect(e.DBL).toMatchObject({ scale: 2, alias: 'DBL' });
    expect(e.S).toMatchObject({ sqlType: 'VARCHAR(7)', charLength: 7 });
  });

  it("'catalog': precision, domain, declared charset; views; expressions stay undefined", async () => {
    const c = byName(
      (await db.run('select price, amount, cash, legacy, memo, price * 2 as dbl from t_meta where 1=0', [], { columnMetadata: 'catalog' })).columns,
    );
    expect(c.PRICE).toMatchObject({ precision: 10, sqlType: 'NUMERIC(10,2)' });
    expect(c.AMOUNT).toMatchObject({ precision: 18, sqlType: 'DECIMAL(18,4)' });
    expect(c.CASH).toMatchObject({ precision: 12, domain: 'D_MONEY' });
    expect(c.LEGACY).toMatchObject({ declaredCharset: 'WIN1252' });
    expect(c.MEMO).toMatchObject({ declaredCharset: 'WIN1252' });
    expect(c.DBL!.precision).toBeUndefined();
    const vc = byName((await db.run('select * from v_meta where 1=0', [], { columnMetadata: 'catalog' })).columns);
    expect(vc.PRICE).toMatchObject({ relation: 'V_META', precision: 10 });
  });

  it("'catalog' stays in the caller's transaction", async () => {
    const tx = await db.startTransaction();
    const id = async () => Number((await tx.queryOne<{ T: number }>('select current_transaction as t from rdb$database'))!.T);
    const before = await id();
    await tx.execute('insert into t_meta (id, price) values (?, ?)', [9001, 1.25]);
    const res = await tx.run('select id, price from t_meta where id = 9001', [], { columnMetadata: 'catalog' });
    expect(res.rows).toEqual([{ ID: 9001, PRICE: 1.25 }]);
    expect(res.columns[1]).toMatchObject({ precision: 10 });
    expect(await id()).toBe(before);
    await tx.rollback();
    expect(await db.query('select id from t_meta where id = 9001')).toEqual([]);
  });

  it('CHARSET NONE connection: a WIN1252 column reports its own charset', async () => {
    const none = await connect({ ...AUTH, host: s.host, port: s.port, database: dbPath, charset: 'NONE' });
    try {
      const c = byName((await none.run('select legacy, memo from t_meta where 1=0', [], { columnMetadata: 'catalog' })).columns);
      expect(c.LEGACY).toMatchObject({ charset: 'WIN1252', length: 20, charLength: 20, declaredCharset: 'WIN1252' });
      expect(c.MEMO).toMatchObject({ charset: 'WIN1252' });
    } finally {
      await none.disconnect();
    }
  });
});
