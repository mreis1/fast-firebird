/**
 * `node:diagnostics_channel` instrumentation — the driver's public tracing
 * contract for APM / OpenTelemetry subscribers.
 *
 * Every operation channel is a TracingChannel (`tracing:<name>:start`, `:end`,
 * `:asyncStart`, `:asyncEnd`, `:error`). Where `diagnostics_channel.
 * tracingChannel` is missing at runtime, the same five channel names are
 * published as plain channels with the same payloads, so a subscriber written
 * against the names works either way.
 *
 * Cost when nobody subscribes: call sites test `<tracer>.hasSubscribers`
 * (a few boolean reads) and take the untraced path — no payload, no closure.
 *
 * The channel names and payload shapes below are a public contract: add
 * fields, never rename or remove them.
 */
import * as dc from 'node:diagnostics_channel';
import type { QueryParams } from './named-params.js';
import type { TransactionOptions } from '../protocol/transaction.js';
import type { PoolStats } from '../pool/pool.js';

/** Channel names (stable, namespaced). */
export const DIAGNOSTICS_CHANNELS = {
  /** TracingChannel: statements (query/execute/stream/prepare/prepared/batch/script). */
  query: 'fast-firebird:query',
  /** TracingChannel: connect / create database / reconnect. */
  connect: 'fast-firebird:connect',
  /** TracingChannel: transaction start / commit / rollback (incl. retaining, restart). */
  transaction: 'fast-firebird:transaction',
  /** TracingChannel: pool checkout, including the wait for a free connection. */
  poolAcquire: 'fast-firebird:pool:acquire',
  /** Plain channel (synchronous event): a connection returned to the pool. */
  poolRelease: 'fast-firebird:pool:release',
} as const;

/** Where an operation ran. Built once per attachment (and per reconnect). */
export interface DiagnosticsConnectionInfo {
  database: string;
  host: string;
  port: number;
  user: string;
  /** Negotiated wire protocol (13 = FB3, 15 = FB4, 16/17 = FB4/5, 19 = FB5.0.2+, 20 = FB6). */
  protocolVersion: number;
}

export type QueryOperation = 'query' | 'stream' | 'prepare' | 'prepared' | 'batch' | 'script';

/** Payload of `fast-firebird:query`. One object travels through all events of one operation. */
export interface QueryTraceContext {
  operation: QueryOperation;
  /** SQL text as the application passed it (script text for `script`). */
  sql: string;
  /** Present only with `diagnostics: { includeParams: true }` (never for `batch`/`script`). */
  params?: QueryParams;
  connection: DiagnosticsConnectionInfo;
  /** Handle of the caller's explicit transaction; absent for one-shot operations. */
  transactionId?: number;
  /** Rows returned (query/stream/prepared) or rows submitted (batch); set before asyncStart. */
  rowCount?: number;
  /** Affected-record count when the operation reports one. */
  rowsAffected?: number;
  /** Packet flushes the operation took (≈ network round trips); set before asyncStart/error. */
  roundTrips?: number;
  /** `stream` only: the consumer stopped iterating before the last row. */
  closedEarly?: boolean;
  /** The operation's return value (set by the tracing channel). */
  result?: unknown;
  /** The thrown error (set on `error`). */
  error?: unknown;
}

export type ConnectMode = 'attach' | 'create' | 'reconnect';

/** Payload of `fast-firebird:connect`. Never carries the password. */
export interface ConnectTraceContext {
  mode: ConnectMode;
  database: string;
  host: string;
  port: number;
  user: string;
  /** Set on success. */
  connection?: DiagnosticsConnectionInfo;
  /** Packet flushes of the successful handshake + attach. */
  roundTrips?: number;
  result?: unknown;
  error?: unknown;
}

export type TransactionAction = 'start' | 'commit' | 'rollback' | 'commitRetaining' | 'rollbackRetaining' | 'restart';

/** Payload of `fast-firebird:transaction`. */
export interface TransactionTraceContext {
  action: TransactionAction;
  connection: DiagnosticsConnectionInfo;
  /** Transaction handle — for `start`/`restart`, set once the server answered. */
  transactionId?: number;
  /** Requested options (`start`/`restart`). */
  options?: TransactionOptions;
  roundTrips?: number;
  result?: unknown;
  error?: unknown;
}

