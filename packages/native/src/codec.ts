/**
 * Native message-buffer codec. The OO API exchanges rows and parameters as
 * one host-endian buffer laid out by IMessageMetadata (per-field offset +
 * int16 null indicator), unlike the wire's XDR stream — so the byte-level
 * reader/writer lives here, while every value conversion (dates, scaled
 * numerics, DECFLOAT, zones, charsets) is core's, via
 * `@fast-firebird/core/internal`.
 */
import {
  FirebirdError,
  ZonedDate,
  type BlobMode,
  type BlobsOption,
  type ColumnInfo,
  type DatesMode,
  type NumericsMode,
} from '@fast-firebird/core';
import {
  TIME_TZ_BASE_DAYS,
  WallTimeVal,
  ZonedTimeVal,
  decodeDecFloat,
  decodeLocalDate,
  decodeTimeMs,
  decodeTimestamp,
  encodeTimestamp,
  encodeTimestampUtc,
  formatDate,
  formatTime,
  formatTimeTz,
  formatTimestamp,
  formatTimestampTz,
  requireTemporal,
  scaledBigInt,
  scaledNumber,
  temporalDate,
  temporalDateTime,
  temporalTime,
  temporalZoned,
  tzIdToZone,
  zoneToTzId,
  columnTypeName,
  describeColumn,
  type TextCodec,
} from '@fast-firebird/core/internal';
import type * as Fb from 'node-firebird-native-api';

// SQL type codes (ibase.h SQL_*; nullable bit stripped).
export const T = {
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

/** One described field of a native message. */
export interface NativeColumn {
  type: number;
  nullable: boolean;
  subType: number;
  scale: number;
  /** Byte length of the value in the message (VARYING: excluding the 2-byte prefix). */
  length: number;
  charset: number;
  offset: number;
  nullOffset: number;
  field?: string;
  relation?: string;
  owner?: string;
  alias?: string;
}

export function describe(meta: Fb.MessageMetadata | undefined, status: Fb.Status): NativeColumn[] {
  if (!meta) return [];
  const n = meta.getCountSync(status);
  const out: NativeColumn[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = {
      type: meta.getTypeSync(status, i),
      nullable: meta.isNullableSync(status, i),
      subType: meta.getSubTypeSync(status, i),
      scale: meta.getScaleSync(status, i),
      length: meta.getLengthSync(status, i),
      charset: meta.getCharSetSync(status, i),
      offset: meta.getOffsetSync(status, i),
      nullOffset: meta.getNullOffsetSync(status, i),
      field: meta.getFieldSync(status, i) || undefined,
      relation: meta.getRelationSync(status, i) || undefined,
      owner: meta.getOwnerSync(status, i) || undefined,
      alias: meta.getAliasSync(status, i) || undefined,
    };
  }
  return out;
}

export const isTextType = (t: number): boolean => t === T.TEXT || t === T.VARYING;
export const isZonedType = (t: number): boolean =>
  t === T.TIMESTAMP_TZ || t === T.TIMESTAMP_TZ_EX || t === T.TIME_TZ || t === T.TIME_TZ_EX;

/** Same friendly names as core's `ColumnInfo.type`. */
export function sqlTypeName(c: NativeColumn): string {
  return columnTypeName(c);
}

/**
 * The sub-type and scale exactly as the server described them on the wire,
 * so `ColumnInfo.subType` / `rawScale` match the wire driver. fbclient's
 * remote metadata (StatementMetadata.cpp) moves them into the charset: for
 * CHAR/VARCHAR `charSet = subType; subType = 0`, for every BLOB `charSet =
 * scale; scale = 0`. Undo that here (metadata only: the readers/writers keep
 * the OO API values). Type codes already come without the nullable bit.
 */
function wireSubTypeScale(c: NativeColumn): { subType: number; scale: number } {
  if (isTextType(c.type) && c.subType === 0) return { subType: c.charset, scale: c.scale };
  if (c.type === T.BLOB && c.scale === 0) return { subType: c.subType, scale: c.charset };
  return { subType: c.subType, scale: c.scale };
}

/**
 * Describe-derived `ColumnInfo` fields (core's derivation), built once per
 * statement: keyed by the statement's outputs array.
 */
const describedColumns = new WeakMap<NativeColumn[], Omit<ColumnInfo, 'name'>[]>();

export function columnMetas(cols: NativeColumn[]): Omit<ColumnInfo, 'name'>[] {
  let metas = describedColumns.get(cols);
  if (!metas) {
    // The OO API reports the charset directly (getCharSet), for text and
    // text blobs alike; it has no FROM-alias getter (relationAlias stays unset).
    metas = cols.map((c) =>
      describeColumn({
        type: c.type,
        nullable: c.nullable,
        ...wireSubTypeScale(c),
        length: c.length,
        charsetId: c.charset,
        field: c.field,
        relation: c.relation,
        owner: c.owner,
        alias: c.alias,
      }),
    );
    describedColumns.set(cols, metas);
  }
  return metas;
}

/** A blob id read from a row (native ISC_QUAD bytes), materialized after the fetch. */
export class NativeBlobId {
  constructor(
    readonly id: Uint8Array,
    readonly subType: number,
  ) {}
}

/** A DECFLOAT parameter already encoded (network byte order, as core's encoder emits). */
export class DecFloatParam {
  constructor(readonly be: Buffer) {}
}

export interface ValueModes {
  int64As: 'auto' | 'bigint' | 'number';
  numerics: NumericsMode;
  timeZones: 'instant' | 'zoned';
  dates: DatesMode;
}

/** Reads one non-null value at `off` in a row buffer. */
export type Reader = (b: Buffer, off: number) => unknown;

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function int64Value(v: bigint, mode: ValueModes['int64As']): number | bigint {
  if (mode === 'bigint') return v;
  if (mode === 'number') return Number(v);
  return v >= MIN_SAFE && v <= MAX_SAFE ? Number(v) : v;
}

const readI128 = (b: Buffer, off: number): bigint => (b.readBigInt64LE(off + 8) << 64n) | b.readBigUInt64LE(off);

/**
 * The client lays decimal64/128 out host-endian; core's DPD decoder reads
 * network order. (Verified against server-side casts in the native tests.)
 */
function readDec(b: Buffer, off: number, len: 8 | 16): string {
  const be = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) be[i] = b[off + len - 1 - i]!;
  return decodeDecFloat(be);
}

