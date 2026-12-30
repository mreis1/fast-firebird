import { describe, expect, it } from 'vitest';
import { applyCatalog, catalogRelations, catalogSql, describeColumn, renderSqlType, wireCharsetId, type ColumnInfo } from '../../src/api/column-info.js';
import type { SqlVarDesc } from '../../src/protocol/info.js';

/** Wire-style describe → ColumnInfo (charset from subType / blob scale, as session.ts does). */
const col = (d: Partial<SqlVarDesc> & { type: number }): ColumnInfo => {
  const full: SqlVarDesc = { nullable: true, subType: 0, scale: 0, length: 0, ...d };
  return { name: 'X', ...describeColumn({ ...full, charsetId: wireCharsetId(full) }) };
};

const UTF8 = 4;
const WIN1252 = 53;

describe('describeColumn (wire describe → ColumnInfo)', () => {
  it('CHAR/VARCHAR: charset from subType & 0xff, charLength from bytes-per-char', () => {
    expect(col({ type: 448, subType: UTF8, length: 200 })).toMatchObject({
      type: 'VARCHAR', typeDeclaration: 'VARCHAR(50)', charset: 'UTF8', charLength: 50, length: 200, subType: UTF8,
    });
    // Collation lives in the high byte of subType: ignored for the charset.
    expect(col({ type: 452, subType: (3 << 8) | WIN1252, length: 10 })).toMatchObject({
      type: 'CHAR', typeDeclaration: 'CHAR(10)', charset: 'WIN1252', charLength: 10,
    });
    expect(col({ type: 452, subType: 0, length: 7 })).toMatchObject({ charset: 'NONE', charLength: 7, typeDeclaration: 'CHAR(7)' });
    expect(col({ type: 452, subType: 1, length: 16 })).toMatchObject({ charset: 'OCTETS', charLength: 16 });
    expect(col({ type: 448, subType: 3, length: 93 })).toMatchObject({ charset: 'UNICODE_FSS', charLength: 31 });
    const v = col({ type: 448, subType: UTF8, length: 8 });
    expect(v.scale).toBeUndefined();
    expect(v.precision).toBeUndefined();
  });

  it('unknown charset id falls back to a CHARSET_n name', () => {
    expect(col({ type: 448, subType: 250, length: 4 })).toMatchObject({ charset: 'CHARSET_250', charLength: 4 });
  });

  it('integers: SQL-style scale 0, no charset, no precision', () => {
    for (const [type, name, length] of [[500, 'SMALLINT', 2], [496, 'INTEGER', 4], [580, 'BIGINT', 8], [32752, 'INT128', 16]] as const) {
      const c = col({ type, length });
      expect(c).toMatchObject({ type: name, typeDeclaration: name, scale: 0, length });
      expect(Object.is(c.scale, 0)).toBe(true); // never -0
      expect(c.charset).toBeUndefined();
      expect(c.charLength).toBeUndefined();
      expect(c.precision).toBeUndefined();
    }
  });

  it('NUMERIC/DECIMAL: positive scale, precision unknown → ?', () => {
    expect(col({ type: 580, subType: 1, scale: -2, length: 8 })).toMatchObject({ type: 'NUMERIC', typeDeclaration: 'NUMERIC(?,2)', scale: 2 });
    expect(col({ type: 496, subType: 2, scale: -4, length: 4 })).toMatchObject({ type: 'DECIMAL', typeDeclaration: 'DECIMAL(?,4)', scale: 4 });
    expect(col({ type: 500, subType: 1, scale: -1, length: 2 })).toMatchObject({ typeDeclaration: 'NUMERIC(?,1)', scale: 1 });
    expect(col({ type: 32752, subType: 1, scale: -5, length: 16 })).toMatchObject({ type: 'NUMERIC', typeDeclaration: 'NUMERIC(?,5)' });
    // Expression result: scale without a declared subtype is still NUMERIC.
    expect(col({ type: 580, subType: 0, scale: -2 })).toMatchObject({ type: 'NUMERIC', typeDeclaration: 'NUMERIC(?,2)' });
    // NUMERIC(9,0): legacy `type` stays INTEGER (unchanged), typeDeclaration tells the truth.
    expect(col({ type: 496, subType: 1, scale: 0 })).toMatchObject({ type: 'INTEGER', typeDeclaration: 'NUMERIC(?,0)', scale: 0 });
  });

  it('DECFLOAT: precision from the type', () => {
    expect(col({ type: 32760, length: 8 })).toMatchObject({ type: 'DECFLOAT(16)', typeDeclaration: 'DECFLOAT(16)', precision: 16 });
    expect(col({ type: 32762, length: 16 })).toMatchObject({ type: 'DECFLOAT(34)', typeDeclaration: 'DECFLOAT(34)', precision: 34 });
    expect(col({ type: 32762 }).scale).toBeUndefined();
  });

  it('blobs: text charset from scale & 0xff; binary has none', () => {
    expect(col({ type: 520, subType: 1, scale: WIN1252, length: 8 })).toMatchObject({
      type: 'BLOB SUB_TYPE TEXT', typeDeclaration: 'BLOB SUB_TYPE TEXT', charset: 'WIN1252', subType: 1,
    });
    const bin = col({ type: 520, subType: 0, length: 8 });
    expect(bin).toMatchObject({ type: 'BLOB', typeDeclaration: 'BLOB SUB_TYPE BINARY' });
    expect(bin.charset).toBeUndefined();
    expect(bin.charLength).toBeUndefined();
    expect(bin.scale).toBeUndefined();
    expect(col({ type: 520, subType: 6 })).toMatchObject({ type: 'BLOB', typeDeclaration: 'BLOB SUB_TYPE 6' });
  });

  it('temporal, zoned, boolean, floats, null', () => {
    const cases: [number, string][] = [
      [570, 'DATE'], [560, 'TIME'], [510, 'TIMESTAMP'],
      [32754, 'TIMESTAMP WITH TIME ZONE'], [32748, 'TIMESTAMP WITH TIME ZONE'],
      [32756, 'TIME WITH TIME ZONE'], [32750, 'TIME WITH TIME ZONE'],
      [32764, 'BOOLEAN'], [482, 'FLOAT'], [480, 'DOUBLE PRECISION'], [32766, 'NULL'],
    ];
    for (const [type, name] of cases) {
      const c = col({ type });
      expect(c).toMatchObject({ type: name, typeDeclaration: name });
      expect(c.charset).toBeUndefined();
      expect(c.scale).toBeUndefined();
    }
    expect(col({ type: 12344 })).toMatchObject({ type: 'SQL_TYPE_12344', typeDeclaration: 'SQL_TYPE_12344', sqlType: 12344 });
  });

  it('carries field, relation, owner, alias, relationAlias, nullable', () => {
    const c = col({ type: 496, nullable: false, field: 'ID', relation: 'T', owner: 'SYSDBA', alias: 'K', relationAlias: 'A' });
    expect(c).toMatchObject({ field: 'ID', relation: 'T', owner: 'SYSDBA', alias: 'K', relationAlias: 'A', nullable: false });
  });

  it('renderSqlType with a known precision', () => {
    expect(renderSqlType({ type: 580, subType: 1, scale: -2 }, undefined, 18)).toBe('NUMERIC(18,2)');
    expect(renderSqlType({ type: 448, subType: 4, scale: 0 }, undefined, undefined)).toBe('VARCHAR(?)');
  });
});

