import type { FirebirdTranscodeAdapter } from '../charset/decoder.js';
import type { CharsetPage } from '../charset/pages.js';
import type { TransactionOptions } from '../protocol/transaction.js';
import { WireCryptLevel } from '../protocol/constants.js';
import { TZ_NAMES } from '../types/timezones.js';
import type { NumericsMode } from '../types/numeric.js';
import { requireTemporal, type DatesMode } from '../types/date-modes.js';
import { FirebirdError } from './errors.js';
import {
  resolveAuthPlugins,
  resolveWireCryptPlugins,
  type AuthPluginName,
  type WireCryptPluginName,
} from '../protocol/negotiate.js';

export type WireCryptOption = 'enabled' | 'disabled' | 'required';

/**
 * Blob fetch mode: which blob columns come back as lazy `Blob` handles vs
 * eagerly materialized values (text → string a.k.a. memo, binary → Buffer).
 */
export type BlobMode = 'eager' | 'lazy' | 'lazy-binary' | 'lazy-text';

/**
 * Per-column blob configuration: a base mode plus named overrides. Column
 * names match the row key (alias-aware) — bare (`DOC`) or FROM-alias
 * qualified (`A.DOC`), case-insensitive. A column listed in both arrays is a
 * configuration error (throws at query time).
 *
 * ```ts
 * blobs: { default: 'lazy-binary', eager: ['THUMB'], lazy: ['HUGE_XML'] }
 * ```
 */
export interface BlobColumnModes {
  /** Base mode for blob columns not named below. Default 'eager'. */
  default?: BlobMode;
  /** Columns always materialized (string for memos, Buffer for binary). */
  eager?: string[];
  /** Columns always returned as lazy `Blob` handles. */
  lazy?: string[];
}

/** The `blobs` option: a plain mode or the per-column form. */
export type BlobsOption = BlobMode | BlobColumnModes;

/** True when this blobs config can put lazy handles in rows (needs a tx). @internal */
export function blobsMayProduceLazy(opt: BlobsOption): boolean {
  if (typeof opt === 'string') return opt !== 'eager';
  return (opt.default ?? 'eager') !== 'eager' || (opt.lazy?.length ?? 0) > 0;
}

/**
 * Read-ahead for LAZY blobs in `queryStream`: while the consumer processes
 * row N, the driver prefetches upcoming rows' blob contents in background
 * op-lock slices, so `.buffer()/.text()/.stream()` resolve without wire round
 * trips. Purely an optimization — skipped rows, out-of-order reads, or
 * budget-exceeding blobs silently fall back to the on-demand path.
 *
 * - `true` → depth 1, all lazy blob columns
 * - `n` → depth n
 * - `{ columns?, depth?, maxBytes? }` — restrict to named columns; `maxBytes`
 *   bounds prefetched-but-unconsumed memory per stream (default 16 MiB; may
 *   overshoot by at most one blob since sizes aren't known upfront).
 * - `false` → disabled (overrides a connection-level default)
 */
export type BlobReadAheadOption = boolean | number | { columns?: string[]; depth?: number; maxBytes?: number };

/** Normalized read-ahead config. @internal */
export interface ResolvedReadAhead {
  /** Lowercased column names, or null = every lazy blob column. */
  columns: string[] | null;
  depth: number;
  maxBytes: number;
}

const READ_AHEAD_DEFAULT_BYTES = 16 * 1024 * 1024;

/** Normalize a user read-ahead option (undefined/false → null = off). @internal */
export function resolveReadAhead(raw: BlobReadAheadOption | undefined): ResolvedReadAhead | null {
  if (!raw) return null;
  if (raw === true) return { columns: null, depth: 1, maxBytes: READ_AHEAD_DEFAULT_BYTES };
  if (typeof raw === 'number') return { columns: null, depth: Math.max(1, Math.floor(raw)), maxBytes: READ_AHEAD_DEFAULT_BYTES };
  return {
    columns: raw.columns?.map((c) => c.toLowerCase()) ?? null,
    depth: Math.max(1, Math.floor(raw.depth ?? 1)),
    maxBytes: Math.max(65_536, raw.maxBytes ?? READ_AHEAD_DEFAULT_BYTES),
  };
}

export interface FirebirdConnectionOptions {
  host?: string;
  port?: number;
  database: string;
  user?: string;
  password?: string;

