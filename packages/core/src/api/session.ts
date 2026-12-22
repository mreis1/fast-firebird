import { FreeStatement, SqlType, StmtType } from '../protocol/constants.js';
import {
  allocateAndPrepare,
  executeStatement,
  fetchRows,
  freeStatement,
  readFetchBatch,
  readRecordCounts,
  type PreparedStatementInfo,
} from '../protocol/statement.js';
import { nextFetchCount } from '../protocol/fetch-plan.js';
import { readBlobs, writeBlob, writeBlobStream } from '../protocol/blob.js';
import { BlobRef, DecFloatVal, makeColumnReader, type ColumnReader, type ParamValue, type ValueModes } from '../protocol/msgcodec.js';
import type { NumericsMode } from '../types/numeric.js';
import { temporalKind, temporalParam, type DatesMode } from '../types/date-modes.js';
import { encodeDecFloat } from '../types/decfloat.js';
import { ZonedDate } from '../types/zoned-date.js';
import { resolveTextCodec, type TextCodec, type TextCodecOptions } from '../charset/decoder.js';
import { StatementCache } from './statement-cache.js';
import { expandStarSql } from './expand-star.js';
import { BlobPrefetcher } from './blob-prefetch.js';
import { InlineBlobCache } from './inline-cache.js';
import { Blob, type BlobScope } from './blob.js';
import { FirebirdError } from './errors.js';
import { normalizeParams, type QueryParams } from './named-params.js';
import type { SqlVarDesc } from '../protocol/info.js';
import { applyCatalog, catalogRelations, catalogSql, describeColumn, wireCharsetId, type ColumnInfo, type ColumnMetadataMode } from './column-info.js';
import type { WireConnection } from '../protocol/wire.js';
import { CancelScope, throwIfAborted } from './cancel.js';
import { clampTimeout, NUMERICS_MODES, oneOf, resolveDatesMode, resolveReadAhead, type BlobMode, type BlobReadAheadOption, type BlobsOption, type ResolvedOptions, type ResolvedReadAhead } from './options.js';

export type Row = Record<string, unknown>;

export type { ColumnInfo, ColumnMetadataMode } from './column-info.js';

export interface QueryResult<T = Row> {
  rows: T[];
  /** Affected-record counts for DML; zeros for plain selects. */
  rowsAffected: number;
  /**
   * Columns exactly as they appear in `rows`: every column positionally in
   * array mode, the kept ones (after `only`/`exclude`) in object mode.
   * Answers "what did `select *` actually return?".
   */
  columns: ColumnInfo[];
}

/** Per-statement options. */
export interface QueryOptions {
  /**
   * Blob handling override for this statement: 'eager' (default)
   * materializes; 'lazy' returns Blob handles; 'lazy-binary' / 'lazy-text'
   * lazify only that subtype; `{default?, eager?: [cols], lazy?: [cols]}`
   * names specific columns on top of a base mode.
   */
  blobs?: BlobsOption;
  /** Column names (alias/field, case-insensitive) to omit from rows. */
  exclude?: string[];
  /** If set, keep ONLY these columns (applied before `exclude`). */
  only?: string[];
  /**
   * Row shape: 'object' (default, keyed by column name) or 'array'
   * (positional, preserving duplicate/aliased columns). Array mode is intended
   * for ORM adapters; `exclude`/`only` are ignored. In array mode
   * `QueryResult.rows` holds `unknown[]` per row.
   */
  rowMode?: 'object' | 'array';
  /**
   * Lazy-blob read-ahead for `queryStream` (see `BlobReadAheadOption`).
   * Overrides the connection-level default; `false` disables it.
   */
  blobReadAhead?: BlobReadAheadOption;
  /**
   * Max rows per fetch round trip for THIS statement, overriding the
   * connection-level `fetchSize` (adaptive batch sizing still applies —
   * this is the ceiling, clamped to 1–65535). Lower it to smooth memory/
   * latency on huge rows; raise it for bulk scans of narrow ones.
   */
  fetchSize?: number;
  /**
   * Rewrite top-level `*` / `alias.*` / `table.*` into an explicit column
   * list (minus `exclude`, filtered by `only`) BEFORE preparing — excluded
   * columns are then genuinely never sent by the server, scalars included
   * (decode-time exclude only saves blob reads). Costs one extra prepare per
   * unique (sql, only, exclude); cached, invalidated by DDL. Emitted column
   * names are double-quoted (dialect 3). Top-level UNION is not supported.
   */
  expandStar?: boolean;
  /**
   * Scaled NUMERIC/DECIMAL decoding for THIS statement, overriding the
   * connection-level `numerics` ('number' | 'safe' | 'string').
   */
  numerics?: NumericsMode;
  /**
   * Date/time decoding for THIS statement, overriding the connection-level
   * `dates` ('date' | 'string' | 'temporal').
   */
  dates?: DatesMode;
  /**
   * Cancel the statement when this signal aborts. While the statement runs
   * on the server the driver sends `op_cancel`; the call then rejects with
   * `FirebirdCancelledError` (`cause` = `signal.reason`) and the connection
   * stays usable. A signal that fires before the statement reached the wire
   * rejects without sending anything; for `query`/`run`/`execute` the
   * implicit transaction is rolled back. Streams check it per batch.
   */
  signal?: AbortSignal;
  /**
   * Statement timeout for this call in ms, overriding the connection's
   * `statementTimeoutMs` (0 = none). Rejects with
   * `FirebirdStatementTimeoutError`. See
   * `FirebirdConnectionOptions.statementTimeoutMs`.
   */
  statementTimeoutMs?: number;
  /**
   * Detail level of `QueryResult.columns`. 'describe' (default) uses only
   * what the prepare already returned: zero extra round trips. 'catalog'
   * additionally reads RDB$RELATION_FIELDS / RDB$FIELDS for the columns that
   * come from a table or view — NUMERIC/DECIMAL `precision`, `domain`,
   * `declaredCharset` — with ONE extra statement run IN THE SAME
   * TRANSACTION as the query (no new transaction, no commit; it sees the
   * catalog as that transaction does). Nothing is cached across runs. Has
   * no effect on `queryStream` (which exposes no columns).
   */
  columnMetadata?: ColumnMetadataMode;
}

