import { Op, TraInfo, Tpb } from './constants.js';
import { ParamBuffer } from './buffers.js';
import type { WireConnection } from './wire.js';
import { FirebirdError } from '../api/errors.js';

export type IsolationLevel =
  | 'snapshot' // concurrency (repeatable read) — Firebird default
  | 'serializable' // consistency
  | 'readCommitted' // read_committed + rec_version
  | 'readCommittedNoRecVersion'
  /**
   * Firebird 4+: READ COMMITTED READ CONSISTENCY — every statement reads one
   * stable snapshot taken when it starts, instead of seeing rows committed
   * while it runs. (A server with `ReadConsistency = 1`, the FB4+ default,
   * already forces this mode on every READ COMMITTED transaction.)
   */
  | 'readCommittedReadConsistency';

/**
 * Driver default lock wait, in seconds. Firebird's native default is WAIT
 * with NO timeout — a blocked statement (a lock conflict, or DDL against
 * metadata pinned by any prepared statement anywhere) waits forever, which
 * reads as a hang. The driver defaults to a 10s timeout instead: blocked
 * work fails with a clear "lock time-out on wait transaction" error. Opt
 * back into Firebird's unbounded wait explicitly with `wait: true`.
 */
export const DEFAULT_LOCK_TIMEOUT_SECONDS = 10;

export interface TransactionOptions {
  isolation?: IsolationLevel;
  readOnly?: boolean;
  /**
   * Lock-wait behavior: number = wait up to that many seconds, then error;
   * `false` = nowait (fail immediately); `true` = wait forever (Firebird's
   * native default). Driver default when unset: **10 seconds**
   * (`DEFAULT_LOCK_TIMEOUT_SECONDS`) — so contention surfaces as a clear
   * lock-timeout error instead of an unbounded hang.
   */
  wait?: boolean | number;
  autoCommit?: boolean;
  /**
   * Client-side behavior, not part of the TPB: when a statement in a
   * read-only transaction fails with "attempted update during read-only
   * transaction", commit and reopen the transaction read-write (same
   * isolation/wait) and replay that statement once. Applies to
   * `tx.query/run/execute`; `queryStream` and prepared statements are not
   * replayed. The upgrade is a real commit + new transaction: the snapshot
   * moves forward and lazy Blob handles from before it become invalid; the
   * transaction stays read-write afterwards (`tx.autoUpgraded` reports it).
   * One-shot `db.query/run/execute` route through the same path, so a
   * read-only `defaultTransaction` upgrades transparently there too.
   * Default: the connection's `autoUpgradeReadOnly` option (false).
   */
  autoUpgradeReadOnly?: boolean;
  /**
   * Firebird 4+: start this SNAPSHOT transaction at the snapshot number of
   * another transaction that is still active (`isc_tpb_at_snapshot_number`),
   * so both read exactly the same database state — on different
   * connections. Get the number from `tx.getSnapshotNumber()`. Only valid
   * with `isolation: 'snapshot'` (the default). The source transaction must
   * still be running when this one starts, otherwise the server answers
   * "Transaction's base snapshot number does not exist". `Pool.snapshot` /
   * `Pool.mapSnapshot` do all of this for you.
   */
  atSnapshotNumber?: bigint | number;
}

/**
 * Merge a connection's `defaultTransaction` with per-call options: fields the
 * caller sets (non-undefined) win, everything else falls back to the defaults.
 * @internal
 */
export function mergeTransactionOptions(
  defaults: TransactionOptions,
  overrides?: TransactionOptions,
): TransactionOptions {
  const merged: TransactionOptions = { ...defaults };
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) (merged as Record<string, unknown>)[k] = v;
    }
  }
  return merged;
}

export function buildTpb(opts: TransactionOptions = {}): Buffer {
  const pb = new ParamBuffer(Tpb.version3);
  switch (opts.isolation ?? 'snapshot') {
    case 'snapshot':
      pb.tag(Tpb.concurrency);
      break;
    case 'serializable':
      pb.tag(Tpb.consistency);
      break;
    case 'readCommitted':
      pb.tag(Tpb.read_committed).tag(Tpb.rec_version);
      break;
    case 'readCommittedNoRecVersion':
      pb.tag(Tpb.read_committed).tag(Tpb.no_rec_version);
      break;
    case 'readCommittedReadConsistency':
      pb.tag(Tpb.read_committed).tag(Tpb.read_consistency);
      break;
  }
  if (opts.atSnapshotNumber !== undefined) {
    // The server rejects it with read_committed or consistency (tra.cpp
    // isc_tpb_at_snapshot_number case); say so before the round trip.
    if ((opts.isolation ?? 'snapshot') !== 'snapshot') {
      throw new FirebirdError(
        `atSnapshotNumber requires isolation 'snapshot' (got '${opts.isolation}'): ` +
          'only a SNAPSHOT (concurrency) transaction can start at another transaction\'s snapshot',
      );
    }
    pb.bytes(Tpb.at_snapshot_number, snapshotNumberBytes(opts.atSnapshotNumber));
  }
  pb.tag(opts.readOnly ? Tpb.read : Tpb.write);
  const wait = opts.wait ?? DEFAULT_LOCK_TIMEOUT_SECONDS;
  if (wait === false) {
    pb.tag(Tpb.nowait);
  } else {
    pb.tag(Tpb.wait);
    if (typeof wait === 'number') pb.int32(Tpb.lock_timeout, wait);
  }
  if (opts.autoCommit) pb.tag(Tpb.autocommit);
  return pb.toBuffer();
}

