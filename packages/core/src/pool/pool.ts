import { connect as coreConnect, type Attachment, type ConnectInput } from '../api/attachment.js';
import { FirebirdError } from '../api/errors.js';
import type { Transaction } from '../api/transaction.js';
import type { TransactionOptions } from '../protocol/transaction.js';
import type { QueryResult, Row } from '../api/session.js';
import type { QueryParams } from '../api/named-params.js';
import {
  poolAcquireTracer,
  poolReleaseChannel,
  type DiagnosticsConnectionInfo,
  type PoolAcquireTraceContext,
  type PoolReleaseMessage,
} from '../api/diagnostics.js';
import { runSharedSnapshot, type SharedSnapshot, type SharedSnapshotOptions } from './snapshot.js';

/**
 * What the pool needs from a connection — derived from what `Pool` actually
 * calls, nothing more. Core's wire `Attachment` and `@fast-firebird/native`'s
 * `NativeAttachment` both satisfy it structurally; any other implementation
 * can be pooled through `createPool(options, connect)`.
 *
 * Optional members degrade as documented on each one.
 */
export interface PoolableConnection {
  /** False once the connection is detached or known broken: the pool discards it instead of reusing it. */
  readonly isAlive: boolean;
  /** Liveness round trip, used by `validateOnAcquire`. */
  ping(): Promise<void>;
  /**
   * Drop the connection NOW, without waiting for the operation in flight
   * (synchronous, idempotent, must not throw). The pool calls it when a
   * liveness check (`ping` on acquire, `resetSession` on release) does not
   * answer within `validateTimeoutMs`: a graceful `disconnect()` would queue
   * behind that unanswered request. Core's `Attachment` closes its socket;
   * native's `NativeAttachment` can only abandon (see its `destroy`).
   * Absent: the pool falls back to a background `disconnect()`.
   */
  destroy?(): void;
  /** `timeoutMs` comes from `pool.close({ timeoutMs })`; an implementation may ignore it. */
  disconnect(options?: { timeoutMs?: number }): Promise<void>;
  /** Free every cached prepared statement now (`statementCache: 'clear-on-release'`, `pool.clearStatementCaches()`). */
  clearStatementCache(): Promise<void>;
  query<T = Row>(sql: string, params?: QueryParams): Promise<T[]>;
  queryOne<T = Row>(sql: string, params?: QueryParams): Promise<T | undefined>;
  run<T = Row>(sql: string, params?: QueryParams): Promise<QueryResult<T>>;
  execute(sql: string, params?: QueryParams): Promise<number>;
  /** Shape is implementation-defined; `pool.executeBatch` forwards to it with the same signature. */
  executeBatch(sql: string, rows: never, options?: never): Promise<unknown>;
  /** The transaction type is taken from `startTransaction`'s result (see `PoolTransaction`). */
  startTransaction(options?: TransactionOptions): Promise<unknown>;
  transaction<T>(fn: TransactionCallback<T>, options?: TransactionOptions): Promise<T>;
  /**
   * `ALTER SESSION RESET` for `resetOnRelease`. A connection without it
   * cannot be pooled with `resetOnRelease: true`: the pool refuses to open
   * connections (the first acquire rejects) rather than leak session state.
   */
  resetSession?(options?: { clearStatementCache?: boolean }): Promise<void>;
  /** `false` makes the pool refuse `resetOnRelease` for this server (Firebird 3). Absent = trust `resetSession`. */
  readonly supportsSessionReset?: boolean;
  /** Shown in the `resetOnRelease` refusal message. */
  readonly protocolVersion?: number;
  /**
   * Connection descriptor for the `fast-firebird:pool:*` diagnostics
   * channels. Absent: the pool describes the connection from its own options
   * (`protocolVersion: 0`).
   */
  readonly diagnosticsInfo?: DiagnosticsConnectionInfo;
}

/**
 * A transaction callback whose parameter type is left to the implementation:
 * declared as a method so it is checked bivariantly, which lets
 * `(tx: Transaction) => …` and `(tx: NativeTransaction) => …` both fit.
 */
type TransactionCallback<T> = { bivariant(tx: unknown): Promise<T> }['bivariant'];

/** The transaction type a pooled connection hands out (`Transaction` for core, `NativeTransaction` for native). */
export type PoolTransaction<C extends PoolableConnection> = Awaited<ReturnType<C['startTransaction']>>;