/** Build the reader for one output column, once per statement. */
export function makeReader(c: NativeColumn, codec: TextCodec | null, modes: ValueModes): Reader {
  const { scale } = c;
  const { int64As, numerics, dates, timeZones } = modes;
  if (dates !== 'date') {
    const r = dateModeReader(c.type, dates);
    if (r) return r;
  }
  switch (c.type) {
    case T.TEXT: {
      const len = c.length;
      if (codec) {
        return (b, off) => {
          const v = codec.decode(b.subarray(off, off + len));
          return typeof v === 'string' ? v.replace(/ +$/, '') : Buffer.from(v);
        };
      }
      return (b, off) => Buffer.from(b.subarray(off, off + len));
    }
    case T.VARYING:
      if (codec) {
        return (b, off) => {
          const v = codec.decode(b.subarray(off + 2, off + 2 + b.readUInt16LE(off)));
          return typeof v === 'string' ? v : Buffer.from(v);
        };
      }
      return (b, off) => Buffer.from(b.subarray(off + 2, off + 2 + b.readUInt16LE(off)));
    case T.SHORT:
      return scale === 0 ? (b, off) => b.readInt16LE(off) : (b, off) => scaledNumber(b.readInt16LE(off), scale, numerics);
    case T.LONG:
      return scale === 0 ? (b, off) => b.readInt32LE(off) : (b, off) => scaledNumber(b.readInt32LE(off), scale, numerics);
    case T.INT64:
      return scale === 0
        ? (b, off) => int64Value(b.readBigInt64LE(off), int64As)
        : (b, off) => scaledBigInt(b.readBigInt64LE(off), scale, numerics);
    case T.INT128:
      return scale === 0 ? readI128 : (b, off) => scaledBigInt(readI128(b, off), scale, numerics);
    case T.FLOAT:
      return (b, off) => b.readFloatLE(off);
    case T.DOUBLE:
    case T.D_FLOAT:
      return (b, off) => b.readDoubleLE(off);
    case T.BOOLEAN:
      return (b, off) => b[off] !== 0;
    case T.DATE:
      return (b, off) => decodeLocalDate(b.readInt32LE(off));
    case T.TIME:
      return (b, off) => new Date(new Date(1970, 0, 1).valueOf() + decodeTimeMs(b.readUInt32LE(off)));
    case T.TIMESTAMP:
      return (b, off) => decodeTimestamp(b.readInt32LE(off), b.readUInt32LE(off + 4));
    case T.TIMESTAMP_TZ:
    case T.TIMESTAMP_TZ_EX:
      return (b, off) => {
        const d = new Date((b.readInt32LE(off) - 40_587) * 86_400_000 + b.readUInt32LE(off + 4) / 10);
        return timeZones === 'zoned' ? new ZonedDate(d, tzIdToZone(b.readUInt16LE(off + 8))) : d;
      };
    case T.TIME_TZ:
    case T.TIME_TZ_EX:
      return (b, off) => {
        const d = new Date(b.readUInt32LE(off) / 10);
        return timeZones === 'zoned' ? new ZonedDate(d, tzIdToZone(b.readUInt16LE(off + 4))) : d;
      };
    case T.BLOB:
    case T.QUAD:
    case T.ARRAY: {
      const subType = c.subType;
      return (b, off) => new NativeBlobId(Uint8Array.prototype.slice.call(b, off, off + 8), subType);
    }
    case T.DEC16:
      return (b, off) => readDec(b, off, 8);
    case T.DEC34:
      return (b, off) => readDec(b, off, 16);
    case T.NULL:
      return () => null;
    default:
      throw new FirebirdError(`Unsupported SQL type ${c.type} in result set`);
  }
}

