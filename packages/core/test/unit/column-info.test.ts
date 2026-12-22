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
      type: 'VARCHAR', sqlType: 'VARCHAR(50)', charset: 'UTF8', charLength: 50, length: 200, subType: UTF8,
    });
    // Collation lives in the high byte of subType: ignored for the charset.
    expect(col({ type: 452, subType: (3 << 8) | WIN1252, length: 10 })).toMatchObject({
      type: 'CHAR', sqlType: 'CHAR(10)', charset: 'WIN1252', charLength: 10,
    });
    expect(col({ type: 452, subType: 0, length: 7 })).toMatchObject({ charset: 'NONE', charLength: 7, sqlType: 'CHAR(7)' });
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
      expect(c).toMatchObject({ type: name, sqlType: name, scale: 0, length });
      expect(Object.is(c.scale, 0)).toBe(true); // never -0
      expect(c.charset).toBeUndefined();
      expect(c.charLength).toBeUndefined();
      expect(c.precision).toBeUndefined();
    }
  });

  it('NUMERIC/DECIMAL: positive scale, precision unknown → ?', () => {
    expect(col({ type: 580, subType: 1, scale: -2, length: 8 })).toMatchObject({ type: 'NUMERIC', sqlType: 'NUMERIC(?,2)', scale: 2 });
    expect(col({ type: 496, subType: 2, scale: -4, length: 4 })).toMatchObject({ type: 'DECIMAL', sqlType: 'DECIMAL(?,4)', scale: 4 });
    expect(col({ type: 500, subType: 1, scale: -1, length: 2 })).toMatchObject({ sqlType: 'NUMERIC(?,1)', scale: 1 });
    expect(col({ type: 32752, subType: 1, scale: -5, length: 16 })).toMatchObject({ type: 'NUMERIC', sqlType: 'NUMERIC(?,5)' });
    // Expression result: scale without a declared subtype is still NUMERIC.
    expect(col({ type: 580, subType: 0, scale: -2 })).toMatchObject({ type: 'NUMERIC', sqlType: 'NUMERIC(?,2)' });
    // NUMERIC(9,0): legacy `type` stays INTEGER (unchanged), sqlType tells the truth.
    expect(col({ type: 496, subType: 1, scale: 0 })).toMatchObject({ type: 'INTEGER', sqlType: 'NUMERIC(?,0)', scale: 0 });
  });

  it('DECFLOAT: precision from the type', () => {
    expect(col({ type: 32760, length: 8 })).toMatchObject({ type: 'DECFLOAT(16)', sqlType: 'DECFLOAT(16)', precision: 16 });
    expect(col({ type: 32762, length: 16 })).toMatchObject({ type: 'DECFLOAT(34)', sqlType: 'DECFLOAT(34)', precision: 34 });
    expect(col({ type: 32762 }).scale).toBeUndefined();
  });

  it('blobs: text charset from scale & 0xff; binary has none', () => {
    expect(col({ type: 520, subType: 1, scale: WIN1252, length: 8 })).toMatchObject({
      type: 'BLOB SUB_TYPE TEXT', sqlType: 'BLOB SUB_TYPE TEXT', charset: 'WIN1252', subType: 1,
    });
    const bin = col({ type: 520, subType: 0, length: 8 });
    expect(bin).toMatchObject({ type: 'BLOB', sqlType: 'BLOB SUB_TYPE BINARY' });
    expect(bin.charset).toBeUndefined();
    expect(bin.charLength).toBeUndefined();
    expect(bin.scale).toBeUndefined();
    expect(col({ type: 520, subType: 6 })).toMatchObject({ type: 'BLOB', sqlType: 'BLOB SUB_TYPE 6' });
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
      expect(c).toMatchObject({ type: name, sqlType: name });
      expect(c.charset).toBeUndefined();
      expect(c.scale).toBeUndefined();
    }
    expect(col({ type: 12345 })).toMatchObject({ type: 'SQL_TYPE_12345', sqlType: 'SQL_TYPE_12345' });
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
    expect(cols[0]).toMatchObject({ precision: 10, sqlType: 'NUMERIC(10,2)' });
    expect(cols[0]!.domain).toBeUndefined();
    expect(cols[1]!.precision).toBeUndefined();
    expect(cols[1]!.sqlType).toBe('INTEGER');
    expect(cols[2]).toMatchObject({ declaredCharset: 'WIN1252', charset: 'UTF8' });
    expect(cols[3]).toMatchObject({ precision: 12, sqlType: 'NUMERIC(12,3)', domain: 'D_MONEY' });
    expect(cols[4]!.precision).toBeUndefined();
    expect(cols[5]).toMatchObject({ precision: 10, sqlType: 'NUMERIC(10,2)' });
  });

  it('leaves an ambiguous relation.field (FB6: same name in two schemas) untouched', () => {
    const cols = table();
    applyCatalog(cols, [
      ['T', 'PRICE', 'RDB$12', 10, -2, null, 16],
      ['T', 'PRICE', 'RDB$99', 15, -2, null, 16],
    ]);
    expect(cols[0]!.precision).toBeUndefined();
    expect(cols[0]!.sqlType).toBe('NUMERIC(?,2)');
  });

  it('ignores a catalog row whose scale does not match the describe', () => {
    const cols = table();
    applyCatalog(cols, [['T', 'PRICE', 'RDB$12', 10, -4, null, 16]]);
    expect(cols[0]!.precision).toBeUndefined();
  });
});
