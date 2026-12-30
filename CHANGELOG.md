# Changelog

Release notes for `@fast-firebird/core` and `@fast-firebird/drizzle`, which
are versioned together. Each version is also a GitHub Release.

## 0.4.0 (2026-12-30)

### Added

- **Diagnostics through `node:diagnostics_channel`**: tracing channels
  `fast-firebird:query` (query, stream, prepare, prepared, batch, script),
  `fast-firebird:connect` (attach, create, reconnect),
  `fast-firebird:transaction` (start, commit, rollback, retaining, restart)
  and `fast-firebird:pool:acquire` (`waitMs`), plus the plain channel
  `fast-firebird:pool:release` (`heldMs`). Payloads carry a connection
  descriptor (never the password), row counts and `roundTrips`. Parameters
  only with the new connection option `diagnostics: { includeParams: true }`.
  Zero cost without subscribers. See the diagnostics guide (OpenTelemetry
  example included).
- **`Pool` is generic over a connection type with an injected connector**:
  `createPool(options, connect)` and the exported types `PoolConnector`,
  `PoolableConnection`, `PoolTransaction`, `PoolSettings`, `PoolTarget`.
  The default (`createPool(options)`) is unchanged and still pools
  `Attachment`s; this is what `@fast-firebird/native` builds its pool on.
- `BlobHandle` type (the common surface of a lazy blob handle) and a
  `@fast-firebird/core/internal` subpath for sibling packages (not a public
  API: no semver guarantee).
- **Full result metadata in `QueryResult.columns`**: every `ColumnInfo` now
  also has `typeDeclaration` (`VARCHAR(50)`, `CHAR(10)`, `NUMERIC(?,2)`,
  `DECFLOAT(34)`, `BLOB SUB_TYPE BINARY`, …), the raw wire describe exactly
  as the server sent it — `sqlType` (the numeric type code without the
  nullable bit, e.g. `580`), `subType`, `rawScale` (e.g. `-2` for
  `NUMERIC(9,2)`; the charset id for a text blob) and `length` (bytes on the
  wire) — for consumers that need the exact describe, e.g. to rebuild
  `NUMERIC(p,s)` or cross-check byte lengths; plus `scale` (SQL sign: `2` for
  `NUMERIC(9,2)`), `precision` (DECFLOAT), `charset`
  (the charset the value arrives in), `charLength`, `alias`, `owner` and
  `relationAlias`. They come from the prepare describe: no extra round trip.
  `type` is unchanged. Also in `@fast-firebird/native`, which never sets
  `relationAlias`.
- **`columnMetadata: 'catalog'`** query option: reads `RDB$RELATION_FIELDS` /
  `RDB$FIELDS` in the query's own transaction (no new transaction, no commit)
  to add NUMERIC/DECIMAL `precision` (so `typeDeclaration` becomes `NUMERIC(10,2)`),
  `domain` and `declaredCharset` to columns that come from a table or view.
  Costs one extra statement per call; nothing is cached. Works with
  `@fast-firebird/native` too.
- **`noDBTriggers` connection option**: attach without firing database-level
  triggers (`isc_dpb_no_db_triggers`, as `isql -nodbtriggers` /
  `gbak -nodbtriggers`): ON CONNECT / ON DISCONNECT, ON TRANSACTION START /
  COMMIT / ROLLBACK and DDL triggers are skipped; table triggers still fire.
  For reading a database copy exactly as it is, or recovering from a broken
  ON CONNECT trigger. Applies to pool connections and `reconnect()`; default
  `false` leaves the attach packet unchanged. **Needs a permission**:
  Firebird 3 — SYSDBA, the database owner or the `RDB$ADMIN` role (used on
  connect); Firebird 4+ — the `IGNORE_DB_TRIGGERS` system privilege
  (`RDB$ADMIN` has it, a custom role can be given it). Without it the server
  rejects the connection (`isc_adm_task_denied`, SQLSTATE 28000). Also in
  `@fast-firebird/native`.

### Changed

- **Pool liveness checks are now bounded: `validateTimeoutMs`, default
  5000 ms.** The ping on acquire (`validateOnAcquire`) and the
  `ALTER SESSION RESET` on release (`resetOnRelease`) used to wait without a
  limit, so a half-open idle connection (server gone, NAT entry dropped, no
  RST) hung `acquire()` until `socketTimeoutMs`, i.e. forever by default. A
  check that does not answer in time now drops the connection hard
  (socket closed, no detach round trip) and `acquire()` moves on to the next
  idle connection or opens a new one. A late answer never lends that
  connection. `validateTimeoutMs: 0` restores the unbounded wait. The
  `fast-firebird:pool:acquire` trace context gains `validateTimeouts`.
