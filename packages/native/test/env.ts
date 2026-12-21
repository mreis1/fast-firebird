import { isNativeAvailable } from '../src/index.js';

/**
 * Native tests run only where the binding AND a Firebird client library
 * load (see scripts/test-docker.sh); everywhere else they skip cleanly.
 */
export const NATIVE = isNativeAvailable();
export const SKIP = !NATIVE.available;
if (SKIP && process.env.FB_NATIVE_REQUIRED) {
  throw new Error(`FB_NATIVE_REQUIRED is set but the native backend is unavailable: ${(NATIVE as { reason: string }).reason}`);
}

export interface NativeServer {
  name: string;
  host: string;
  port: number;
  version: 3 | 4 | 5 | 6;
}

/**
 * Remote servers: FB_NATIVE_SERVERS="fb3=host:port,fb5=host:port" (the
 * docker runner points at the test containers by name); default is the
 * project's host-mapped ports.
 */
export const SERVERS: NativeServer[] = (
  process.env.FB_NATIVE_SERVERS ?? 'fb3=127.0.0.1:30503,fb4=127.0.0.1:30504,fb5=127.0.0.1:30505'
)
  .split(',')
  .filter(Boolean)
  .map((e) => {
    const [name, addr] = e.split('=') as [string, string];
    const [host, port] = addr.split(':') as [string, string];
    return { name, host, port: Number(port), version: Number(name.replace(/\D/g, '')) as NativeServer['version'] };
  });

export const AUTH = { user: 'SYSDBA', password: 'masterkey' };

let seq = 0;
/** Unique per run: container pids repeat across runs. */
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export function remoteDbPath(port: number): string {
  return `/var/lib/firebird/data/native_${port}_${RUN}_${seq++}.fdb`;
}

/** Embedded test databases (local file, no server) — needs libEngine in the client install. */
export function embeddedDbPath(): string {
  return `${process.env.FB_NATIVE_EMBEDDED_DIR ?? '/tmp'}/native_embedded_${RUN}_${seq++}.fdb`;
}

export const EMBEDDED = !SKIP && process.env.FB_NATIVE_EMBEDDED !== '0' && process.platform !== 'win32';