describe('raw wire describe: sqlType / subType / rawScale / length', () => {
  // One scripted describe per family, as a FB3+ server sends it on a UTF8
  // connection: [label, sqltype (nullable bit clear), subType, sqlscale, sqllen, typeDeclaration].
  const families: [string, number, number, number, number, string][] = [
    ['SMALLINT', 500, 0, 0, 2, 'SMALLINT'],
    ['INTEGER', 496, 0, 0, 4, 'INTEGER'],
    ['BIGINT', 580, 0, 0, 8, 'BIGINT'],
    ['NUMERIC(4,1) on SHORT', 500, 1, -1, 2, 'NUMERIC(?,1)'],
    ['NUMERIC(4,0) on SHORT', 500, 1, 0, 2, 'NUMERIC(?,0)'],
    ['DECIMAL(4,2) on SHORT', 500, 2, -2, 2, 'DECIMAL(?,2)'],
    ['DECIMAL(4,0) on SHORT', 500, 2, 0, 2, 'DECIMAL(?,0)'],
    ['NUMERIC(9,2) on LONG', 496, 1, -2, 4, 'NUMERIC(?,2)'],
    ['NUMERIC(9,0) on LONG', 496, 1, 0, 4, 'NUMERIC(?,0)'],
    ['DECIMAL(9,3) on LONG', 496, 2, -3, 4, 'DECIMAL(?,3)'],
    ['DECIMAL(9,0) on LONG', 496, 2, 0, 4, 'DECIMAL(?,0)'],
    ['NUMERIC(18,2) on INT64', 580, 1, -2, 8, 'NUMERIC(?,2)'],
    ['NUMERIC(18,0) on INT64', 580, 1, 0, 8, 'NUMERIC(?,0)'],
    ['DECIMAL(18,4) on INT64', 580, 2, -4, 8, 'DECIMAL(?,4)'],
    ['DECIMAL(18,0) on INT64', 580, 2, 0, 8, 'DECIMAL(?,0)'],
    ['NUMERIC(38,5) on INT128', 32752, 1, -5, 16, 'NUMERIC(?,5)'],
    ['NUMERIC(38,0) on INT128', 32752, 1, 0, 16, 'NUMERIC(?,0)'],
    ['DECIMAL(38,6) on INT128', 32752, 2, -6, 16, 'DECIMAL(?,6)'],
    ['DECIMAL(38,0) on INT128', 32752, 2, 0, 16, 'DECIMAL(?,0)'],
    ['FLOAT', 482, 0, 0, 4, 'FLOAT'],
    ['DOUBLE PRECISION', 480, 0, 0, 8, 'DOUBLE PRECISION'],
    ['DATE', 570, 0, 0, 4, 'DATE'],
    ['TIME', 560, 0, 0, 4, 'TIME'],
    ['TIMESTAMP', 510, 0, 0, 8, 'TIMESTAMP'],
    ['BOOLEAN', 32764, 0, 0, 1, 'BOOLEAN'],
    ['CHAR(10) UTF8', 452, UTF8, 0, 40, 'CHAR(10)'],
    ['VARCHAR(50) UTF8', 448, UTF8, 0, 200, 'VARCHAR(50)'],
    ['CHAR(16) OCTETS', 452, 1, 0, 16, 'CHAR(16)'],
    ['VARCHAR(8) OCTETS', 448, 1, 0, 8, 'VARCHAR(8)'],
    ['BLOB SUB_TYPE 0', 520, 0, 0, 8, 'BLOB SUB_TYPE BINARY'],
    // Text blob: the server puts the charset id in sqlscale.
    ['BLOB SUB_TYPE 1 UTF8', 520, 1, UTF8, 8, 'BLOB SUB_TYPE TEXT'],
    ['BLOB SUB_TYPE 1 WIN1252', 520, 1, WIN1252, 8, 'BLOB SUB_TYPE TEXT'],
  ];

  it.each(families)('%s: raw fields equal the describe exactly', (_label, type, subType, scale, length, decl) => {
    const c = col({ type, subType, scale, length });
    expect(c.sqlType).toBe(type);
    expect(c.subType).toBe(subType);
    expect(c.rawScale).toBe(scale);
    expect(c.length).toBe(length);
    expect(c.typeDeclaration).toBe(decl);
    expect(typeof c.sqlType).toBe('number');
    expect(Object.is(c.rawScale, scale)).toBe(true);
  });

  it('positive SQL-style scale stays as before; rawScale is the uncorrected one', () => {
    expect(col({ type: 496, subType: 1, scale: -2, length: 4 })).toMatchObject({ scale: 2, rawScale: -2 });
    expect(col({ type: 580, subType: 2, scale: 0, length: 8 })).toMatchObject({ scale: 0, rawScale: 0 });
    // Non-exact types: no `scale`, but rawScale is always present.
    const blob = col({ type: 520, subType: 1, scale: WIN1252, length: 8 });
    expect(blob.scale).toBeUndefined();
    expect(blob.rawScale).toBe(WIN1252);
    expect(col({ type: 480, length: 8 }).rawScale).toBe(0);
  });

  it('nullable vs NOT NULL: same sqlType, only `nullable` differs', () => {
    for (const [, type, subType, scale, length] of families) {
      const a = col({ type, subType, scale, length, nullable: true });
      const b = col({ type, subType, scale, length, nullable: false });
      expect(a.sqlType).toBe(type);
      expect(a.sqlType & 1).toBe(0);
      expect({ ...a, nullable: false }).toEqual(b);
      expect(a.nullable).toBe(true);
      expect(b.nullable).toBe(false);
    }
  });

  it('a describe that still carries the nullable bit reports the code without it', () => {
    expect(describeColumn({ type: 581, nullable: true, subType: 0, scale: 0, length: 8 })).toMatchObject({ sqlType: 580, type: 'BIGINT', typeDeclaration: 'BIGINT' });
  });
});

