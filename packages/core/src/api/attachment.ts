import { Transport } from '../protocol/transport.js';
import { connectionTextCodec } from '../charset/decoder.js';
import { WireConnection } from '../protocol/wire.js';
import { performHandshake, type HandshakeResult } from '../protocol/handshake.js';
import { attachDatabase, createDatabase, detachDatabase, dropDatabase } from '../protocol/attach.js';
import { mergeTransactionOptions, startTransaction, type TransactionOptions } from '../protocol/transaction.js';
import {
  prepareInfo,
  streamRows,
  type QueryOptions,
  type QueryResult,
  type Row,
  type SessionContext,
} from './session.js';
import { FirebirdAuthError, FirebirdBlobError, FirebirdConnectionError, FirebirdError } from './errors.js';
import { executeImmediate } from '../protocol/statement.js';
import { throwIfAborted } from './cancel.js';
import { StatementCache } from './statement-cache.js';
import { InlineBlobCache } from './inline-cache.js';
import { PreparedStatement } from './prepared.js';
import { Transaction } from './transaction.js';
import { blobsMayProduceLazy, resolveOptions, type FirebirdConnectionOptions, type LegacyOptionAliases, type ResolvedOptions } from './options.js';
import { Op } from '../protocol/constants.js';
import {
  authMemoryKey,
  forgetAuthPlugin,
  preferPlugin,
  recallAuthPlugin,
  rememberAuthPlugin,
  resolveAuthPlugins,
} from '../protocol/negotiate.js';
import { executeScript, type ExecuteScriptOptions, type ScriptExecutionResult } from '../script/execute.js';
import { EventChannel, type EventListener } from '../events/events.js';
import { rewriteNamedParams, type QueryParams } from './named-params.js';
import { executeBatchStatement, type BatchOptions, type BatchResult, type BatchRows } from './batch.js';
import {
  connectTracer,
  queryTracer,
  traceQuery,
  traceStream,
  traceTransaction,
  transactionTracer,
  type ConnectMode,
  type ConnectTraceContext,
  type DiagnosticsConnectionInfo,
} from './diagnostics.js';

export type ConnectInput = FirebirdConnectionOptions & LegacyOptionAliases;

/** An open database attachment. Obtain via `connect()` or `createDatabase()`. */
export class Attachment {
  private detached = false;
  /** Set by the first `disconnect()`; later calls share it. */
  private closing: Promise<void> | null = null;
  private eventChannel: EventChannel | null = null;
  /** Serializes wire operations — one logical op at a time per connection. */
  private opChain: Promise<unknown> = Promise.resolve();
  /** Bumped by `reconnect()` — objects born before it refuse to run. */
  private currentGeneration = 0;
  /** Round trips accumulated on wires retired by `reconnect()`. */
  private roundTripsBase = 0;
  private currentWire: WireConnection;
  private currentHandshake: HandshakeResult;
  private currentDbHandle: number;
  private currentSession: SessionContext;
  private diagInfo: DiagnosticsConnectionInfo | null = null;

  private constructor(
    wire: WireConnection,
    readonly options: ResolvedOptions,
    handshake: HandshakeResult,
    dbHandle: number,
  ) {
    this.currentWire = wire;
    this.currentHandshake = handshake;
    this.currentDbHandle = dbHandle;
    this.currentSession = this.buildSession();
  }

  /** Wire connection currently in use (swapped by `reconnect()`). */
  get wire(): WireConnection {
    return this.currentWire;
  }

  /** Handshake of the current wire connection. */
  get handshake(): HandshakeResult {
    return this.currentHandshake;
  }

  /** Server-side database handle on the current connection. */
  get dbHandle(): number {
    return this.currentDbHandle;
  }

  /** @internal Connection descriptor for diagnostics_channel payloads (built on first use). */
  get diagnosticsInfo(): DiagnosticsConnectionInfo {
    return (this.diagInfo ??= {
      database: this.options.database,
      host: this.options.host,
      port: this.options.port,
      user: this.options.user,
      protocolVersion: this.currentHandshake.protocolVersion,
    });
  }

