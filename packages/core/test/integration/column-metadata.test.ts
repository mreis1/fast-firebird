import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Attachment, type ColumnInfo } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, freshDb } from './env.js';

/**
 * QueryResult.columns: describe-derived metadata (zero extra round trips)
 * and the optional `columnMetadata: 'catalog'` enrichment, which must run in
 * the caller's transaction — no extra transaction, no commit.
 */
describe.each(FB_SERVERS)('column metadata on Firebird $version', ({ port, version }) => {
  let db: Attachment;
  let dbPath: string;
  const t = `T_COLMETA_${version}`;
  const v = `V_COLMETA_${version}`;
  const fb4 = version >= 4;

  beforeAll(async () => {
    db = await freshDb(port);
    dbPath = ((await db.queryOne<{ P: string }>('select mon$database_name as p from mon$database'))!.P).trim();
    await ddl(db, 'create domain D_MONEY as numeric(12,3)');
    await ddl(
      db,
      `recreate table ${t} (
        id integer not null primary key,
        name varchar(50) character set utf8,
        legacy varchar(20) character set win1252,
        raw char(10) character set none,
        bin char(16) character set octets,
        price numeric(10,2),
        amount decimal(18,4),
        small numeric(4,1),
        cash D_MONEY,
        qty bigint,
        memo blob sub_type text character set win1252,
        payload blob,
        flag boolean,
        ratio double precision
        ${fb4 ? ', big int128, df decfloat(34), d16 decfloat(16), ts timestamp with time zone, tt time with time zone, wide numeric(30,5)' : ''}
      )`,
    );
    await ddl(db, `recreate view ${v} as select id, price, legacy from ${t}`);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.dropDatabase();
  });

  const byName = (cols: ColumnInfo[]) => Object.fromEntries(cols.map((c) => [c.name, c]));

  it('describe-only metadata: lengths, charsets, sqlType, scale', async () => {
    const res = await db.run(`select * from ${t} a where 1=0`);
    const c = byName(res.columns);
    expect(c.ID).toMatchObject({ type: 'INTEGER', sqlType: 'INTEGER', length: 4, scale: 0, nullable: false, relation: t, field: 'ID', relationAlias: 'A' });
    expect(c.ID!.owner).toBe('SYSDBA');
    expect(c.ID!.precision).toBeUndefined();
    expect(c.ID!.charset).toBeUndefined();
    // UTF8 connection: 4 bytes/char on the wire.
    expect(c.NAME).toMatchObject({ type: 'VARCHAR', sqlType: 'VARCHAR(50)', charset: 'UTF8', length: 200, charLength: 50 });
    // WIN1252 column is transliterated to the connection charset.
    expect(c.LEGACY).toMatchObject({ sqlType: 'VARCHAR(20)', charset: 'UTF8', length: 80, charLength: 20 });
    expect(c.LEGACY!.declaredCharset).toBeUndefined(); // catalog only
    // NONE / OCTETS are never transliterated.
    expect(c.RAW).toMatchObject({ type: 'CHAR', sqlType: 'CHAR(10)', charset: 'NONE', length: 10, charLength: 10 });
    expect(c.BIN).toMatchObject({ sqlType: 'CHAR(16)', charset: 'OCTETS', length: 16, charLength: 16 });
    // Precision is not on the wire.
    expect(c.PRICE).toMatchObject({ type: 'NUMERIC', sqlType: 'NUMERIC(?,2)', scale: 2, length: 8 });
    expect(c.PRICE!.precision).toBeUndefined();
    expect(c.AMOUNT).toMatchObject({ type: 'DECIMAL', sqlType: 'DECIMAL(?,4)', scale: 4, length: 8 });
    expect(c.SMALL).toMatchObject({ type: 'NUMERIC', sqlType: 'NUMERIC(?,1)', scale: 1, length: 2 });
    expect(c.CASH).toMatchObject({ sqlType: 'NUMERIC(?,3)', scale: 3 });
    expect(c.QTY).toMatchObject({ type: 'BIGINT', sqlType: 'BIGINT', scale: 0, length: 8 });
    expect(c.MEMO).toMatchObject({ type: 'BLOB SUB_TYPE TEXT', sqlType: 'BLOB SUB_TYPE TEXT', subType: 1, length: 8 });
    expect(c.MEMO!.charset).toBe('UTF8'); // text blobs are transliterated too
    expect(c.PAYLOAD).toMatchObject({ type: 'BLOB', sqlType: 'BLOB SUB_TYPE BINARY', subType: 0 });
    expect(c.PAYLOAD!.charset).toBeUndefined();
    expect(c.FLAG).toMatchObject({ type: 'BOOLEAN', sqlType: 'BOOLEAN', length: 1 });
    expect(c.FLAG!.scale).toBeUndefined();
    expect(c.RATIO).toMatchObject({ sqlType: 'DOUBLE PRECISION', length: 8 });
    if (fb4) {
      expect(c.BIG).toMatchObject({ type: 'INT128', sqlType: 'INT128', length: 16, scale: 0 });
      expect(c.DF).toMatchObject({ type: 'DECFLOAT(34)', sqlType: 'DECFLOAT(34)', precision: 34, length: 16 });
      expect(c.D16).toMatchObject({ sqlType: 'DECFLOAT(16)', precision: 16, length: 8 });
      expect(c.TS).toMatchObject({ type: 'TIMESTAMP WITH TIME ZONE', sqlType: 'TIMESTAMP WITH TIME ZONE' });
      expect(c.TT).toMatchObject({ sqlType: 'TIME WITH TIME ZONE' });
      expect(c.WIDE).toMatchObject({ type: 'NUMERIC', sqlType: 'NUMERIC(?,5)', scale: 5, length: 16 });
    }
  });

  it('aliases, expressions and literal casts', async () => {
    const res = await db.run(
      `select name as label, price * 2 as dbl, cast(1.5 as numeric(9,2)) as lit, cast('x' as varchar(7)) as s, 1 + 1 as n from ${t} where 1=0`,
    );
    const c = byName(res.columns);
    expect(c.LABEL).toMatchObject({ field: 'NAME', alias: 'LABEL', relation: t, sqlType: 'VARCHAR(50)' });
    expect(c.DBL!.relation).toBeFalsy();
    expect(c.DBL).toMatchObject({ type: 'NUMERIC', scale: 2 });
    expect(c.LIT).toMatchObject({ sqlType: 'NUMERIC(?,2)', scale: 2 });
    expect(c.S).toMatchObject({ type: 'VARCHAR', sqlType: 'VARCHAR(7)', charLength: 7 });
    expect(c.N!.scale).toBe(0);
  });

  it("columnMetadata 'catalog': precision, domain, declared charset (tables, views, expressions)", async () => {
    const res = await db.run(
      `select id, name, legacy, raw, price, amount, small, cash, qty, memo, price * 2 as dbl, cast(1.5 as numeric(9,2)) as lit${fb4 ? ', wide, df' : ''} from ${t} where 1=0`,
      [],
      { columnMetadata: 'catalog' },
    );
    const c = byName(res.columns);
    expect(c.PRICE).toMatchObject({ precision: 10, scale: 2, sqlType: 'NUMERIC(10,2)' });
    expect(c.AMOUNT).toMatchObject({ precision: 18, scale: 4, sqlType: 'DECIMAL(18,4)' });
    expect(c.SMALL).toMatchObject({ precision: 4, sqlType: 'NUMERIC(4,1)' });
    expect(c.CASH).toMatchObject({ precision: 12, sqlType: 'NUMERIC(12,3)', domain: 'D_MONEY' });
    expect(c.PRICE!.domain).toBeUndefined(); // implicit RDB$ domain
    expect(c.QTY!.precision).toBeUndefined(); // plain integer
    expect(c.ID!.precision).toBeUndefined();
    expect(c.NAME).toMatchObject({ charset: 'UTF8', declaredCharset: 'UTF8' });
    expect(c.LEGACY).toMatchObject({ charset: 'UTF8', declaredCharset: 'WIN1252', charLength: 20 });
    expect(c.RAW).toMatchObject({ charset: 'NONE', declaredCharset: 'NONE' });
    expect(c.MEMO).toMatchObject({ declaredCharset: 'WIN1252' });
    // Expressions have no catalog row.
    expect(c.DBL!.precision).toBeUndefined();
    expect(c.LIT!.precision).toBeUndefined();
    expect(c.LIT!.sqlType).toBe('NUMERIC(?,2)');
    if (fb4) {
      expect(c.WIDE).toMatchObject({ precision: 30, sqlType: 'NUMERIC(30,5)' });
      expect(c.DF).toMatchObject({ precision: 34 });
    }

    // Views: their columns have their own RDB$RELATION_FIELDS rows.
    const vr = await db.run(`select * from ${v} where 1=0`, [], { columnMetadata: 'catalog' });
    const vc = byName(vr.columns);
    expect(vc.PRICE).toMatchObject({ relation: v, precision: 10, sqlType: 'NUMERIC(10,2)' });
    expect(vc.LEGACY).toMatchObject({ relation: v, declaredCharset: 'WIN1252' });
  });

  it("'catalog' runs in the caller's transaction: no extra transaction, no commit", async () => {
    const tx = await db.startTransaction();
    const txId = Number((await tx.queryOne<{ T: number }>('select current_transaction as t from rdb$database'))!.T);
    await tx.execute(`insert into ${t} (id, price) values (?, ?)`, [7001, 12.5]);
    const res = await tx.run(`select id, price from ${t} where id = 7001`, [], { columnMetadata: 'catalog' });
    expect(res.rows).toEqual([{ ID: 7001, PRICE: 12.5 }]);
    expect(byName(res.columns).PRICE!.precision).toBe(10);
    const same = Number((await tx.queryOne<{ T: number }>('select current_transaction as t from rdb$database'))!.T);
    expect(same).toBe(txId);
    await tx.rollback(); // nothing was committed behind our back
    const gone = await db.query(`select id from ${t} where id = 7001`);
    expect(gone).toEqual([]);

    // Transaction ids are per database (this suite owns it): if the catalog
    // lookup had started its own transaction, the next id would skip ahead.
    const tx2 = await db.startTransaction();
    const next = Number((await tx2.queryOne<{ T: number }>('select current_transaction as t from rdb$database'))!.T);
    await tx2.commit();
    // db.query above ran in its own implicit transaction: txId+1; tx2 = txId+2.
    expect(next).toBe(txId + 2);
  });

  it("'catalog' costs one extra round trip once warm; 'describe' none", async () => {
    const sql = `select id, price from ${t} where 1=0`;
    const tx = await db.startTransaction();
    try {
      await tx.run(sql, [], { columnMetadata: 'catalog' }); // warm both statements
      let before = db.roundTrips;
      await tx.run(sql);
      const plain = db.roundTrips - before;
      before = db.roundTrips;
      await tx.run(sql, [], { columnMetadata: 'catalog' });
      const withCatalog = db.roundTrips - before;
      expect(withCatalog - plain).toBe(1);
    } finally {
      await tx.commit();
    }
  });

  it('CHARSET NONE connection: WIN1252 column reports its own charset', async () => {
    const none = await connect({ ...FB_BASE, port, database: dbPath, charset: 'NONE' });
    try {
      const res = await none.run(`select name, legacy, raw, memo from ${t} where 1=0`, [], { columnMetadata: 'catalog' });
      const c = byName(res.columns);
      expect(c.LEGACY).toMatchObject({ charset: 'WIN1252', length: 20, charLength: 20, declaredCharset: 'WIN1252' });
      expect(c.NAME).toMatchObject({ charset: 'UTF8', length: 200, charLength: 50 });
      expect(c.RAW).toMatchObject({ charset: 'NONE', charLength: 10 });
      expect(c.MEMO).toMatchObject({ charset: 'WIN1252', declaredCharset: 'WIN1252' });
    } finally {
      await none.disconnect();
    }
  });

  it('prepared statements expose the same metadata', async () => {
    const ps = await db.prepare(`select price from ${t} where id = ?`);
    try {
      const res = await ps.run([1], undefined, { columnMetadata: 'catalog' });
      expect(res.columns[0]).toMatchObject({ name: 'PRICE', sqlType: 'NUMERIC(10,2)', precision: 10 });
    } finally {
      await ps.close();
    }
  });
});