/** A network-op serializer (Attachment.withLock). */
export type OpLock = <T>(fn: () => Promise<T>) => Promise<T>;

/** Everything a statement run needs from its attachment. */
export interface SessionContext {
  wire: WireConnection;
  dbHandle: number;
  opts: ResolvedOptions;
  cache: StatementCache | null;
  /** Connection op-lock; used to build deferred lazy-blob scopes. */
  lock: OpLock;
  /** expandStar rewrite cache: (sql, only, exclude) → rewritten SQL. */
  starCache?: Map<string, string>;
  /** FB5 protocol ≥ 19 inline blob cache (blob reads consult it first). */
  inline?: InlineBlobCache;
}

/** Per-run context: user query options + transaction liveness for lazy blobs. */
export interface RunContext {
  query: QueryOptions;
  /** True while the owning transaction is open (for lazy blob validity). */
  txAlive: () => boolean;
}

const EMPTY_RUN: RunContext = { query: {}, txAlive: () => true };

/** Effective statement timeout (ms) for a run: per-call over connection default. */
function statementTimeout(query: QueryOptions, opts: ResolvedOptions): number {
  return query.statementTimeoutMs !== undefined ? clampTimeout(query.statementTimeoutMs) : opts.statementTimeoutMs;
}

/** Timeout the server enforces (p_sqldata_timeout, FB4+ / protocol >= 16). */
function nativeTimeout(ctx: SessionContext, query: QueryOptions): number {
  return ctx.wire.protocolVersion >= 16 ? statementTimeout(query, ctx.opts) : 0;
}

/** Timeout the driver must emulate with op_cancel (Firebird 3). */
function emulatedTimeout(ctx: SessionContext, query: QueryOptions): number {
  return ctx.wire.protocolVersion >= 16 ? 0 : statementTimeout(query, ctx.opts);
}

/**
 * Run one statement section `fn` under `lock`, honoring the call's
 * `signal` and (on Firebird 3) the emulated statement timeout.
 */
export async function cancellable<T>(ctx: SessionContext, query: QueryOptions, lock: OpLock, fn: () => Promise<T>): Promise<T> {
  const emulated = emulatedTimeout(ctx, query);
  if (!CancelScope.needed(query.signal, emulated)) return lock(fn);
  throwIfAborted(query.signal);
  const scope = new CancelScope(ctx.wire, query.signal, emulated);
  try {
    return await lock(() => scope.run(fn));
  } finally {
    scope.dispose();
  }
}

/** Fetch ceiling for a run: per-query override (clamped) over the connection default. */
function fetchCeiling(run: RunContext, opts: ResolvedOptions): number {
  const o = run.query.fetchSize;
  return o ? Math.min(Math.max(1, Math.floor(o)), 65_535) : opts.fetchSize;
}

function textCodecOptions(opts: ResolvedOptions): TextCodecOptions {
  return {
    connectionCharset: opts.charset,
    charsetNoneEncoding: opts.charsetNoneEncoding,
    transcodeAdapter: opts.transcodeAdapter,
    charsetOverrides: opts.charsetOverrides,
    transliterations: opts.transliterations,
  };
}

