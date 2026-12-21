import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import type * as Fb from 'node-firebird-native-api';
import { FirebirdConnectionError } from '@fast-firebird/core';

export type FbApi = typeof Fb;

/** One loaded client library: its master interface and per-process helpers. */
export interface NativeClient {
  readonly api: FbApi;
  readonly library: string;
  readonly master: Fb.Master;
  readonly util: Fb.Util;
  readonly dispatcher: Fb.Provider;
  /** Status object for setup calls (XPB building); ops get their own. */
  readonly status: Fb.Status;
}

let apiCache: FbApi | Error | undefined;

/**
 * Load the N-API binding on first use — never at import time, so importing
 * this package on a machine without a compiled binding does not throw, and
 * `isNativeAvailable()` can report why.
 */
export function loadApi(): FbApi {
  if (apiCache === undefined) {
    try {
      const require = createRequire(import.meta.url);
      apiCache = require('node-firebird-native-api') as FbApi;
    } catch (err) {
      apiCache = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (apiCache instanceof Error) {
    throw new FirebirdConnectionError(
      `@fast-firebird/native: the node-firebird-native-api binding could not be loaded (${apiCache.message.split('\n')[0]}). ` +
        'It is compiled by node-gyp at install time: a C++ toolchain and Python are needed.',
    );
  }
  return apiCache;
}

/** Candidate client library paths, most specific first. */
export function candidateLibraries(explicit?: string): string[] {
  if (explicit) return [explicit];
  const out: string[] = [];
  if (process.env.FB_CLIENT_LIBRARY) out.push(process.env.FB_CLIENT_LIBRARY);
  const root = process.env.FIREBIRD;
  switch (platform()) {
    case 'win32':
      if (root) out.push(`${root}\\fbclient.dll`);
      out.push('fbclient.dll');
      break;
    case 'darwin':
      if (root) out.push(`${root}/lib/libfbclient.dylib`);
      out.push('/Library/Frameworks/Firebird.framework/Libraries/libfbclient.dylib');
      break;
    default:
      if (root) out.push(`${root}/lib/libfbclient.so`);
      out.push('/opt/firebird/lib/libfbclient.so', 'libfbclient.so.2', 'libfbclient.so');
  }
  return out;
}

const clients = new Map<string, NativeClient>();

/** Load (once per library path) the Firebird client library. */
export function getClient(explicit?: string): NativeClient {
  const api = loadApi();
  const errors: string[] = [];
  for (const library of candidateLibraries(explicit)) {
    const hit = clients.get(library);
    if (hit) return hit;
    // Absolute paths that do not exist are skipped without a dlopen attempt;
    // bare names go through the system loader search path.
    if (library.includes('/') || library.includes('\\')) {
      if (!existsSync(library)) {
        errors.push(`${library}: not found`);
        continue;
      }
    }
    try {
      const master = api.getMaster(library);
      const client: NativeClient = {
        api,
        library,
        master,
        util: master.getUtilInterfaceSync()!,
        dispatcher: master.getDispatcherSync()!,
        status: master.getStatusSync()!,
      };
      clients.set(library, client);
      return client;
    } catch (err) {
      errors.push(`${library}: ${(err as Error).message.split('\n')[0]}`);
    }
  }
  throw new FirebirdConnectionError(
    `@fast-firebird/native: no Firebird client library could be loaded. Tried:\n  ${errors.join('\n  ')}\n` +
      'Install the Firebird client (fbclient), or pass `clientLibrary` / set FB_CLIENT_LIBRARY.',
  );
}

/**
 * Whether the native backend can run here: the binding loads AND a client
 * library is found. Never throws — use it to skip or fall back.
 */
export function isNativeAvailable(clientLibrary?: string): { available: true; library: string } | { available: false; reason: string } {
  try {
    return { available: true, library: getClient(clientLibrary).library };
  } catch (err) {
    return { available: false, reason: (err as Error).message };
  }
}