function dateModeReader(type: number, dates: Exclude<DatesMode, 'date'>): Reader | null {
  const Tp = dates === 'temporal' ? requireTemporal() : null;
  switch (type) {
    case T.DATE:
      return Tp ? (b, o) => temporalDate(Tp, b.readInt32LE(o)) : (b, o) => formatDate(b.readInt32LE(o));
    case T.TIME:
      return Tp ? (b, o) => temporalTime(Tp, b.readUInt32LE(o)) : (b, o) => formatTime(b.readUInt32LE(o));
    case T.TIMESTAMP:
      return (b, o) =>
        Tp ? temporalDateTime(Tp, b.readInt32LE(o), b.readUInt32LE(o + 4)) : formatTimestamp(b.readInt32LE(o), b.readUInt32LE(o + 4));
    case T.TIMESTAMP_TZ:
    case T.TIMESTAMP_TZ_EX:
      return (b, o) => {
        const days = b.readInt32LE(o);
        const frac = b.readUInt32LE(o + 4);
        const tz = b.readUInt16LE(o + 8);
        return Tp ? temporalZoned(Tp, days, frac, tz) : formatTimestampTz(days, frac, tz);
      };
    case T.TIME_TZ:
    case T.TIME_TZ_EX:
      return (b, o) => {
        const frac = b.readUInt32LE(o);
        const tz = b.readUInt16LE(o + 4);
        return Tp ? temporalZoned(Tp, TIME_TZ_BASE_DAYS, frac, tz) : formatTimeTz(frac, tz);
      };
    default:
      return null;
  }
}

/** Decode one fetched row (null indicators first). */
export function readRow(buf: Buffer, cols: NativeColumn[], readers: Reader[]): unknown[] {
  const n = cols.length;
  const row = new Array<unknown>(n);
  for (let i = 0; i < n; i++) {
    const c = cols[i]!;
    row[i] = buf.readInt16LE(c.nullOffset) !== 0 ? null : readers[i]!(buf, c.offset);
  }
  return row;
}

// ── Parameters ─────────────────────────────────────────────────────────────

