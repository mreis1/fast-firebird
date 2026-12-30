import { EventEmitter } from 'node:events';
import {
  FirebirdBlobError,
  FirebirdCancelledError,
  FirebirdConnectionError,
  FirebirdError,
  FirebirdParamError,
  FirebirdStatementTimeoutError,
  ZonedDate,
  type Attachment as CoreAttachment,
  type BlobsOption,
  type ColumnInfo,
  type ConnectInput,
  type ExecuteScriptOptions,
  type ParamValue,
  type QueryOptions,
  type QueryParams,
  type QueryResult,
  type Row,
  type ScriptExecutionResult,
  type TransactionOptions,
} from '@fast-firebird/core';
import {
  NUMERICS_MODES,
  ParamBuffer,
  applyCatalog,
  catalogRelations,
  catalogSql,
  blobsMayProduceLazy,
  bindNamedParams,
  buildTpb,
  clampTimeout,
  encodeDecFloat,
  executeScript,
  isEmptyParamsObject,
  isNamedParams,
  mergeTransactionOptions,
  normalizeParams,
  oneOf,
  resolveCharset,
  resolveDatesMode,
  resolveOptions,
  resolveReadAhead,
  resolveTextCodec,
  rewriteNamedParams,
  temporalKind,
  temporalParam,
  type ResolvedOptions,
  type TextCodec,
} from '@fast-firebird/core/internal';
import type * as Fb from 'node-firebird-native-api';
import { getClient, keepAlive, type NativeClient } from './binding.js';
import { Blob, NativeBlobPrefetcher, type NativeBlobIo, type NativeBlobScope } from './blob.js';
import {
  BlobIdParam,
  DecFloatParam,
  InputFormats,
  NativeBlobId,
  RowShaper,
  T,
  describe,
  isTextType,
  isZonedType,
  makeReader,
  readRow,
  type NativeColumn,
  type Reader,
  type ValueModes,
} from './codec.js';
import { translateError } from './errors.js';

/** How rows are pulled from the client library (see docs/guide/native.md). */
export type FetchMode = 'hybrid' | 'async' | 'sync';

export interface NativeOptions {
  /**
   * Path (or loader name) of the Firebird client library. Default:
   * `FB_CLIENT_LIBRARY`, then `$FIREBIRD/lib`, then the platform default.
   */
  clientLibrary?: string;
  /**
   * Row fetching. 'hybrid' (default): the first row of each `fetchSize`
   * batch is fetched on the libuv thread pool (it may wait for the network),
   * the rest of the batch synchronously from the client's prefetch buffer.
   * 'async': every row on the thread pool (never blocks the event loop,
   * ~25x slower per row). 'sync': every row on the main thread.
   */
  fetchMode?: FetchMode;
  /** Extra `firebird.conf`-style lines passed as isc_dpb_config. */
  config?: string;
}

/**
 * Connection options: core's options plus the native extras. Omit `host`
 * to open `database` locally — with the embedded engine when the client
 * installation has it (no server process at all).
 */
export type NativeConnectInput = Omit<ConnectInput, 'host'> & { host?: string } & NativeOptions;

// IStatement / IStatus constants (FB OO API).
const PREPARE_PREFETCH_METADATA = 7;
const FLAG_HAS_CURSOR = 1;
const RESULT_OK = 0;
const RESULT_NO_DATA = 1;
const RESULT_SEGMENT = 2;
const FB_CANCEL_RAISE = 3;
// isc_info_* for IBlob::getInfo
const INFO_END = 1;
const INFO_BLOB_TOTAL_LENGTH = 6;
// isc_info_sql_stmt_*
const STMT_INSERT = 2;
const STMT_UPDATE = 3;
const STMT_DELETE = 4;
const STMT_DDL = 5;
const STMT_EXEC_PROCEDURE = 8;
// DPB tags
const DPB = {
  version1: 1,
  page_size: 4,
  force_write: 24,
  user_name: 28,
  password: 29,
  lc_ctype: 48,
  overwrite: 54,
  connect_timeout: 57,
  sql_role_name: 60,
  sql_dialect: 63,
  set_db_charset: 68,
  no_db_triggers: 72,
  utf8_filename: 77,
  config: 87,
  session_time_zone: 91,
};

const BLOB_SEGMENT = 65_535;

const LAZY_NEEDS_TX =
  "lazy blob modes ('lazy', 'lazy-binary', 'lazy-text') require an explicit transaction or a stream — use db.transaction(tx => tx.query(…, {blobs:…})) or db.queryStream(…, {blobs:…}), or override with {blobs:'eager'}";

interface NStatement {
  sql: string;
  stmt: Fb.Statement;
  type: number;
  hasCursor: boolean;
  inputs: NativeColumn[];
  outputs: NativeColumn[];
  inMeta: Fb.MessageMetadata | undefined;
  outMeta: Fb.MessageMetadata | undefined;
  outLength: number;
  formats: InputFormats;
  /** Text codec per output column (null for non-text). */
  outCodecs: (TextCodec | null)[];
  readers: Map<string, Reader[]>;
}

function wantsCounts(t: number): boolean {
  return t === STMT_INSERT || t === STMT_UPDATE || t === STMT_DELETE || t === STMT_EXEC_PROCEDURE;
}

