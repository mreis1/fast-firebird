import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createDatabase, type NativeAttachment } from '../src/index.js';
import { connect as wireConnect, type ColumnInfo } from '@fast-firebird/core';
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
    await db.execute(`create table t_fam (
      s smallint, i integer, b bigint,
      n4_1 numeric(4,1), n4_0 numeric(4,0), d4_2 decimal(4,2),
      n9_2 numeric(9,2), n9_0 numeric(9,0), d9_0 decimal(9,0),
      n18_2 numeric(18,2), n18_0 numeric(18,0), d18_4 decimal(18,4),
      ${fb4 ? 'n38_5 numeric(38,5), n38_0 numeric(38,0), d38_6 decimal(38,6),' : ''}
      f float, dp double precision, dt date, tm time, tsx timestamp, bo boolean,
      c10 char(10) character set utf8, v50 varchar(50) character set utf8,
      co char(16) character set octets, vo varchar(8) character set octets,
      b0 blob sub_type 0, b1 blob sub_type 1 character set utf8, bw blob sub_type 1 character set win1252,
      nn_i integer not null, nn_n numeric(18,2) not null)`);
  });

  afterAll(async () => {
    await db?.dropDatabase();
  });

  it('describe-only metadata matches core', async () => {
    const c = byName((await db.run('select * from t_meta where 1=0')).columns);
    expect(c.ID).toMatchObject({ type: 'INTEGER', typeDeclaration: 'INTEGER', length: 4, scale: 0, nullable: false, relation: 'T_META', field: 'ID' });
    expect(c.ID!.owner).toBe('SYSDBA');
    expect(c.ID).toMatchObject({ sqlType: 496, subType: 0, rawScale: 0 });
    expect(c.PRICE).toMatchObject({ sqlType: 580, subType: 1, rawScale: -2, length: 8 });
    expect(c.MEMO).toMatchObject({ sqlType: 520, subType: 1, rawScale: 4, length: 8 }); // text blob: charset id (UTF8 connection)
    expect(c.NAME).toMatchObject({ typeDeclaration: 'VARCHAR(50)', charset: 'UTF8', length: 200, charLength: 50 });
    expect(c.LEGACY).toMatchObject({ typeDeclaration: 'VARCHAR(20)', charset: 'UTF8', charLength: 20 });
    expect(c.RAW).toMatchObject({ typeDeclaration: 'CHAR(10)', charset: 'NONE', length: 10 });
    expect(c.BIN).toMatchObject({ typeDeclaration: 'CHAR(16)', charset: 'OCTETS' });
    expect(c.PRICE).toMatchObject({ type: 'NUMERIC', typeDeclaration: 'NUMERIC(?,2)', scale: 2, length: 8 });
    expect(c.AMOUNT).toMatchObject({ type: 'DECIMAL', typeDeclaration: 'DECIMAL(?,4)', scale: 4 });
    expect(c.MEMO).toMatchObject({ typeDeclaration: 'BLOB SUB_TYPE TEXT', charset: 'UTF8', subType: 1 });
    expect(c.PAYLOAD).toMatchObject({ type: 'BLOB', typeDeclaration: 'BLOB SUB_TYPE BINARY' });
    expect(c.PAYLOAD!.charset).toBeUndefined();
    expect(c.FLAG).toMatchObject({ typeDeclaration: 'BOOLEAN' });
    if (fb4) {
      expect(c.BIG).toMatchObject({ typeDeclaration: 'INT128', scale: 0, length: 16 });
      expect(c.DF).toMatchObject({ typeDeclaration: 'DECFLOAT(34)', precision: 34 });
      expect(c.TS).toMatchObject({ typeDeclaration: 'TIMESTAMP WITH TIME ZONE' });
    }
    const e = byName((await db.run("select price * 2 as dbl, cast('x' as varchar(7)) as s from t_meta where 1=0")).columns);
    expect(e.DBL!.relation).toBeFalsy();
    expect(e.DBL).toMatchObject({ scale: 2, alias: 'DBL' });
    expect(e.S).toMatchObject({ typeDeclaration: 'VARCHAR(7)', charLength: 7 });
  });

  it("'catalog': precision, domain, declared charset; views; expressions stay undefined", async () => {
    const c = byName(
      (await db.run('select price, amount, cash, legacy, memo, price * 2 as dbl from t_meta where 1=0', [], { columnMetadata: 'catalog' })).columns,
    );
    expect(c.PRICE).toMatchObject({ precision: 10, typeDeclaration: 'NUMERIC(10,2)' });
    expect(c.AMOUNT).toMatchObject({ precision: 18, typeDeclaration: 'DECIMAL(18,4)' });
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

  const raw = (c: ColumnInfo) => ({ name: c.name, sqlType: c.sqlType, subType: c.subType, rawScale: c.rawScale, length: c.length, nullable: c.nullable });

  it('raw describe: sqlType (nullable bit clear), subType, rawScale, length per family', async () => {
    const c = byName((await db.run('select * from t_fam where 1=0')).columns);
    expect(raw(c.S!)).toMatchObject({ sqlType: 500, subType: 0, rawScale: 0, length: 2 });
    expect(raw(c.B!)).toMatchObject({ sqlType: 580, subType: 0, rawScale: 0, length: 8 });
    expect(raw(c.N4_1!)).toMatchObject({ sqlType: 500, subType: 1, rawScale: -1, length: 2 });
    expect(raw(c.D4_2!)).toMatchObject({ sqlType: 496, subType: 2, rawScale: -2, length: 4 });
    expect(raw(c.N18_0!)).toMatchObject({ sqlType: 580, subType: 1, rawScale: 0, length: 8 });
    expect(raw(c.D18_4!)).toMatchObject({ sqlType: 580, subType: 2, rawScale: -4, length: 8 });
    expect(raw(c.V50!)).toMatchObject({ sqlType: 448, subType: 4, rawScale: 0, length: 200 });
    expect(raw(c.CO!)).toMatchObject({ sqlType: 452, subType: 1, rawScale: 0, length: 16 });
    expect(raw(c.B0!)).toMatchObject({ sqlType: 520, subType: 0, rawScale: 0, length: 8 });
    expect(raw(c.B1!)).toMatchObject({ sqlType: 520, subType: 1, rawScale: 4, length: 8 });
    if (fb4) expect(raw(c.N38_5!)).toMatchObject({ sqlType: 32752, subType: 1, rawScale: -5, length: 16 });
    // Nullable and NOT NULL: same code, only `nullable` differs.
    expect(raw(c.NN_I!)).toEqual({ ...raw(c.I!), name: 'NN_I', nullable: false });
    expect(raw(c.NN_N!)).toEqual({ ...raw(c.N18_2!), name: 'NN_N', nullable: false });
    for (const col of Object.values(c)) expect(col.sqlType & 1).toBe(0);
  });

  it('the same columns described by the wire driver give identical raw fields and declarations', async () => {
    const wire = await wireConnect({ ...AUTH, host: s.host, port: s.port, database: dbPath });
    try {
      for (const sql of ['select * from t_fam where 1=0', 'select * from t_meta where 1=0', 'select id, id as id, price * 2, 1 + 1 from t_meta where 1=0']) {
        const n = (await db.run(sql)).columns;
        const w = (await wire.run(sql)).columns;
        expect(n.map(raw)).toEqual(w.map(raw));
        expect(n.map((c) => c.typeDeclaration)).toEqual(w.map((c) => c.typeDeclaration));
        expect(n.map((c) => c.scale)).toEqual(w.map((c) => c.scale));
      }
      // CHARSET NONE: the text blob's rawScale is the column's own charset id, on both.
      const nn = await connect({ ...AUTH, host: s.host, port: s.port, database: dbPath, charset: 'NONE' });
      const wn = await wireConnect({ ...AUTH, host: s.host, port: s.port, database: dbPath, charset: 'NONE' });
      try {
        const sql = 'select bw, b1 from t_fam where 1=0';
        const a = (await nn.run(sql)).columns;
        expect(a.map(raw)).toEqual((await wn.run(sql)).columns.map(raw));
        expect(a.map((c) => c.rawScale)).toEqual([53, 4]);
      } finally {
        await nn.disconnect();
        await wn.disconnect();
      }
    } finally {
      await wire.disconnect();
    }
  });

});
