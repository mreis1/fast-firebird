/**
 * Auth-plugin and wire-crypt-plugin negotiation helpers (pure logic, no I/O).
 *
 * Auth: the client sends an ordered plugin list (CNCT_plugin_list) plus data
 * for the first plugin. The server intersects that list with its AuthServer
 * list in SERVER order, moves the client's first plugin to the front when it
 * is acceptable, and — a quirk worth knowing — appends its OWN last plugin
 * even when the client did not list it ("multiFactor", remote/server/
 * server.cpp SrvAuthBlock::createPluginsItr). So a server configured
 * `Srp256, Srp, Legacy_Auth` can still steer a client that excluded
 * Legacy_Auth towards it: the allow-list must be enforced client-side.
 *
 * Wire crypt: after authentication the server sends its known crypt key
 * types as an untagged clumplet blob (remote/server/server.cpp
 * SrvAuthBlock::extractNewKeys): TAG_KEY_TYPE "Symmetric", TAG_KEY_PLUGINS
 * "<space-separated plugins>", then on protocol >= 16 one
 * TAG_PLUGIN_SPECIFIC "<plugin>\0<data>" per plugin that needs it (the
 * ChaCha IV). fbclient walks ITS OWN WireCryptPlugin list and takes the
 * first plugin the server lists (remote/remote.cpp rem_port::tryKeyType).
 */

export const AUTH_PLUGINS = ['Srp256', 'Srp', 'Legacy_Auth'] as const;
export type AuthPluginName = (typeof AUTH_PLUGINS)[number];

/** Default client plugin list — mirrors fbclient's default `AuthClient`. */
export const DEFAULT_AUTH_PLUGINS: readonly AuthPluginName[] = AUTH_PLUGINS;

export const WIRE_CRYPT_PLUGINS = ['Arc4', 'ChaCha', 'ChaCha64'] as const;
export type WireCryptPluginName = (typeof WIRE_CRYPT_PLUGINS)[number];

/**
 * Default wire-crypt preference when the caller names none. Arc4 stays first
 * so servers that offer it keep negotiating exactly what earlier releases
 * did; the ChaCha variants are the fallback for servers that do not offer
 * Arc4 (e.g. `WireCryptPlugin = ChaCha`).
 */
export const DEFAULT_WIRE_CRYPT_PLUGINS: readonly WireCryptPluginName[] = ['Arc4', 'ChaCha64', 'ChaCha'];

function canonical<T extends string>(name: string, known: readonly T[], what: string): T {
  const hit = known.find((k) => k.toLowerCase() === String(name).trim().toLowerCase());
  if (!hit) throw new Error(`Unknown ${what} '${name}' (expected one of: ${known.join(', ')})`);
  return hit;
}

/**
 * The ordered auth-plugin allow-list for a connection.
 *  - `authPlugins` (allow-list, in preference order) defaults to
 *    Srp256, Srp, Legacy_Auth;
 *  - `authPlugin` (the legacy single choice) moves that plugin to the front;
 *    alone, `authPlugin: 'Legacy_Auth'` keeps its historical meaning
 *    (Legacy_Auth only). With both, `authPlugin` must be in `authPlugins`.
 */
export function resolveAuthPlugins(authPlugin?: string, authPlugins?: readonly string[]): AuthPluginName[] {
  let list: AuthPluginName[];
  if (authPlugins !== undefined) {
    if (!Array.isArray(authPlugins) || authPlugins.length === 0) {
      throw new Error('authPlugins must be a non-empty array of plugin names');
    }
    list = [...new Set(authPlugins.map((p) => canonical(p, AUTH_PLUGINS, 'auth plugin')))];
  } else {
    list = [...DEFAULT_AUTH_PLUGINS];
  }
  if (authPlugin !== undefined && authPlugin !== 'auto') {
    const first = canonical(authPlugin, AUTH_PLUGINS, 'auth plugin');
    if (authPlugins !== undefined && !list.includes(first)) {
      throw new Error(`authPlugin '${first}' is not in authPlugins [${list.join(', ')}]`);
    }
    if (authPlugins === undefined && first === 'Legacy_Auth') return ['Legacy_Auth'];
    list = [first, ...list.filter((p) => p !== first)];
  }
  return list;
}

/** Move a remembered plugin to the front of `list`, when the list allows it. */
export function preferPlugin(list: readonly AuthPluginName[], remembered: string | undefined): AuthPluginName[] {
  if (!remembered || list[0] === remembered) return [...list];
  const hit = list.find((p) => p === remembered);
  if (!hit) return [...list];
  return [hit, ...list.filter((p) => p !== hit)];
}

/**
 * The ordered wire-crypt preference list.
 *  - undefined → DEFAULT_WIRE_CRYPT_PLUGINS;
 *  - one name → that plugin, then Arc4 as before (a requested plugin the
 *    server does not list degrades to Arc4 when the server offers it);
 *  - an array → exactly those plugins, in that order (an allow-list).
 */
