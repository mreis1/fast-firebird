import { CHARSETS_BY_ID } from '../charset/charsets.js';

/**
 * Result-column metadata (`QueryResult.columns`): pure derivation from a
 * statement describe, shared by the wire driver and `@fast-firebird/native`
 * (through `@fast-firebird/core/internal`), plus the optional catalog
 * enrichment (`QueryOptions.columnMetadata: 'catalog'`).
 *
 * Nothing here touches a connection: the describe-derived fields cost zero
 * round trips and are built once per statement; the catalog part only
 * builds the SQL and merges its rows — the caller runs it in its own
 * transaction.
 */

/** One output column of a statement run, in row/position order. */
export interface ColumnInfo {
  /**
   * The key this column has in result rows: alias if the query set one, else
   * the field name (case per `lowercaseKeys`). In `rowMode:'array'` this is
   * the positional header for the same index.
   */
  name: string;
  /** Underlying field name from the server describe (aliases don't hide it). */
  field?: string;
  /** Source table/view; undefined for computed expressions. */
  relation?: string;
  /**
   * Friendly SQL type name: VARCHAR, INTEGER, NUMERIC, BLOB SUB_TYPE TEXT, …
   * Kept exactly as in earlier releases (no length/precision); see
   * {@link ColumnInfo.typeDeclaration} for the full declaration text and
   * {@link ColumnInfo.sqlType} for the raw type code.
   */
  type: string;
  nullable: boolean;

  /**
   * Raw Firebird SQL type code exactly as the server described it (XSQLVAR
   * `sqltype`), WITHOUT the nullable bit — that is {@link nullable}. So a
   * nullable and a NOT NULL column of the same type report the same code.
   * Examples: 448 VARCHAR, 452 CHAR, 500 SMALLINT, 496 INTEGER, 580 BIGINT
   * (and NUMERIC/DECIMAL stored as INT64), 32752 INT128, 482 FLOAT, 480
   * DOUBLE PRECISION, 570 DATE, 560 TIME, 510 TIMESTAMP, 520 BLOB, 32764
   * BOOLEAN. Together with {@link subType}, {@link rawScale} and
   * {@link length} this is the complete wire describe of the column.
   */
  sqlType: number;
  /**
   * Full SQL type text: `VARCHAR(50)`, `CHAR(10)`, `NUMERIC(18,2)`,
   * `DECIMAL(?,2)`, `BLOB SUB_TYPE BINARY`, `DECFLOAT(34)`, `TIMESTAMP WITH
   * TIME ZONE`, … CHAR/VARCHAR show the length in characters. The precision
   * of NUMERIC/DECIMAL is not on the wire: it renders as `?` unless known
   * (`columnMetadata: 'catalog'` on a table/view column).
   */
  typeDeclaration: string;
  /**
   * Byte length of the value as the server sends it (Firebird `sqllen`):
   * for CHAR/VARCHAR this is characters × bytes-per-char of {@link charset}
   * (VARCHAR excludes the 2-byte length prefix); 8 for a BIGINT, etc.
   */
  length: number;
  /**
   * Raw Firebird sub-type: the BLOB sub-type (0 binary, 1 text, …), 1/2 for
   * NUMERIC/DECIMAL storage, the charset/collation word for CHAR/VARCHAR.
   */
  subType: number;
  /**
   * Digits after the decimal point, SQL style (always >= 0): 2 for
   * `NUMERIC(9,2)`, 0 for INTEGER/BIGINT. Only set for the exact numeric
   * types (SMALLINT, INTEGER, BIGINT, INT128, NUMERIC, DECIMAL). Firebird
   * itself describes the NEGATED value (`-2`): that is {@link rawScale}.
   */
  scale?: number;
  /**
   * The scale exactly as the server described it (XSQLVAR `sqlscale`), never
   * corrected and always present: `-2` for `NUMERIC(9,2)`, `0` for an
   * INTEGER, and for BLOB SUB_TYPE TEXT the charset id the server puts in
   * that slot. For consumers that need the exact wire describe, e.g. to
   * rebuild `NUMERIC(p,s)` or cross-check byte lengths.
   */
  rawScale: number;
  /**
   * Total significant digits. Known from the type for DECFLOAT (16 / 34);
   * for NUMERIC/DECIMAL only with `columnMetadata: 'catalog'` on a column
   * that comes from a table or view (expressions stay undefined).
   */
  precision?: number;
  /**
   * Character set the value arrives in, for CHAR, VARCHAR and BLOB SUB_TYPE
   * TEXT: 'UTF8', 'WIN1252', 'NONE', 'OCTETS', … This is the charset of the
   * value ON THE WIRE: the server transliterates text columns to the
   * connection charset (text blobs included), so on a UTF8 connection a
   * WIN1252 column reports 'UTF8' ('NONE' and 'OCTETS' columns are never transliterated). The
   * column's declared charset is {@link declaredCharset} (catalog mode).
   */
  charset?: string;
  /** CHAR/VARCHAR length in characters (length / bytes-per-char of {@link charset}). */
  charLength?: number;
  /** Alias the query gave the column (`select x as alias`), as described. */
  alias?: string;
  /** Owner of the source relation. */
  owner?: string;
  /** FROM-clause alias of the source relation (`from t1 a` → 'A'). Not available in `@fast-firebird/native`. */
  relationAlias?: string;