  role?: string | null;
  /**
   * FB6+: initial schema search path for the session (unqualified-name
   * resolution). Array or comma-separated string; FB6's default is
   * `PUBLIC, SYSTEM` (SYSTEM is appended automatically if omitted).
   * Pre-FB6 servers silently ignore it.
   */
  searchPath?: string | string[] | null;
  /**
   * FB6+: owner of a newly created database (`createDatabase` only; the
   * attaching user must have the privilege to create databases for others,
   * e.g. SYSDBA). Ignored on plain `connect`.
   */
  owner?: string | null;
  /**
   * Attach WITHOUT firing database-level triggers (`isc_dpb_no_db_triggers`,
   * the item behind `isql -nodbtriggers` / `gbak -nodbtriggers`). Default false.
   *
   * Use it to read a database copy exactly as it is (comparison / audit
   * tools), or to get back into a database whose ON CONNECT trigger is broken.
   *
   * Skips only DATABASE triggers: ON CONNECT, ON DISCONNECT, ON TRANSACTION
   * START / COMMIT / ROLLBACK. DDL triggers (`BEFORE/AFTER ANY DDL STATEMENT`)
   * are database-level too and are skipped as well. Table (DML) triggers still
   * fire normally.
   *
   * **Permission required** — otherwise the server REJECTS the connection
   * (`FirebirdError`, gdsCode 335544788 `isc_adm_task_denied`, SQLSTATE
   * 28000, "Unable to perform operation"); it never silently connects with
   * the triggers on:
   * - Firebird 3: SYSDBA, the database owner, or a user connected WITH the
   *   `RDB$ADMIN` role (`role: 'RDB$ADMIN'` — a grant alone is not enough).
   * - Firebird 4+: the `IGNORE_DB_TRIGGERS` system privilege (the error adds
   *   "System privilege IGNORE_DB_TRIGGERS is missing"). SYSDBA, the owner
   *   and `RDB$ADMIN` have it; a custom role can be given it
   *   (`create role r set system privileges to IGNORE_DB_TRIGGERS; grant r to u;`
   *   then connect with `role: 'R'`).
   *
   * Applies to every connection a pool opens and to `reconnect()`.
   */
  noDBTriggers?: boolean;
  /** Connection charset (lc_ctype). Default UTF8. */
  charset?: string;
  /** Compatibility alias for charset. */
  encoding?: string;

  lowercaseKeys?: boolean;
  pageSize?: number;

  connectTimeoutMs?: number;
  /**
   * Fail the connection when the server sends nothing for this long while a
   * response is awaited (a dead peer, a silent network drop, a stalled
   * server). The pending operation rejects with `FirebirdConnectionError`,
   * the socket is closed and `isAlive` turns false. Idle connections never
   * time out. It must exceed your slowest statement: a long query sends
   * nothing until it finishes — use `statementTimeoutMs` to bound queries.
   * Default 0 (wait forever).
   */
  socketTimeoutMs?: number;
  /** TCP keepalive (SO_KEEPALIVE) on the main socket. Default false. */
  keepAlive?: boolean;
  /** Idle time before the first keepalive probe (ms); 0 = OS default. Default 0. */
  keepAliveInitialDelayMs?: number;
  /**
   * Default statement timeout for every statement this connection runs
   * (`QueryOptions.statementTimeoutMs` overrides it per call). On expiry the
   * statement fails with `FirebirdStatementTimeoutError` and the connection
   * stays usable. Firebird 4+ enforces it server-side (sent with each
   * execute); on Firebird 3 the driver emulates it with `op_cancel`. The
   * clock covers execute and every fetch of a cursor — for a stream, time
   * your code spends between rows counts too. Not applied to `executeBatch`.
   * Default 0 (none; the server's own `StatementTimeout` setting still
   * applies on FB4+).
   */
  statementTimeoutMs?: number;