export function resolveWireCryptPlugins(choice?: string | readonly string[]): WireCryptPluginName[] {
  if (choice === undefined) return [...DEFAULT_WIRE_CRYPT_PLUGINS];
  if (typeof choice === 'string') {
    const one = canonical(choice, WIRE_CRYPT_PLUGINS, 'wire-crypt plugin');
    return one === 'Arc4' ? ['Arc4'] : [one, 'Arc4'];
  }
  if (!Array.isArray(choice) || choice.length === 0) {
    throw new Error('wireCryptPlugin must be a plugin name or a non-empty array of names');
  }
  return [...new Set(choice.map((p) => canonical(p, WIRE_CRYPT_PLUGINS, 'wire-crypt plugin')))];
}

/** One crypt key type the server can use, with the plugins it offers for it. */
export interface ServerCryptKey {
  type: string;
  plugins: string[];
  /** Plugin-specific data (ChaCha IV), by plugin name. */
  specific: Map<string, Buffer>;
}

const TAG_KEY_TYPE = 0;
const TAG_KEY_PLUGINS = 1;
const TAG_PLUGIN_SPECIFIC = 3;

/**
 * Parse server key blobs (accept keys, op_cont_auth keys, the auth-completing
 * op_response data). Untagged clumplets: `[tag:1][len:1][data:len]`
 * (remote/remote.cpp rem_port::addServerKeys). Unknown tags are skipped.
 */
export function parseServerKeys(blobs: readonly Buffer[]): ServerCryptKey[] {
  const keys: ServerCryptKey[] = [];
  for (const blob of blobs) {
    let type = '';
    let current: ServerCryptKey | null = null;
    let pos = 0;
    while (pos + 2 <= blob.length) {
      const tag = blob[pos]!;
      const len = blob[pos + 1]!;
      const data = blob.subarray(pos + 2, pos + 2 + len);
      pos += 2 + len;
      if (tag === TAG_KEY_TYPE) {
        type = data.toString('latin1');
      } else if (tag === TAG_KEY_PLUGINS) {
        current = { type, plugins: data.toString('latin1').split(/[\s,]+/).filter(Boolean), specific: new Map() };
        keys.push(current);
      } else if (tag === TAG_PLUGIN_SPECIFIC && current) {
        const nul = data.indexOf(0);
        if (nul > 0) current.specific.set(data.toString('latin1', 0, nul), Buffer.from(data.subarray(nul + 1)));
      }
    }
  }
  return keys;
}

/** Plugins whose key setup needs server-provided specific data (an IV). */
const NEEDS_IV = new Set<string>(['ChaCha', 'ChaCha64']);

export type CryptChoice =
  /** Request `plugin`; `iv` is the server's specific data, when any. */
  | { plugin: string; iv: Buffer | null }
  /** The server listed its plugins and none of ours is usable. */
  | { plugin: null; offered: string[] };

/**
 * Pick the wire-crypt plugin: the first of `prefs` that the server lists for
 * the Symmetric key (and, for ChaCha, for which it sent an IV).
 *
 * When the server listed nothing: if `listComplete` (the auth-completing
 * op_response — where the server puts its keys — was read), the server has
 * wire crypt disabled and fbclient would not send op_crypt either
 * (rem_port::tryNewKey never matches); otherwise request `prefs[0]` as
 * earlier releases did and let the handshake report what is missing.
 */
export function selectWireCryptPlugin(
  prefs: readonly string[],
  keys: readonly ServerCryptKey[],
  listComplete = false,
): CryptChoice {
  const symmetric = keys.filter((k) => k.type === 'Symmetric');
  if (symmetric.length === 0) {
    if (listComplete) return { plugin: null, offered: [] };
    const plugin = prefs[0]!;
    return { plugin, iv: findIv(keys, plugin) };
  }
  const offered = [...new Set(symmetric.flatMap((k) => k.plugins))];
  for (const want of prefs) {
    if (!offered.some((o) => o.toLowerCase() === want.toLowerCase())) continue;
    const iv = findIv(symmetric, want);
    if (NEEDS_IV.has(want) && !iv) continue; // protocol < 16 sends no IV: ChaCha is unusable
    return { plugin: want, iv };
  }
  return { plugin: null, offered };
}

function findIv(keys: readonly ServerCryptKey[], plugin: string): Buffer | null {
  for (const k of keys) {
    const iv = k.specific.get(plugin);
    if (iv) return iv;
  }
  return null;
}

// ── Accepted-plugin memory ────────────────────────────────────────────────

const MEMORY_LIMIT = 256;
const accepted = new Map<string, AuthPluginName>();

/**
 * Memory key. The plugin a server accepts depends on its AuthServer list AND
 * on the account (a user that only exists in the legacy security database
 * authenticates with Legacy_Auth while SYSDBA uses Srp256 on the same
 * server), so the key is host:port plus the user name.
 */
export function authMemoryKey(host: string, port: number, user: string): string {
  return `${host.toLowerCase()}:${port}/${user}`;
}

export function recallAuthPlugin(key: string): AuthPluginName | undefined {
  return accepted.get(key);
}

export function rememberAuthPlugin(key: string, plugin: string): void {
  const name = AUTH_PLUGINS.find((p) => p === plugin);
  if (!name) return;
  accepted.delete(key); // re-insert = most recent
  accepted.set(key, name);
  if (accepted.size > MEMORY_LIMIT) accepted.delete(accepted.keys().next().value!);
}

export function forgetAuthPlugin(key: string): void {
  accepted.delete(key);
}

/** Forget every remembered auth plugin (tests, credential rotation). */
export function clearAuthPluginMemory(): void {
  accepted.clear();
}
