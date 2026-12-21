/**
 * Stand-in for core's `src/index.js` when core's integration tests run
 * against the native backend (vitest.compat.config.ts aliases the import).
 * Everything is core's, except `connect` / `createDatabase`, which open a
 * NativeAttachment — with the host-mapped test port translated to the
 * container address from FB_NATIVE_SERVERS.
 */
import { connect as nativeConnect, createDatabase as nativeCreate, type NativeConnectInput } from '../../src/attachment.js'; // not ../../src/index.js: that specifier is the alias

export * from '@fast-firebird/core';
// Lazy handles come from the native backend: `instanceof Blob` and
// `prefetchBlobs` in core's tests must see the native class.
export { Blob, prefetchBlobs } from '../../src/blob.js';

const CORE_PORTS: Record<number, string> = { 30503: 'fb3', 30504: 'fb4', 30505: 'fb5', 30507: 'fb6' };
const servers = new Map(
  (process.env.FB_NATIVE_SERVERS ?? '').split(',').filter(Boolean).map((e) => {
    const [name, addr] = e.split('=') as [string, string];
    const [host, port] = addr.split(':') as [string, string];
    return [name, { host, port: Number(port) }] as const;
  }),
);

/** Container pids repeat across runs: tag core's per-pid test database names per run. */
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function remap(o: Record<string, unknown>): NativeConnectInput {
  const name = CORE_PORTS[Number(o.port)];
  const target = name ? servers.get(name) : undefined;
  const database = typeof o.database === 'string' ? o.database.replace(/(\/it_\d+_\d+_\d+)\.fdb$/, `$1_${RUN}.fdb`) : o.database;
  return (target ? { ...o, ...target, database } : { ...o, database }) as unknown as NativeConnectInput;
}

export const connect = (o: Record<string, unknown>) => nativeConnect(remap(o));
export const createDatabase = (o: Record<string, unknown>) => nativeCreate(remap(o));