  wireCrypt?: WireCryptOption;
  /** zlib wire compression (server needs WireCompression=true). Default off. */
  wireCompression?: boolean;
  /**
   * Wire-crypt cipher choice, matched against the plugins the server lists
   * after authentication (the first acceptable one wins):
   *  - unset: `['Arc4', 'ChaCha64', 'ChaCha']` — Arc4 when the server offers
   *    it (as in earlier releases), else ChaCha64/ChaCha (FB4+);
   *  - one name: that plugin, falling back to Arc4 if the server lacks it;
   *  - an array: exactly those plugins, in that order (e.g.
   *    `['ChaCha64', 'ChaCha']` never settles for Arc4).
   */
  wireCryptPlugin?: WireCryptPluginName | WireCryptPluginName[];
  /**
   * Put this auth plugin first (the client sends its data up front). Alone,
   * `'Legacy_Auth'` means Legacy_Auth only. `'auto'` = default order.
   */
  authPlugin?: AuthPluginName | 'auto';
  /**
   * Ordered allow-list of auth plugins. Default `['Srp256', 'Srp',
   * 'Legacy_Auth']` (fbclient's default AuthClient). Plugins left out are
   * never used — even if the server asks for them (a server always appends
   * its last AuthServer plugin to the negotiation, so this is enforced
   * client-side). `['Srp256', 'Srp']` excludes the DES-based Legacy_Auth.
   */
  authPlugins?: AuthPluginName[];
  /**
   * Remember, per host:port and user, the auth plugin the server accepted,
   * and offer it first next time — saving the round trips spent on a plugin
   * the server then declines (e.g. a legacy-only account that fails Srp256
   * and Srp before Legacy_Auth). Only reorders within `authPlugins`, never
   * overrides an explicit `authPlugin`; if a remembered plugin stops working
   * the driver forgets it and retries once with the default order.
   * Default true.
   */
  rememberAuthPlugin?: boolean;

  blobAsText?: boolean;
  /**
   * Default blob handling.
   * - 'eager' (default): materialize during decode — text blobs (memos)
   *   arrive as strings, binary blobs as Buffers.
   * - 'lazy': every blob column becomes a `Blob` handle.
   * - 'lazy-binary': binary blobs lazy, text blobs (memos) eager — the
   *   file-export sweet spot.
   * - 'lazy-text': text blobs lazy, binary blobs eager.
   * - `{ default?, eager?: [cols], lazy?: [cols] }`: per-column overrides on
   *   top of a base mode (see BlobColumnModes).
   */
  blobs?: BlobsOption;
  /** Default lazy-blob read-ahead for `queryStream` (see BlobReadAheadOption). */
  blobReadAhead?: BlobReadAheadOption;
  /**
   * FB 5.0.2+ (protocol ≥ 19): blobs up to this size (bytes) ride INLINE with
   * the row data — zero extra round trips for small blobs/memos. Clamped to
   * 0–65535; 0 disables. Ignored by older servers. Default 65535.
   */
  maxInlineBlobSize?: number;
  /**
   * Byte budget for received-but-unread inline blobs per connection
   * (mirrors fbclient's blob cache). Overflow is silently dropped — those
   * blobs read via the normal path. Default 10 MiB.
   */
  maxBlobCacheSize?: number;
  blobWriteChunkSize?: number;
  blobReadChunkSize?: number;
  /** Rows requested per fetch round trip. */
  fetchSize?: number;

  /**
   * Default for `TransactionOptions.autoUpgradeReadOnly`: transparently
   * upgrade a read-only transaction to read-write (commit + reopen + replay
   * the failing statement once) when a write is attempted in it. Default
   * false. See `TransactionOptions.autoUpgradeReadOnly` for the semantics.
   */
  autoUpgradeReadOnly?: boolean;

  /**
   * Baseline `TransactionOptions` for EVERY transaction this connection
   * starts — explicit (`startTransaction`/`transaction`) and implicit
   * (`query`/`run`/`execute`/`executeBatch`/`queryStream`/`prepare`/
   * `executeScript`) alike. Per-call options override individual fields;
   * unset fields fall back to these defaults. Default `{}`, i.e. Firebird's
   * classic snapshot / read-write / wait-with-no-timeout.
   *
   * High-concurrency example (read committed, bounded lock waits, reads stay
   * GC-friendly, one-shot writes auto-upgrade and replay):
   * ```ts
   * defaultTransaction: { isolation: 'readCommitted', readOnly: true, wait: 5, autoUpgradeReadOnly: true }
   * ```
   * Exception: `executeBatch` always opens its implicit transaction
   * read-write (it is DML by contract), overriding a `readOnly: true` default.
   */
  defaultTransaction?: TransactionOptions;

  /**
   * How TIMESTAMP/TIME WITH TIME ZONE columns decode:
   * - 'instant' (default): JS `Date` — the exact UTC instant; the stored
   *   zone id is dropped.
   * - 'zoned': `ZonedDate { date, zone }` — same instant plus the zone
   *   ('Europe/Lisbon' or '+02:30'), round-trippable as a parameter.
   * Connection-level only (column readers are cached per statement).
   */
  timeZones?: 'instant' | 'zoned';