/** 64-bit little-endian snapshot number (the server reads it via isc_portable_integer). */
function snapshotNumberBytes(value: bigint | number): Buffer {
  let n: bigint;
  if (typeof value === 'bigint') n = value;
  else if (Number.isSafeInteger(value)) n = BigInt(value);
  else throw new FirebirdError(`atSnapshotNumber must be a positive integer, got ${value}`);
  if (n <= 0n || n > 0xffff_ffff_ffff_ffffn) {
    throw new FirebirdError(`atSnapshotNumber must be a positive 64-bit integer, got ${n}`);
  }
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(n);
  return buf;
}

/** Throw a clear error for FB4+-only TPB options on an older server. */
function assertTpbSupported(wire: WireConnection, opts: TransactionOptions | undefined): void {
  if (!opts || wire.protocolVersion >= 16) return;
  const feature =
    opts.atSnapshotNumber !== undefined
      ? 'atSnapshotNumber (shared snapshots)'
      : opts.isolation === 'readCommittedReadConsistency'
        ? "isolation 'readCommittedReadConsistency'"
        : null;
  if (feature) {
    throw new FirebirdError(
      `${feature} requires Firebird 4+ (wire protocol 16); this server negotiated protocol ${wire.protocolVersion}.`,
    );
  }
}

export async function startTransaction(
  wire: WireConnection,
  dbHandle: number,
  opts?: TransactionOptions,
): Promise<number> {
  assertTpbSupported(wire, opts);
  // Build (and validate) the TPB BEFORE touching the writer: a throw midway
  // through a packet would leave half an op_transaction queued for the next flush.
  const tpb = buildTpb(opts);
  wire.writer.int32(Op.transaction).int32(dbHandle).opaque(tpb);
  wire.flush();
  return (await wire.readResponse()).handle;
}

export async function commitTransaction(wire: WireConnection, txHandle: number, retain = false): Promise<void> {
  wire.writer.int32(retain ? Op.commit_retaining : Op.commit).int32(txHandle);
  wire.flush();
  await wire.readResponse();
}

export async function rollbackTransaction(wire: WireConnection, txHandle: number, retain = false): Promise<void> {
  wire.writer.int32(retain ? Op.rollback_retaining : Op.rollback).int32(txHandle);
  wire.flush();
  await wire.readResponse();
}

/**
 * Firebird 4+: the snapshot number of a running transaction, via
 * op_info_transaction + fb_info_tra_snapshot_number (inf_pub.h:459; served by
 * jrd/inf.cpp INF_transaction_info). One round trip, no statement — cheaper
 * than `select rdb$get_context('SYSTEM','SNAPSHOT_NUMBER')`, which needs a
 * prepare/execute/fetch. For a READ COMMITTED transaction the value is not a
 * stable snapshot (each statement takes its own).
 */
export async function transactionSnapshotNumber(wire: WireConnection, txHandle: number): Promise<bigint> {
  if (wire.protocolVersion < 16) {
    throw new FirebirdError(
      `Snapshot numbers require Firebird 4+ (wire protocol 16); this server negotiated protocol ${wire.protocolVersion}.`,
    );
  }
  wire.writer
    .int32(Op.info_transaction)
    .int32(txHandle)
    .int32(0)
    .opaque(Buffer.from([TraInfo.snapshot_number, TraInfo.end]))
    .int32(32);
  wire.flush();
  return parseSnapshotNumberInfo((await wire.readResponse()).data);
}

/** @internal Parse `item(1) len(UInt16LE) LE-integer` for fb_info_tra_snapshot_number. */
export function parseSnapshotNumberInfo(info: Buffer): bigint {
  let pos = 0;
  while (pos < info.length) {
    const item = info[pos]!;
    if (item === TraInfo.end) break;
    if (pos + 3 > info.length) break;
    const len = info.readUInt16LE(pos + 1);
    const start = pos + 3;
    if (item === TraInfo.snapshot_number) {
      // INF_convert writes 4 bytes when the value fits in an SLONG, else 8.
      let v = 0n;
      for (let k = len - 1; k >= 0; k--) v = (v << 8n) | BigInt(info[start + k]!);
      return v;
    }
    if (item === TraInfo.error) break;
    pos = start + len;
  }
  throw new FirebirdError('The server did not return fb_info_tra_snapshot_number for this transaction');
}