  /**
   * `columnMetadata: 'catalog'` only: the user domain the column is based on
   * (undefined for columns declared with a plain type, whose implicit
   * domains are the `RDB$nnn` ones).
   */
  domain?: string;
  /**
   * `columnMetadata: 'catalog'` only: the charset the column is DECLARED
   * with in the database (RDB$FIELDS.RDB$CHARACTER_SET_ID), for text and
   * text-blob columns of a table or view.
   */
  declaredCharset?: string;
}

/** Level of `QueryResult.columns` detail (see `QueryOptions.columnMetadata`). */
export type ColumnMetadataMode = 'describe' | 'catalog';

/** Firebird SQL type codes used here (sqltype & ~1). */
const T = {
  TEXT: 452,
  VARYING: 448,
  SHORT: 500,
  LONG: 496,
  FLOAT: 482,
  DOUBLE: 480,
  D_FLOAT: 530,
  TIMESTAMP: 510,
  BLOB: 520,
  ARRAY: 540,
  QUAD: 550,
  TIME: 560,
  DATE: 570,
  INT64: 580,
  INT128: 32752,
  TIMESTAMP_TZ_EX: 32748,
  TIME_TZ_EX: 32750,
  TIMESTAMP_TZ: 32754,
  TIME_TZ: 32756,
  DEC16: 32760,
  DEC34: 32762,
  BOOLEAN: 32764,
  NULL: 32766,
} as const;

const TYPE_NAMES: Record<number, string> = {
  [T.TEXT]: 'CHAR',
  [T.VARYING]: 'VARCHAR',
  [T.SHORT]: 'SMALLINT',
  [T.LONG]: 'INTEGER',
  [T.FLOAT]: 'FLOAT',
  [T.DOUBLE]: 'DOUBLE PRECISION',
  [T.D_FLOAT]: 'DOUBLE PRECISION',
  [T.TIMESTAMP]: 'TIMESTAMP',
  [T.BLOB]: 'BLOB',
  [T.ARRAY]: 'ARRAY',
  [T.QUAD]: 'QUAD',
  [T.TIME]: 'TIME',
  [T.DATE]: 'DATE',
  [T.INT64]: 'BIGINT',
  [T.INT128]: 'INT128',
  [T.TIMESTAMP_TZ]: 'TIMESTAMP WITH TIME ZONE',
  [T.TIMESTAMP_TZ_EX]: 'TIMESTAMP WITH TIME ZONE',
  [T.TIME_TZ]: 'TIME WITH TIME ZONE',
  [T.TIME_TZ_EX]: 'TIME WITH TIME ZONE',
  [T.DEC16]: 'DECFLOAT(16)',
  [T.DEC34]: 'DECFLOAT(34)',
  [T.BOOLEAN]: 'BOOLEAN',
  [T.NULL]: 'NULL',
};