/** How one parameter travels: the field shape plus a writer for its value. */
interface Slot {
  type: number;
  length: number;
  scale: number;
  subType: number;
  charset: number;
  /** null → send NULL (indicator -1). */
  write: ((b: Buffer, off: number) => void) | null;
}

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
/** Max VARCHAR byte length in a message. */
const MAX_VARYING = 32_765;

/** Round VARYING lengths up so similar values share one cached input format. */
function bucket(n: number): number {
  if (n <= 32) return 32;
  let b = 64;
  while (b < n) b <<= 1;
  return Math.min(b, MAX_VARYING);
}

function varying(bytes: Buffer, charset: number): Slot {
  if (bytes.length > MAX_VARYING) {
    throw new FirebirdError(`String/Buffer parameter longer than ${MAX_VARYING} bytes; use a BLOB column`);
  }
  return {
    type: T.VARYING,
    length: bucket(bytes.length),
    scale: 0,
    subType: 0,
    charset,
    write: (b, off) => {
      b.writeUInt16LE(bytes.length, off);
      bytes.copy(b, off + 2);
    },
  };
}

const fixed = (type: number, length: number, write: (b: Buffer, off: number) => void): Slot => ({
  type,
  length,
  scale: 0,
  subType: 0,
  charset: 0,
  write,
});

/** Marker for a blob parameter already uploaded (raw ISC_QUAD id). */
export class BlobIdParam {
  constructor(readonly id: Uint8Array) {}
}

export interface ParamContext {
  /** Described input fields. */
  inputs: NativeColumn[];
  /** Text encoder per parameter index (core codec for text targets, UTF-8 otherwise). */
  encodeText: (index: number, value: string) => Buffer;
  /** Connection charset id, for strings bound to non-text targets. */
  connectionCharsetId: number;
}

function slotFor(v: unknown, i: number, ctx: ParamContext): Slot {
  const d = ctx.inputs[i]!;
  if (v === null || v === undefined) {
    return { type: d.type, length: d.length, scale: d.scale, subType: d.subType, charset: d.charset, write: null };
  }
  if (typeof v === 'string') {
    return varying(ctx.encodeText(i, v), isTextType(d.type) ? d.charset : ctx.connectionCharsetId);
  }
  if (typeof v === 'boolean') {
    if (d.type === T.BOOLEAN) return fixed(T.BOOLEAN, 1, (b, o) => void (b[o] = v ? 1 : 0));
    return varying(Buffer.from(v ? 'true' : 'false', 'latin1'), 0);
  }
  if (typeof v === 'number') {
    if (Number.isInteger(v) && v >= INT32_MIN && v <= INT32_MAX) return fixed(T.LONG, 4, (b, o) => void b.writeInt32LE(v, o));
    if (Number.isSafeInteger(v)) return fixed(T.INT64, 8, (b, o) => void b.writeBigInt64LE(BigInt(v), o));
    return fixed(T.DOUBLE, 8, (b, o) => void b.writeDoubleLE(v, o));
  }
  if (typeof v === 'bigint') {
    if (v >= INT64_MIN && v <= INT64_MAX) return fixed(T.INT64, 8, (b, o) => void b.writeBigInt64LE(v, o));
    return fixed(T.INT128, 16, (b, o) => {
      b.writeBigUInt64LE(v & 0xffff_ffff_ffff_ffffn, o);
      b.writeBigInt64LE(v >> 64n, o + 8);
    });
  }
  if (v instanceof ZonedDate) {
    const { days, fractions } = encodeTimestampUtc(v.date);
    const tz = zoneToTzId(v.zone);
    return fixed(T.TIMESTAMP_TZ, 12, (b, o) => {
      b.writeInt32LE(days, o);
      b.writeUInt32LE(fractions, o + 4);
      b.writeUInt16LE(tz, o + 8);
    });
  }
  if (v instanceof WallTimeVal) {
    const { days, fractions } = v;
    if (v.kind === 'date') return fixed(T.DATE, 4, (b, o) => void b.writeInt32LE(days, o));
    if (v.kind === 'time') return fixed(T.TIME, 4, (b, o) => void b.writeUInt32LE(fractions, o));
    return fixed(T.TIMESTAMP, 8, (b, o) => {
      b.writeInt32LE(days, o);
      b.writeUInt32LE(fractions, o + 4);
    });
  }
  if (v instanceof ZonedTimeVal) {
    const { days, fractions, tzId } = v;
    return fixed(T.TIMESTAMP_TZ, 12, (b, o) => {
      b.writeInt32LE(days, o);
      b.writeUInt32LE(fractions, o + 4);
      b.writeUInt16LE(tzId, o + 8);
    });
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new FirebirdError(`Parameter ${i + 1}: invalid Date`);
    const { days, fractions } = encodeTimestamp(v);
    return fixed(T.TIMESTAMP, 8, (b, o) => {
      b.writeInt32LE(days, o);
      b.writeUInt32LE(fractions, o + 4);
    });
  }
  if (v instanceof BlobIdParam) {
    const id = v.id;
    return { type: T.BLOB, length: 8, scale: 0, subType: d.type === T.BLOB ? d.subType : 0, charset: d.charset, write: (b, o) => void b.set(id, o) };
  }
  if (v instanceof DecFloatParam) {
    const len = v.be.length;
    const be = v.be;
    return fixed(len === 8 ? T.DEC16 : T.DEC34, len, (b, o) => {
      for (let k = 0; k < len; k++) b[o + k] = be[len - 1 - k]!;
    });
  }
  if (Buffer.isBuffer(v)) return varying(v, 0);
  throw new FirebirdError(`Unsupported parameter value type: ${typeof v}`);
}

