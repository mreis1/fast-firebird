import type { Attachment } from '../api/attachment.js';
import type { Transaction } from '../api/transaction.js';
import type { TransactionOptions } from '../protocol/transaction.js';
import { FirebirdError } from '../api/errors.js';

/**
 * Transaction settings for a shared snapshot. Isolation is always SNAPSHOT
 * (the only isolation that can share a snapshot number).
 */
export interface SharedSnapshotOptions {
  /** Default `true`: a shared snapshot is meant for consistent parallel reads. */
  readOnly?: boolean;
  /** Lock-wait behavior, as in `TransactionOptions.wait`. */
  wait?: boolean | number;
}

/** The pool operations a `SharedSnapshot` needs (kept narrow on purpose). */
export interface SnapshotPoolAccess {
  use<T>(fn: (conn: Attachment) => Promise<T>): Promise<T>;
  readonly maxConnections: number;
}

/**
 * One database snapshot shared by several pooled connections (Firebird 4+).
 * The leader transaction was started first and its snapshot number read;
 * every participant transaction starts with `isc_tpb_at_snapshot_number`
 * set to that number, so all of them see exactly the same committed data —
 * rows committed after the leader started are invisible to every one of
 * them. Obtained from `Pool.snapshot`; valid until that callback settles.
 */
export class SharedSnapshot {
  private open = true;

  /** @internal */
  constructor(
    private readonly pool: SnapshotPoolAccess,
    /** The leader transaction (on `connection`); usable for reads like any other. */
    readonly transaction: Transaction,
    /** The leader's pooled connection. */
    readonly connection: Attachment,
    /** The snapshot number every participant starts at. */
    readonly snapshotNumber: bigint,
    private readonly txOptions: TransactionOptions,
  ) {}

  /** @internal */
  close(): void {
    this.open = false;
  }

  private assertOpen(): void {
    if (!this.open) throw new FirebirdError('Shared snapshot is closed: its Pool.snapshot callback already settled');
  }

  /** Options for a participant transaction. */
  private participantOptions(): TransactionOptions {
    return { ...this.txOptions, isolation: 'snapshot', atSnapshotNumber: this.snapshotNumber };
  }

  /**
   * Start a transaction at this snapshot on a connection you hold (pooled or
   * not, same database). You own it: commit or roll it back.
   */
  begin(conn: Attachment): Promise<Transaction> {
    this.assertOpen();
    return conn.startTransaction(this.participantOptions());
  }

  /**
   * Borrow a pooled connection, run `fn` in a transaction at this snapshot,
   * then commit (rollback on error) and release the connection.
   */
  async use<T>(fn: (tx: Transaction, conn: Attachment) => Promise<T>): Promise<T> {
    this.assertOpen();
    return this.pool.use((conn) => conn.transaction((tx) => fn(tx, conn), this.participantOptions()));
  }

  /**
   * Run `fn` over `items` with bounded concurrency (default and ceiling = pool
   * `max`), every call reading this snapshot; results come back in input
   * order. Worker 0 runs on the leader transaction; each other worker borrows
   * ONE connection and starts ONE transaction for all the items it handles —
   * so `concurrency: n` costs n−1 acquires and n−1 transaction starts, not
   * one per item. On the first failure no new items start; the call waits for
   * the running ones, then rejects with that first error.
   *
   * Do not call `use`/`map` from inside `fn`: every worker already holds a
   * connection, and a nested borrow can wait for the pool forever.
   */
  async map<T, R>(
    items: readonly T[],
    fn: (tx: Transaction, item: T, index: number) => Promise<R>,
    opts: { concurrency?: number } = {},
  ): Promise<R[]> {
    this.assertOpen();
    const max = this.pool.maxConnections;
    const limit = Math.max(1, Math.min(opts.concurrency ?? max, max));
    const results = new Array<R>(items.length);
    let cursor = 0;
    let failed = false;
    const drain = async (tx: Transaction): Promise<void> => {
      for (;;) {
        if (failed) return;
        const i = cursor++;
        if (i >= items.length) return;
        try {
          results[i] = await fn(tx, items[i]!, i);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    };
    const workers = Array.from({ length: Math.min(limit, items.length) }, (_, k) =>
      k === 0
        ? drain(this.transaction)
        : this.pool.use((conn) => conn.transaction((tx) => drain(tx), this.participantOptions())).catch((err) => {
            failed = true;
            throw err;
          }),
    );
    const settled = await Promise.allSettled(workers);
    const firstError = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
    if (firstError) throw firstError.reason;
    return results;
  }
}

/**
 * Open a shared snapshot on `pool`: borrow the leader connection, start a
 * SNAPSHOT transaction, read its snapshot number, run `fn`, then end the
 * leader (commit on success, rollback on error) and release it.
 * @internal — exposed as `Pool.snapshot`.
 */
export async function runSharedSnapshot<T>(
  pool: SnapshotPoolAccess,
  fn: (snap: SharedSnapshot) => Promise<T>,
  options: SharedSnapshotOptions = {},
): Promise<T> {
  return pool.use(async (conn) => {
    if (typeof conn.protocolVersion !== 'number') {
      // Reached only from untyped code: Pool.snapshot is typed for core pools.
      throw new FirebirdError('Shared snapshots need @fast-firebird/core (wire protocol) connections');
    }
    if (conn.protocolVersion < 16) {
      throw new FirebirdError(
        `Shared snapshots require Firebird 4+ (isc_tpb_at_snapshot_number, wire protocol 16); ` +
          `this server negotiated protocol ${conn.protocolVersion}.`,
      );
    }
    const txOptions: TransactionOptions = {
      readOnly: options.readOnly ?? true,
      // The snapshot must not move: an RO→RW auto-upgrade would restart it.
      autoUpgradeReadOnly: false,
      ...(options.wait !== undefined ? { wait: options.wait } : {}),
    };
    // isolation is pinned, so a connection-level defaultTransaction of READ
    // COMMITTED cannot leak in.
    const leader = await conn.startTransaction({ ...txOptions, isolation: 'snapshot' });
    let snap: SharedSnapshot | undefined;
    try {
      const number = await leader.getSnapshotNumber();
      snap = new SharedSnapshot(pool, leader, conn, number, txOptions);
      const result = await fn(snap);
      snap.close();
      await leader.commit();
      return result;
    } catch (err) {
      snap?.close();
      if (!leader.isFinished) {
        try {
          await leader.rollback();
        } catch {
          /* surface the original error */
        }
      }
      throw err;
    }
  });
}