  /** @internal */
  get session(): SessionContext {
    return this.currentSession;
  }

  /**
   * Reconnect epoch: 0 until the first `reconnect()`, +1 per reconnect.
   * Transactions, prepared statements and lazy blobs remember the generation
   * they were created in and throw once it moves past them.
   */
  get generation(): number {
    return this.currentGeneration;
  }

  private buildSession(): SessionContext {
    const { currentWire: wire, options, currentHandshake: handshake } = this;
    // FB 5.0.2+ inline blobs (protocol ≥ 19): announce the size in every
    // op_execute, and route incoming op_inline_blob packets to a tx-scoped
    // cache that blob reads consult first (zero round trips on a hit).
    let inline: InlineBlobCache | null = null;
    if (handshake.protocolVersion >= 19 && options.maxInlineBlobSize > 0) {
      inline = new InlineBlobCache(options.maxBlobCacheSize);
      wire.inlineBlobSize = options.maxInlineBlobSize;
      wire.onInlineBlob = (txId, blobId, _info, data) => inline!.store(txId, blobId, data);
    }
    wire.text = connectionTextCodec({
      connectionCharset: options.charset,
      charsetNoneEncoding: options.charsetNoneEncoding,
      transcodeAdapter: options.transcodeAdapter,
      transliterations: options.transliterations,
    });
    return {
      wire,
      dbHandle: this.currentDbHandle,
      opts: options,
      cache: options.statementCacheSize > 0 ? new StatementCache(wire, options.statementCacheSize) : null,
      lock: (fn) => this.withLock(fn),
      inline: inline ?? undefined,
    };
  }

  /**
   * Packet flushes performed on this connection so far (≈ round trips).
   * Cumulative across `reconnect()`. Useful for performance assertions and
   * diagnostics.
   */
  get roundTrips(): number {
    return this.roundTripsBase + this.currentWire.flushCount;
  }