  /**
   * FB4+: the session time zone, sent at attach (`isc_dpb_session_time_zone`).
   * The server uses it for every naive ⇄ zoned conversion (casting a
   * WITH TIME ZONE value to plain TIMESTAMP, comparing naive with zoned
   * values, zoneless parameters under `SET BIND OF TIME ZONE TO LEGACY`) and
   * for LOCALTIMESTAMP / LOCALTIME / CURRENT_DATE.
   * - unset (default): the server's OS zone, as before.
   * - a region name (`'Europe/Lisbon'`) or an offset (`'+02:00'`, `'-03:30'`).
   *   Region names are checked against Firebird's zone table client-side.
   * - `'auto'`: this process's zone (`Intl.DateTimeFormat().resolvedOptions().timeZone`),
   *   resolved when the options are resolved (once per `connect()` / pool
   *   connection; `reconnect()` reuses it).
   * Firebird 3 has no time zone support and ignores the item.
   */
  sessionTimeZone?: string | 'auto' | null;

  /**
   * How scale-0 `BIGINT` columns decode:
   * - 'auto' (default): `number` when within ±(2^53 − 1), else `bigint`.
   * - 'bigint': always `bigint`.
   * - 'number': always `number` (lossy beyond 2^53).
   * SMALLINT/INTEGER are always `number`, INT128 always `bigint`; scaled
   * NUMERIC/DECIMAL follow `numerics` instead.
   */
  int64As?: 'auto' | 'bigint' | 'number';

  /**
   * How scaled `NUMERIC`/`DECIMAL` columns decode (any storage: SMALLINT,
   * INTEGER, BIGINT, INT128):
   * - 'number' (default): JS `number` — lossy beyond 2^53 and subject to
   *   binary rounding.
   * - 'string': the exact decimal with every scale digit, as the server's
   *   own `cast(… as varchar)` prints it: `'12345678901234567.89'`,
   *   `'123.4500'`, `'-0.05'`.
   * - 'safe': `number` when it prints back as exactly the stored decimal,
   *   else the exact string.
   * Overridable per query (`QueryOptions.numerics`).
   */
  numerics?: NumericsMode;

  /**
   * How DATE / TIME / TIMESTAMP (and WITH TIME ZONE) columns decode:
   * - 'date' (default): JS `Date` (milliseconds; naive types as local
   *   wall-clock; zoned types per `timeZones`).
   * - 'string': exact text in the server's own `cast(… as varchar)` format,
   *   full 1/10000 s precision: `'2026-12-18'`, `'10:00:00.1234'`,
   *   `'2026-12-18 10:00:00.1234'`, zoned types add the zone:
   *   `'2026-12-18 10:00:00.1234 Europe/Lisbon'`.
   * - 'temporal': `Temporal.PlainDate` / `PlainTime` / `PlainDateTime`;
   *   zoned types → `Temporal.ZonedDateTime`. Needs `globalThis.Temporal`
   *   (native or a polyfill you install); connect throws if it is missing.
   * All three bind back as parameters at full precision. Overridable per
   * query (`QueryOptions.dates`). `timeZones` applies to 'date' mode only.
   */
  dates?: DatesMode;

  charsetNoneEncoding?: string;
  transcodeAdapter?: FirebirdTranscodeAdapter;
  charsetOverrides?: Record<string, string>;

  /**
   * Transliteration pages: pluggable charset codecs matched by name against
   * declared column charsets, `charsetNoneEncoding`, and `charsetOverrides`
   * values. A user page here overrides the driver's built-in codec for the
   * same name (including Buffer-native paths); names nothing claims fall back
   * to the built-in pages and then iconv-lite. Build single-byte pages from a
   * 256-character table with `defineSingleBytePage` (exported from
   * `@fast-firebird/core/charsets`).
   * ```ts
   * import { defineSingleBytePage } from '@fast-firebird/core/charsets';
   * connect({ ..., transliterations: [defineSingleBytePage('MYPAGE', table256)] })
   * ```
   */
  transliterations?: CharsetPage[];

  /**
   * Prepared statements kept per connection, keyed by SQL text (LRU).
   * A cache hit makes repeat queries a single round trip. 0 disables.
   * Default 64.
   */
  statementCacheSize?: number;

  /**
   * `node:diagnostics_channel` tracing (see the diagnostics guide). The
   * channels publish only when something subscribes; SQL parameters are
   * left out of the payloads unless `includeParams` is true (they often hold
   * personal data).
   */
  diagnostics?: { includeParams?: boolean };