/** Opens one pooled connection. Receives the pool's whole options object (pool settings included). */
export type PoolConnector<C extends PoolableConnection, O> = (options: O) => Promise<C>;

/** Where the pool connects — read only for diagnostics payloads. */
export interface PoolTarget {
  database?: string;
  host?: string;
  port?: number;
}

/** Pool behaviour knobs, independent of how connections are opened. */
export interface PoolSettings {
  /** Connections kept warm even when idle. Default 0. */
  min?: number;
  /** Hard ceiling on open connections. Default 10. */
  max?: number;
  /** Max wait for a free connection before rejecting. Default 30000ms. */
  acquireTimeoutMs?: number;
  /** Idle connections above `min` are closed after this long. Default 60000ms. */
  idleTimeoutMs?: number;
  /** op_ping each connection on acquire; discard & replace if it fails. Default true. */
  validateOnAcquire?: boolean;
  /**
   * Upper bound on a pool liveness check: the ping on acquire
   * (`validateOnAcquire`) and the session reset on release
   * (`resetOnRelease`). A connection that has not answered in time is
   * treated as dead — typically a half-open TCP connection (server gone, NAT
   * entry dropped, no RST), whose requests would otherwise wait until
   * `socketTimeoutMs` (default: forever). It is dropped at once with its
   * `destroy()` and never lent; `acquire()` moves on to the next idle
   * connection or opens a new one (subject to `max` and `acquireTimeoutMs`).
   * `0` = no limit. Default 5000ms.
   *
   * With `resetOnRelease` the bound covers the whole `ALTER SESSION RESET`,
   * including the database's ON DISCONNECT / ON CONNECT triggers: raise it
   * if those triggers legitimately take longer.
   *
   * `@fast-firebird/native`: the client library's ping cannot be cancelled,
   * so a timed-out connection is ABANDONED rather than closed — the pool
   * stops waiting and never lends it, but the blocked fbclient call keeps
   * its native handle and a libuv worker thread busy until the OS gives up
   * on the TCP connection; the detach runs (in the background) only after
   * that. See the native guide, "Known limitations".
   */
  validateTimeoutMs?: number;
  /**
   * Skip that ping when the connection came back to the pool less than this
   * many ms ago: a connection in steady use was just proven alive by its last
   * operation, so busy pools save one round trip per checkout. A connection
   * that dropped in that window fails its first operation instead of being
   * replaced at acquire. `0` pings on every acquire. Default 1000ms.
   * (pgbouncer's `server_check_delay` and HikariCP's alive-bypass window work
   * the same way.)
   */
  validateAfterIdleMs?: number;
  /**
   * What happens to a connection's statement cache when it returns to the
   * pool:
   *  - `'keep'` (default): cached prepared statements survive checkouts —
   *    each physical connection converges on the app's hot statement set, so
   *    later borrowers reuse warm statements (one round trip, no re-prepare);
   *  - `'clear-on-release'`: the cache is emptied at every release and the
   *    server handles are freed (DDL-friendly; the price is a re-prepare for
   *    every statement on the next checkout). How the unpinning actually
   *    works: while compiled statements exist, their attachment REFUSES to
   *    give up its relation locks, so DDL elsewhere blocks for its whole
   *    lock wait ("object in use"). Freeing them makes the attachment yield
   *    on demand — a WAITING `recreate`/`alter`/`drop` (any `wait`,
   *    including the 10s default) then proceeds in milliseconds. A
   *    `wait: false` DDL never asks the holder to yield and may still
   *    report "object in use"; only disconnection releases everything
   *    unconditionally.
   */
  statementCache?: 'keep' | 'clear-on-release';
  /**
   * Run `ALTER SESSION RESET` (Firebird 4+) on every connection that comes
   * back to the pool, before it is parked or handed to a waiter, so no
   * session state leaks to the next borrower: context variables
   * (`rdb$set_context('USER_SESSION', …)`), session GTT rows, `SET ROLE`,
   * `SET TIME ZONE`, `SET BIND`, `SET STATEMENT TIMEOUT`. Costs one round
   * trip per release, off the borrower's path; prepared statements survive,
   * and the reset doubles as the liveness check (no borrow ping right after).
   * A connection whose reset fails — typically a transaction left open — is
   * discarded instead of reused. Firebird 3 has no such statement: the pool
   * refuses to open connections there (the first acquire rejects). Default
   * false.
   */
  resetOnRelease?: boolean;
}