function codecForDesc(desc: SqlVarDesc, opts: ResolvedOptions, sqlTypeName: string): TextCodec {
  const isBlob = desc.type === SqlType.BLOB;
  return resolveTextCodec(
    {
      // For text types the charset id lives in subType & 0xFF;
      // for blobs, subType is the blob subtype and scale holds the charset id.
      charsetId: isBlob ? desc.scale & 0xff : desc.subType & 0xff,
      fieldName: desc.field,
      relationName: desc.relation,
      sqlType: sqlTypeName,
      blobSubtype: isBlob ? desc.subType : undefined,
    },
    textCodecOptions(opts),
  );
}

function isTextType(t: number): boolean {
  return t === SqlType.TEXT || t === SqlType.VARYING || t === SqlType.NULL;
}

function isSelectType(t: StmtType): boolean {
  return t === StmtType.select || t === StmtType.select_for_upd;
}

function wantsRecordCounts(t: StmtType): boolean {
  return t === StmtType.insert || t === StmtType.update || t === StmtType.delete || t === StmtType.exec_procedure;
}

function isBlobType(t: number): boolean {
  return t === SqlType.BLOB;
}

/**
 * Describe-derived column metadata, built once per statement description
 * (the outputs array is owned by the prepared statement, so this lives as
 * long as the statement does).
 */
const describedColumns = new WeakMap<SqlVarDesc[], Omit<ColumnInfo, 'name'>[]>();

function columnMetas(outputs: SqlVarDesc[]): Omit<ColumnInfo, 'name'>[] {
  let metas = describedColumns.get(outputs);
  if (!metas) {
    metas = outputs.map((d) => describeColumn({ ...d, charsetId: wireCharsetId(d) }));
    describedColumns.set(outputs, metas);
  }
  return metas;
}

/**
 * `columnMetadata: 'catalog'`: one catalog statement in the caller's
 * transaction (statement cache applies; the op-lock is already held).
 */
async function enrichFromCatalog(ctx: SessionContext, txHandle: number, columns: ColumnInfo[]): Promise<void> {
  const relations = catalogRelations(columns);
  if (relations.length === 0) return;
  const res = await runStatement(ctx, txHandle, catalogSql(relations.length), relations, {
    query: { rowMode: 'array' },
    txAlive: () => true,
  });
  applyCatalog(columns, res.rows as unknown as unknown[][]);
}

/**
 * Maps raw row-arrays (with BlobRef cells) to shaped result objects, applying
 * `exclude`/`only` and eager/lazy blob handling. Built once per statement run.
 */
class RowMapper {
  private readonly keys: (string | null)[]; // null = column dropped
  /** Per column: true when a blob column is returned as a lazy handle. */
  private readonly lazyCol: boolean[];
  private readonly arrayMode: boolean;
  private readonly scope: BlobScope | null;
  /** Per column: text codec for a subtype-1 (text) blob, else null. */
  private readonly blobCodec: (TextCodec | null)[];
  readonly hasKeptEagerBlobs: boolean;
  /** Kept output columns, in the order they appear in shaped rows. */
  readonly columns: ColumnInfo[];

