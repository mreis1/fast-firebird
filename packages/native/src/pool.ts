import { createPool as createCorePool, type Pool, type PoolSettings } from '@fast-firebird/core';
import { connect, type NativeAttachment, type NativeConnectInput } from './attachment.js';

/** Native connect options plus core's pool settings (`min`, `max`, `validateOnAcquire`, …). */
export type NativePoolOptions = NativeConnectInput & PoolSettings;

/** Core's `Pool`, pooling `NativeAttachment`s: `acquire()` returns a `NativeAttachment`. */
export type NativePool = Pool<NativeAttachment, NativePoolOptions>;

/**
 * Create (and warm up to `min`) a pool of native connections. It is core's
 * `Pool` — same options, same acquire / release / use / map / query /
 * transaction / close / stats semantics — with the native `connect` as its
 * connector. Differences, all from what the native attachment can do:
 *
 * - `resetOnRelease: true` is refused (the first acquire rejects): the
 *   native attachment has no `resetSession()` yet;
 * - `pool.snapshot` / `pool.mapSnapshot` are core-only (type error here);
 * - `close({ timeoutMs })`: the native disconnect waits for the running call,
 *   the timeout is not applied;
 * - `validateTimeoutMs`: fbclient's ping cannot be cancelled, so a connection
 *   whose ping exceeds the limit is abandoned (never lent, detached in the
 *   background once the blocked call returns), not closed — its native
 *   handle and a libuv worker thread stay busy until the OS times the TCP
 *   connection out (see `NativeAttachment.destroy`);
 * - diagnostics payloads describe the connection from the pool options, with
 *   `protocolVersion: 0` (the client library does not expose it).
 */
export function createPool(options: NativePoolOptions): Promise<NativePool> {
  return createCorePool(options, connect);
}