  /** @internal Deterministic SRP ephemeral seed — testing only. */
  srpSeed?: Buffer;
}

/** Legacy node-firebird option names accepted at the boundary. */
export interface LegacyOptionAliases {
  lowercase_keys?: boolean;
  retryConnectionInterval?: number;
  blobChunkSize?: number;
  connectTimeout?: number;
  pluginName?: string;
}

export interface ResolvedOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  role: string | null;
  searchPath: string | null;
  owner: string | null;
  /** Send isc_dpb_no_db_triggers. */
  noDBTriggers: boolean;
  charset: string;
  lowercaseKeys: boolean;
  pageSize: number;
  connectTimeoutMs: number;
  socketTimeoutMs: number;
  keepAlive: boolean;
  keepAliveInitialDelayMs: number;
  statementTimeoutMs: number;
  wireCrypt: WireCryptLevel;
  wireCompression: boolean;
  wireCryptPlugin: WireCryptPluginName | WireCryptPluginName[] | undefined;
  authPlugin: string | undefined;
  authPlugins: AuthPluginName[] | undefined;
  rememberAuthPlugin: boolean;
  blobAsText: boolean;
  blobs: BlobsOption;
  blobReadAhead: ResolvedReadAhead | null;
  maxInlineBlobSize: number;
  maxBlobCacheSize: number;
  autoUpgradeReadOnly: boolean;
  defaultTransaction: TransactionOptions;
  timeZones: 'instant' | 'zoned';
  /** Validated session time zone (`'auto'` already resolved), or null. */
  sessionTimeZone: string | null;
  int64As: 'auto' | 'bigint' | 'number';
  numerics: NumericsMode;
  dates: DatesMode;
  blobWriteChunkSize: number;
  blobReadChunkSize: number;
  fetchSize: number;
  charsetNoneEncoding: string | undefined;
  transcodeAdapter: FirebirdTranscodeAdapter | undefined;
  charsetOverrides: Record<string, string> | undefined;
  transliterations: CharsetPage[] | undefined;
  statementCacheSize: number;
  /** Put SQL parameters in diagnostics_channel payloads. */
  diagnosticsIncludeParams: boolean;
  srpSeed: Buffer | undefined;
}

const WIRE_CRYPT_MAP: Record<WireCryptOption, WireCryptLevel> = {
  disabled: WireCryptLevel.disabled,
  enabled: WireCryptLevel.enabled,
  required: WireCryptLevel.required,
};

export const NUMERICS_MODES = ['number', 'safe', 'string'] as const;
export const DATES_MODES = ['date', 'string', 'temporal'] as const;

/** Validate `dates`; 'temporal' needs the Temporal API right now. @internal */
export function resolveDatesMode(value: DatesMode | undefined): DatesMode {
  const mode = oneOf('dates', value, DATES_MODES, 'date');
  if (mode === 'temporal') requireTemporal();
  return mode;
}

/** Validate an enumerated option (undefined → default). @internal */
export function oneOf<T extends string>(name: string, value: T | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined || value === null) return fallback;
  if (!allowed.includes(value)) {
    throw new FirebirdError(`Invalid ${name} option '${String(value)}' (expected ${allowed.map((a) => `'${a}'`).join(', ')})`);
  }
  return value;
}

/** p_sqldata_timeout is an unsigned 32-bit ms count. @internal */
export function clampTimeout(v: number | undefined): number {
  if (!v || !Number.isFinite(v) || v <= 0) return 0;
  return Math.min(Math.ceil(v), 0xffffffff);
}

