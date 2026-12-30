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
  const fam = `T_COLFAM_${version}`;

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
    await ddl(
      db,
      `recreate table ${fam} (
        s smallint, i integer, b bigint,
        n4_1 numeric(4,1), n4_0 numeric(4,0), d4_2 decimal(4,2), d4_0 decimal(4,0),
        n9_2 numeric(9,2), n9_0 numeric(9,0), d9_3 decimal(9,3), d9_0 decimal(9,0),
        n18_2 numeric(18,2), n18_0 numeric(18,0), d18_4 decimal(18,4), d18_0 decimal(18,0),
        ${fb4 ? 'n38_5 numeric(38,5), n38_0 numeric(38,0), d38_6 decimal(38,6), d38_0 decimal(38,0),' : ''}
        f float, dp double precision, dt date, tm time, tsx timestamp, bo boolean,
        c10 char(10) character set utf8, v50 varchar(50) character set utf8,
        co char(16) character set octets, vo varchar(8) character set octets,
        b0 blob sub_type 0, b1 blob sub_type 1 character set utf8,
        nn_i integer not null, nn_n numeric(18,2) not null, nn_v varchar(50) character set utf8 not null,
        nn_b1 blob sub_type 1 character set utf8 not null
      )`,
    );
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.dropDatabase();
  });

  const byName = (cols: ColumnInfo[]) => Object.fromEntries(cols.map((c) => [c.name, c]));

  it('describe-only metadata: lengths, charsets, typeDeclaration, scale', async () => {
    const res = await db.run(`select * from ${t} a where 1=0`);
    const c = byName(res.columns);
    expect(c.ID).toMatchObject({ type: 'INTEGER', typeDeclaration: 'INTEGER', length: 4, scale: 0, nullable: false, relation: t, field: 'ID', relationAlias: 'A' });
    expect(c.ID!.owner).toBe('SYSDBA');
    expect(c.ID!.precision).toBeUndefined();
    expect(c.ID!.charset).toBeUndefined();
    // UTF8 connection: 4 bytes/char on the wire.
    expect(c.NAME).toMatchObject({ type: 'VARCHAR', typeDeclaration: 'VARCHAR(50)', charset: 'UTF8', length: 200, charLength: 50 });
    // WIN1252 column is transliterated to the connection charset.
    expect(c.LEGACY).toMatchObject({ typeDeclaration: 'VARCHAR(20)', charset: 'UTF8', length: 80, charLength: 20 });
    expect(c.LEGACY!.declaredCharset).toBeUndefined(); // catalog only
    // NONE / OCTETS are never transliterated.
    expect(c.RAW).toMatchObject({ type: 'CHAR', typeDeclaration: 'CHAR(10)', charset: 'NONE', length: 10, charLength: 10 });
    expect(c.BIN).toMatchObject({ typeDeclaration: 'CHAR(16)', charset: 'OCTETS', length: 16, charLength: 16 });
    // Precision is not on the wire.
    expect(c.PRICE).toMatchObject({ type: 'NUMERIC', typeDeclaration: 'NUMERIC(?,2)', scale: 2, length: 8 });
    expect(c.PRICE!.precision).toBeUndefined();
    expect(c.PRICE).toMatchObject({ sqlType: 580, subType: 1, rawScale: -2 });
    expect(c.ID).toMatchObject({ sqlType: 496, rawScale: 0 });
    expect(c.AMOUNT).toMatchObject({ type: 'DECIMAL', typeDeclaration: 'DECIMAL(?,4)', scale: 4, length: 8 });
    expect(c.SMALL).toMatchObject({ type: 'NUMERIC', typeDeclaration: 'NUMERIC(?,1)', scale: 1, length: 2 });
    expect(c.CASH).toMatchObject({ typeDeclaration: 'NUMERIC(?,3)', scale: 3 });
    expect(c.QTY).toMatchObject({ type: 'BIGINT', typeDeclaration: 'BIGINT', scale: 0, length: 8 });
    expect(c.MEMO).toMatchObject({ type: 'BLOB SUB_TYPE TEXT', typeDeclaration: 'BLOB SUB_TYPE TEXT', subType: 1, length: 8 });
    expect(c.MEMO!.charset).toBe('UTF8'); // text blobs are transliterated too
    expect(c.PAYLOAD).toMatchObject({ type: 'BLOB', typeDeclaration: 'BLOB SUB_TYPE BINARY', subType: 0 });
    expect(c.PAYLOAD!.charset).toBeUndefined();
    expect(c.FLAG).toMatchObject({ type: 'BOOLEAN', typeDeclaration: 'BOOLEAN', length: 1 });
    expect(c.FLAG!.scale).toBeUndefined();
    expect(c.RATIO).toMatchObject({ typeDeclaration: 'DOUBLE PRECISION', length: 8 });
    if (fb4) {
      expect(c.BIG).toMatchObject({ type: 'INT128', typeDeclaration: 'INT128', length: 16, scale: 0 });
      expect(c.DF).toMatchObject({ type: 'DECFLOAT(34)', typeDeclaration: 'DECFLOAT(34)', precision: 34, length: 16 });
      expect(c.D16).toMatchObject({ typeDeclaration: 'DECFLOAT(16)', precision: 16, length: 8 });
      expect(c.TS).toMatchObject({ type: 'TIMESTAMP WITH TIME ZONE', typeDeclaration: 'TIMESTAMP WITH TIME ZONE' });
      expect(c.TT).toMatchObject({ typeDeclaration: 'TIME WITH TIME ZONE' });
      expect(c.WIDE).toMatchObject({ type: 'NUMERIC', typeDeclaration: 'NUMERIC(?,5)', scale: 5, length: 16, sqlType: 32752, rawScale: -5 });
    }
  });

  it('aliases, expressions and literal casts', async () => {
    const res = await db.run(
      `select name as label, price * 2 as dbl, cast(1.5 as numeric(9,2)) as lit, cast('x' as varchar(7)) as s, 1 + 1 as n from ${t} where 1=0`,
    );
    const c = byName(res.columns);
    expect(c.LABEL).toMatchObject({ field: 'NAME', alias: 'LABEL', relation: t, typeDeclaration: 'VARCHAR(50)' });
    expect(c.DBL!.relation).toBeFalsy();
    expect(c.DBL).toMatchObject({ type: 'NUMERIC', scale: 2 });
    expect(c.LIT).toMatchObject({ typeDeclaration: 'NUMERIC(?,2)', scale: 2 });
    expect(c.S).toMatchObject({ type: 'VARCHAR', typeDeclaration: 'VARCHAR(7)', charLength: 7 });
    expect(c.N!.scale).toBe(0);
  });

  it("columnMetadata 'catalog': precision, domain, declared charset (tables, views, expressions)", async () => {
    const res = await db.run(
      `select id, name, legacy, raw, price, amount, small, cash, qty, memo, price * 2 as dbl, cast(1.5 as numeric(9,2)) as lit${fb4 ? ', wide, df' : ''} from ${t} where 1=0`,
      [],
      { columnMetadata: 'catalog' },
    );
    const c = byName(res.columns);
    expect(c.PRICE).toMatchObject({ precision: 10, scale: 2, typeDeclaration: 'NUMERIC(10,2)', sqlType: 580, rawScale: -2 });
    expect(c.AMOUNT).toMatchObject({ precision: 18, scale: 4, typeDeclaration: 'DECIMAL(18,4)' });
    expect(c.SMALL).toMatchObject({ precision: 4, typeDeclaration: 'NUMERIC(4,1)' });
    expect(c.CASH).toMatchObject({ precision: 12, typeDeclaration: 'NUMERIC(12,3)', domain: 'D_MONEY' });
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
    expect(c.LIT!.typeDeclaration).toBe('NUMERIC(?,2)');
    if (fb4) {
      expect(c.WIDE).toMatchObject({ precision: 30, typeDeclaration: 'NUMERIC(30,5)' });
      expect(c.DF).toMatchObject({ precision: 34 });
    }

    // Views: their columns have their own RDB$RELATION_FIELDS rows.
    const vr = await db.run(`select * from ${v} where 1=0`, [], { columnMetadata: 'catalog' });
    const vc = byName(vr.columns);
    expect(vc.PRICE).toMatchObject({ relation: v, precision: 10, typeDeclaration: 'NUMERIC(10,2)' });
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
      expect(res.columns[0]).toMatchObject({ name: 'PRICE', typeDeclaration: 'NUMERIC(10,2)', precision: 10 });
    } finally {
      await ps.close();
    }
  });

  // Raw describe per family on a UTF8 connection: [sqlType, subType, rawScale, length].
  // Firebird stores NUMERIC(1..4) as SMALLINT but DECIMAL(1..4) as INTEGER.
  const UTF8 = 4;
  const OCTETS = 1;
  const families = (): Record<string, [number, number, number, number]> => ({
    S: [500, 0, 0, 2],
    I: [496, 0, 0, 4],
    B: [580, 0, 0, 8],
    N4_1: [500, 1, -1, 2],
    N4_0: [500, 1, 0, 2],
    D4_2: [496, 2, -2, 4],
    D4_0: [496, 2, 0, 4],
    N9_2: [496, 1, -2, 4],
    N9_0: [496, 1, 0, 4],
    D9_3: [496, 2, -3, 4],
    D9_0: [496, 2, 0, 4],
    N18_2: [580, 1, -2, 8],
    N18_0: [580, 1, 0, 8],
    D18_4: [580, 2, -4, 8],
    D18_0: [580, 2, 0, 8],
    ...(fb4
      ? { N38_5: [32752, 1, -5, 16], N38_0: [32752, 1, 0, 16], D38_6: [32752, 2, -6, 16], D38_0: [32752, 2, 0, 16] }
      : {}),
    F: [482, 0, 0, 4],
    DP: [480, 0, 0, 8],
    DT: [570, 0, 0, 4],
    TM: [560, 0, 0, 4],
    TSX: [510, 0, 0, 8],
    BO: [32764, 0, 0, 1],
    C10: [452, UTF8, 0, 40],
    V50: [448, UTF8, 0, 200],
    CO: [452, OCTETS, 0, 16],
    VO: [448, OCTETS, 0, 8],
    B0: [520, 0, 0, 8],
    B1: [520, 1, UTF8, 8], // text blob: sqlscale carries the charset id
    NN_I: [496, 0, 0, 4],
    NN_N: [580, 1, -2, 8],
    NN_V: [448, UTF8, 0, 200],
    NN_B1: [520, 1, UTF8, 8],
  });
  const raw = (c: ColumnInfo) => [c.sqlType, c.subType, c.rawScale, c.length];

  it('raw describe: sqlType / subType / rawScale / length per type family', async () => {
    const c = byName((await db.run(`select * from ${fam} where 1=0`)).columns);
    const expected = families();
    expect(Object.keys(c)).toEqual(Object.keys(expected));
    for (const [name, want] of Object.entries(expected)) {
      expect([name, ...raw(c[name]!)]).toEqual([name, ...want]);
    }
    // SQL-style scale is unchanged next to the raw one.
    expect(c.N9_2).toMatchObject({ scale: 2, rawScale: -2, typeDeclaration: 'NUMERIC(?,2)' });
    expect(c.D18_0).toMatchObject({ scale: 0, rawScale: 0, typeDeclaration: 'DECIMAL(?,0)' });
    expect(c.B1).toMatchObject({ rawScale: UTF8, typeDeclaration: 'BLOB SUB_TYPE TEXT' });
    expect(c.B1!.scale).toBeUndefined();
  });

  it('nullable vs NOT NULL: same sqlType, only `nullable` differs', async () => {
    const c = byName((await db.run(`select i, nn_i, n18_2, nn_n, v50, nn_v, b1, nn_b1 from ${fam} where 1=0`)).columns);
    for (const [a, b] of [['I', 'NN_I'], ['N18_2', 'NN_N'], ['V50', 'NN_V'], ['B1', 'NN_B1']] as const) {
      expect(c[a]!.nullable).toBe(true);
      expect(c[b]!.nullable).toBe(false);
      expect(c[a]!.sqlType & 1).toBe(0);
      expect(raw(c[a]!)).toEqual(raw(c[b]!));
      expect(c[a]!.typeDeclaration).toBe(c[b]!.typeDeclaration);
    }
  });

  it("text blob rawScale follows the wire charset (CHARSET NONE connection: the column's own)", async () => {
    const none = await connect({ ...FB_BASE, port, database: dbPath, charset: 'NONE' });
    try {
      const c = byName((await none.run(`select memo, b1 from ${t}, ${fam} where 1=0`)).columns);
      expect(c.MEMO).toMatchObject({ sqlType: 520, subType: 1, rawScale: 53, charset: 'WIN1252' });
      expect(c.B1).toMatchObject({ sqlType: 520, subType: 1, rawScale: UTF8, charset: 'UTF8' });
    } finally {
      await none.disconnect();
    }
  });

  it("duplicates and unnamed expressions are kept in server order; rowMode 'array' columns[i] describes rows[r][i]", async () => {
    await db.execute(`update or insert into ${t} (id, name, price) values (8101, 'n', 3.25) matching (id)`);
    const sql = `select id, id as id, price, price as price, 1 + 1, name, upper(name) from ${t} where id = 8101`;
    const res = await db.run(sql, [], { rowMode: 'array' });
    const rows = res.rows as unknown as unknown[][];
    expect(res.columns).toHaveLength(7);
    expect(rows[0]).toHaveLength(7);
    expect(res.columns.map((c) => c.sqlType)).toEqual([496, 496, 580, 580, 580, 448, 448]); // 1 + 1 is BIGINT in dialect 3
    expect(res.columns.map((c) => c.rawScale)).toEqual([0, 0, -2, -2, 0, 0, 0]);
    expect(res.columns[0]!.name).toBe('ID');
    expect(res.columns[1]!.name).toBe('ID');
    expect(res.columns[4]!.relation).toBeFalsy();
    expect(rows[0]!.map((v) => (typeof v === 'bigint' ? Number(v) : v))).toEqual([8101, 8101, 3.25, 3.25, 2, 'n', 'N']);
    // Each cell's JS type matches the column describing it.
    res.columns.forEach((c, i) => {
      const cell = rows[0]![i];
      if (c.sqlType === 448) expect(typeof cell).toBe('string');
      else expect(['number', 'bigint']).toContain(typeof cell);
    });
  });

  it('a zero-row result still has complete columns', async () => {
    const res = await db.run(`select * from ${fam} where 1=0`);
    expect(res.rows).toEqual([]);
    expect(res.columns.map((c) => c.name)).toEqual(Object.keys(families()));
    for (const c of res.columns) {
      expect(typeof c.sqlType).toBe('number');
      expect(typeof c.rawScale).toBe('number');
      expect(typeof c.typeDeclaration).toBe('string');
      expect(typeof c.length).toBe('number');
    }
  });

  it('a run served from the statement cache returns the same columns', async () => {
    const sql = `select id, name, price, memo, 1 + 1 from ${t} where 1=0`;
    const tx = await db.startTransaction();
    try {
      const first = await tx.run(sql);
      const before = db.roundTrips;
      const second = await tx.run(sql);
      expect(db.roundTrips - before).toBe(1); // warm: execute+fetch only, no prepare
      expect(second.columns).toEqual(first.columns);
      expect(second.columns).not.toBe(first.columns);
    } finally {
      await tx.commit();
    }
  });

  it('after a schema change and re-prepare the columns reflect the new describe', async () => {
    const chg = `T_COLCHG_${version}`;
    await ddl(db, `recreate table ${chg} (a integer, p numeric(9,2))`);
    const sql = `select * from ${chg}`;
    const c1 = byName((await db.run(sql)).columns);
    expect(raw(c1.P!)).toEqual([496, 1, -2, 4]);
    await ddl(db, `alter table ${chg} alter p type numeric(18,4)`);
    await ddl(db, `alter table ${chg} add v varchar(5) character set utf8`);
    const c2 = byName((await db.run(sql)).columns);
    expect(Object.keys(c2)).toEqual(['A', 'P', 'V']);
    expect(raw(c2.P!)).toEqual([580, 1, -4, 8]);
    expect(c2.P).toMatchObject({ scale: 4, typeDeclaration: 'NUMERIC(?,4)' });
    expect(raw(c2.V!)).toEqual([448, UTF8, 0, 20]);
  });

  it('only / exclude keep the same fields on kept columns', async () => {
    const sql = `select id, name, price, memo, qty from ${t} where 1=0`;
    const all = byName((await db.run(sql)).columns);
    const only = (await db.run(sql, [], { only: ['price', 'memo'] })).columns;
    expect(only.map((c) => c.name)).toEqual(['PRICE', 'MEMO']);
    for (const c of only) expect(c).toEqual(all[c.name]);
    const excl = (await db.run(sql, [], { exclude: ['name', 'qty'] })).columns;
    expect(excl.map((c) => c.name)).toEqual(['ID', 'PRICE', 'MEMO']);
    for (const c of excl) expect(c).toEqual(all[c.name]);
  });

});