/** Payload of `fast-firebird:pool:acquire`. */
export interface PoolAcquireTraceContext {
  database: string;
  host: string;
  port: number;
  /** Pool `max`. */
  max: number;
  /** Set on success: the borrowed connection. */
  connection?: DiagnosticsConnectionInfo;
  /** Milliseconds from `acquire()` to a usable connection (or the failure). */
  waitMs?: number;
  /** Pool counters right after the checkout. */
  stats?: PoolStats;
  /**
   * Idle connections this acquire dropped because their ping did not answer
   * within `validateTimeoutMs` (presumed half-open). Absent when none.
   */
  validateTimeouts?: number;
  result?: unknown;
  error?: unknown;
}

/** Payload of `fast-firebird:pool:release`. */
export interface PoolReleaseMessage {
  connection: DiagnosticsConnectionInfo;
  /** Milliseconds since checkout, when the acquire was observed too. */
  heldMs?: number;
  /** Pool counters at the moment of release (the returning connection still counted in use). */
  stats: PoolStats;
}

type AnyContext = object;

/**
 * A TracingChannel, or the same five names as plain channels when the
 * runtime lacks `tracingChannel`. @internal
 */
export class Tracer<C extends AnyContext> {
  readonly start: dc.Channel;
  readonly end: dc.Channel;
  readonly asyncStart: dc.Channel;
  readonly asyncEnd: dc.Channel;
  readonly error: dc.Channel;
  private readonly tc: dc.TracingChannel<unknown, C> | null;

  constructor(name: string, useTracing = typeof dc.tracingChannel === 'function') {
    if (useTracing) {
      const tc = dc.tracingChannel<unknown, C>(name);
      this.tc = tc;
      this.start = tc.start as unknown as dc.Channel;
      this.end = tc.end as unknown as dc.Channel;
      this.asyncStart = tc.asyncStart as unknown as dc.Channel;
      this.asyncEnd = tc.asyncEnd as unknown as dc.Channel;
      this.error = tc.error as unknown as dc.Channel;
    } else {
      this.tc = null;
      this.start = dc.channel(`tracing:${name}:start`);
      this.end = dc.channel(`tracing:${name}:end`);
      this.asyncStart = dc.channel(`tracing:${name}:asyncStart`);
      this.asyncEnd = dc.channel(`tracing:${name}:asyncEnd`);
      this.error = dc.channel(`tracing:${name}:error`);
    }
  }

  get hasSubscribers(): boolean {
    return (
      this.start.hasSubscribers ||
      this.end.hasSubscribers ||
      this.asyncStart.hasSubscribers ||
      this.asyncEnd.hasSubscribers ||
      this.error.hasSubscribers
    );
  }

  /** start → fn → end (sync part), then error? → asyncStart → asyncEnd on settle. */
  tracePromise<T>(fn: () => Promise<T>, ctx: C): Promise<T> {
    if (this.tc) return this.tc.tracePromise(fn, ctx);
    const c = ctx as C & { result?: unknown; error?: unknown };
    this.start.publish(c);
    let p: Promise<T>;
    try {
      p = fn();
    } catch (err) {
      c.error = err;
      this.error.publish(c);
      this.end.publish(c);
      throw err;
    }
    this.end.publish(c);
    return p.then(
      (result) => {
        c.result = result;
        this.asyncStart.publish(c);
        this.asyncEnd.publish(c);
        return result;
      },
      (err: unknown) => {
        c.error = err;
        this.error.publish(c);
        this.asyncStart.publish(c);
        this.asyncEnd.publish(c);
        throw err;
      },
    );
  }
}

export const queryTracer = new Tracer<QueryTraceContext>(DIAGNOSTICS_CHANNELS.query);
export const connectTracer = new Tracer<ConnectTraceContext>(DIAGNOSTICS_CHANNELS.connect);
export const transactionTracer = new Tracer<TransactionTraceContext>(DIAGNOSTICS_CHANNELS.transaction);
export const poolAcquireTracer = new Tracer<PoolAcquireTraceContext>(DIAGNOSTICS_CHANNELS.poolAcquire);
export const poolReleaseChannel = dc.channel(DIAGNOSTICS_CHANNELS.poolRelease);