- New `Attachment.destroy()`: closes the socket immediately, without a
  detach and without waiting for the operation on the wire. The pool uses it
  through the new optional `PoolableConnection.destroy()`.
- `@fast-firebird/native`: `NativeAttachment.destroy()` can only abandon the
  connection, because fbclient's ping cannot be cancelled: the detach runs
  in the background once the blocked call returns, and the native handle and
  a libuv worker thread stay busy until then. See the native guide, "Known
  limitations".

## 0.3.0 (2026-12-21)

Correctness fixes found while reviewing node-firebird's recent history, exact
time-zone binding, and a round of features that mature drivers have: exact
numerics, string/Temporal dates, cancellation and timeouts, shared snapshots,
session reset, auth/crypt plugin negotiation.

> **Coming from npm 0.1.0?** v0.2.0 was tagged but never reached npm, so this
> is the first published release since 0.1.0. Read the
> [0.2.0 notes](https://github.com/mreis1/fast-firebird/releases/tag/v0.2.0)
> too: they carry their own upgrade notes (Node ≥ 22, a 10 s default lock
> wait, script client commands, the built-in win1252 codec).

### ⚠️ Upgrade notes

- **A JS `Date` bound to `TIMESTAMP/TIME WITH TIME ZONE` (FB4+) is now stored
  as its exact instant, with zone `+00:00`**, in every path (query, execute,
  prepared statements, streams, Drizzle). Before, it was sent as local
  wall-clock and the server applied the session time zone: with the app in
  Europe/Paris and the session in UTC, `new Date('2026-12-18T10:00:00Z')` was
  stored as 11:00 UTC (`executeBatch` already stored 10:00). Rows written while
  the two zones differed are off by that gap. When they matched, only the
  stored zone changes (session zone → `+00:00`): visible in
  `EXTRACT(HOUR …)`, `cast(… as varchar)` and `timeZones: 'zoned'` reads. Bind
  a `ZonedDate` to keep a named zone. There is no compatibility switch. Naive
  `TIMESTAMP`/`DATE`/`TIME`, reads, and Firebird 3 are not affected.
- **Pool borrow ping:** a connection released less than
  `validateAfterIdleMs` ago (default 1000 ms) is handed out without an
  `op_ping`, one round trip less per checkout. `validateAfterIdleMs: 0`
  restores a ping on every borrow. Server errors of SQLSTATE class 08
  ("connection shutdown", "connection lost") and "database shutdown" now mark
  the connection dead (`isAlive === false`), so the pool discards it.
- **`wireCrypt: 'enabled'`** against a server with `WireCrypt = Disabled` now
  connects unencrypted, as fbclient does. It used to fail; `'required'` still
  fails.
- **Drizzle `numeric()` / `decimal()`** return exact strings (`'1234.50'`).
  `drizzle(client, { numerics: 'number' })` restores JS numbers.

### New

- **Exact numerics:** `numerics: 'number' | 'safe' | 'string'` for
  NUMERIC/DECIMAL; `int64As` now applies.
- **Dates:** `dates: 'date' | 'string' | 'temporal'`, keeping Firebird's full
  1/10000 s precision.
- **Cancellation and timeouts:** cancel a running statement with `{ signal }`
  (`FirebirdCancelledError`, via `op_cancel`); `statementTimeoutMs`
  (`FirebirdStatementTimeoutError`; server-side on FB4+, emulated on FB3);
  `socketTimeoutMs`, `keepAlive`; bounded `disconnect({ timeoutMs })` and
  `pool.close({ timeoutMs })`.
- **Session reset:** pool `resetOnRelease` (FB4+) runs `ALTER SESSION RESET`
  before a connection is reused; `Attachment.resetSession()`.
- **`sessionTimeZone`** connection option (FB4+); `'auto'` uses the
  application's zone.
- **Shared snapshots (FB4+):** `pool.mapSnapshot`, `pool.snapshot`,
  `tx.getSnapshotNumber()`, `atSnapshotNumber`, and
  `isolation: 'readCommittedReadConsistency'`.
- **Auth and wire-crypt negotiation:** `authPlugins` allow-list (plugins left
  out are never used, even if the server asks); `wireCryptPlugin` accepts an
  ordered list matched against the server's; the accepted auth plugin is
  remembered per host:port and user (`rememberAuthPlugin`, on by default).
- **Drizzle:** `timestamp()` / `time()` take `{ withTimezone: true, mode? }`
  (`'date'` or `'zoned'`); introspection emits them.

### Fixes

- **Closing:** `disconnect()` and `dropDatabase()` racing a running statement
  could steal its reply and strand the caller; closing the transport now
  rejects a pending read. The pool replaces discarded connections for queued
  waiters and no longer leaks connections that finish opening after
  `close()`. Losing the event connection no longer causes an unhandled
  rejection, `events()` works again afterwards, and a throwing callback no
  longer kills the subscription.
- **Blobs returned by procedures** failed on recent Firebird 6 builds
  ("invalid BLOB ID" / "no permission"): output blobs are now described as
  `blr_blob2`, as fbclient does.
- **TIMESTAMP on DST-change days** was read an hour off (processes running in
  UTC were not affected), and years 0–99 were read and written as 19xx.
- **SQL text charset:** statements now go out in the connection charset, and
  column names and error text are decoded with it. Over WIN1252 a literal
  `'10€'` used to be sent as UTF-8 and read back as `10â‚¬`.
- **Cancel race:** a late cancel could desynchronize the response stream
  ("invalid transaction handle" on a later query).
- An invalid transaction option left a half-written packet that hung the next
  operation.
- Drizzle multi-row inserts into `WITH TIME ZONE` columns shifted the instant.
- An empty params object (`{}`) on SQL without `@name` markers threw
  `FirebirdParamError` instead of running with no parameters (a non-empty
  object still throws).
- `executeBatch` stores a region-zone `ZonedDate` into `TIME WITH TIME ZONE`
  exactly as `execute` does.

### Known limitations

- `executeBatch` does not apply `statementTimeoutMs`.
- A Drizzle multi-row insert whose rows omit a column fails with
  "Token unknown".
- Temporal (`dates: 'temporal'`) tests need `--harmony-temporal` on Node 22
  and are not run in CI.

---

Verified by 1934 core + 119 Drizzle tests, green against Firebird 3, 4, 5
and 6.

## 0.2.0 (2026-08-24, tagged but never published to npm)

The first feature release after the initial publish: named parameters, the FB4+ wire batch API, a much smarter script runner, physical incremental backup via the service manager, pool statement-cache control, and pluggable charset transliteration pages with a fast built-in win1252 codec. Two default changes deserve a read before upgrading.

### ⚠️ Upgrade notes

- **Node ≥ 22 required** (was ≥ 20). Node 20 reached end-of-life on 2026-04-30; the baseline is now maintenance LTS.
- **Default lock wait is now 10 seconds** instead of Firebird's native wait-forever. An unbounded default turns lock conflicts — including DDL blocked by another connection's prepared-statement metadata pins — into apparent hangs; now they fail after 10 s with a clear `lock time-out on wait transaction` error. `wait` semantics: a number is a timeout in seconds, `false` is nowait, **`true` opts back into Firebird's unbounded wait**, unset means 10 s (`DEFAULT_LOCK_TIMEOUT_SECONDS`, exported). See the [transactions guide](https://mreis1.github.io/fast-firebird/guide/transactions).
- **`executeScript` now processes transaction-control statements client-side by default.** Previously a `COMMIT`, `ROLLBACK` or `SET TRANSACTION` inside a script was sent to the server as regular DSQL, silently desynchronizing the executor's transaction — a latent bug. These statements are now handled by the driver (see the script runner section below) and are never transmitted to the server, regardless of options. Set `clientCommands: 'error'` to reject them instead.
- **WIN1252 text now decodes through a built-in codec instead of iconv-lite.** The 251 defined bytes are byte-identical to before. The 5 undefined bytes (`81 8D 8F 90 9D`) now pass through as C1 controls — matching Windows/Delphi behavior and making every byte sequence round-trip — where iconv produced an irreversible U+FFFD.

### Named parameters

Bind an object of values with `@name` markers — rewritten client-side to positional `?` and reordered, so it works uniformly across `query`/`execute`/`stream`/pool. Prepared statements rewrite once at prepare time. `@` was chosen over `:name` because a leading colon is a PSQL local-variable reference — `@` stays unambiguous even inside `EXECUTE BLOCK`. A repeated name binds every slot; a missing name throws. Positional arrays are unchanged.

### Wire batch API (Firebird 4+)

`executeBatch` on `Attachment`/`Transaction`/`Pool`/`PreparedStatement` uses the native batch protocol (`op_batch_create`/`msg`/`exec`): create + messages + execute go out in one flush — 300 rows on a cached statement is 3 round trips. Per-row update counts and errors, `continueOnError`, (async-)iterable row sources, ~8 MiB chunk cycles, blob support. Fails fast with a clear error on Firebird 3, which lacks the protocol.

### Script runner

- **Client commands processed driver-side**: `COMMIT` / `ROLLBACK [RETAIN]` act as checkpoints in `perScript` mode, `SET TRANSACTION` maps grammar-faithfully onto `TransactionOptions`, `SET AUTODDL ON` commits after each DDL statement, and `RECONNECT` re-attaches via the new `Attachment.reconnect()`. Each processed command yields a `StatementResult` and shows up in `onProgress`.
- **`transactionOptions`** (`perScript`/`perStatement`) and **caller-supplied `transaction`** — statements run on your transaction, which the script never commits or rolls back.
- **Typed errors**: `StatementResult.error` is `Error | FirebirdError` with lifted `gdsCode`/`sqlState` for retry-vs-stop classification; `ParsedStatement.kind` (`'ddl' | 'dml' | 'client' | 'other'`) plus exported `classifyStatement()`.
- **Comment-aware preprocessing**: new `commentRanges(sql)` and `stripComments(sql)` (length-preserving) share the parser's scanner, so they agree with `parseScript` by construction.

### Attachment.reconnect()

Re-establishes a dropped attachment in place: pre-reconnect transactions, prepared statements and lazy blobs are invalidated with a clear error, the statement cache is rebuilt, and a failed re-establish stays retryable. Pool-safe.

### Transactions

Connection-wide `defaultTransaction` merges baseline `TransactionOptions` under every transaction — explicit and implicit (`query`/`run`/`execute`/`executeBatch`/`queryStream`/`prepare`/`executeScript`); pool and drizzle inherit via connect options, and per-call fields override. With `autoUpgradeReadOnly`, a read-only default auto-upgrades to replay one-shot writes. A high-concurrency preset is one line: `{ isolation: 'readCommitted', readOnly: true, wait: 5, autoUpgradeReadOnly: true }`.

### Services: physical incremental backup

`Service.nbackup(db, file, { level | guid, noDBTriggers, direct })` and `Service.nrestore(files[], db)` drive nbackup through the service manager — level-0 while the database stays online, incremental levels on top, chain restore. GUID-based levels need Firebird 4+.

### Pool: statement cache vs. DDL

New `statementCache: 'keep' (default) | 'clear-on-release'` pool option. Cached prepared statements pin table metadata, and an attachment holding live statements *refuses to yield* its relation locks to waiting DDL; `clear-on-release` empties a connection's cache at every release (zero extra round trips on hand-off), so idle pool members yield to DDL in milliseconds at the cost of re-prepares. The [pooling guide](https://mreis1.github.io/fast-firebird/guide/pooling) documents the full yield-on-demand model.

### Charset transliteration pages

A pluggable codec layer for the charset-mess reality of legacy Firebird databases (new `@fast-firebird/core/charsets` subpath export):

- **`defineSingleBytePage(names, table256)`** — a complete single-byte codec from one 256-char string; identity map, strict mode, and native fast paths all derived from the table. Pass pages via the new `transliterations` connect option; user pages resolve ahead of built-ins and may shadow Buffer-native charsets. `charsetNoneEncoding`/`charsetOverrides` names resolve through pages too.
- **`aliasPage(claimedNames, targetName)`** — a one-line relabel for mislabeled legacy columns (the classic: declared `ISO8859_1`, actual win1252 bytes). Works for multi-byte targets too via iconv fallback; an unknown target throws immediately, never a silent fallback.
- **Built-in win1252 page** — byte-for-byte Windows/Delphi-faithful, full 256-byte bijection (see upgrade notes), with a native-first fast path: clean values never touch per-char JS. Measured against the previous iconv path on real data: decode 418 → 111 ns/cell (3.8×), end-to-end select of ~20k rows ~14% faster.

The [CHARSET NONE guide](https://mreis1.github.io/fast-firebird/guide/charset-none) was rewritten around the four levels of charset control, including a warning about the mislabeled-column trap.

### Docs

New documentation site — guides plus TypeDoc API reference: https://mreis1.github.io/fast-firebird/. The node-firebird migration guide gained a "defaults differ" warning and fixed a wrong isolation mapping (`ISOLATION_SERIALIZABLE` → `'serializable'`).

### Drizzle

`@fast-firebird/drizzle@0.2.0` tracks core 0.2.0; it inherits `defaultTransaction`, named parameters and the new defaults through the shared connect options.

---

Verified by ~1500 unit + integration tests, green against Firebird 3, 4, 5 and 6 on every commit.


## 0.1.0 (2026-07-18)

First published release.