/** A built input message format, cached per value-shape signature. */
interface InputFormat {
  meta: Fb.MessageMetadata;
  length: number;
  offsets: number[];
  nullOffsets: number[];
}

/** Per-statement cache of input formats keyed by the parameters' shapes. */
export class InputFormats {
  private readonly cache = new Map<string, InputFormat>();

  constructor(
    private readonly described: Fb.MessageMetadata | undefined,
    private readonly status: Fb.Status,
  ) {}

  /**
   * Encode `values` into a message. The format starts from the statement's
   * described input metadata and re-types each field after its JS value —
   * the same "send what you have, let the server coerce" contract as the
   * wire driver's value-driven BLR.
   */
  encode(values: unknown[], ctx: ParamContext): { meta: Fb.MessageMetadata | undefined; buffer: Uint8Array | undefined } {
    if (values.length === 0 || !this.described) return { meta: undefined, buffer: undefined };
    const slots = values.map((v, i) => slotFor(v, i, ctx));
    let key = '';
    for (const s of slots) key += `${s.type}:${s.length}:${s.scale}:${s.subType}:${s.charset};`;
    let fmt = this.cache.get(key);
    if (!fmt) {
      fmt = this.build(slots);
      this.cache.set(key, fmt);
    }
    const buf = Buffer.alloc(fmt.length);
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i]!;
      if (s.write) s.write(buf, fmt.offsets[i]!);
      else buf.writeInt16LE(-1, fmt.nullOffsets[i]!);
    }
    return { meta: fmt.meta, buffer: buf };
  }

  private build(slots: Slot[]): InputFormat {
    const st = this.status;
    const builder = this.described!.getBuilderSync(st)!;
    try {
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        builder.setTypeSync(st, i, s.type | 1); // odd type = nullable
        builder.setLengthSync(st, i, s.length);
        builder.setScaleSync(st, i, s.scale);
        builder.setSubTypeSync(st, i, s.subType);
        builder.setCharSetSync(st, i, s.charset);
      }
      const meta = builder.getMetadataSync(st)!;
      const offsets: number[] = [];
      const nullOffsets: number[] = [];
      for (let i = 0; i < slots.length; i++) {
        offsets.push(meta.getOffsetSync(st, i));
        nullOffsets.push(meta.getNullOffsetSync(st, i));
      }
      return { meta, length: meta.getMessageLengthSync(st), offsets, nullOffsets };
    } finally {
      builder.releaseSync();
    }
  }

  release(): void {
    for (const f of this.cache.values()) f.meta.releaseSync();
    this.cache.clear();
  }
}