describe('catalog enrichment', () => {
  const table = (): ColumnInfo[] => [
    col({ type: 580, subType: 1, scale: -2, field: 'PRICE', relation: 'T' }),
    col({ type: 496, field: 'ID', relation: 'T' }),
    col({ type: 448, subType: UTF8, length: 80, field: 'LEGACY', relation: 'T' }),
    col({ type: 580, subType: 1, scale: -3, field: 'CASH', relation: 'T' }),
    col({ type: 580, scale: -2 }), // expression
    col({ type: 580, subType: 1, scale: -2, field: 'PRICE', relation: 'V' }),
  ];

  it('collects distinct relations of columns that have a field', () => {
    expect(catalogRelations(table())).toEqual(['T', 'V']);
    expect(catalogSql(2)).toMatch(/in \(\?, \?\)$/);
    expect(catalogSql(1)).toMatch(/rdb\$relation_fields rf join rdb\$fields f/);
  });

  it('applies precision, domain and declared charset; skips expressions', () => {
    const cols = table();
    applyCatalog(cols, [
      ['T', 'PRICE', 'RDB$12', 10, -2, null, 16],
      ['T', 'ID', 'RDB$13', 0, 0, null, 8],
      ['T', 'LEGACY', 'RDB$14', null, 0, WIN1252, 37],
      ['T', 'CASH', 'D_MONEY', 12, -3, null, 16],
      ['V', 'PRICE', 'RDB$12', 10, -2, null, 16],
    ]);
    expect(cols[0]).toMatchObject({ precision: 10, typeDeclaration: 'NUMERIC(10,2)', sqlType: 580, rawScale: -2, scale: 2 });
    expect(cols[0]!.domain).toBeUndefined();
    expect(cols[1]!.precision).toBeUndefined();
    expect(cols[1]!.typeDeclaration).toBe('INTEGER');
    expect(cols[2]).toMatchObject({ declaredCharset: 'WIN1252', charset: 'UTF8' });
    expect(cols[3]).toMatchObject({ precision: 12, typeDeclaration: 'NUMERIC(12,3)', domain: 'D_MONEY' });
    expect(cols[4]!.precision).toBeUndefined();
    expect(cols[5]).toMatchObject({ precision: 10, typeDeclaration: 'NUMERIC(10,2)' });
  });

  it('leaves an ambiguous relation.field (FB6: same name in two schemas) untouched', () => {
    const cols = table();
    applyCatalog(cols, [
      ['T', 'PRICE', 'RDB$12', 10, -2, null, 16],
      ['T', 'PRICE', 'RDB$99', 15, -2, null, 16],
    ]);
    expect(cols[0]!.precision).toBeUndefined();
    expect(cols[0]!.typeDeclaration).toBe('NUMERIC(?,2)');
  });

  it('ignores a catalog row whose scale does not match the describe', () => {
    const cols = table();
    applyCatalog(cols, [['T', 'PRICE', 'RDB$12', 10, -4, null, 16]]);
    expect(cols[0]!.precision).toBeUndefined();
  });
});