/** Normalizes user options (incl. legacy aliases) into internal options. */
export function resolveOptions(raw: FirebirdConnectionOptions & LegacyOptionAliases): ResolvedOptions {
  // Fail fast on unknown plugin names (the handshake re-resolves the lists).
  resolveAuthPlugins(raw.authPlugin ?? raw.pluginName, raw.authPlugins);
  resolveWireCryptPlugins(raw.wireCryptPlugin);
  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  return {
    host: raw.host ?? '127.0.0.1',
    port: raw.port ?? 3050,
    database: raw.database,
    user: raw.user ?? 'SYSDBA',
    password: raw.password ?? 'masterkey',
    role: raw.role ?? null,
    searchPath: Array.isArray(raw.searchPath) ? raw.searchPath.join(', ') : (raw.searchPath ?? null),
    owner: raw.owner ?? null,
    noDBTriggers: raw.noDBTriggers === true,
    charset: (raw.charset ?? raw.encoding ?? 'UTF8').toUpperCase(),
    lowercaseKeys: raw.lowercaseKeys ?? raw.lowercase_keys ?? false,
    pageSize: raw.pageSize ?? 8192,
    connectTimeoutMs: raw.connectTimeoutMs ?? raw.connectTimeout ?? 10_000,
    socketTimeoutMs: Math.max(0, raw.socketTimeoutMs ?? 0),
    keepAlive: raw.keepAlive ?? false,
    keepAliveInitialDelayMs: Math.max(0, raw.keepAliveInitialDelayMs ?? 0),
    statementTimeoutMs: clampTimeout(raw.statementTimeoutMs),
    wireCrypt: WIRE_CRYPT_MAP[raw.wireCrypt ?? 'enabled'],
    wireCompression: raw.wireCompression ?? false,
    wireCryptPlugin: raw.wireCryptPlugin,
    authPlugin: raw.authPlugin === 'auto' ? undefined : (raw.authPlugin ?? (raw.pluginName as string | undefined)),
    authPlugins: raw.authPlugins,
    rememberAuthPlugin: raw.rememberAuthPlugin ?? true,
    blobAsText: raw.blobAsText ?? false,
    blobs: raw.blobs ?? 'eager',
    blobReadAhead: resolveReadAhead(raw.blobReadAhead),
    maxInlineBlobSize: clamp(raw.maxInlineBlobSize ?? 65_535, 0, 65_535),
    maxBlobCacheSize: Math.max(0, raw.maxBlobCacheSize ?? 10 * 1024 * 1024),
    autoUpgradeReadOnly: raw.autoUpgradeReadOnly ?? false,
    defaultTransaction: raw.defaultTransaction ?? {},
    timeZones: oneOf('timeZones', raw.timeZones, ['instant', 'zoned'] as const, 'instant'),
    int64As: oneOf('int64As', raw.int64As, ['auto', 'bigint', 'number'] as const, 'auto'),
    numerics: oneOf('numerics', raw.numerics, NUMERICS_MODES, 'number'),
    dates: resolveDatesMode(raw.dates),
    sessionTimeZone: resolveSessionTimeZone(raw.sessionTimeZone),
    // Wire maximum by default — blob throughput is round-trip-bound.
    blobWriteChunkSize: clamp(raw.blobWriteChunkSize ?? raw.blobChunkSize ?? 65_535, 1, 65_535),
    blobReadChunkSize: clamp(raw.blobReadChunkSize ?? 65_535, 1, 65_535),
    fetchSize: clamp(raw.fetchSize ?? 400, 1, 65_535),
    charsetNoneEncoding: raw.charsetNoneEncoding,
    transcodeAdapter: raw.transcodeAdapter,
    charsetOverrides: raw.charsetOverrides,
    transliterations: raw.transliterations,
    statementCacheSize: clamp(raw.statementCacheSize ?? 64, 0, 10_000),
    diagnosticsIncludeParams: raw.diagnostics?.includeParams === true,
    srpSeed: raw.srpSeed,
  };
}

let tzNamesUpper: Map<string, string> | undefined;

/**
 * Validate a `sessionTimeZone` value and return the exact text to send.
 * Offsets are normalized to `+HH:MM`; region names are matched
 * case-insensitively against Firebird's zone table and returned in its
 * canonical spelling. `'auto'` becomes the process zone. @internal
 */
export function resolveSessionTimeZone(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  let name = raw.trim();
  if (name.toLowerCase() === 'auto') {
    name = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  }
  const off = /^([+-])(\d{1,2}):?(\d{2})$/.exec(name);
  if (off) {
    const h = Number(off[2]);
    const m = Number(off[3]);
    if (h > 14 || m > 59 || h * 60 + m > 14 * 60) {
      throw new RangeError(`sessionTimeZone: offset '${raw}' is out of range (-14:00 .. +14:00)`);
    }
    return `${off[1]}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  if (!tzNamesUpper) {
    tzNamesUpper = new Map();
    for (const n of TZ_NAMES) tzNamesUpper.set(n.toUpperCase(), n);
  }
  const canonical = tzNamesUpper.get(name.toUpperCase());
  if (!canonical) {
    throw new RangeError(
      `sessionTimeZone: unknown time zone '${raw}'` +
        (raw.trim().toLowerCase() === 'auto' ? ` (process zone '${name}')` : '') +
        ` — use a Firebird region name such as 'Europe/Lisbon' or an offset such as '+02:00'`,
    );
  }
  return canonical;
}