const isIntegerType = (t: number): boolean => t === T.SHORT || t === T.LONG || t === T.INT64 || t === T.INT128;

/**
 * Transport-neutral describe of one column. `charsetId` is the charset of
 * text and text-blob values (the wire carries it in subType / scale, the OO
 * API in getCharSet); ignored for other types.
 */
export interface ColumnDescribe {
  type: number;
  nullable: boolean;
  subType: number;
  scale: number;
  length: number;
  charsetId?: number;
  field?: string;
  relation?: string;
  owner?: string;
  alias?: string;
  relationAlias?: string;
}

/** The legacy `ColumnInfo.type` name (unchanged since 0.1). */
export function columnTypeName(d: { type: number; subType: number; scale: number }): string {
  // Scaled integers are NUMERIC/DECIMAL on the wire (subType 2 = DECIMAL).
  if (d.scale < 0 && isIntegerType(d.type)) return d.subType === 2 ? 'DECIMAL' : 'NUMERIC';
  if (d.type === T.BLOB && d.subType === 1) return 'BLOB SUB_TYPE TEXT';
  return TYPE_NAMES[d.type] ?? `SQL_TYPE_${d.type}`;
}

/** True for a NUMERIC/DECIMAL column (declared sub-type, or a negative scale). */
function isExactDecimal(d: { type: number; subType: number; scale: number }): boolean {
  return isIntegerType(d.type) && (d.scale < 0 || d.subType === 1 || d.subType === 2);
}

/** Full SQL type text for a column (see {@link ColumnInfo.typeDeclaration}). */
export function renderSqlType(
  d: { type: number; subType: number; scale: number },
  charLength: number | undefined,
  precision: number | undefined,
): string {
  if (isExactDecimal(d)) {
    return `${d.subType === 2 ? 'DECIMAL' : 'NUMERIC'}(${precision ?? '?'},${-d.scale})`;
  }
  switch (d.type) {
    case T.TEXT:
      return `CHAR(${charLength ?? '?'})`;
    case T.VARYING:
      return `VARCHAR(${charLength ?? '?'})`;
    case T.BLOB:
      return d.subType === 1 ? 'BLOB SUB_TYPE TEXT' : d.subType === 0 ? 'BLOB SUB_TYPE BINARY' : `BLOB SUB_TYPE ${d.subType}`;
    default:
      return TYPE_NAMES[d.type] ?? `SQL_TYPE_${d.type}`;
  }
}

function charsetName(id: number): string {
  return CHARSETS_BY_ID.get(id)?.name ?? `CHARSET_${id}`;
}

/** The charset id a wire describe carries for text (subType) and text blobs (scale). */
export function wireCharsetId(d: { type: number; subType: number; scale: number }): number | undefined {
  if (d.type === T.TEXT || d.type === T.VARYING) return d.subType & 0xff;
  if (d.type === T.BLOB && d.subType === 1) return d.scale & 0xff;
  return undefined;
}

/**
 * Describe-derived column metadata without its row key (`name`): built once
 * per statement and copied per run. Zero round trips.
 */
export function describeColumn(d: ColumnDescribe): Omit<ColumnInfo, 'name'> {
  // Both transports already hand over the type with the nullable bit clear;
  // guard anyway so `sqlType` can never carry it.
  if (d.type & 1) d = { ...d, type: d.type & ~1 };
  const isText = d.type === T.TEXT || d.type === T.VARYING;
  const hasCharset = isText || (d.type === T.BLOB && d.subType === 1);
  let charset: string | undefined;
  let charLength: number | undefined;
  if (hasCharset && d.charsetId !== undefined) {
    charset = charsetName(d.charsetId);
    if (isText) {
      const bpc = CHARSETS_BY_ID.get(d.charsetId)?.maxBytesPerChar ?? 1;
      charLength = Math.floor(d.length / bpc);
    }
  }
  const precision = d.type === T.DEC16 ? 16 : d.type === T.DEC34 ? 34 : undefined;
  const out: Omit<ColumnInfo, 'name'> = {
    field: d.field,
    relation: d.relation,
    type: columnTypeName(d),
    nullable: d.nullable,
    sqlType: d.type,
    typeDeclaration: renderSqlType(d, charLength, precision),
    length: d.length,
    subType: d.subType,
    scale: isIntegerType(d.type) ? (d.scale === 0 ? 0 : -d.scale) : undefined,
    rawScale: d.scale,
    precision,
    charset,
    charLength,
    alias: d.alias,
    owner: d.owner,
    relationAlias: d.relationAlias,
  };
  return out;
}