/**
 * Kept output columns → ColumnInfo, keys, row shaping (object / array) and
 * the per-column blob mode (core's `blobs` option: 'eager' | 'lazy' |
 * 'lazy-binary' | 'lazy-text' | { default, eager[], lazy[] }).
 *
 * Column lists (`only`, `exclude`, `blobs.eager/lazy`) match the row key
 * case-insensitively, bare (`DOC`) or qualified (`T.DOC`). The OO API does
 * not expose the FROM alias, so a qualifier matches the relation NAME (core
 * matches the FROM alias, which is the relation name when no alias is used).
 */
export class RowShaper {
  readonly keys: (string | null)[];
  readonly columns: ColumnInfo[];
  /** Per column: blob returned as a lazy handle (false for non-blobs). */
  readonly lazyCol: boolean[];
  readonly hasKeptEagerBlobs: boolean;
  readonly hasKeptLazyBlobs: boolean;
  private readonly arrayMode: boolean;

  constructor(
    cols: NativeColumn[],
    lowercaseKeys: boolean,
    opts: { only?: string[]; exclude?: string[]; rowMode?: 'object' | 'array'; blobs?: BlobsOption },
    defaultBlobs: BlobsOption = 'eager',
  ) {
    const only = opts.only?.map((s) => s.toLowerCase());
    const exclude = new Set(opts.exclude?.map((s) => s.toLowerCase()) ?? []);
    const blobsOpt = opts.blobs ?? defaultBlobs;
    const mode: BlobMode = typeof blobsOpt === 'string' ? blobsOpt : (blobsOpt.default ?? 'eager');
    const forceEager = new Set(typeof blobsOpt === 'string' ? [] : (blobsOpt.eager ?? []).map((s) => s.toLowerCase()));
    const forceLazy = new Set(typeof blobsOpt === 'string' ? [] : (blobsOpt.lazy ?? []).map((s) => s.toLowerCase()));
    for (const c of forceEager) {
      if (forceLazy.has(c)) throw new FirebirdError(`blobs: column '${c}' is listed as both eager and lazy`);
    }
    const lazyFor = (subType: number): boolean =>
      mode === 'lazy' || (mode === 'lazy-binary' && subType !== 1) || (mode === 'lazy-text' && subType === 1);
    this.arrayMode = opts.rowMode === 'array';
    this.lazyCol = [];
    let keptEager = false;
    let keptLazy = false;
    this.keys = cols.map((c, i) => {
      const raw = c.alias || c.field || `F${i + 1}`;
      const lower = raw.toLowerCase();
      const qual = c.relation ? `${c.relation.toLowerCase()}.${lower}` : null;
      const inList = (list: string[]) => list.includes(lower) || (qual !== null && list.includes(qual));
      const inSet = (set: Set<string>) => set.has(lower) || (qual !== null && set.has(qual));
      const kept = this.arrayMode || ((!only || inList(only)) && !inSet(exclude));
      const isBlob = c.type === T.BLOB;
      this.lazyCol[i] = isBlob && (inSet(forceLazy) ? true : inSet(forceEager) ? false : lazyFor(c.subType));
      if (kept && isBlob) {
        if (this.lazyCol[i]) keptLazy = true;
        else keptEager = true;
      }
      return kept ? (lowercaseKeys ? lower : raw) : null;
    });
    this.hasKeptEagerBlobs = keptEager;
    this.hasKeptLazyBlobs = keptLazy;
    this.columns = [];
    const metas = columnMetas(cols);
    cols.forEach((_c, i) => {
      const name = this.keys[i];
      if (name != null) this.columns.push({ name, ...metas[i]! });
    });
  }

  /** Build the result row; `wrap` turns lazy blob ids into handles. */
  shape(row: unknown[], wrap?: (cell: unknown, i: number) => unknown): Record<string, unknown> {
    if (this.arrayMode) {
      if (wrap) for (let i = 0; i < row.length; i++) row[i] = wrap(row[i], i);
      return row as unknown as Record<string, unknown>;
    }
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < this.keys.length; i++) {
      const k = this.keys[i];
      if (k != null) obj[k] = wrap ? wrap(row[i], i) : row[i];
    }
    return obj;
  }
}