function isBlobSource(v: unknown): v is AsyncIterable<Buffer | string> {
  return typeof v === 'object' && v !== null && typeof (v as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function';
}

/** Connection string for the client: TCP when `host` is set, local path otherwise. */
export function connectionString(raw: NativeConnectInput): string {
  if (!raw.host) return raw.database;
  const host = raw.host.includes(':') ? `[${raw.host}]` : raw.host;
  return `inet://${host}:${raw.port ?? 3050}/${raw.database}`;
}

function configLines(raw: NativeConnectInput): string {
  const lines: string[] = [];
  const legacy = raw as { wireCrypt?: string | number };
  if (typeof legacy.wireCrypt === 'string') {
    lines.push(`WireCrypt = ${legacy.wireCrypt === 'required' ? 'Required' : legacy.wireCrypt === 'disabled' ? 'Disabled' : 'Enabled'}`);
  }
  if (raw.wireCompression) lines.push('WireCompression = true');
  if (raw.authPlugins?.length) lines.push(`AuthClient = ${raw.authPlugins.join(', ')}`);
  else if (raw.authPlugin && raw.authPlugin !== 'auto') lines.push(`AuthClient = ${raw.authPlugin}`);
  if (raw.config) lines.push(raw.config);
  return lines.join('\n');
}

/** @internal Exported for unit tests. */
export function buildDpb(raw: NativeConnectInput, opts: ResolvedOptions, forCreate: boolean): Buffer {
  const pb = new ParamBuffer(DPB.version1);
  pb.bytes(DPB.utf8_filename, Buffer.alloc(0));
  pb.string(DPB.lc_ctype, opts.charset);
  if (raw.user !== undefined || raw.host) pb.string(DPB.user_name, opts.user);
  if (raw.password !== undefined || raw.host) pb.string(DPB.password, opts.password);
  if (opts.role) pb.string(DPB.sql_role_name, opts.role);
  if (opts.sessionTimeZone) pb.string(DPB.session_time_zone, opts.sessionTimeZone);
  // isc_dpb_no_db_triggers (isql/gbak -nodbtriggers). The server rejects the
  // attach without the right: FB3 — SYSDBA, owner or RDB$ADMIN role; FB4+ —
  // the IGNORE_DB_TRIGGERS system privilege. See core's `noDBTriggers` TSDoc.
  if (opts.noDBTriggers) pb.byte(DPB.no_db_triggers, 1);
  pb.int32(DPB.connect_timeout, Math.max(1, Math.ceil(opts.connectTimeoutMs / 1000)));
  const cfg = configLines(raw);
  if (cfg) pb.string(DPB.config, cfg);
  if (forCreate) {
    pb.int32(DPB.page_size, opts.pageSize);
    pb.byte(DPB.sql_dialect, 3);
    pb.byte(DPB.force_write, 1);
    pb.byte(DPB.overwrite, 0);
    pb.string(DPB.set_db_charset, opts.charset);
  }
  return pb.toBuffer();
}

/** Abort/timeout wiring for one statement: cancels via IAttachment::cancelOperation. */
class CancelScope {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private onAbort: (() => void) | undefined;
  timedOut = false;
  fired = false;

  constructor(
    private readonly att: NativeAttachment,
    private readonly signal: AbortSignal | undefined,
    timeoutMs: number,
  ) {
    const fire = () => {
      this.fired = true;
      att.cancelRunning();
    };
    if (signal) {
      this.onAbort = fire;
      signal.addEventListener('abort', this.onAbort, { once: true });
    }
    if (timeoutMs > 0) {
      this.timer = setTimeout(() => {
        this.timedOut = true;
        fire();
      }, timeoutMs);
      this.timer.unref?.();
    }
  }

  translate(err: unknown): Error {
    const msg = (err as Error)?.message ?? String(err);
    if (this.timedOut && /cancel/i.test(msg)) {
      return new FirebirdStatementTimeoutError(`statement timeout expired (statementTimeoutMs)\n${msg}`, 335544794, 'HY008');
    }
    if (this.fired && this.signal) {
      const e = translateError(err, { cause: this.signal.reason });
      if (e instanceof FirebirdCancelledError) {
        e.cause = this.signal.reason;
        return e;
      }
      return new FirebirdCancelledError((err as Error).message ?? 'operation was cancelled', undefined, 'HY008');
    }
    return translateError(err);
  }

  dispose(): void {
    clearTimeout(this.timer);
    if (this.onAbort) this.signal?.removeEventListener('abort', this.onAbort);
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const e = new FirebirdCancelledError('operation was cancelled', 335544794, 'HY008');
    e.cause = signal.reason;
    throw e;
  }
}

/**
 * An attachment opened through the Firebird client library. Mirrors
 * `@fast-firebird/core`'s `Attachment` for the common surface: query,
 * execute, transactions, prepared statements, streaming, scripts, events.
 */
export class NativeAttachment {
  private detached = false;
  /** A call failed with a connection-loss error: `isAlive` turns false, so a pool discards it. */
  private broken = false;
  /** Set once the native attachment is gone: no native call may run after it. */
  private gone = false;
  private opChain: Promise<unknown> = Promise.resolve();
  private readonly cache = new Map<string, NStatement>();
  /** Transactions started here and not yet committed/rolled back (rolled back by disconnect). */
  private readonly openTx = new Set<NativeTransaction>();
  private readonly connCharsetId: number;
  /** Status for serialized ops; cancel uses its own. */
  private readonly status: Fb.Status;
  private generationNo = 0;

  private constructor(
    readonly client: NativeClient,
    private handle: Fb.Attachment,
    readonly options: ResolvedOptions,
    private readonly raw: NativeConnectInput,
    readonly fetchMode: FetchMode,
  ) {
    this.status = client.master.getStatusSync()!;
    this.connCharsetId = resolveCharset(options.charset).id;
  }

  static async open(raw: NativeConnectInput, mode: 'attach' | 'create' = 'attach'): Promise<NativeAttachment> {
    const opts = resolveOptions({ ...raw, host: raw.host ?? 'localhost' } as ConnectInput);
    const fetchMode = oneOf('fetchMode', raw.fetchMode, ['hybrid', 'async', 'sync'] as const, 'hybrid');
    const client = getClient(raw.clientLibrary);
    const handle = await NativeAttachment.establish(client, raw, opts, mode);
    return new NativeAttachment(client, handle, opts, raw, fetchMode);
  }

  private static async establish(client: NativeClient, raw: NativeConnectInput, opts: ResolvedOptions, mode: 'attach' | 'create'): Promise<Fb.Attachment> {
    const dpb = buildDpb(raw, opts, mode === 'create');
    const status = client.master.getStatusSync()!;
    try {
      const fn = mode === 'create' ? client.dispatcher.createDatabaseAsync : client.dispatcher.attachDatabaseAsync;
      return (await fn.call(client.dispatcher, status, connectionString(raw), dpb.length, dpb))!;
    } catch (err) {
      throw translateError(err);
    } finally {
      status.disposeSync();
    }
  }

  /** The underlying `IAttachment` (escape hatch for the raw OO API). */
  get nativeHandle(): Fb.Attachment {
    return this.handle;
  }

  /** Reconnect epoch (bumped by `reconnect()`). */
  get generation(): number {
    return this.generationNo;
  }

  get isAlive(): boolean {
    return !this.detached && !this.broken;
  }

  /** @internal Serialize native calls: one logical operation at a time. */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.catch(() => undefined);
    return next;
  }

  /** @internal */
  async call<T>(fn: (st: Fb.Status) => Promise<T>): Promise<T> {
    if (this.gone) throw new FirebirdError('Attachment already closed');
    try {
      return await fn(this.status);
    } catch (err) {
      const e = translateError(err);
      if (e instanceof FirebirdConnectionError) this.broken = true;
      throw e;
    }
  }

  /** @internal Fire-and-forget cancel of whatever runs on this attachment. */
  cancelRunning(): void {
    if (this.gone) return;
    const st = this.client.master.getStatusSync()!;
    keepAlive(this.handle.cancelOperationAsync(st, FB_CANCEL_RAISE), this.handle, st)
      .catch(() => undefined)
      .finally(() => st.disposeSync());
  }

  private assertOpen(): void {
    if (this.detached) throw new FirebirdError('Attachment already closed');
  }

  // ── Transactions ─────────────────────────────────────────────────────────

  async startTransaction(options?: TransactionOptions): Promise<NativeTransaction> {
    this.assertOpen();
    const merged = mergeTransactionOptions(this.options.defaultTransaction, options);
    const tpb = buildTpb(merged);
    const tra = await this.withLock(() => this.call((st) => this.handle.startTransactionAsync(st, tpb.length, tpb)));
    const tx = new NativeTransaction(this, tra!, merged);
    this.openTx.add(tx);
    return tx;
  }

  /** @internal The transaction finished (commit/rollback succeeded). */
  untrackTransaction(tx: NativeTransaction): void {
    this.openTx.delete(tx);
  }

  /** Roll back every transaction still open here (call under the lock). */
  private async rollbackOpen(): Promise<void> {
    const open = [...this.openTx];
    this.openTx.clear();
    for (const tx of open) await tx.abandon();
  }

  async transaction<T>(fn: (tx: NativeTransaction) => Promise<T>, options?: TransactionOptions): Promise<T> {
    const tx = await this.startTransaction(options);
    try {
      const result = await fn(tx);
      await tx.commit();
      return result;
    } catch (err) {
      if (!tx.isFinished) await tx.rollback().catch(() => undefined);
      throw err;
    }
  }

  // ── One-shot statements ──────────────────────────────────────────────────

  async run<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<QueryResult<T>> {
    if (blobsMayProduceLazy(options?.blobs ?? this.options.blobs)) throw new FirebirdBlobError(LAZY_NEEDS_TX);
    throwIfAborted(options?.signal);
    return this.transaction(async (tx) => {
      const r = await tx.run<T>(sql, params, options);
      throwIfAborted(options?.signal);
      return r;
    });
  }

  async query<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<T[]> {
    return (await this.run<T>(sql, params, options)).rows;
  }

  async queryOne<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<T | undefined> {
    return (await this.run<T>(sql, params, options)).rows[0];
  }

  async execute(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<number> {
    return (await this.run(sql, params, options)).rowsAffected;
  }

  /**
   * Many parameter rows through ONE prepared statement, in its own
   * transaction. The native binding exposes no IBatch, so this is a loop of
   * executes (one client call per row; no wire batching).
   */
  async executeBatch(sql: string, rows: Iterable<QueryParams> | AsyncIterable<QueryParams>): Promise<{ rowsAffected: number; rows: number }> {
    return this.transaction((tx) => tx.executeBatch(sql, rows), { readOnly: false });
  }

  async *queryStream<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): AsyncGenerator<T> {
    throwIfAborted(options?.signal);
    const tx = await this.startTransaction();
    let ok = false;
    try {
      yield* tx.queryStream<T>(sql, params, options);
      ok = true;
    } finally {
      if (!tx.isFinished) await (ok ? tx.commit() : tx.rollback()).catch(() => undefined);
    }
  }

  async prepare(sql: string): Promise<NativePreparedStatement> {
    const { sql: plain, names } = rewriteNamedParams(sql);
    return this.transaction(async (tx) => {
      const ns = await this.withLock(() => this.prepareStatement(tx.nativeHandle, plain));
      return new NativePreparedStatement(this, ns, sql, names);
    });
  }

  executeScript(script: string, options?: ExecuteScriptOptions): Promise<ScriptExecutionResult> {
    // Core's executor only needs run/startTransaction/reconnect and the
    // transaction's run/commit/rollback(+Retaining)/isFinished.
    return executeScript(this as unknown as CoreAttachment, script, options);
  }

  // ── Statement machinery (call under the lock) ────────────────────────────

  /** @internal */
  async prepareStatement(tra: Fb.Transaction, sql: string): Promise<NStatement> {
    const stmt = (await this.call((st) => this.handle.prepareAsync(st, tra, 0, sql, 3, PREPARE_PREFETCH_METADATA)))!;
    try {
      const st = this.status;
      const type = stmt.getTypeSync(st);
      const hasCursor = (stmt.getFlagsSync(st) & FLAG_HAS_CURSOR) !== 0;
      const inMeta = stmt.getInputMetadataSync(st);
      const outMeta = stmt.getOutputMetadataSync(st);
      const inputs = describe(inMeta, st);
      const outputs = describe(outMeta, st);
      const outCodecs = outputs.map((c) =>
        isTextType(c.type) || (c.type === T.BLOB && c.subType === 1) ? this.codecFor(c, c.type === T.BLOB ? 'blob' : 'text') : null,
      );
      return {
        sql,
        stmt,
        type,
        hasCursor,
        inputs,
        outputs,
        inMeta,
        outMeta,
        outLength: outMeta && outputs.length ? outMeta.getMessageLengthSync(st) : 0,
        formats: new InputFormats(inMeta, st),
        outCodecs,
        readers: new Map(),
      };
    } catch (err) {
      stmt.releaseSync();
      throw translateError(err);
    }
  }

  private codecFor(c: NativeColumn, sqlType: string): TextCodec {
    const o = this.options;
    return resolveTextCodec(
      { charsetId: c.charset & 0xff, fieldName: c.field, relationName: c.relation, sqlType, blobSubtype: c.type === T.BLOB ? c.subType : undefined },
      {
        connectionCharset: o.charset,
        charsetNoneEncoding: o.charsetNoneEncoding,
        transcodeAdapter: o.transcodeAdapter,
        charsetOverrides: o.charsetOverrides,
        transliterations: o.transliterations,
      },
    );
  }

  private readersFor(ns: NStatement, q: QueryOptions): Reader[] {
    const o = this.options;
    const modes: ValueModes = {
      int64As: o.int64As,
      timeZones: o.timeZones,
      numerics: q.numerics === undefined ? o.numerics : oneOf('numerics', q.numerics, NUMERICS_MODES, 'number'),
      dates: q.dates === undefined ? o.dates : resolveDatesMode(q.dates),
    };
    const key = `${modes.numerics}|${modes.dates}`;
    let r = ns.readers.get(key);
    if (!r) {
      r = ns.outputs.map((c, i) => makeReader(c, ns.outCodecs[i] ?? null, modes));
      ns.readers.set(key, r);
    }
    return r;
  }

  /** Statement from the cache (checked out) or freshly prepared. */
  private async acquireStatement(tra: Fb.Transaction, sql: string): Promise<NStatement> {
    const hit = this.cache.get(sql);
    if (hit) {
      this.cache.delete(sql);
      return hit;
    }
    return this.prepareStatement(tra, sql);
  }

  /** Return a statement after use: cache it, or free it. */
  private releaseStatement(ns: NStatement, ok: boolean): void {
    if (ns.type === STMT_DDL) this.deferFreeAll();
    const cap = this.options.statementCacheSize;
    if (ok && cap > 0 && ns.type !== STMT_DDL && !this.cache.has(ns.sql)) {
      this.cache.set(ns.sql, ns);
      if (this.cache.size > cap) {
        const [oldest] = this.cache.keys();
        const old = this.cache.get(oldest!)!;
        this.cache.delete(oldest!);
        this.deferFree(old);
      }
    } else {
      this.deferFree(ns);
    }
  }

  /** @internal */
  async freeStatement(ns: NStatement): Promise<void> {
    if (this.gone) return; // the attachment's detach released every handle
    ns.formats.release();
    try {
      await ns.stmt.freeAsync(this.status);
    } catch {
      try {
        ns.stmt.releaseSync();
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * Queue a free behind the current operation. Native calls share one
   * IStatus per attachment, which is not thread-safe: a free must never run
   * on the thread pool concurrently with another call, so it goes through
   * the op lock instead of being fired and forgotten.
   */
  private deferFree(ns: NStatement): void {
    void this.withLock(() => this.freeStatement(ns));
  }

  private deferFreeAll(): void {
    const all = [...this.cache.values()];
    this.cache.clear();
    for (const ns of all) this.deferFree(ns);
  }

  /** Free every cached statement now (call under the lock). */
  private async freeAll(): Promise<void> {
    const all = [...this.cache.values()];
    this.cache.clear();
    for (const ns of all) await this.freeStatement(ns);
  }

  /** Free every cached statement (they pin metadata, like core's cache). */
  async clearStatementCache(): Promise<void> {
    await this.withLock(() => this.freeAll());
  }

  /** Upload blob params, encode DECFLOAT/temporal values, pick text codecs. */
  private async prepareParams(tra: Fb.Transaction, ns: NStatement, params: ParamValue[]): Promise<{ values: unknown[]; encodeText: (i: number, v: string) => Buffer }> {
    const { inputs } = ns;
    if (params.length !== inputs.length) {
      throw new FirebirdError(`Statement expects ${inputs.length} parameter(s), got ${params.length}`);
    }
    const values: unknown[] = new Array(params.length);
    const codecs = new Map<number, TextCodec>();
    for (let i = 0; i < params.length; i++) {
      const v = params[i];
      const d = inputs[i]!;
      if (v instanceof Blob) {
        // Reading it here would need the operation lock this call already holds.
        throw new FirebirdError(`Parameter ${i + 1}: a lazy Blob handle cannot be bound directly — pass \`await blob.buffer()\` instead`);
      }
      if (v != null && d.type === T.BLOB && (typeof v === 'string' || Buffer.isBuffer(v))) {
        const bytes = typeof v === 'string' ? this.codecFor(d, 'blob').encode(v) : v;
        values[i] = await this.writeBlob(tra, chunksOf(bytes));
      } else if (v != null && isBlobSource(v)) {
        if (d.type !== T.BLOB) throw new FirebirdError(`Parameter ${i + 1}: streaming sources are only valid for BLOB columns`);
        const codec = this.codecFor(d, 'blob');
        values[i] = await this.writeBlob(tra, encodeStream(v, codec));
      } else if (v != null && (d.type === T.DEC16 || d.type === T.DEC34) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint')) {
        values[i] = new DecFloatParam(encodeDecFloat(String(v), d.type === T.DEC16 ? 8 : 16));
      } else if (v != null && temporalKind(v) !== null) {
        values[i] = temporalParam(v, isZonedType(d.type), i);
      } else if (v instanceof Date && isZonedType(d.type)) {
        if (Number.isNaN(v.getTime())) throw new FirebirdError(`Parameter ${i + 1}: invalid Date`);
        values[i] = new ZonedDate(v, '+00:00');
      } else if (v != null && d.type === T.INT128 && typeof v === 'string' && /^[+-]?\d+$/.test(v)) {
        values[i] = BigInt(v);
      } else {
        values[i] = v;
        if (typeof v === 'string' && isTextType(d.type)) codecs.set(i, this.codecFor(d, 'text'));
      }
    }
    return { values, encodeText: (i, s) => codecs.get(i)?.encode(s) ?? Buffer.from(s, 'utf8') };
  }

  private async writeBlob(tra: Fb.Transaction, chunks: AsyncIterable<Buffer> | Iterable<Buffer>): Promise<BlobIdParam> {
    const id = new Uint8Array(8);
    const blob = (await this.call((st) => this.handle.createBlobAsync(st, tra, id, 0, undefined)))!;
    try {
      for await (const chunk of chunks) {
        for (let p = 0; p < chunk.length; p += BLOB_SEGMENT) {
          const seg = chunk.subarray(p, Math.min(p + BLOB_SEGMENT, chunk.length));
          await this.call((st) => blob.putSegmentAsync(st, seg.length, seg));
        }
      }
      await this.call((st) => blob.closeAsync(st));
    } catch (err) {
      await blob.cancelAsync(this.status).catch(() => undefined);
      throw translateError(err);
    }
    return new BlobIdParam(id);
  }

  /** @internal Read a whole blob (eager materialization). */
  async readBlob(tra: Fb.Transaction, id: Uint8Array): Promise<Buffer> {
    const blob = (await this.call((st) => this.handle.openBlobAsync(st, tra, id, 0, undefined)))!;
    const parts: Buffer[] = [];
    const buf = Buffer.allocUnsafe(this.options.blobReadChunkSize);
    const segLen = new Uint32Array(1);
    try {
      for (;;) {
        const r = await this.call((st) => blob.getSegmentAsync(st, buf.length, buf, segLen));
        if (r === RESULT_OK || r === RESULT_SEGMENT) parts.push(Buffer.from(buf.subarray(0, segLen[0]!)));
        else if (r === RESULT_NO_DATA) break;
        else throw new FirebirdError(`Unexpected blob read result ${r}`);
      }
      await this.call((st) => blob.closeAsync(st));
    } catch (err) {
      await blob.cancelAsync(this.status).catch(() => undefined);
      throw translateError(err);
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  /** Replace blob ids in kept columns with their contents (eager mode). */
  private async materialize(tra: Fb.Transaction, ns: NStatement, rows: unknown[][], shaper: RowShaper): Promise<void> {
    if (!shaper.hasKeptEagerBlobs) return;
    const { keys, lazyCol } = shaper;
    for (const row of rows) {
      for (let i = 0; i < row.length; i++) {
        const cell = row[i];
        if (!(cell instanceof NativeBlobId) || keys[i] === null || lazyCol[i]) continue;
        const data = await this.readBlob(tra, cell.id);
        const codec = ns.outCodecs[i];
        row[i] = cell.subType === 1 && codec ? codec.decode(data) : data;
      }
    }
  }

  /**
   * @internal Client-library blob primitives bound to `tra`. Handles opened
   * through it are tracked in `open` so the transaction can release the
   * ones still open when it ends (core frees them with the transaction too).
   */
  blobIo(tra: Fb.Transaction, open: Set<Fb.Blob>): NativeBlobIo {
    const segLen = new Uint32Array(1);
    const info = Buffer.alloc(32);
    return {
      lock: (fn) => this.withLock(fn),
      open: async (id) => {
        const h = (await this.call((st) => this.handle.openBlobAsync(st, tra, id, 0, undefined)))!;
        open.add(h);
        return h;
      },
      read: async (h, buf) => {
        const r = await this.call((st) => h.getSegmentAsync(st, buf.length, buf, segLen));
        if (r === RESULT_OK || r === RESULT_SEGMENT) return segLen[0]!;
        if (r === RESULT_NO_DATA) return null;
        throw new FirebirdBlobError(`Unexpected blob read result ${r}`);
      },
      close: async (h, alive) => {
        if (!open.delete(h)) return; // already closed or released with its transaction
        if (alive && !this.gone) {
          try {
            await h.closeAsync(this.status); // releases the interface on success
            return;
          } catch {
            /* fall through: drop our reference */
          }
        }
        try {
          h.releaseSync();
        } catch {
          /* already gone */
        }
      },
      totalLength: async (h) => {
        await this.call((st) => h.getInfoAsync(st, 1, Uint8Array.of(INFO_BLOB_TOTAL_LENGTH), info.length, info));
        for (let p = 0; p < info.length && info[p] !== INFO_END; ) {
          const tag = info[p]!;
          const len = info.readUInt16LE(p + 1);
          if (tag === INFO_BLOB_TOTAL_LENGTH) return len === 0 ? 0 : info.readUIntLE(p + 3, Math.min(len, 6));
          p += 3 + len;
        }
        throw new FirebirdBlobError('isc_info_blob_total_length missing from the blob info response');
      },
    };
  }

  /** Lazy-handle scope for one run (null when no kept column is lazy). */
  private blobScope(tx: NativeTransaction, shaper: RowShaper): NativeBlobScope | null {
    if (!shaper.hasKeptLazyBlobs) return null;
    return { io: tx.blobIo, tx: tx.nativeHandle, chunkSize: this.options.blobReadChunkSize, isAlive: () => tx.isUsable };
  }

  /** Row wrapper turning lazy blob ids into {@link Blob} handles. */
  private blobWrap(ns: NStatement, shaper: RowShaper, scope: NativeBlobScope | null): ((cell: unknown, i: number) => unknown) | undefined {
    if (!scope) return undefined;
    const { lazyCol } = shaper;
    return (cell, i) => (cell instanceof NativeBlobId && lazyCol[i] ? new Blob(cell.id, cell.subType, scope, ns.outCodecs[i] ?? null) : cell);
  }

  private newShaper(ns: NStatement, q: QueryOptions): RowShaper {
    return new RowShaper(ns.outputs, this.options.lowercaseKeys, q, this.options.blobs as BlobsOption);
  }

  private fetchCeiling(q: QueryOptions): number {
    const o = q.fetchSize;
    return o ? Math.min(Math.max(1, Math.floor(o)), 65_535) : this.options.fetchSize;
  }

  /**
   * Fetch up to `max` rows. In 'hybrid' mode only the first fetch of the
   * batch goes through the thread pool; the rest are synchronous reads of
   * the client's prefetch buffer (microseconds each).
   */
  private async fetchBatch(rs: Fb.ResultSet, buf: Buffer, ns: NStatement, readers: Reader[], max: number): Promise<{ rows: unknown[][]; eof: boolean }> {
    const rows: unknown[][] = [];
    const st = this.status;
    const mode = this.fetchMode;
    try {
      while (rows.length < max) {
        const r = mode === 'sync' || (mode === 'hybrid' && rows.length > 0) ? rs.fetchNextSync(st, buf) : await rs.fetchNextAsync(st, buf);
        if (r !== RESULT_OK) return { rows, eof: true };
        rows.push(readRow(buf, ns.outputs, readers));
      }
    } catch (err) {
      throw translateError(err);
    }
    return { rows, eof: false };
  }

  /** @internal Execute a statement fully (rows materialized). Under the lock. */
  async executeStatement(tx: NativeTransaction, ns: NStatement, params: ParamValue[], q: QueryOptions): Promise<QueryResult> {
    const tra = tx.nativeHandle;
    const shaper = this.newShaper(ns, q);
    const readers = this.readersFor(ns, q);
    const { values, encodeText } = await this.prepareParams(tra, ns, params);
    const { meta, buffer } = ns.formats.encode(values, { inputs: ns.inputs, encodeText, connectionCharsetId: this.connCharsetId });
    const timeout = q.statementTimeoutMs !== undefined ? clampTimeout(q.statementTimeoutMs) : this.options.statementTimeoutMs;
    const scope = q.signal || timeout > 0 ? new CancelScope(this, q.signal, timeout) : null;
    const rows: unknown[][] = [];
    let rowsAffected = 0;
    try {
      throwIfAborted(q.signal);
      if (ns.hasCursor) {
        const rs = (await this.call((st) => ns.stmt.openCursorAsync(st, tra, meta, buffer, ns.outMeta, 0)))!;
        try {
          const buf = Buffer.alloc(ns.outLength);
          const max = this.fetchCeiling(q);
          for (;;) {
            const b = await this.fetchBatch(rs, buf, ns, readers, max);
            for (const r of b.rows) rows.push(r);
            if (b.eof) break;
          }
        } finally {
          // `rs` has no use after this await: pin it (see keepAlive).
          await keepAlive(rs.closeAsync(this.status), rs).catch(() => undefined);
        }
      } else {
        const out = ns.outputs.length ? Buffer.alloc(ns.outLength) : undefined;
        await this.call((st) => ns.stmt.executeAsync(st, tra, meta, buffer, out ? ns.outMeta : undefined, out));
        if (out) rows.push(readRow(out, ns.outputs, readers));
        if (wantsCounts(ns.type)) rowsAffected = await this.call((st) => ns.stmt.getAffectedRecordsAsync(st));
      }
    } catch (err) {
      throw scope ? scope.translate(err) : translateError(err);
    } finally {
      scope?.dispose();
    }
    await this.materialize(tra, ns, rows, shaper);
    if (q.columnMetadata === 'catalog') await this.enrichFromCatalog(tx, shaper.columns);
    const wrap = this.blobWrap(ns, shaper, this.blobScope(tx, shaper));
    return { rows: rows.map((r) => shaper.shape(r, wrap)), rowsAffected, columns: shaper.columns };
  }

  /**
   * `columnMetadata: 'catalog'`: core's catalog query, run in the caller's
   * transaction through the statement cache (the op-lock is already held).
   */
  private async enrichFromCatalog(tx: NativeTransaction, columns: ColumnInfo[]): Promise<void> {
    const relations = catalogRelations(columns);
    if (relations.length === 0) return;
    const ns = await this.acquireStatement(tx.nativeHandle, catalogSql(relations.length));
    let ok = false;
    try {
      const res = await this.executeStatement(tx, ns, relations, { rowMode: 'array' });
      ok = true;
      applyCatalog(columns, res.rows as unknown as unknown[][]);
    } finally {
      this.releaseStatement(ns, ok);
    }
  }

  /** @internal Run one SQL statement through the statement cache. */
  async runStatement(tx: NativeTransaction, sql: string, rawParams: QueryParams, q: QueryOptions): Promise<QueryResult> {
    const { sql: plain, params } = normalizeParams(sql, rawParams);
    return this.withLock(async () => {
      const ns = await this.acquireStatement(tx.nativeHandle, plain);
      let ok = false;
      try {
        const r = await this.executeStatement(tx, ns, params, q);
        ok = true;
        return r;
      } finally {
        this.releaseStatement(ns, ok);
      }
    });
  }

  /**
   * @internal Stream rows of one statement, batch by batch. Lazy blob
   * columns become handles; `blobReadAhead` prefetches upcoming rows' blobs
   * in the background (see NativeBlobPrefetcher).
   */
  async *streamStatement(tx: NativeTransaction, sql: string, rawParams: QueryParams, q: QueryOptions): AsyncGenerator<Row> {
    const tra = tx.nativeHandle;
    const { sql: plain, params } = normalizeParams(sql, rawParams);
    let ns: NStatement | null = null;
    let rs: Fb.ResultSet | null = null;
    let ok = false;
    let prefetcher: NativeBlobPrefetcher | null = null;
    try {
      const first = await this.withLock(async () => {
        ns = await this.acquireStatement(tra, plain);
        const shaper = this.newShaper(ns, q);
        const readers = this.readersFor(ns, q);
        if (!ns.hasCursor) {
          const r = await this.executeStatement(tx, ns, params, q);
          return { shaper, readers, done: r.rows as Row[] };
        }
        const { values, encodeText } = await this.prepareParams(tra, ns, params);
        const { meta, buffer } = ns.formats.encode(values, { inputs: ns.inputs, encodeText, connectionCharsetId: this.connCharsetId });
        rs = (await this.call((st) => ns!.stmt.openCursorAsync(st, tra, meta, buffer, ns!.outMeta, 0)))!;
        return { shaper, readers, done: null };
      });
      if (first.done) {
        yield* first.done;
      } else {
        const { shaper } = first;
        const scope = this.blobScope(tx, shaper);
        const wrap = this.blobWrap(ns!, shaper, scope);
        // Lazy-blob read-ahead (query option overrides the connection default).
        const ra = q.blobReadAhead !== undefined ? resolveReadAhead(q.blobReadAhead) : this.options.blobReadAhead;
        const raCols: number[] = [];
        if (scope && ra) {
          shaper.keys.forEach((k, i) => {
            if (k != null && shaper.lazyCol[i] && (!ra.columns || ra.columns.includes(k.toLowerCase()))) raCols.push(i);
          });
          if (raCols.length > 0) {
            prefetcher = new NativeBlobPrefetcher(scope.io, scope.chunkSize, ra, scope.isAlive);
            scope.prefetch = prefetcher;
          }
        }
        let registered = 0;
        let rowIdx = 0;
        const buf = Buffer.alloc(ns!.outLength);
        const max = this.fetchCeiling(q);
        for (;;) {
          throwIfAborted(q.signal);
          const b = await this.withLock(async () => {
            const batch = await this.fetchBatch(rs!, buf, ns!, first.readers, max);
            await this.materialize(tra, ns!, batch.rows, shaper);
            return batch;
          });
          if (prefetcher) {
            for (const r of b.rows) {
              const ids: Uint8Array[] = [];
              for (const i of raCols) {
                const c = r[i];
                if (c instanceof NativeBlobId) ids.push(c.id);
              }
              if (ids.length > 0) (prefetcher as NativeBlobPrefetcher).addRow(registered, ids);
              registered++;
            }
          }
          for (const r of b.rows) {
            (prefetcher as NativeBlobPrefetcher | null)?.advance(rowIdx++);
            yield shaper.shape(r, wrap);
          }
          if (b.eof) break;
        }
      }
      ok = true;
    } finally {
      (prefetcher as NativeBlobPrefetcher | null)?.close();
      await this.withLock(async () => {
        if (rs && !this.gone) await (rs as Fb.ResultSet).closeAsync(this.status).catch(() => undefined);
        if (ns) this.releaseStatement(ns, ok);
      });
    }
  }

  // ── Misc ─────────────────────────────────────────────────────────────────

  async ping(): Promise<void> {
    await this.withLock(() => this.call((st) => this.handle.pingAsync(st)));
  }

  /** Server version string, e.g. 'WI-V5.0.4.1755 Firebird 5.0'. */
  async serverVersion(): Promise<string> {
    const r = await this.queryOne<{ V: string }>("select rdb$get_context('SYSTEM', 'ENGINE_VERSION') as v from rdb$database");
    return r!.V;
  }

  /**
   * Subscribe to `POST_EVENT` notifications (the client library runs the
   * event channel). Emits `(name, count)` as 'post' and `count` per name.
   */
  async events(names: string[]): Promise<NativeEventListener> {
    this.assertOpen();
    if (names.length === 0) throw new FirebirdError('events() requires at least one event name');
    const listener = new NativeEventListener();
    try {
      const cb = await this.client.api.queueEvent(this.client.master, this.handle, names, async (counters) => {
        for (const [name, count] of counters) {
          if (count > 0) {
            listener.emit('post', name, count);
            listener.emit(name, count);
          }
        }
      });
      listener.attach(this.client.api, cb);
    } catch (err) {
      throw translateError(err);
    }
    return listener;
  }

  /** Detach and re-attach with the same options (prepared statements die). */
  async reconnect(): Promise<void> {
    this.assertOpen();
    await this.withLock(async () => {
      this.generationNo++;
      await this.rollbackOpen();
      await this.freeAll();
      await this.handle.detachAsync(this.status).catch(() => undefined);
      this.handle = await NativeAttachment.establish(this.client, this.raw, this.options, 'attach');
    });
  }

  /**
   * Roll back the transactions still open on this attachment, free cached
   * statements and detach. Like core's `disconnect()`, a failing detach (a
   * dead connection) is not reported: the attachment is closed either way.
   * (fbclient refuses to detach while transactions are open — "cannot
   * disconnect database with open transactions" — hence the rollbacks.)
   */
  async disconnect(): Promise<void> {
    if (this.detached) return;
    this.detached = true;
    await this.withLock(async () => {
      try {
        await this.rollbackOpen();
        await this.freeAll();
        await this.call((st) => this.handle.detachAsync(st));
      } catch {
        // Connection already dead — nothing left to close.
      } finally {
        this.gone = true;
      }
    });
  }

  /**
   * Abandon the attachment: `isAlive` turns false NOW and the detach is
   * scheduled in the background. Synchronous, idempotent, never throws or
   * rejects.
   *
   * LIMITATION — unlike core's `destroy()`, this cannot interrupt a call
   * already blocked inside the client library (fbclient owns the socket, and
   * e.g. `IAttachment::ping` cannot be cancelled). The scheduled detach
   * (rollback of open transactions, statement frees, `detach`) queues behind
   * that call, so until it returns — on a half-open TCP connection, typically
   * when the OS TCP timeout/keepalive gives up, which can take minutes — the
   * native handle, its status object and the libuv worker thread running
   * the call stay busy, and the server keeps the attachment (and any locks
   * its open transactions hold) until it notices the dead peer. The detach
   * itself may then block or fail; failures are swallowed.
   *
   * Used by the pool when a liveness check exceeds `validateTimeoutMs`.
   */
  destroy(): void {
    this.broken = true;
    void this.disconnect().catch(() => undefined);
  }

  async dropDatabase(): Promise<void> {
    this.assertOpen();
    this.detached = true;
    await this.withLock(async () => {
      await this.rollbackOpen();
      await this.freeAll();
      try {
        await this.call((st) => this.handle.dropDatabaseAsync(st));
      } finally {
        this.gone = true;
      }
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.disconnect();
  }
}

function* chunksOf(bytes: Buffer): Iterable<Buffer> {
  yield bytes;
}

async function* encodeStream(src: AsyncIterable<Buffer | string>, codec: TextCodec): AsyncIterable<Buffer> {
  for await (const c of src) yield typeof c === 'string' ? codec.encode(c) : c;
}

/** A started `POST_EVENT` subscription. */
export class NativeEventListener extends EventEmitter {
  private cb: { api: NativeClient['api']; handle: Fb.EventCallback } | null = null;

  /** @internal */
  attach(api: NativeClient['api'], handle: Fb.EventCallback): void {
    this.cb = { api, handle };
  }

  async close(): Promise<void> {
    const cb = this.cb;
    this.cb = null;
    if (cb) await keepAlive(cb.api.cancelEvent(cb.handle), cb.handle);
  }
}

/** A transaction on a {@link NativeAttachment}. */
export class NativeTransaction {
  private finished = false;
  private spDepth = 0;
  private readonly attGeneration: number;
  /** Lazy-blob handles opened in this transaction and not yet closed. */
  private readonly openBlobs = new Set<Fb.Blob>();
  private io: NativeBlobIo | undefined;

  /** @internal */
  constructor(
    private readonly att: NativeAttachment,
    private tra: Fb.Transaction,
    readonly options: TransactionOptions,
  ) {
    this.attGeneration = att.generation;
  }

  /** @internal True while lazy blob handles of this transaction may be read. */
  get isUsable(): boolean {
    return !this.finished && this.att.isAlive && this.att.generation === this.attGeneration;
  }

  /** @internal Blob primitives bound to this transaction (lazy handles). */
  get blobIo(): NativeBlobIo {
    return (this.io ??= this.att.blobIo(this.tra, this.openBlobs));
  }

  /** The transaction ended: drop our references to still-open blob handles. */
  private releaseBlobs(): void {
    for (const h of this.openBlobs) {
      try {
        h.releaseSync();
      } catch {
        /* already gone */
      }
    }
    this.openBlobs.clear();
  }

  /** The underlying `ITransaction`. */
  get nativeHandle(): Fb.Transaction {
    return this.tra;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  private assertActive(): void {
    if (this.finished) throw new FirebirdError('Transaction already finished');
  }

  async run<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<QueryResult<T>> {
    this.assertActive();
    return (await this.att.runStatement(this, sql, params, options ?? {})) as QueryResult<T>;
  }

  async query<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<T[]> {
    return (await this.run<T>(sql, params, options)).rows;
  }

  async queryOne<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<T | undefined> {
    return (await this.run<T>(sql, params, options)).rows[0];
  }

  async execute(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<number> {
    return (await this.run(sql, params, options)).rowsAffected;
  }

  queryStream<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): AsyncGenerator<T> {
    this.assertActive();
    return this.att.streamStatement(this, sql, params, options ?? {}) as AsyncGenerator<T>;
  }

  /** Execute one statement for each parameter row (emulated batch, see Attachment.executeBatch). */
  async executeBatch(sql: string, rows: Iterable<QueryParams> | AsyncIterable<QueryParams>): Promise<{ rowsAffected: number; rows: number }> {
    this.assertActive();
    const { sql: plain, names } = rewriteNamedParams(sql);
    const ns = await this.att.withLock(() => this.att.prepareStatement(this.tra, plain));
    let rowsAffected = 0;
    let n = 0;
    try {
      for await (const row of rows as AsyncIterable<QueryParams>) {
        const params = isNamedParams(row) ? bindNamedParams(names, row) : row;
        const r = await this.att.withLock(() => this.att.executeStatement(this, ns, params, {}));
        rowsAffected += r.rowsAffected;
        n++;
      }
    } finally {
      await this.att.withLock(() => this.att.freeStatement(ns));
    }
    return { rowsAffected, rows: n };
  }

  /** SAVEPOINT scope, as core's `Transaction.transaction`. */
  async transaction<T>(fn: (tx: NativeTransaction) => Promise<T>): Promise<T> {
    this.assertActive();
    const name = `FF_SP_${++this.spDepth}`;
    try {
      await this.execute(`SAVEPOINT ${name}`);
      const result = await fn(this);
      await this.execute(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (err) {
      if (!this.finished) await this.execute(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => undefined);
      throw err;
    } finally {
      this.spDepth--;
    }
  }

  async commit(): Promise<void> {
    this.assertActive();
    await this.att.withLock(async () => {
      await this.att.call((st) => this.tra.commitAsync(st));
      this.finish();
    });
  }

  async rollback(): Promise<void> {
    this.assertActive();
    await this.att.withLock(async () => {
      await this.att.call((st) => this.tra.rollbackAsync(st));
      this.finish();
    });
  }

  private finish(): void {
    this.finished = true;
    this.releaseBlobs();
    this.att.untrackTransaction(this);
  }

  /**
   * @internal Roll back, ignoring errors, because the attachment is closing
   * (call under its lock). Afterwards the transaction is finished.
   */
  async abandon(): Promise<void> {
    if (this.finished) return;
    try {
      await this.att.call((st) => this.tra.rollbackAsync(st));
    } catch {
      try {
        this.tra.releaseSync(); // the detach (or the dead connection) ends it server-side
      } catch {
        /* already gone */
      }
    }
    this.finished = true;
    this.releaseBlobs();
  }

  async commitRetaining(): Promise<void> {
    this.assertActive();
    await this.att.withLock(() => this.att.call((st) => this.tra.commitRetainingAsync(st)));
  }

  async rollbackRetaining(): Promise<void> {
    this.assertActive();
    await this.att.withLock(() => this.att.call((st) => this.tra.rollbackRetainingAsync(st)));
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.finished) await this.rollback();
  }
}

/** A statement prepared once and executed many times (any transaction). */
export class NativePreparedStatement {
  private closed = false;
  private readonly generation: number;

  /** @internal */
  constructor(
    private readonly att: NativeAttachment,
    private readonly ns: NStatement,
    readonly sql: string,
    private readonly paramNames: string[],
  ) {
    this.generation = att.generation;
  }

  get inputs(): readonly NativeColumn[] {
    return this.ns.inputs;
  }

  get outputs(): readonly NativeColumn[] {
    return this.ns.outputs;
  }

  private bind(params: QueryParams): ParamValue[] {
    if (!isNamedParams(params)) return params;
    if (this.paramNames.length === 0) {
      if (isEmptyParamsObject(params)) return [];
      throw new FirebirdParamError(
        'a named-parameter object was passed but the prepared SQL has no @name markers — prepare with @name markers or pass a positional array',
      );
    }
    return bindNamedParams(this.paramNames, params);
  }

  private assertOpen(): void {
    if (this.closed) throw new FirebirdError('Prepared statement is closed');
    if (this.generation !== this.att.generation) throw new FirebirdError('Prepared statement is invalid: the attachment was reconnected');
  }

  async run<T = Row>(params: QueryParams = [], tx?: NativeTransaction, options?: QueryOptions): Promise<QueryResult<T>> {
    this.assertOpen();
    const values = this.bind(params);
    const q = options ?? {};
    if (tx) return (await this.att.withLock(() => this.att.executeStatement(tx, this.ns, values, q))) as QueryResult<T>;
    if (blobsMayProduceLazy(q.blobs ?? this.att.options.blobs)) {
      throw new FirebirdBlobError("lazy blob modes require an explicit transaction — pass a tx to stmt.run(params, tx, {blobs:'lazy'})");
    }
    return this.att.transaction(
      async (t) => (await this.att.withLock(() => this.att.executeStatement(t, this.ns, values, q))) as QueryResult<T>,
    );
  }

  async query<T = Row>(params: QueryParams = [], tx?: NativeTransaction, options?: QueryOptions): Promise<T[]> {
    return (await this.run<T>(params, tx, options)).rows;
  }

  async queryOne<T = Row>(params: QueryParams = [], tx?: NativeTransaction, options?: QueryOptions): Promise<T | undefined> {
    return (await this.run<T>(params, tx, options)).rows[0];
  }

  async execute(params: QueryParams = [], tx?: NativeTransaction, options?: QueryOptions): Promise<number> {
    return (await this.run(params, tx, options)).rowsAffected;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.generation === this.att.generation && this.att.isAlive) {
      await this.att.withLock(() => this.att.freeStatement(this.ns));
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Attach to an existing database through the Firebird client library. */
export function connect(options: NativeConnectInput): Promise<NativeAttachment> {
  return NativeAttachment.open(options, 'attach');
}

/** Create a database (remote, or a local/embedded file when `host` is omitted). */
export function createDatabase(options: NativeConnectInput): Promise<NativeAttachment> {
  return NativeAttachment.open(options, 'create');
}