  constructor(
    private readonly ctx: SessionContext,
    private readonly txHandle: number,
    outputs: SqlVarDesc[],
    run: RunContext,
  ) {
    const lc = ctx.opts.lowercaseKeys;
    const only = run.query.only?.map((s) => s.toLowerCase());
    const exclude = new Set(run.query.exclude?.map((s) => s.toLowerCase()) ?? []);
    const blobsOpt: BlobsOption = run.query.blobs ?? ctx.opts.blobs;
    const mode: BlobMode = typeof blobsOpt === 'string' ? blobsOpt : (blobsOpt.default ?? 'eager');
    const forceEager = new Set(typeof blobsOpt === 'string' ? [] : (blobsOpt.eager ?? []).map((s) => s.toLowerCase()));
    const forceLazy = new Set(typeof blobsOpt === 'string' ? [] : (blobsOpt.lazy ?? []).map((s) => s.toLowerCase()));
    for (const c of forceEager) {
      if (forceLazy.has(c)) throw new FirebirdError(`blobs: column '${c}' is listed as both eager and lazy`);
    }
    // Subtype 1 = text (memo); everything else counts as binary.
    const lazyFor = (subType: number): boolean =>
      mode === 'lazy' || (mode === 'lazy-binary' && subType !== 1) || (mode === 'lazy-text' && subType === 1);
    this.arrayMode = run.query.rowMode === 'array';
    this.blobCodec = [];
    this.lazyCol = [];
    let keptEagerBlobs = false;
    let keptLazyBlobs = false;

    this.keys = outputs.map((d, i) => {
      const rawName = d.alias || d.field || `F${i + 1}`;
      const lower = rawName.toLowerCase();
      // Entries may be bare (`col`) or qualified by FROM alias (`t2.col`).
      const qual = d.relationAlias ? `${d.relationAlias.toLowerCase()}.${lower}` : null;
      const listed = (list: string[]) => list.includes(lower) || (qual !== null && list.includes(qual));
      const excluded = exclude.has(lower) || (qual !== null && exclude.has(qual));
      // Array mode keeps every column positionally (exclude/only ignored).
      const kept = this.arrayMode || ((!only || listed(only)) && !excluded);
      const isBlob = isBlobType(d.type);
      this.blobCodec[i] = isBlob && d.subType === 1 ? codecForDesc(d, ctx.opts, 'blob') : null;
      // Named overrides (bare or ALIAS.COL) beat the base mode.
      const named = (set: Set<string>) => set.has(lower) || (qual !== null && set.has(qual));
      this.lazyCol[i] = isBlob && (named(forceLazy) ? true : named(forceEager) ? false : lazyFor(d.subType));
      if (kept && isBlob) {
        if (this.lazyCol[i]) keptLazyBlobs = true;
        else keptEagerBlobs = true;
      }
      return kept ? (lc ? lower : rawName) : null;
    });
    this.hasKeptEagerBlobs = keptEagerBlobs;

    this.columns = [];
    const metas = columnMetas(outputs);
    for (let i = 0; i < outputs.length; i++) {
      const key = this.keys[i];
      if (key == null) continue;
      this.columns.push({ name: key, ...metas[i]! });
    }

    this.scope = keptLazyBlobs
      ? {
          wire: ctx.wire,
          lock: ctx.lock,
          txHandle,
          chunkSize: ctx.opts.blobReadChunkSize,
          isAlive: run.txAlive,
          inline: ctx.inline ? { take: (idHex) => ctx.inline!.take(txHandle, idHex) } : undefined,
        }
      : null;
  }

  /**
   * Eagerly materialize the kept eager blob cells of a whole batch (call
   * while holding the op-lock). All blobs go through `readBlobs`, which
   * overlaps open/read/close across blobs — no idle RTTs between them.
   */
  async materialize(rows: unknown[][]): Promise<void> {
    if (!this.hasKeptEagerBlobs) return;
    const inline = this.ctx.inline;
    const cells: { row: unknown[]; i: number; ref: BlobRef }[] = [];
    for (const row of rows) {
      for (let i = 0; i < row.length; i++) {
        if (this.keys[i] === null || this.lazyCol[i]) continue; // dropped/lazy → not now
        const cell = row[i];
        if (!(cell instanceof BlobRef)) continue;
        // FB5 inline blobs: the server already shipped small blobs with the
        // rows — serve them straight from the cache, zero wire ops.
        const inlined = inline?.take(this.txHandle, cell.id.toString('hex'));
        if (inlined) {
          row[i] = cell.subType === 1 && this.blobCodec[i] ? this.blobCodec[i]!.decode(inlined) : inlined;
          continue;
        }
        cells.push({ row, i, ref: cell });
      }
    }
    if (cells.length === 0) return;
    const datas = await readBlobs(this.ctx.wire, this.txHandle, cells.map((c) => c.ref.id), this.ctx.opts.blobReadChunkSize);
    for (let k = 0; k < cells.length; k++) {
      const { row, i, ref } = cells[k]!;
      row[i] = ref.subType === 1 && this.blobCodec[i] ? this.blobCodec[i]!.decode(datas[k]!) : datas[k]!;
    }
  }

  /** Kept lazy blob column indices, optionally filtered by (lowercased) names. */
  prefetchableColumns(filter: string[] | null): number[] {
    const out: number[] = [];
    for (let i = 0; i < this.keys.length; i++) {
      const key = this.keys[i];
      if (key == null || !this.lazyCol[i]) continue;
      if (filter && !filter.includes(key.toLowerCase())) continue;
      out.push(i);
    }
    return out;
  }

  /** Attach a read-ahead store so lazy Blob handles can serve from it. */
  setPrefetch(p: NonNullable<BlobScope['prefetch']>): void {
    if (this.scope) this.scope.prefetch = p;
  }

  /** Build the result row: an object (default) or a positional array. */
  shape(row: unknown[]): Row {
    const wrap = (cell: unknown, i: number): unknown =>
      cell instanceof BlobRef ? new Blob(cell.id, cell.subType, this.scope!, this.blobCodec[i] ?? null) : cell;
    if (this.arrayMode) {
      // Positional array in column order (cast: callers opting into rowMode
      // 'array' treat QueryResult.rows as unknown[][]).
      return row.map(wrap) as unknown as Row;
    }
    const obj: Row = {};
    for (let i = 0; i < this.keys.length; i++) {
      const key = this.keys[i];
      if (key == null) continue;
      obj[key] = wrap(row[i], i);
    }
    return obj;
  }
}

