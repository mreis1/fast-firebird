import { FreeStatement } from '../protocol/constants.js';
import { freeStatement, type PreparedStatementInfo } from '../protocol/statement.js';
import { cancellable, executePrepared, type QueryOptions, type QueryResult, type Row } from './session.js';
import { blobsMayProduceLazy } from './options.js';
import { FirebirdBlobError } from './errors.js';
import { throwIfAborted } from './cancel.js';
import { bindNamedParams, isEmptyParamsObject, isNamedParams, FirebirdParamError, type QueryParams } from './named-params.js';
import { executeBatchPrepared, type BatchOptions, type BatchResult, type BatchRows } from './batch.js';
import type { SqlVarDesc } from '../protocol/info.js';
import type { ParamValue } from '../protocol/msgcodec.js';
import type { Attachment } from './attachment.js';
import type { Transaction } from './transaction.js';
import { queryTracer, traceQuery } from './diagnostics.js';

/**
 * An explicitly prepared statement, pinned outside the LRU cache.
 * Re-execution costs a single round trip. Close it when done.
 */
export class PreparedStatement {
  private closed = false;
  /** Attachment generation at prepare — a reconnect kills the server handle. */
  private readonly attGeneration: number;

  /** @internal */
  constructor(
    private readonly att: Attachment,
    private readonly info: PreparedStatementInfo,
    readonly sql: string,
    /** `@name` markers in `?` order — empty for a positional statement. */
    private readonly paramNames: string[] = [],
  ) {
    this.attGeneration = att.generation;
  }

  /**
   * Reorder a named-params object to positional, or pass an array through.
   * Throws if a non-empty named object is given for a statement with no
   * `@name` markers; `{}` is read as "no parameters".
   */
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

  /** Described input parameters. */
  get inputs(): readonly SqlVarDesc[] {
    return this.info.description.inputs;
  }

  /** Described output columns. */
  get outputs(): readonly SqlVarDesc[] {
    return this.info.description.outputs;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(`Prepared statement already closed: ${this.sql}`);
    if (this.att.generation !== this.attGeneration) {
      throw new Error(
        `Prepared statement is no longer valid: the attachment was reconnected — prepare it again: ${this.sql}`,
      );
    }
  }

  /** Run inside an explicit transaction, or a one-shot one when omitted. */
  run<T = Row>(params: QueryParams = [], tx?: Transaction, options?: QueryOptions): Promise<QueryResult<T>> {
    return queryTracer.hasSubscribers
      ? traceQuery(this.att, 'prepared', this.sql, params, tx?.handle, () => this.runUntraced<T>(params, tx, options))
      : this.runUntraced<T>(params, tx, options);
  }

  private async runUntraced<T = Row>(params: QueryParams, tx?: Transaction, options?: QueryOptions): Promise<QueryResult<T>> {
    this.assertOpen();
    const bound = this.bind(params);
    if (tx) {
      return cancellable(this.att.session, options ?? {}, (fn) => this.att.withLock(fn), () =>
        executePrepared(this.att.session, tx.handle, this.info, bound, true, {
          query: options ?? {},
          txAlive: () => !tx.isFinished && this.att.isAlive,
        }),
      ) as Promise<QueryResult<T>>;
    }
    if (blobsMayProduceLazy(options?.blobs ?? this.att.options.blobs)) {
      throw new FirebirdBlobError(
        "lazy blob modes require an explicit transaction — pass a tx to stmt.run(params, tx, {blobs:'lazy'})",
      );
    }
    throwIfAborted(options?.signal);
    const own = await this.att.startTransaction();
    try {
      const result = await cancellable(this.att.session, options ?? {}, (fn) => this.att.withLock(fn), () =>
        executePrepared(this.att.session, own.handle, this.info, bound, true, {
          query: options ?? {},
          txAlive: () => !own.isFinished,
        }),
      );
      throwIfAborted(options?.signal); // aborted after the statement: roll back, don't commit
      await own.commit();
      return result as QueryResult<T>;
    } catch (err) {
      if (!own.isFinished) {
        try {
          await own.rollback();
        } catch {
          /* surface the original error */
        }
      }
      throw err;
    }
  }

  async query<T = Row>(params: QueryParams = [], tx?: Transaction, options?: QueryOptions): Promise<T[]> {
    return (await this.run<T>(params, tx, options)).rows;
  }

  /** First row or `undefined` (see `Attachment.queryOne`). */
  async queryOne<T = Row>(params: QueryParams = [], tx?: Transaction, options?: QueryOptions): Promise<T | undefined> {
    return (await this.run<T>(params, tx, options)).rows[0];
  }

  async execute(params: QueryParams = [], tx?: Transaction, options?: QueryOptions): Promise<number> {
    return (await this.run(params, tx, options)).rowsAffected;
  }

  /**
   * Bulk-run this statement against many parameter rows via the wire batch
   * API (Firebird 4+) — in the given transaction, or a one-shot one. Repeat
   * calls reuse the prepared handle: zero prepare cost per batch. See
   * `Attachment.executeBatch`.
   */
  executeBatch(rows: BatchRows, tx?: Transaction, options?: BatchOptions): Promise<BatchResult> {
    return queryTracer.hasSubscribers
      ? traceQuery(this.att, 'batch', this.sql, undefined, tx?.handle, () => this.executeBatchUntraced(rows, tx, options))
      : this.executeBatchUntraced(rows, tx, options);
  }

  private async executeBatchUntraced(rows: BatchRows, tx?: Transaction, options?: BatchOptions): Promise<BatchResult> {
    this.assertOpen();
    if (tx) {
      return this.att.withLock(() =>
        executeBatchPrepared(this.att.session, tx.handle, this.info, rows, this.paramNames, options),
      );
    }
    const own = await this.att.startTransaction();
    try {
      const result = await this.att.withLock(() =>
        executeBatchPrepared(this.att.session, own.handle, this.info, rows, this.paramNames, options),
      );
      await own.commit();
      return result;
    } catch (err) {
      if (!own.isFinished) {
        try {
          await own.rollback();
        } catch {
          /* surface the original error */
        }
      }
      throw err;
    }
  }

  /** `await using stmt = await db.prepare(…)` → closes at scope exit. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** Release the server-side handle (deferred; rides with the next packet). */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // After a reconnect the server handle died with the old connection.
    if (this.att.generation !== this.attGeneration) return;
    await this.att.withLock(async () => {
      freeStatement(this.att.session.wire, this.info.handle, FreeStatement.DSQL_drop);
    });
  }
}