// ── Catalog enrichment (columnMetadata: 'catalog') ─────────────────────────

/**
 * Distinct source relations of the columns that can be looked up (a
 * relation AND a field: computed expressions have neither).
 */
export function catalogRelations(columns: readonly ColumnInfo[]): string[] {
  const set = new Set<string>();
  for (const c of columns) if (c.relation && c.field) set.add(c.relation);
  return [...set];
}

/**
 * Catalog query for `n` relations (parameters: the relation names). Plain
 * RDB$ columns present from Firebird 3 to 6: no schema-qualified join, so
 * the same text runs everywhere (FB6 ambiguity is handled in
 * {@link applyCatalog}). Row shape (array mode): relation, field, field
 * source, precision, scale, charset id, field type.
 */
export function catalogSql(n: number): string {
  const marks = new Array(n).fill('?').join(', ');
  return (
    'select trim(rf.rdb$relation_name), trim(rf.rdb$field_name), trim(rf.rdb$field_source),' +
    ' f.rdb$field_precision, f.rdb$field_scale, f.rdb$character_set_id, f.rdb$field_type' +
    ' from rdb$relation_fields rf join rdb$fields f on f.rdb$field_name = rf.rdb$field_source' +
    ` where rf.rdb$relation_name in (${marks})`
  );
}

/** RDB$FIELD_TYPE codes of the integer storage types (SMALLINT, INTEGER, BIGINT, INT128). */
const CATALOG_INTEGER_TYPES = new Set([7, 8, 16, 26]);

/**
 * Merge catalog rows (from {@link catalogSql}, array mode) into `columns`
 * in place: precision (+ re-rendered `typeDeclaration`) for NUMERIC/DECIMAL,
 * `domain` for user domains, `declaredCharset` for text. A relation.field
 * that matches more than one catalog row (FB6: the same relation name in two
 * schemas, or two same-named domains) is left untouched — the wire describe
 * does not say which schema the statement resolved.
 */
export function applyCatalog(columns: ColumnInfo[], rows: readonly unknown[][]): void {
  const byKey = new Map<string, unknown[] | null>();
  for (const r of rows) {
    const key = `${r[0]}\u0000${r[1]}`;
    byKey.set(key, byKey.has(key) ? null : r);
  }
  for (const c of columns) {
    if (!c.relation || !c.field) continue;
    const r = byKey.get(`${c.relation}\u0000${c.field}`);
    if (!r) continue;
    const source = r[2] as string | null;
    const prec = r[3] as number | null;
    const scale = r[4] as number | null;
    const charsetId = r[5] as number | null;
    const ftype = r[6] as number | null;
    if (source && !/^RDB\$/i.test(source)) c.domain = source;
    if (c.charset !== undefined && charsetId != null) c.declaredCharset = charsetName(charsetId);
    if (
      c.scale !== undefined &&
      ftype != null && CATALOG_INTEGER_TYPES.has(ftype) &&
      prec != null && prec > 0 &&
      -(scale ?? 0) === c.scale &&
      /^(NUMERIC|DECIMAL)\(/.test(c.typeDeclaration)
    ) {
      c.precision = prec;
      c.typeDeclaration = c.typeDeclaration.replace(/\(\?,/, `(${prec},`);
    }
  }
}