/** The connection's value modes (column readers are built with these). */
function connectionModes(opts: ResolvedOptions): ValueModes {
  return { int64As: opts.int64As, numerics: opts.numerics, timeZones: opts.timeZones, dates: opts.dates };
}

/** Prepare a statement and attach its per-column text codecs. */
export async function prepareInfo(ctx: SessionContext, txHandle: number, sql: string): Promise<PreparedStatementInfo> {
  const info = await allocateAndPrepare(ctx.wire, ctx.dbHandle, txHandle, sql, connectionModes(ctx.opts));
  const outputs = info.description.outputs;
  for (let i = 0; i < outputs.length; i++) {
    const d = outputs[i]!;
    if (isTextType(d.type)) {
      info.columnReaders[i] = makeColumnReader(d, codecForDesc(d, ctx.opts, 'text'));
    }
  }
  return info;
}

/**
 * Column readers for one run: the statement's own unless the query
 * overrides a value mode, in which case a second reader set is built once
 * and kept with the statement (text readers are mode-independent and shared).
 */
function readersFor(ctx: SessionContext, info: PreparedStatementInfo, run: RunContext): ColumnReader[] {
  const q = run.query;
  const { opts } = ctx;
  const sameNumerics = q.numerics === undefined || q.numerics === opts.numerics;
  const sameDates = q.dates === undefined || q.dates === opts.dates;
  if (sameNumerics && sameDates) return info.columnReaders;
  const modes: ValueModes = {
    ...connectionModes(opts),
    numerics: sameNumerics ? opts.numerics : oneOf('numerics', q.numerics, NUMERICS_MODES, 'number'),
    dates: sameDates ? opts.dates : resolveDatesMode(q.dates),
  };
  const key = `${modes.numerics}|${modes.dates}`;
  let readers = info.altReaders?.get(key);
  if (!readers) {
    const outputs = info.description.outputs;
    readers = outputs.map((d, i) => (isTextType(d.type) ? info.columnReaders[i]! : makeColumnReader(d, null, modes)));
    (info.altReaders ??= new Map()).set(key, readers);
  }
  return readers;
}

/**
 * Execute a prepared statement: blob-parameter upload, execute with
 * piggybacked first-fetch (selects) or record-counts (DML) in ONE flush,
 * remaining fetch batches, blob materialization, optional cursor close.
 *
 * Response-order invariant: piggybacked responses (fetch stream, info) are
 * fully consumed BEFORE any new request (blob reads) is issued.
 */
export async function executePrepared(
  ctx: SessionContext,
  txHandle: number,
  info: PreparedStatementInfo,
  params: ParamValue[],
  closeCursorAfter: boolean,
  run: RunContext = EMPTY_RUN,
): Promise<QueryResult> {
  const { wire, opts } = ctx;
  const mapper = new RowMapper(ctx, txHandle, info.description.outputs, run);
  const readers = readersFor(ctx, info, run);
  const { prepared, encodeText } = await prepareParams(ctx, txHandle, info, params);

  const stmtType = info.description.stmtType;
  const isSelect = isSelectType(stmtType);
  // Adaptive fetch: the piggybacked first batch starts modest, later batches
  // ramp toward the byte budget (see fetch-plan.ts).
  const maxRows = fetchCeiling(run, opts);
  let fetchCount = isSelect ? nextFetchCount(info.rowWidth, maxRows, 0) : 0;
  const exec = await executeStatement(wire, info, txHandle, prepared, encodeText, {
    fetchSize: isSelect ? fetchCount : undefined,
    recordCounts: wantsRecordCounts(stmtType),
    readers,
    timeoutMs: nativeTimeout(ctx, run.query),
  });

  // 1. Drain the piggybacked fetch stream (and any follow-up batches).
  const rows: unknown[][] = [];
  if (exec.pendingFetch) {
    let batch = await readFetchBatch(wire, info, readers);
    rows.push(...batch.rows);
    while (!batch.eof) {
      fetchCount = nextFetchCount(info.rowWidth, maxRows, fetchCount);
      batch = await fetchRows(wire, info, fetchCount, readers);
      rows.push(...batch.rows);
    }
  } else if (exec.procRow) {
    rows.push(exec.procRow);
  }

  // 2. Drain the piggybacked info response.
  let rowsAffected = 0;
  if (exec.pendingInfo) {
    const counts = await readRecordCounts(wire);
    rowsAffected = counts.inserted + counts.updated + counts.deleted;
  }

  // 3. Only now is it safe to issue new requests: eagerly materialize the
  //    kept blob cells (lazy columns keep BlobRefs for the mapper to wrap).
  await mapper.materialize(rows);

  // 4. Close the cursor (deferred — rides with the next packet) so the
  //    statement handle can be re-executed later.
  if (closeCursorAfter && isSelect) {
    freeStatement(wire, info.handle, FreeStatement.DSQL_close);
  }

  // 5. Optional catalog metadata, same transaction (after every response of
  //    the main statement has been consumed).
  if (run.query.columnMetadata === 'catalog') await enrichFromCatalog(ctx, txHandle, mapper.columns);

  return { rows: rows.map((r) => mapper.shape(r)), rowsAffected, columns: mapper.columns };
}

