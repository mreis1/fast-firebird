import { connect, type Attachment, type ConnectInput } from '../api/attachment.js';
import { FirebirdError } from '../api/errors.js';
import type { Transaction } from '../api/transaction.js';
import type { TransactionOptions } from '../protocol/transaction.js';
import type { QueryResult, Row } from '../api/session.js';
import type { QueryParams } from '../api/named-params.js';
import type { BatchOptions, BatchResult, BatchRows } from '../api/batch.js';
import { poolAcquireTracer, poolReleaseChannel, type PoolAcquireTraceContext, type PoolReleaseMessage } from '../api/diagnostics.js';
import { runSharedSnapshot, type SharedSnapshot, type SharedSnapshotOptions } from './snapshot.js';

export interface PoolOptions extends ConnectInput {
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

export interface PoolStats {
  total: number;
  idle: number;
  inUse: number;
  pending: number;
}

interface IdleEntry {
  conn: Attachment;
  since: number;
}

interface Waiter {
  resolve: (conn: Attachment) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * A pool of Firebird connections. Each pooled connection is a full
 * `Attachment` with its own statement cache, so warm statements survive
 * across `acquire`/`release` cycles for a given physical connection —
 * unless `statementCache: 'clear-on-release'` opts out (DDL-friendly mode).
 * Acquire is LIFO (most recently released first), so the warmest cache is
 * always the one handed out next.
 */
export class Pool {
  private readonly idle: IdleEntry[] = [];
  private readonly inUse = new Set<Attachment>();
  private readonly waiters: Waiter[] = [];
  private readonly min: number;
  private readonly max: number;
  private readonly acquireTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly validateOnAcquire: boolean;
  private readonly validateAfterIdleMs: number;
  private readonly statementCacheMode: 'keep' | 'clear-on-release';
  private readonly resetOnRelease: boolean;
  /** Released connections whose session reset is still running (count toward `max`). */
  private readonly resetting = new Set<Attachment>();
  private pendingCreates = 0;
  /** The subset of `pendingCreates` started on behalf of queued waiters. */
  private waiterCreates = 0;
  private closed = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Checkout times, recorded only while a diagnostics subscriber listens. */
  private readonly checkedOutAt = new WeakMap<Attachment, number>();

  constructor(private readonly options: PoolOptions) {
    this.min = Math.max(0, options.min ?? 0);
    this.max = Math.max(1, options.max ?? 10);
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 30_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
    this.validateOnAcquire = options.validateOnAcquire ?? true;
    this.validateAfterIdleMs = Math.max(0, options.validateAfterIdleMs ?? 1000);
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

  private async newConnection(): Promise<Attachment> {
    const conn = await connect(this.options);
    if (this.resetOnRelease && !conn.supportsSessionReset) {
      // Silently skipping the reset would leak session state between
      // borrowers — exactly what the option promises to prevent.
      void conn.disconnect().catch(() => undefined);
      throw new FirebirdError(
        `resetOnRelease needs Firebird 4 or later (ALTER SESSION RESET); this server speaks wire protocol ${conn.protocolVersion} (Firebird 3) — drop the option for this server`,
      );
    }
    return conn;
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
    let conn: Attachment | null = null;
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
  acquire(): Promise<Attachment> {
    return poolAcquireTracer.hasSubscribers ? this.tracedAcquire() : this.acquireUntraced();
  }

  private tracedAcquire(): Promise<Attachment> {
    const ctx: PoolAcquireTraceContext = {
      database: this.options.database,
      host: this.options.host ?? '127.0.0.1',
      port: this.options.port ?? 3050,
      max: this.max,
    };
    const t0 = performance.now();
    return poolAcquireTracer.tracePromise(async () => {
      try {
        const conn = await this.acquireUntraced();
        ctx.connection = conn.diagnosticsInfo;
        ctx.stats = this.stats();
        this.checkedOutAt.set(conn, performance.now());
        return conn;
      } finally {
        ctx.waitMs = performance.now() - t0;
      }
    }, ctx);
  }

  private async acquireUntraced(): Promise<Attachment> {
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
        try {
          await entry.conn.ping();
        } catch {
          this.inUse.delete(entry.conn);
          void entry.conn.disconnect().catch(() => undefined);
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
    return new Promise<Attachment>((resolve, reject) => {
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
  release(conn: Attachment): void {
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

  private publishRelease(conn: Attachment): void {
    const at = this.checkedOutAt.get(conn);
    this.checkedOutAt.delete(conn);
    const stats = this.stats();
    // Out of `inUse` already but not parked yet: count it as still in use.
    stats.inUse++;
    stats.total++;
    const msg: PoolReleaseMessage = { connection: conn.diagnosticsInfo, stats };
    if (at !== undefined) msg.heldMs = performance.now() - at;
    poolReleaseChannel.publish(msg);
  }

  /**
   * Session reset before reuse. The connection is in neither `idle` nor
   * `inUse` meanwhile (so it can be neither borrowed nor released twice) but
   * still counts toward `max`. A cache clear rides the reset's packet.
   */
  private resetThenPark(conn: Attachment): void {
    this.resetting.add(conn);
    const clear = this.statementCacheMode === 'clear-on-release';
    conn.resetSession({ clearStatementCache: clear }).then(
      () => {
        this.resetting.delete(conn);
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
  private park(conn: Attachment, clear: boolean): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      // Hand-off to a waiter: drop the entries now — the deferred frees ride
      // the first packet the next borrower sends (zero extra round trips).
      if (clear) conn.session.cache?.clear();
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
    for (const conn of this.inUse) conn.session.cache?.clear();
  }

  /** Acquire → run `fn` → release (even on error). The safe default. */
  async use<T>(fn: (conn: Attachment) => Promise<T>): Promise<T> {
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
    fn: (conn: Attachment, item: T, index: number) => Promise<R>,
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
   * Throws a clear error on Firebird 3.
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
  snapshot<T>(fn: (snap: SharedSnapshot) => Promise<T>, options?: SharedSnapshotOptions): Promise<T> {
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

  /** Bulk DML via the wire batch API on a borrowed connection (see `Attachment.executeBatch`). */
  executeBatch(sql: string, rows: BatchRows, options?: BatchOptions): Promise<BatchResult> {
    return this.use((c) => c.executeBatch(sql, rows, options));
  }

  transaction<T>(fn: (tx: Transaction) => Promise<T>, options?: TransactionOptions): Promise<T> {
    return this.use((c) => c.transaction(fn, options));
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

/** Create (and optionally warm up) a connection pool. */
export async function createPool(options: PoolOptions): Promise<Pool> {
  const pool = new Pool(options);
  if (options.min && options.min > 0) await pool.warmup();
  return pool;
}