/** What the tracing helpers need from an attachment (avoids an import cycle). @internal */
export interface TracedAttachment {
  readonly roundTrips: number;
  readonly diagnosticsInfo: DiagnosticsConnectionInfo;
  readonly options: { readonly diagnosticsIncludeParams: boolean };
}

/** Fill row counts from whatever the operation returned. */
function fillCounts(ctx: QueryTraceContext, result: unknown): void {
  if (result === null || typeof result !== 'object') return;
  const r = result as { rows?: unknown; rowCount?: unknown; rowsAffected?: unknown };
  if (Array.isArray(r.rows)) ctx.rowCount = r.rows.length;
  else if (typeof r.rowCount === 'number') ctx.rowCount = r.rowCount;
  if (typeof r.rowsAffected === 'number') ctx.rowsAffected = r.rowsAffected;
}

/**
 * Trace one statement-level operation. Call only after checking
 * `queryTracer.hasSubscribers`. @internal
 */
export function traceQuery<T>(
  att: TracedAttachment,
  operation: QueryOperation,
  sql: string,
  params: QueryParams | undefined,
  transactionId: number | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const ctx: QueryTraceContext = { operation, sql, connection: att.diagnosticsInfo };
  if (params !== undefined && att.options.diagnosticsIncludeParams) ctx.params = params;
  if (transactionId !== undefined) ctx.transactionId = transactionId;
  const before = att.roundTrips;
  return queryTracer.tracePromise(async () => {
    try {
      const result = await fn();
      fillCounts(ctx, result);
      return result;
    } finally {
      ctx.roundTrips = att.roundTrips - before;
    }
  }, ctx);
}

/**
 * Trace a row stream: `start`/`end` fire when iteration begins (first
 * `next()`), `asyncStart`/`asyncEnd` when the stream finishes — last row
 * consumed, consumer broke out (`closedEarly`), or failure (after `error`).
 * The source's own cleanup (e.g. the one-shot commit) runs before them, so
 * `roundTrips` covers it. @internal
 */
export async function* traceStream<T>(
  att: TracedAttachment,
  sql: string,
  params: QueryParams | undefined,
  transactionId: number | undefined,
  source: AsyncGenerator<T>,
): AsyncGenerator<T> {
  const ctx: QueryTraceContext = { operation: 'stream', sql, connection: att.diagnosticsInfo };
  if (params !== undefined && att.options.diagnosticsIncludeParams) ctx.params = params;
  if (transactionId !== undefined) ctx.transactionId = transactionId;
  const before = att.roundTrips;
  let rows = 0;
  let done = false;
  queryTracer.start.publish(ctx);
  queryTracer.end.publish(ctx);
  try {
    for await (const row of source) {
      rows++;
      yield row;
    }
    done = true;
  } catch (err) {
    done = true;
    ctx.error = err;
    ctx.rowCount = rows;
    ctx.roundTrips = att.roundTrips - before;
    queryTracer.error.publish(ctx);
    throw err;
  } finally {
    if (!done) {
      ctx.closedEarly = true;
      ctx.rowCount = rows;
      ctx.roundTrips = att.roundTrips - before;
    } else if (ctx.error === undefined) {
      ctx.rowCount = rows;
      ctx.roundTrips = att.roundTrips - before;
    }
    queryTracer.asyncStart.publish(ctx);
    queryTracer.asyncEnd.publish(ctx);
  }
}

/** Trace a transaction lifecycle step. Check `transactionTracer.hasSubscribers` first. @internal */
export function traceTransaction<T>(
  att: TracedAttachment,
  action: TransactionAction,
  transactionId: number | undefined,
  options: TransactionOptions | undefined,
  fn: () => Promise<T>,
  idOf?: (result: T) => number,
): Promise<T> {
  const ctx: TransactionTraceContext = { action, connection: att.diagnosticsInfo };
  if (transactionId !== undefined) ctx.transactionId = transactionId;
  if (options !== undefined) ctx.options = options;
  const before = att.roundTrips;
  return transactionTracer.tracePromise(async () => {
    try {
      const result = await fn();
      if (idOf) ctx.transactionId = idOf(result);
      return result;
    } finally {
      ctx.roundTrips = att.roundTrips - before;
    }
  }, ctx);
}