/** A streaming BLOB parameter source (Readable, async generator, …). */
function isBlobStreamSource(v: unknown): v is AsyncIterable<Buffer | string> {
  return typeof v === 'object' && v !== null && typeof (v as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function';
}

const isZonedType = (t: number): boolean =>
  t === SqlType.TIMESTAMP_TZ || t === SqlType.TIMESTAMP_TZ_EX || t === SqlType.TIME_TZ || t === SqlType.TIME_TZ_EX;

/** Validate arity, upload blob params, and build the text encoder. */
export async function prepareParams(
  ctx: SessionContext,
  txHandle: number,
  info: PreparedStatementInfo,
  params: ParamValue[],
): Promise<{ prepared: ParamValue[]; encodeText: (i: number, v: string) => Buffer }> {
  const { wire, opts } = ctx;
  const inputs = info.description.inputs;
  if (params.length !== inputs.length) {
    throw new FirebirdError(`Statement expects ${inputs.length} parameter(s), got ${params.length}`);
  }
  const prepared: ParamValue[] = new Array(params.length);
  const paramCodecs = new Map<number, TextCodec>();
  for (let i = 0; i < params.length; i++) {
    const v = params[i];
    const d = inputs[i]!;
    if (v != null && d.type === SqlType.BLOB && (typeof v === 'string' || Buffer.isBuffer(v))) {
      const bytes = typeof v === 'string' ? codecForDesc(d, opts, 'blob').encode(v) : v;
      const id = await writeBlob(wire, txHandle, bytes, opts.blobWriteChunkSize);
      prepared[i] = new BlobRef(id, d.subType);
    } else if (v instanceof Blob) {
      // Reading a lazy handle here would re-enter this connection's op-lock
      // (already held) and deadlock — make the materialization explicit.
      throw new FirebirdError(
        `Parameter ${i + 1}: a lazy Blob handle cannot be bound directly — pass \`await blob.buffer()\` instead`,
      );
    } else if (v != null && isBlobStreamSource(v)) {
      if (d.type !== SqlType.BLOB) {
        throw new FirebirdError(`Parameter ${i + 1}: streaming sources are only valid for BLOB columns`);
      }
      const codec = codecForDesc(d, opts, 'blob');
      const id = await writeBlobStream(wire, txHandle, v, opts.blobWriteChunkSize, (s) => codec.encode(s));
      prepared[i] = new BlobRef(id, d.subType);
    } else if (v != null && (d.type === SqlType.DEC16 || d.type === SqlType.DEC34) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint')) {
      // Native DECFLOAT encoding: a JS number would otherwise be sent as a
      // binary double (lossy — '0.1' would pick up binary-rounding noise).
      prepared[i] = new DecFloatVal(encodeDecFloat(String(v), d.type === SqlType.DEC16 ? 8 : 16));
    } else if (v != null && temporalKind(v) !== null) {
      // Temporal value → exact wire fields (100 µs), zone kept for zoned targets.
      prepared[i] = temporalParam(v, isZonedType(d.type), i);
    } else if (v instanceof Date && isZonedType(d.type)) {
      // A Date is an instant. Bound to a WITH TIME ZONE parameter it is sent
      // as that instant with zone +00:00, as executeBatch, node-postgres and
      // Jaybird do. Sent zoneless (blr_timestamp, local wall-clock), the
      // server would read it in the SESSION time zone: wrong by the gap
      // between the app's and the session's zones.
      if (Number.isNaN(v.getTime())) throw new FirebirdError(`Parameter ${i + 1}: invalid Date`);
      prepared[i] = new ZonedDate(v, '+00:00');
    } else if (v != null && d.type === SqlType.INT128 && typeof v === 'string' && /^[+-]?\d+$/.test(v)) {
      // Integer string bound to INT128 → bigint (native 128-bit wire encoding).
      prepared[i] = BigInt(v);
    } else {
      prepared[i] = v;
      // A text codec only applies to genuine text columns: for those, `subType`
      // is a charset id. For non-text targets (NUMERIC, INT, …) `subType` is
      // the numeric/other subtype — misreading it as a charset can pick OCTETS
      // (which rejects strings). Send such string params as plain UTF-8 bytes
      // and let Firebird coerce them to the column type (e.g. '12.5' → NUMERIC).
      if (typeof v === 'string' && isTextType(d.type)) paramCodecs.set(i, codecForDesc(d, opts, 'text'));
    }
  }
  const encodeText = (i: number, value: string): Buffer => {
    const codec = paramCodecs.get(i);
    return codec ? codec.encode(value) : Buffer.from(value, 'utf8');
  };
  return { prepared, encodeText };
}

/**
 * gds codes indicating the cached statement handle is stale (e.g. the table
 * was recreated by another attachment) and a re-prepare should be attempted.
 */
const STALE_STATEMENT_GDS = new Set([
  335544343, // invalid request BLR / format mismatch
  335544485, // invalid statement handle
]);

function isStaleStatementError(err: unknown): boolean {
  return err instanceof FirebirdError && err.gdsCode !== undefined && STALE_STATEMENT_GDS.has(err.gdsCode);
}

/**
 * Run one SQL statement, using the attachment statement cache when possible.
 * Cache hits cost a single round trip for small selects and DML.
 */
/**
 * Resolve the SQL to actually execute: with `expandStar`, prepare the
 * original once (describe tells us what each `*` produces), rewrite the star
 * items, and cache the rewrite. Must run under the connection op-lock.
 */
async function resolveExpandStar(ctx: SessionContext, txHandle: number, sql: string, run: RunContext): Promise<string> {
  if (!run.query.expandStar) return sql;
  const key = `${sql}\u0000${(run.query.only ?? []).join(',').toLowerCase()}\u0000${(run.query.exclude ?? []).join(',').toLowerCase()}`;
  const hit = ctx.starCache?.get(key);
  if (hit !== undefined) return hit;

  // The original statement's describe drives the expansion. Reuse a cached
  // prepare when available; otherwise prepare and hand the handle to the
  // statement cache (or drop it deferred) — nothing is wasted.
  let info = ctx.cache?.get(sql);
  const fresh = !info;
  if (!info) info = await prepareInfo(ctx, txHandle, sql);
  const rewritten = expandStarSql(sql, info.description.outputs, run.query) ?? sql;
  if (fresh) finishStatement(ctx, sql, info);

  (ctx.starCache ??= new Map()).set(key, rewritten);
  return rewritten;
}

export async function runStatement(
  ctx: SessionContext,
  txHandle: number,
  sql: string,
  rawParams: QueryParams,
  run: RunContext = EMPTY_RUN,
): Promise<QueryResult> {
  let params: ParamValue[];
  ({ sql, params } = normalizeParams(sql, rawParams));
  sql = await resolveExpandStar(ctx, txHandle, sql, run);
  const cached = ctx.cache?.get(sql);
  if (cached) {
    try {
      const result = await executePrepared(ctx, txHandle, cached, params, true, run);
      finishStatement(ctx, sql, cached);
      return result;
    } catch (err) {
      if (!isStaleStatementError(err)) throw err;
      ctx.cache!.remove(sql); // stale — fall through to a fresh prepare
    }
  }

  const info = await prepareInfo(ctx, txHandle, sql);
  try {
    const result = await executePrepared(ctx, txHandle, info, params, true, run);
    finishStatement(ctx, sql, info);
    return result;
  } catch (err) {
    freeStatement(ctx.wire, info.handle, FreeStatement.DSQL_drop);
    throw err;
  }
}

/** Post-success statement lifecycle: cache it, or drop it lazily. */
export function finishStatement(ctx: SessionContext, sql: string, info: PreparedStatementInfo): void {
  const stmtType = info.description.stmtType;
  if (stmtType === StmtType.ddl) {
    // Schema may have changed under every cached statement and star rewrite.
    ctx.cache?.clear();
    ctx.starCache?.clear();
  }
  if (ctx.cache && ctx.cache.capacity > 0 && StatementCache.isCacheable(stmtType)) {
    ctx.cache.put(sql, info);
  } else {
    freeStatement(ctx.wire, info.handle, FreeStatement.DSQL_drop);
  }
}

/**
 * Stream rows lazily: each batch is fetched (and, in eager mode, its blobs
 * materialized) under `lock`, then yielded row by row. The NEXT op_fetch only
 * fires when the consumer drains the current batch — natural backpressure at
 * batch granularity. The statement/cursor is closed and cached (or dropped)
 * when iteration ends, breaks early, or throws.
 */
export async function* streamRows(
  ctx: SessionContext,
  txHandle: number,
  sql: string,
  rawParams: QueryParams,
  lock: OpLock,
  run: RunContext = EMPTY_RUN,
): AsyncGenerator<Row> {
  let params: ParamValue[];
  ({ sql, params } = normalizeParams(sql, rawParams));
  // Cancellation: every execute/fetch section runs through the scope; the
  // cleanup section (cursor close) and blob read-ahead deliberately do not.
  const emulated = emulatedTimeout(ctx, run.query);
  throwIfAborted(run.query.signal);
  const scope = CancelScope.needed(run.query.signal, emulated) ? new CancelScope(ctx.wire, run.query.signal, emulated) : null;
  const baseLock = lock;
  if (scope) {
    const base = lock;
    lock = (fn) => base(() => scope.run(fn));
  }
  if (run.query.expandStar) sql = await lock(() => resolveExpandStar(ctx, txHandle, sql, run));
  const cached = ctx.cache?.get(sql);
  let info: PreparedStatementInfo | null = cached ?? null;
  let mapper: RowMapper | null = null;
  let readers: ColumnReader[] | null = null;
  let cursorOpen = false;
  let failed = false;
  // Lazy-blob read-ahead (query option overrides the connection default).
  const raCfg: ResolvedReadAhead | null =
    run.query.blobReadAhead !== undefined ? resolveReadAhead(run.query.blobReadAhead) : ctx.opts.blobReadAhead;
  let prefetcher: BlobPrefetcher | null = null;
  let prefetchCols: number[] = [];
  let registeredRows = 0;
  let rowIdx = 0;
  /** Register a batch's lazy blob ids with the prefetcher (raw rows keep BlobRefs). */
  const register = (rows: unknown[][]): void => {
    if (!prefetcher) return;
    for (const r of rows) {
      const ids: Buffer[] = [];
      for (const i of prefetchCols) {
        const c = r[i];
        if (c instanceof BlobRef) ids.push(c.id);
      }
      if (ids.length > 0) prefetcher.addRow(registeredRows, ids);
      registeredRows++;
    }
  };
  try {
    const first = await lock(async () => {
      if (!info) info = await prepareInfo(ctx, txHandle, sql);
      mapper = new RowMapper(ctx, txHandle, info.description.outputs, run);
      readers = readersFor(ctx, info, run);
      const { prepared, encodeText } = await prepareParams(ctx, txHandle, info, params);
      const isSelect = isSelectType(info.description.stmtType);
      const fc = isSelect ? nextFetchCount(info.rowWidth, fetchCeiling(run, ctx.opts), 0) : 0;
      const exec = await executeStatement(ctx.wire, info, txHandle, prepared, encodeText, {
        fetchSize: isSelect ? fc : undefined,
        recordCounts: false,
        readers,
        timeoutMs: nativeTimeout(ctx, run.query),
      });
      let batch;
      if (exec.pendingFetch) {
        cursorOpen = true;
        batch = await readFetchBatch(ctx.wire, info, readers);
      } else {
        batch = { rows: exec.procRow ? [exec.procRow] : [], eof: true };
      }
      await mapper.materialize(batch.rows);
      return { batch, fc };
    });

    // Attach read-ahead before any row is shaped (raw rows still hold BlobRefs).
    if (raCfg) {
      prefetchCols = mapper!.prefetchableColumns(raCfg.columns);
      if (prefetchCols.length > 0) {
        prefetcher = new BlobPrefetcher(
          baseLock, // background read-ahead is never the target of a cancel
          ctx.wire,
          txHandle,
          ctx.opts.blobReadChunkSize,
          raCfg,
          ctx.inline ? (idHex) => ctx.inline!.take(txHandle, idHex) : undefined,
        );
        mapper!.setPrefetch(prefetcher);
      }
    }

    register(first.batch.rows);
    for (const r of first.batch.rows) {
      prefetcher?.advance(rowIdx);
      yield mapper!.shape(r);
      rowIdx++;
    }

    let eof = first.batch.eof;
    let fc = first.fc;
    while (!eof) {
      const b = await lock(async () => {
        fc = nextFetchCount(info!.rowWidth, fetchCeiling(run, ctx.opts), fc);
        const batch = await fetchRows(ctx.wire, info!, fc, readers!);
        await mapper!.materialize(batch.rows);
        return batch;
      });
      register(b.rows);
      for (const r of b.rows) {
        prefetcher?.advance(rowIdx);
        yield mapper!.shape(r);
        rowIdx++;
      }
      eof = b.eof;
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    scope?.dispose();
    prefetcher?.close();
    await baseLock(async () => {
      if (!info) return;
      if (cursorOpen) freeStatement(ctx.wire, info.handle, FreeStatement.DSQL_close);
      if (failed) {
        ctx.cache?.remove(sql);
        if (!cached) freeStatement(ctx.wire, info.handle, FreeStatement.DSQL_drop);
      } else {
        finishStatement(ctx, sql, info);
      }
    });
  }
}