/** Options for a pool of core (wire protocol) connections: connect options plus pool settings. */
export interface PoolOptions extends ConnectInput, PoolSettings {}

export interface PoolStats {
  total: number;
  idle: number;
  inUse: number;
  pending: number;
}

interface IdleEntry<C> {
  conn: C;
  since: number;
}

/**
 * Settle with `true` if `work` resolves within `ms`, `false` once `ms`
 * elapses first; reject if `work` rejects in time. A late settlement of
 * `work` is absorbed (no unhandled rejection). `ms <= 0`: no bound. The
 * timer is unref'd and cleared on the normal path.
 */
function settleWithin(work: Promise<void>, ms: number): Promise<boolean> {
  if (ms <= 0) return work.then(() => true);
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    work.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Drop a connection without waiting for its pending request (see `PoolableConnection.destroy`). */
function destroyConnection(conn: PoolableConnection): void {
  if (typeof conn.destroy === 'function') {
    try {
      conn.destroy();
    } catch {
      // Dropping is all that matters.
    }
    return;
  }
  void conn.disconnect().catch(() => undefined);
}

interface Waiter<C> {
  resolve: (conn: C) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Drop a borrowed connection's statement cache without a round trip of its own. */
function dropCacheLazily(conn: PoolableConnection): void {
  // Core's wire Attachment: clearing queues deferred frees that ride the next
  // packet (zero extra round trips). Other connections: their own async
  // clear, which they serialize behind the borrower's operations.
  const cache = (conn as { session?: { cache?: { clear(): void } | null } }).session?.cache;
  if (cache) cache.clear();
  else if (!('session' in conn)) void conn.clearStatementCache().catch(() => undefined);
}

/**
 * A pool of Firebird connections. Each pooled connection is a full
 * `Attachment` with its own statement cache, so warm statements survive
 * across `acquire`/`release` cycles for a given physical connection —
 * unless `statementCache: 'clear-on-release'` opts out (DDL-friendly mode).
 * Acquire is LIFO (most recently released first), so the warmest cache is
 * always the one handed out next.
 *
 * Generic over the connection type: `new Pool(options)` pools core's wire
 * `Attachment`; `new Pool(options, connect)` pools whatever `connect` opens
 * (e.g. `@fast-firebird/native`'s `NativeAttachment`, via its `createPool`).
 */
export class Pool<C extends PoolableConnection = Attachment, O extends PoolSettings & PoolTarget = PoolOptions> {
  private readonly idle: IdleEntry<C>[] = [];
  private readonly inUse = new Set<C>();
  private readonly waiters: Waiter<C>[] = [];
  private readonly min: number;
  private readonly max: number;
  private readonly acquireTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly validateOnAcquire: boolean;
  private readonly validateAfterIdleMs: number;
  private readonly validateTimeoutMs: number;
  private readonly statementCacheMode: 'keep' | 'clear-on-release';
  private readonly resetOnRelease: boolean;
  /** Released connections whose session reset is still running (count toward `max`). */
  private readonly resetting = new Set<C>();
  private pendingCreates = 0;
  /** The subset of `pendingCreates` started on behalf of queued waiters. */
  private waiterCreates = 0;
  private closed = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Checkout times, recorded only while a diagnostics subscriber listens. */
  private readonly checkedOutAt = new WeakMap<C, number>();
  private readonly connector: PoolConnector<C, O>;
  /** Built on first use: diagnostics descriptor for connections without `diagnosticsInfo`. */
  private fallbackInfo: DiagnosticsConnectionInfo | undefined;

  /**
   * @param connect opens one connection; default: core's wire `connect`
   *   (then `C` must be `Attachment` — use the default type parameters).
   */
  constructor(
    private readonly options: O,
    connect?: PoolConnector<C, O>,
  ) {
    this.connector = connect ?? (coreConnect as unknown as PoolConnector<C, O>);
    this.min = Math.max(0, options.min ?? 0);
    this.max = Math.max(1, options.max ?? 10);
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 30_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
    this.validateOnAcquire = options.validateOnAcquire ?? true;
    this.validateAfterIdleMs = Math.max(0, options.validateAfterIdleMs ?? 1000);
    this.validateTimeoutMs = Math.max(0, options.validateTimeoutMs ?? 5000);
    this.statementCacheMode = options.statementCache ?? 'keep';
    this.resetOnRelease = options.resetOnRelease ?? false;
  }

  /** Physical connections that exist or are being created. */
  private get size(): number {
    return this.idle.length + this.inUse.size + this.resetting.size + this.pendingCreates;
  }

  /** `inUse` includes released connections whose session reset is still running. */
  stats(): PoolStats {
    const inUse = this.inUse.size + this.resetting.size;
    return { total: this.idle.length + inUse, idle: this.idle.length, inUse, pending: this.waiters.length };
  }

  /** Warm the pool up to `min` connections. Optional — acquire is lazy anyway. */
  async warmup(): Promise<void> {
    const need = Math.max(0, this.min - this.size);
    await Promise.all(Array.from({ length: need }, () => this.createInto()));
    this.ensureSweep();
  }

  private async createInto(): Promise<void> {
    this.pendingCreates++;
    try {
      const conn = await this.newConnection();
      if (this.closed) {
        void conn.disconnect().catch(() => undefined);
        return;
      }
      this.idle.push({ conn, since: Date.now() });
    } finally {
      this.pendingCreates--;
    }
  }

  private async newConnection(): Promise<C> {
    const conn = await this.connector(this.options);
    if (this.resetOnRelease && (typeof conn.resetSession !== 'function' || conn.supportsSessionReset === false)) {
      // Silently skipping the reset would leak session state between
      // borrowers — exactly what the option promises to prevent.
      void conn.disconnect().catch(() => undefined);
      throw new FirebirdError(
        typeof conn.resetSession !== 'function'
          ? 'resetOnRelease is not supported by this connection type (it has no resetSession()) — drop the option'
          : `resetOnRelease needs Firebird 4 or later (ALTER SESSION RESET); this server speaks wire protocol ${conn.protocolVersion} (Firebird 3) — drop the option for this server`,
      );
    }
    return conn;
  }

  private infoOf(conn: C): DiagnosticsConnectionInfo {
    return (
      conn.diagnosticsInfo ??
      (this.fallbackInfo ??= {
        database: this.options.database ?? '',
        host: this.options.host ?? '',
        port: this.options.port ?? 0,
        user: (this.options as { user?: string }).user ?? '',
        protocolVersion: 0,
      })
    );
  }

  /**
   * Open connections for queued waiters while there is spare capacity. Needed
   * whenever a slot frees up WITHOUT a reusable connection coming back (a dead
   * one was discarded, a connect failed) — no release would ever wake them.
   */
  private serveWaiters(): void {
    while (!this.closed && this.waiters.length > this.waiterCreates && this.size < this.max) {
      this.pendingCreates++;
      this.waiterCreates++;
      void this.createForWaiter();
    }
  }

  private async createForWaiter(): Promise<void> {
    let conn: C | null = null;
    let failure: Error | null = null;
    try {
      conn = await this.newConnection();
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }
    this.pendingCreates--;
    this.waiterCreates--;
    if (conn) {
      // Next waiter, else idle; discarded if the pool closed meanwhile. A
      // brand-new session needs no reset, so this skips release().
      if (this.closed) {
        void conn.disconnect().catch(() => undefined);
        return;
      }
      this.park(conn, false);
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(failure!);
    }
    this.serveWaiters();
  }

  private ensureSweep(): void {
    if (this.sweepTimer || this.idleTimeoutMs <= 0) return;
    this.sweepTimer = setInterval(() => this.sweepIdle(), Math.max(1000, this.idleTimeoutMs / 2));
    this.sweepTimer.unref?.();
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (let i = this.idle.length - 1; i >= 0; i--) {
      const total = this.idle.length + this.inUse.size;
      if (total <= this.min) break;
      const entry = this.idle[i]!;
      if (now - entry.since >= this.idleTimeoutMs || !entry.conn.isAlive) {
        this.idle.splice(i, 1);
        void entry.conn.disconnect().catch(() => undefined);
      }
    }
    if (this.idle.length === 0 && this.inUse.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /** Borrow a connection. Remember to `release` it (prefer `use`). */
  acquire(): Promise<C> {
    return poolAcquireTracer.hasSubscribers ? this.tracedAcquire() : this.acquireUntraced();
  }

  private tracedAcquire(): Promise<C> {
    const ctx: PoolAcquireTraceContext = {
      database: this.options.database ?? '',
      // Core's wire defaults; a custom connector without `host` opens locally.
      host: this.options.host ?? (this.connector === (coreConnect as unknown) ? '127.0.0.1' : ''),
      port: this.options.port ?? (this.connector === (coreConnect as unknown) ? 3050 : 0),
      max: this.max,
    };
    const t0 = performance.now();
    return poolAcquireTracer.tracePromise(async () => {
      try {
        const conn = await this.acquireUntraced(ctx);
        ctx.connection = this.infoOf(conn);
        ctx.stats = this.stats();
        this.checkedOutAt.set(conn, performance.now());
        return conn;
      } finally {
        ctx.waitMs = performance.now() - t0;
      }
    }, ctx);
  }

  private async acquireUntraced(trace?: PoolAcquireTraceContext): Promise<C> {
    if (this.closed) throw new Error('Pool is closed');
    this.ensureSweep();

    for (;;) {
      const entry = this.idle.pop();
      if (!entry) break;
      // Reserve the slot in `inUse` BEFORE the async validation, otherwise
      // concurrent acquires undercount capacity during the ping await and
      // overshoot `max`.
      this.inUse.add(entry.conn);
      if (!entry.conn.isAlive) {
        this.inUse.delete(entry.conn);
        void entry.conn.disconnect().catch(() => undefined);
        continue;
      }
      if (this.validateOnAcquire && Date.now() - entry.since >= this.validateAfterIdleMs) {
        let answered: boolean;
        try {
          answered = await settleWithin(entry.conn.ping(), this.validateTimeoutMs);
        } catch {
          this.inUse.delete(entry.conn);
          void entry.conn.disconnect().catch(() => undefined);
          if (this.closed) break;
          continue;
        }
        if (!answered) {
          // No answer within validateTimeoutMs: presumed half-open. Drop it
          // hard (a graceful detach would queue behind the unanswered ping);
          // its slot is free again and this acquire moves on.
          this.inUse.delete(entry.conn);
          destroyConnection(entry.conn);
          if (trace) trace.validateTimeouts = (trace.validateTimeouts ?? 0) + 1;
          if (this.closed) break;
          continue;
        }
      }
      if (this.closed) break; // close() already disconnected it
      return entry.conn;
    }
    if (this.closed) throw new Error('Pool is closed');

    if (this.size < this.max) {
      this.pendingCreates++;
      try {
        const conn = await this.newConnection();
        if (this.closed) {
          void conn.disconnect().catch(() => undefined);
          throw new Error('Pool is closed');
        }
        this.inUse.add(conn);
        return conn;
      } finally {
        this.pendingCreates--;
        this.serveWaiters(); // a failed connect frees its slot
      }
    }

    // At capacity: wait for a release.
    return new Promise<C>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out acquiring a pooled connection after ${this.acquireTimeoutMs}ms`));
      }, this.acquireTimeoutMs);
      timer.unref?.();
      this.waiters.push({ resolve, reject, timer });
    });
  }

  /** Return a borrowed connection to the pool (or discard if unhealthy). */
  release(conn: C): void {
    if (!this.inUse.delete(conn)) return; // not ours / double release
    if (poolReleaseChannel.hasSubscribers) this.publishRelease(conn);
    if (this.closed || !conn.isAlive) {
      void conn.disconnect().catch(() => undefined);
      this.serveWaiters();
      return;
    }
    if (this.resetOnRelease) {
      this.resetThenPark(conn);
      return;
    }
    this.park(conn, this.statementCacheMode === 'clear-on-release');
  }

  private publishRelease(conn: C): void {
    const at = this.checkedOutAt.get(conn);
    this.checkedOutAt.delete(conn);
    const stats = this.stats();
    // Out of `inUse` already but not parked yet: count it as still in use.
    stats.inUse++;
    stats.total++;
    const msg: PoolReleaseMessage = { connection: this.infoOf(conn), stats };
    if (at !== undefined) msg.heldMs = performance.now() - at;
    poolReleaseChannel.publish(msg);
  }

  /**
   * Session reset before reuse. The connection is in neither `idle` nor
   * `inUse` meanwhile (so it can be neither borrowed nor released twice) but
   * still counts toward `max`. A cache clear rides the reset's packet.
   */
  private resetThenPark(conn: C): void {
    this.resetting.add(conn);
    const clear = this.statementCacheMode === 'clear-on-release';
    // newConnection() refused connections without resetSession.
    settleWithin(conn.resetSession!({ clearStatementCache: clear }), this.validateTimeoutMs).then(
      (answered) => {
        this.resetting.delete(conn);
        if (!answered) {
          // The reset doubles as the liveness check: no answer in time →
          // presumed half-open, dropped hard like a timed-out acquire ping.
          destroyConnection(conn);
          this.serveWaiters();
          return;
        }
        if (this.closed || !conn.isAlive) {
          void conn.disconnect().catch(() => undefined);
          this.serveWaiters();
          return;
        }
        this.park(conn, false);
      },
      () => {
        // Open transaction, dead connection, failed reset: never reuse it.
        this.resetting.delete(conn);
        void conn.disconnect().catch(() => undefined);
        this.serveWaiters();
      },
    );
  }

  /** Hand a healthy connection to the next waiter, else park it idle. */
  private park(conn: C, clear: boolean): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      // Hand-off to a waiter: drop the entries now — the deferred frees ride
      // the first packet the next borrower sends (zero extra round trips).
      if (clear) dropCacheLazily(conn);
      clearTimeout(waiter.timer);
      this.inUse.add(conn);
      waiter.resolve(conn);
      return;
    }
    // Parking idle: flush the frees NOW (one background ping). A parked
    // connection sends no packets, so merely queueing the frees would keep
    // the server handles — and their metadata pins — alive until the next
    // checkout, defeating the mode's purpose. The op lock serializes this
    // ping before whatever the next acquirer runs.
    if (clear) void conn.clearStatementCache().catch(() => undefined);
    this.idle.push({ conn, since: Date.now() });
  }

  /**
   * Clear the statement cache on every pooled connection. Idle connections
   * release their server handles immediately (one ping each, in parallel);
   * in-use connections clear lazily — their deferred frees ride the next
   * packet they send. Call before DDL (`recreate table`, `drop`, `alter`)
   * on objects the pool has queried, or the DDL fails with
   * "object ... is in use" (cached prepared statements pin table metadata).
   */
  async clearStatementCaches(): Promise<void> {
    await Promise.all(this.idle.map((e) => e.conn.clearStatementCache().catch(() => undefined)));
    for (const conn of this.inUse) dropCacheLazily(conn);
  }

  /** Acquire → run `fn` → release (even on error). The safe default. */
  async use<T>(fn: (conn: C) => Promise<T>): Promise<T> {
    const conn = await this.acquire();
    try {
      return await fn(conn);
    } finally {
      this.release(conn);
    }
  }

  /**
   * Run `fn` over `items` across pooled connections with bounded concurrency
   * (default = pool `max`), returning results in input order. Each call gets
   * its own borrowed connection, so this is the way to do genuinely parallel
   * work — e.g. partition a large query by key range and fetch each partition
   * (including its blobs) concurrently.
   *
   * NOTE: a lazy `Blob` handle is bound to the connection + transaction that
   * produced it and cannot be read on another connection, so you cannot fan a
   * single result set's blob handles across the pool — run the *query* per
   * partition inside `fn` instead.
   */
  async map<T, R>(
    items: readonly T[],
    fn: (conn: C, item: T, index: number) => Promise<R>,
    opts: { concurrency?: number } = {},
  ): Promise<R[]> {
    const limit = Math.max(1, Math.min(opts.concurrency ?? this.max, this.max));
    const results = new Array<R>(items.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        results[i] = await this.use((conn) => fn(conn, items[i]!, i));
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
  }

  /** Hard ceiling on open connections (the `max` option). */
  get maxConnections(): number {
    return this.max;
  }

  /**
   * Firebird 4+: run `fn` with ONE database snapshot shared by several pooled
   * connections — consistent parallel reads. A leader connection starts a
   * SNAPSHOT transaction and reads its snapshot number; `snap.use` /
   * `snap.map` start their transactions on other pooled connections at that
   * same number (`isc_tpb_at_snapshot_number`), so every participant sees
   * exactly the same committed data. The leader transaction stays open until
   * `fn` settles, then commits (rolls back on error); read-only by default.
   * Throws a clear error on Firebird 3. Core (wire) pools only.
   *
   * ```ts
   * const [orders, totals] = await pool.snapshot((snap) =>
   *   Promise.all([
   *     snap.use((tx) => tx.query('select * from orders')),
   *     snap.use((tx) => tx.query('select sum(amount) from order_lines')),
   *   ]),
   * );
   * ```
   */
  snapshot<T>(this: Pool<Attachment, O>, fn: (snap: SharedSnapshot) => Promise<T>, options?: SharedSnapshotOptions): Promise<T> {
    return runSharedSnapshot(this, fn, options);
  }

  /**
   * Firebird 4+: `map` over `items` with every call reading the SAME database
   * snapshot (see `snapshot`). With `concurrency: n` it uses the leader plus
   * n−1 pooled connections, one transaction each for all its items.
   *
   * ```ts
   * const parts = await pool.mapSnapshot(ranges, (tx, [lo, hi]) =>
   *   tx.query('select * from big where id between ? and ?', [lo, hi]),
   * { concurrency: 4 });
   * ```
   */
  mapSnapshot<T, R>(
    this: Pool<Attachment, O>,
    items: readonly T[],
    fn: (tx: Transaction, item: T, index: number) => Promise<R>,
    opts: { concurrency?: number } & SharedSnapshotOptions = {},
  ): Promise<R[]> {
    const { concurrency, ...txOptions } = opts;
    return this.snapshot((snap) => snap.map(items, fn, { concurrency }), txOptions);
  }

  query<T = Row>(sql: string, params: QueryParams = []): Promise<T[]> {
    return this.use((c) => c.query<T>(sql, params));
  }

  /** First row or `undefined` (see `Attachment.queryOne`). */
  queryOne<T = Row>(sql: string, params: QueryParams = []): Promise<T | undefined> {
    return this.use((c) => c.queryOne<T>(sql, params));
  }

  run<T = Row>(sql: string, params: QueryParams = []): Promise<QueryResult<T>> {
    return this.use((c) => c.run<T>(sql, params));
  }

  execute(sql: string, params: QueryParams = []): Promise<number> {
    return this.use((c) => c.execute(sql, params));
  }

  /**
   * Bulk DML on a borrowed connection, with the connection's own
   * `executeBatch` signature (core: the wire batch API, see
   * `Attachment.executeBatch`).
   */
  executeBatch(...args: Parameters<C['executeBatch']>): ReturnType<C['executeBatch']> {
    return this.use((c) => (c.executeBatch as (...a: unknown[]) => Promise<unknown>)(...args)) as ReturnType<C['executeBatch']>;
  }

  transaction<T>(fn: (tx: PoolTransaction<C>) => Promise<T>, options?: TransactionOptions): Promise<T> {
    return this.use((c) => c.transaction(fn as TransactionCallback<T>, options));
  }

  /** `await using pool = await createPool(…)` → closes at scope exit. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /**
   * Close every connection and reject pending waiters. Borrowed connections
   * finish the operation currently on the wire; whatever their borrower issues
   * next is rejected. `timeoutMs` bounds that wait per connection (see
   * `Attachment.disconnect`): a connection still busy after it is closed
   * hard, failing its running operation.
   */
  async close(options?: { timeoutMs?: number }): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('Pool is closing'));
    }
    const all = [...this.idle.map((e) => e.conn), ...this.inUse, ...this.resetting];
    this.idle.length = 0;
    this.inUse.clear();
    this.resetting.clear();
    await Promise.all(all.map((c) => c.disconnect(options).catch(() => undefined)));
  }
}

/**
 * Create (and optionally warm up) a connection pool. With only options it
 * pools core's wire connections; pass `connect` to pool another connection
 * type (it receives the whole options object).
 */
export function createPool(options: PoolOptions): Promise<Pool>;
export function createPool<C extends PoolableConnection, O extends PoolSettings & PoolTarget>(
  options: O,
  connect: PoolConnector<C, O>,
): Promise<Pool<C, O>>;
export async function createPool(
  options: PoolSettings & PoolTarget,
  connect?: PoolConnector<PoolableConnection, PoolSettings & PoolTarget>,
): Promise<unknown> {
  const pool = new Pool(options, connect);
  if (options.min && options.min > 0) await pool.warmup();
  return pool;
}