  /** @internal */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.catch(() => undefined);
    return next;
  }

  static async open(raw: ConnectInput, mode: 'attach' | 'create' = 'attach'): Promise<Attachment> {
    const opts = resolveOptions(raw);
    const open = async () => {
      const { wire, hs, handle } = await Attachment.establish(opts, mode);
      return new Attachment(wire, opts, hs, handle);
    };
    return connectTracer.hasSubscribers ? traceConnect(opts, mode, open, (att) => att) : open();
  }

  /**
   * Connect + handshake + attach/create from already-resolved options, with
   * the remembered auth plugin (per host:port + user) offered first. If that
   * reordered attempt fails authentication, forget it and retry ONCE in the
   * configured order — a remembered plugin never turns into a lockout.
   */
  private static async establish(
    opts: ResolvedOptions,
    mode: 'attach' | 'create',
  ): Promise<{ wire: WireConnection; hs: HandshakeResult; handle: number }> {
    const memoKey =
      opts.rememberAuthPlugin && opts.authPlugin === undefined ? authMemoryKey(opts.host, opts.port, opts.user) : null;
    const configured = resolveAuthPlugins(opts.authPlugin, opts.authPlugins);
    const hinted = memoKey ? preferPlugin(configured, recallAuthPlugin(memoKey)) : configured;
    const reordered = hinted[0] !== configured[0];
    let result: { wire: WireConnection; hs: HandshakeResult; handle: number };
    try {
      result = await Attachment.establishWith(opts, mode, hinted);
    } catch (err) {
      if (!reordered || !isAuthFailure(err)) throw err;
      forgetAuthPlugin(memoKey!);
      result = await Attachment.establishWith(opts, mode, configured);
    }
    if (memoKey) rememberAuthPlugin(memoKey, result.hs.pendingAuth?.plugin ?? result.hs.authPlugin);
    return result;
  }

  private static async establishWith(
    opts: ResolvedOptions,
    mode: 'attach' | 'create',
    authPlugins: readonly string[],
  ): Promise<{ wire: WireConnection; hs: HandshakeResult; handle: number }> {
    const transport = await Transport.connect({
      host: opts.host,
      port: opts.port,
      connectTimeoutMs: opts.connectTimeoutMs,
      socketTimeoutMs: opts.socketTimeoutMs,
      keepAlive: opts.keepAlive,
      keepAliveInitialDelayMs: opts.keepAliveInitialDelayMs,
    });
    const wire = new WireConnection(transport);
    try {
      // The connect deadline must cover the handshake + attach, not just the
      // TCP connect: a loaded server can accept the socket then stall on its
      // responses, which would otherwise hang the read forever.
      return await withTimeout(opts.connectTimeoutMs, `Handshake/attach to ${opts.host}:${opts.port}`, async () => {
        const hs = await performHandshake(wire, {
          database: opts.database,
          user: opts.user,
          password: opts.password,
          wireCrypt: opts.wireCrypt,
          wireCompression: opts.wireCompression,
          wireCryptPlugin: opts.wireCryptPlugin,
          authPlugins,
          srpSeed: opts.srpSeed,
        });
        const handle =
          mode === 'create'
            ? await createDatabase(wire, opts, hs.dpbAuthData, hs.pendingAuth)
            : await attachDatabase(wire, opts, hs.dpbAuthData, hs.pendingAuth);
        return { wire, hs, handle };
      });
    } catch (err) {
      wire.close();
      throw err;
    }
  }

  /**
   * Tear down the wire connection and re-attach to the same database with the
   * same options — on the SAME `Attachment` object, so every holder of the
   * reference (a pool, a script executor) keeps working. Everything created
   * before the reconnect is dead: `Transaction`s, `PreparedStatement`s, lazy
   * `Blob` handles and event listeners throw a clear "attachment was
   * reconnected" error when used (event listeners get an `'error'` event).
   * The statement cache and inline-blob cache start fresh; `roundTrips`
   * keeps counting cumulatively.
   *
   * If establishing the new connection fails, the attachment is left closed
   * (`isAlive` is false) but not detached — `reconnect()` can be retried.
   */
  async reconnect(): Promise<void> {
    if (this.detached) throw new Error('Attachment already closed');
    const work = () =>
      this.withLock(async () => {
        this.currentGeneration++;
        this.eventChannel?.closeAll(new Error('attachment was reconnected — event subscriptions are closed'));
        this.eventChannel = null;
        this.currentSession.inline?.clear();
        this.roundTripsBase += this.currentWire.flushCount;
        try {
          await detachDatabase(this.currentWire);
        } catch {
          // Connection already dead — reconnecting is exactly the cure.
        } finally {
          this.currentWire.close();
        }
        const { wire, hs, handle } = await Attachment.establish(this.options, 'attach');
        this.currentWire = wire;
        this.currentHandshake = hs;
        this.currentDbHandle = handle;
        this.currentSession = this.buildSession();
        this.diagInfo = null;
      });
    await (connectTracer.hasSubscribers ? traceConnect(this.options, 'reconnect', work, () => this) : work());
  }

  /** Negotiated protocol version (13 = FB3 … 16 = FB4/5). */
  get protocolVersion(): number {
    return this.handshake.protocolVersion;
  }

  get wireEncrypted(): boolean {
    return this.handshake.encrypted;
  }

  /** Negotiated wire-crypt plugin (Arc4/ChaCha/ChaCha64), or null. */
  get wireCryptPlugin(): string | null {
    return this.handshake.cryptPlugin;
  }

  /** Auth plugin the server accepted (Srp256, Srp or Legacy_Auth). */
  get authPlugin(): string {
    return this.handshake.pendingAuth?.plugin ?? this.handshake.authPlugin;
  }

  get wireCompressed(): boolean {
    return this.handshake.compressed;
  }

  /**
   * Start an explicit transaction. Options merge field-by-field over the
   * connection's `defaultTransaction` (see `FirebirdConnectionOptions`).
   */
  async startTransaction(options?: TransactionOptions): Promise<Transaction> {
    const merged = mergeTransactionOptions(this.options.defaultTransaction, options);
    const start = () => startTransaction(this.wire, this.dbHandle, merged);
    const handle = await (transactionTracer.hasSubscribers
      ? traceTransaction(this, 'start', undefined, merged, () => this.withLock(start), (h) => h)
      : this.withLock(start));
    return new Transaction(this, handle, merged);
  }

  /**
   * Run `fn` inside a transaction: commits on success, rolls back on error.
   */
  async transaction<T>(fn: (tx: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T> {
    const tx = await this.startTransaction(options);
    try {
      const result = await fn(tx);
      await tx.commit();
      return result;
    } catch (err) {
      if (!tx.isFinished) {
        try {
          await tx.rollback();
        } catch {
          /* surface the original error */
        }
      }
      throw err;
    }
  }

  /**
   * Run a single statement in its own transaction and return the rows.
   * Type rows via the generic: `db.query<{ ID: number }>('select id from t')`.
   * (Compile-time shaping only — no runtime validation.)
   */
  async query<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<T[]> {
    return (await this.run<T>(sql, params, options)).rows;
  }

  /**
   * Run a statement and return the FIRST row, or `undefined` when the result
   * is empty. The whole result set is still fetched — put `FIRST 1` (or a
   * unique predicate) in the SQL when the query could match many rows.
   */
  async queryOne<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<T | undefined> {
    return (await this.run<T>(sql, params, options)).rows[0];
  }

  /**
   * Prepare a statement for repeated execution (pinned outside the LRU
   * cache). Close it when done.
   */
  prepare(sql: string): Promise<PreparedStatement> {
    return queryTracer.hasSubscribers
      ? traceQuery(this, 'prepare', sql, undefined, undefined, () => this.prepareUntraced(sql))
      : this.prepareUntraced(sql);
  }

  private async prepareUntraced(sql: string): Promise<PreparedStatement> {
    // Rewrite @name → ? once, at prepare time; the ordered names let the
    // statement bind a named-params object on each run.
    const { sql: wireSql, names } = rewriteNamedParams(sql);
    const tx = await this.startTransaction();
    try {
      const info = await this.withLock(() => prepareInfo(this.session, tx.handle, wireSql));
      await tx.commit(); // statements outlive the preparing transaction
      return new PreparedStatement(this, info, sql, names);
    } catch (err) {
      if (!tx.isFinished) {
        try {
          await tx.rollback();
        } catch {
          /* surface the original error */
        }
      }
      throw err;
    }
  }

  /** Run a single statement in its own transaction; returns rows + count. */
  run<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<QueryResult<T>> {
    return queryTracer.hasSubscribers
      ? traceQuery(this, 'query', sql, params, undefined, () => this.runUntraced<T>(sql, params, options))
      : this.runUntraced<T>(sql, params, options);
  }

  private async runUntraced<T = Row>(sql: string, params: QueryParams, options?: QueryOptions): Promise<QueryResult<T>> {
    if (blobsMayProduceLazy(options?.blobs ?? this.options.blobs)) {
      throw new FirebirdBlobError(
        "lazy blob modes ('lazy', 'lazy-binary', 'lazy-text') require an explicit transaction or a stream — use db.transaction(tx => tx.query(…, {blobs:…})) or db.queryStream(…, {blobs:…}), or override with {blobs:'eager'}",
      );
    }
    throwIfAborted(options?.signal);
    const tx = await this.startTransaction();
    try {
      // Through tx.run (not raw runStatement) so a read-only default
      // transaction can auto-upgrade + replay one-shot writes.
      const result = await tx.runUntraced<T>(sql, params, options);
      throwIfAborted(options?.signal); // aborted after the statement: roll back, don't commit
      await tx.commit();
      return result;
    } catch (err) {
      if (!tx.isFinished) {
        try {
          await tx.rollback();
        } catch {
          /* surface the original error */
        }
      }
      throw err;
    }
  }

  /** Run a single statement in its own transaction; returns affected count. */
  async execute(sql: string, params: QueryParams = [], options?: QueryOptions): Promise<number> {
    return (await this.run(sql, params, options)).rowsAffected;
  }

  /**
   * Run one DML statement against MANY parameter rows in bulk via the wire
   * batch API (Firebird 4+): all rows travel to the server in one round trip
   * per ~8 MiB cycle, instead of one per row. Runs in its own transaction —
   * committed on success (with `continueOnError`, the successful rows).
   *
   * Rows are positional arrays or `@name` objects; the connection must not
   * be used for other statements while an async `rows` source is consumed.
   *
   * ```ts
   * const r = await db.executeBatch(
   *   'insert into orders (id, total) values (?, ?)',
   *   [[1, '9.99'], [2, '15.00'], [3, '7.50']],
   * );
   * r.rowsAffected; // 3
   * ```
   */
  executeBatch(sql: string, rows: BatchRows, options?: BatchOptions): Promise<BatchResult> {
    return queryTracer.hasSubscribers
      ? traceQuery(this, 'batch', sql, undefined, undefined, () => this.executeBatchUntraced(sql, rows, options))
      : this.executeBatchUntraced(sql, rows, options);
  }

  private async executeBatchUntraced(sql: string, rows: BatchRows, options?: BatchOptions): Promise<BatchResult> {
    // Batch is DML by contract — never read-only, even under a read-only
    // defaultTransaction (batches are not upgrade-replayed).
    const tx = await this.startTransaction({ readOnly: false });
    try {
      const result = await this.withLock(() => executeBatchStatement(this.session, tx.handle, sql, rows, options));
      await tx.commit();
      return result;
    } catch (err) {
      if (!tx.isFinished) {
        try {
          await tx.rollback();
        } catch {
          /* surface the original error */
        }
      }
      throw err;
    }
  }

  /**
   * Stream rows lazily in its own transaction (committed when iteration ends,
   * rolled back on error or early break). Rows arrive in adaptively-sized
   * batches; the next fetch only fires as you consume — backpressure-friendly
   * for large result sets. Do not run other statements on THIS connection
   * while iterating; use a separate connection (or the pool) for concurrency.
   *
   * ```ts
   * for await (const row of db.queryStream('select * from big_table')) { … }
   * ```
   */
  /**
   * Parse and execute a multi-statement Firebird script (handles `SET TERM`,
   * PSQL bodies, comments, strings). See `ExecuteScriptOptions` for
   * transaction scoping and error handling.
   */
  executeScript(script: string, options?: ExecuteScriptOptions): Promise<ScriptExecutionResult> {
    return queryTracer.hasSubscribers
      ? traceQuery(this, 'script', script, undefined, undefined, () => executeScript(this, script, options))
      : executeScript(this, script, options);
  }

  /**
   * Subscribe to Firebird `POST_EVENT` notifications. Returns a started
   * `EventListener` (an EventEmitter): `.on(name, count => …)` per event,
   * `.on('post', (name, count) => …)` for any, `.on('error', …)`. Call
   * `.close()` when done. Uses a separate async channel, so it does not block
   * queries on this connection.
   *
   * ```ts
   * const ev = await db.events(['order_placed']);
   * ev.on('order_placed', (count) => refresh());
   * ```
   */
  async events(names: string[]): Promise<EventListener> {
    if (this.detached) throw new Error('Attachment already closed');
    if (names.length === 0) throw new Error('events() requires at least one event name');
    this.eventChannel ??= new EventChannel(this, this.options.host);
    return this.eventChannel.subscribe(names);
  }

  /** @internal Called by a channel when it shuts down or fails. */
  detachEventChannel(channel: EventChannel): void {
    // A replacement may already be installed — only forget the one that died.
    if (this.eventChannel === channel) this.eventChannel = null;
  }

  queryStream<T = Row>(sql: string, params: QueryParams = [], options?: QueryOptions): AsyncGenerator<T> {
    const rows = this.queryStreamUntraced<T>(sql, params, options);
    return queryTracer.hasSubscribers ? traceStream(this, sql, params, undefined, rows) : rows;
  }

  private async *queryStreamUntraced<T = Row>(sql: string, params: QueryParams, options?: QueryOptions): AsyncGenerator<T> {
    throwIfAborted(options?.signal);
    const tx = await this.startTransaction();
    let ok = false;
    try {
      yield* streamRows(this.session, tx.handle, sql, params, (fn) => this.withLock(fn), {
        query: options ?? {},
        txAlive: () => !tx.isFinished && this.isAlive,
      }) as AsyncGenerator<T>;
      ok = true;
    } finally {
      if (!tx.isFinished) {
        try {
          if (ok) await tx.commit();
          else await tx.rollback();
        } catch {
          /* surface the original outcome */
        }
      }
    }
  }

  /** True while the connection is usable (socket open, not detached). */
  get isAlive(): boolean {
    return !this.detached && this.wire.transport.isOpen && !this.wire.broken;
  }

  /** Cheap liveness check via op_ping (one round trip). */
  async ping(): Promise<void> {
    await this.withLock(async () => {
      this.wire.writer.int32(Op.ping);
      this.wire.flush();
      await this.wire.readResponse();
    });
  }

  /**
   * Drop every cached prepared statement and release the server handles NOW
   * (the deferred op_free_statements ride one op_ping round trip). Prepared
   * statements pin table metadata, so run this before DDL like
   * `recreate table` — otherwise it fails with "object ... is in use".
   */
  async clearStatementCache(): Promise<void> {
    const cache = this.session.cache;
    if (!cache || cache.size === 0) return;
    await this.withLock(async () => {
      cache.clear(); // queues one deferred op_free_statement per handle
      this.wire.writer.int32(Op.ping);
      this.wire.flush(); // the deferred frees ride this packet
      await this.wire.readResponse();
    });
  }

  /** True when the server supports `ALTER SESSION RESET` (Firebird 4+, protocol >= 16). */
  get supportsSessionReset(): boolean {
    return this.protocolVersion >= 16;
  }

  /**
   * `ALTER SESSION RESET` (Firebird 4+), in one round trip and outside any
   * transaction: clears context variables (`rdb$set_context('USER_SESSION',
   * …)`), the contents of session-scoped GTTs, the role, the session time
   * zone, `SET BIND` coercions and session/statement timeouts back to their
   * values at attach, and runs the database's ON DISCONNECT then ON CONNECT
   * triggers. Prepared statements (and this connection's statement cache)
   * survive.
   *
   * Fails while a transaction is open on the connection ("Cannot reset user
   * session / There are open transactions"), leaving the session unchanged.
   * A failure inside the reset itself shuts the attachment down (SQLSTATE
   * 08003, `isAlive` false). With `clearStatementCache`, the cached
   * statements are freed in the same packet.
   */
  async resetSession(options?: { clearStatementCache?: boolean }): Promise<void> {
    if (!this.supportsSessionReset) {
      throw new FirebirdError(
        `ALTER SESSION RESET needs Firebird 4 or later; this server speaks wire protocol ${this.protocolVersion} (Firebird 3)`,
      );
    }
    await this.withLock(async () => {
      // The deferred op_free_statements ride the reset's packet.
      if (options?.clearStatementCache) this.session.cache?.clear();
      await executeImmediate(this.wire, 0, 'ALTER SESSION RESET');
    });
  }

  /** `await using db = await connect(…)` → disconnects at scope exit. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.disconnect();
  }

  /**
   * Detach and close. Waits for the operation currently on the wire (the
   * protocol is strictly request/response, so a detach racing it would steal
   * its reply and strand the caller); work issued afterwards is rejected.
   *
   * With `timeoutMs`, that wait is bounded: if the running operation and the
   * detach have not finished in time (a runaway query, a dead peer), the
   * socket is closed — the running operation rejects with "Connection
   * closed" and the server rolls back the attachment's open work when it
   * notices the dropped connection. Calling again while a disconnect is in
   * progress returns the same promise.
   */
  disconnect(options?: { timeoutMs?: number }): Promise<void> {
    if (this.closing) return this.closing;
    if (this.detached) return Promise.resolve();
    this.detached = true;
    this.eventChannel?.closeAll();
    this.eventChannel = null;
    const work = this.withLock(async () => {
      this.session.inline?.clear();
      try {
        await detachDatabase(this.wire);
      } catch {
        // Connection already dead — closing the socket is all that's left.
      } finally {
        this.wire.close();
      }
    });
    const timeoutMs = options?.timeoutMs ?? 0;
    this.closing = timeoutMs > 0 ? boundedClose(work, timeoutMs, () => this.wire.close()) : work;
    return this.closing;
  }

  /**
   * Close the socket NOW, without a detach round trip and without waiting
   * for the operation on the wire — the hard half of `disconnect({ timeoutMs
   * })`. The running operation (if any) rejects with "Connection closed";
   * the server rolls back the attachment's open work when it notices the
   * dropped connection. Synchronous and idempotent; `isAlive` is false
   * afterwards and a later `disconnect()` resolves at once.
   *
   * Used by the pool to drop a connection whose liveness check did not
   * answer within `validateTimeoutMs` (a graceful disconnect would queue
   * behind that unanswered request and hang just the same).
   */
  destroy(): void {
    this.detached = true;
    this.eventChannel?.closeAll();
    this.eventChannel = null;
    this.wire.close();
  }

  /** Drops the attached database file on the server, then closes. */
  async dropDatabase(): Promise<void> {
    if (this.detached) throw new Error('Attachment already closed');
    this.detached = true;
    this.eventChannel?.closeAll();
    this.eventChannel = null;
    await this.withLock(async () => {
      try {
        await dropDatabase(this.wire, this.dbHandle);
      } finally {
        this.wire.close();
      }
    });
  }
}

/** Trace a connect/create/reconnect; `attOf` maps the result to the attachment. */
function traceConnect<R>(
  opts: ResolvedOptions,
  mode: ConnectMode,
  fn: () => Promise<R>,
  attOf: (r: R) => Attachment,
): Promise<R> {
  const ctx: ConnectTraceContext = { mode, database: opts.database, host: opts.host, port: opts.port, user: opts.user };
  return connectTracer.tracePromise(async () => {
    const r = await fn();
    const att = attOf(r);
    ctx.connection = att.diagnosticsInfo;
    ctx.roundTrips = att.wire.flushCount;
    return r;
  }, ctx);
}

/**
 * Wait for `work` at most `ms`; then force-close (which rejects the pending
 * read, so the op chain — and `work` — finish promptly) and wait for it.
 */
async function boundedClose(work: Promise<void>, ms: number, forceClose: () => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      forceClose();
      resolve();
    }, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([work, expired]);
    await work;
  } finally {
    clearTimeout(timer);
  }
}

/** Reject if `fn` doesn't settle within `ms` (covers stalled server responses). */
async function withTimeout<T>(ms: number, label: string, fn: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new FirebirdConnectionError(`${label} timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([fn(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function connect(options: ConnectInput): Promise<Attachment> {
  return Attachment.open(options, 'attach');
}

export function create(options: ConnectInput): Promise<Attachment> {
  return Attachment.open(options, 'create');
}

/** isc_login (jrd.h msg 152) and isc_login_error (msg 786, "Error occurred during login"). */
const LOGIN_CODES = new Set([335544472, 335545106]);

/** An authentication refusal (vs network/timeout/other failures). */
function isAuthFailure(err: unknown): boolean {
  return (
    err instanceof FirebirdAuthError ||
    (err instanceof FirebirdError && err.gdsCode !== undefined && LOGIN_CODES.has(err.gdsCode))
  );
}
