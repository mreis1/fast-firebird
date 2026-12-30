# fast-firebird — Roadmap

> Mission: the fastest, most reliable, most complete Firebird driver for Node.js.
> Pure TypeScript, Firebird 3/4/5, Drizzle-ready. See `AGENTS.md` for the full mandate.

## Package layout (monorepo, pnpm)

```
packages/
  core/                  @fast-firebird/core        — wire protocol driver (zero framework deps)
  pool/                  @fast-firebird/pool        — connection pooling (may fold into core)
  script/                @fast-firebird/script      — isql-style script parser + executor
  drizzle/               @fast-firebird/drizzle     — Drizzle ORM dialect + driver adapter
  compat-node-firebird/  @fast-firebird/compat      — legacy node-firebird(2) API shim
  benchmarks/            private                    — perf harness (vs node-firebird, latency sims)
```

`core` starts life containing the pool and script parser as subpaths; they split out
only when API surface stabilizes (avoid premature package fragmentation).

## Milestones

### M0 — Foundation ✅ (2026-07-08/09)
- [x] Monorepo scaffold (pnpm, TS strict, vitest, tsup)
- [x] Reference sources cloned into `references/` (gitignored): node-firebird, node-firebird2,
      rsfbclient, jaybird, python3-driver, firebird core
- [x] Protocol research notes in `plans/research/` (3 documents)
- [x] Docker safety rules (`plans/docker-safety.md`)

### M1 — Connect & authenticate ✅ (2026-07-09)
- [x] TCP transport with buffered reader/writer, connect timeout
- [x] XDR encode/decode primitives
- [x] op_connect → op_accept_data/op_cond_accept handshake, protocols 13–16 offered
- [x] SRP (Srp256 default, Srp fallback) via node:crypto — incl. FB3 attach-time
      auth continuation (crypt-disabled path). Legacy_Auth: not yet.
- [x] Arc4 wire encryption (pure-TS RC4; OpenSSL 3 dropped legacy rc4)
- [x] op_attach/op_create/op_detach/op_drop_database with DPB builder
- [x] Error mapping: full gds message table (2539 msgs generated from FB source) + SQLSTATE

### M2 — Queries ✅ core (2026-07-09)
- [x] Transactions (TPB builder, commit/rollback/retaining, isolation presets)
- [x] allocate+prepare pipelined (1 RT), execute, batched fetch, SQL-info parsing
- [x] BLR parameter messages (value-driven) + output BLR from describe
- [x] Type codec: all FB3 types + INT64/INT128, TZ types (decoded to UTC-instant
      JS Dates; zone id discarded — zone-preserving types deferred, see backlog);
      DECFLOAT: full IEEE 754-2008 DPD decode+encode since 2026-07-09/10
      (exact decimal strings; target-aware param binding)
- [x] Charset layer incl. `CHARSET NONE` + `charsetNoneEncoding` + transcodeAdapter
      + charsetOverrides — verified € round-trip on FB3/4/5
- [x] Blob read/write (eager materialization; subtype 1 → string)
- [x] High-level API: `connect()`, `query()`, `run()`, `execute()`, `transaction()`
- [x] Statement cache / reusable PreparedStatement objects (delivered in M3)
- [x] op_execute affected-counts piggyback (delivered in M3 — 1-RT warm DML)

### M3 — Security & performance (statement cache + RT work ✅ 2026-07-09)
- [x] Statement cache: per-connection LRU keyed by SQL (`statementCacheSize`,
      default 64), DDL clears it, deferred close/drop, format-error re-prepare
      retry. Documented metadata-lock caveat (foreign DDL blocks on cached stmts).
- [x] Public `PreparedStatement` API (`att.prepare` → query/run/execute/close)
- [x] Execute+first-fetch and execute+record-counts coalesced into one packet;
      measured & test-asserted: warm select/DML = 1 RT, cold = 2 RT
- [x] `Attachment.roundTrips` flush counter (first-class perf metric)
- [x] INSERT/UPDATE/DELETE ... RETURNING via op_execute2
- [x] SRP scramble fix: minimal (stripped) key bytes per srp.cpp — killed the
      ~1/128 intermittent login failure; deterministic short-key regression test
- [x] WireCompression (zlib): pipeline stage beneath Arc4 (compress→encrypt),
      pflag_compress negotiation, tx-crypt flush barrier; 15 tests on FB3/4/5
- [x] Benchmark harness vs node-firebird (`packages/benchmarks`) with in-process
      latency proxy (0/2/10ms). Measured: warm select 3×, DML 2×, blob 14–44×
      faster; results in `plans/performance.md`.
- [x] SRP plugin-switch / wrong-password fix: server re-sends salt on failed
      proof (not an error) — track attempted plugins, one proof each, fail fast
      (was: 30s deadlock). Regression tests added.
- [x] Blob default chunk raised to 64KB (wire max) — blob throughput is RT-bound
- [x] ChaCha / ChaCha64 wire crypt (FB4+): SHA256(sessionKey) key, IV pre-shared
      in the auth op_response TAG_PLUGIN_SPECIFIC clumplet (protocol 16);
      `wireCryptPlugin` opt-in, Arc4 default; FB3 rejects with a clear error.
      RFC-8439-vector unit test + FB4/5 integration.
- [x] Adaptive fetch sizing: batch count from row width vs 256KB budget, ramped
      40→cap; caps wide-row memory, minimizes RTs on narrow scans.

### M4 — Streaming & pooling ✅ (2026-07-09)
- [x] Row streaming (`queryStream`, async iterators + `Readable.from`): lazy
      batch fetch, backpressure, early-break stops after 1–2 batches (asserted),
      blob materialization, own-tx or in-tx variants.
- [x] Connection pool (`createPool`/`Pool`): acquire/release/use, min/max,
      acquire timeout, idle eviction, op_ping validation, per-conn statement
      cache. Fixed a capacity-overshoot race (reserve slot before async validate).
- [x] Segmented blob read/write with configurable chunk sizes (done in M2)
- [x] Blob *read* streaming (`Blob.stream()`, chunk-level Readable — M5.5)
- [x] Blob *write* streaming — Readable/AsyncIterable sources bound directly
      as BLOB params (shipped 2026-07-13, see backlog #6)

### M5 — Events, services, scripts ✅ (2026-07-09)
- [x] Script parser (isql-faithful: SET TERM, PSQL bodies, comments, string/
      q-literal/quoted-ident, line/col errors) + `executeScript` (perScript/
      perStatement/none tx modes, continueOnError, progress). 27 tests.
- [x] POST_EVENT listening: per-attachment shared async channel (aux port,
      rid-demuxed op_que_events/op_event, auto re-arm, baseline suppression,
      FIN-not-RST teardown for FB3), `Attachment.events()` EventEmitter. 9 tests.
- [x] Services API: `connectService` → server version/implementation/sec-db
      info + gstat statistics (SPB v2 doubled header, SpbStart 2-byte strings).
      12 tests. Backup/restore actions: future (same start+output plumbing).

### M5.5 — Core hardening & DX ✅ (2026-07-09; see plans/dx.md)
- [x] Legacy_Auth plugin (DES crypt(3), UTF-8 password bytes) — verified live on
      a Legacy_Auth server; `authPlugin:'Legacy_Auth'`. Clear error when a
      WireCrypt=Disabled server refuses op_crypt. 6 crypt-vector + 4 integration tests.
- [x] Lazy blobs + blob streaming (`Blob.buffer/text/stream/size`, `blobs:'lazy'`
      per-query or per-connection; eager default). Handles are transaction-scoped
      with dead-handle detection (FirebirdBlobError); `db.query` lazy throws.
      Connect timeout now covers the handshake (not just TCP).
- [x] Column `exclude`/`only` (decode-time; drops columns + skips unneeded BLOB
      materialization). 33 tests; verified unread blobs cost zero round trips.
- [x] Transaction `restart(options?)` — commit(default)/rollback + reopen,
      reuses or replaces isolation strategy; tx-generation invalidates prior
      lazy blob handles. 18 tests. (autoUpgradeReadOnly shipped 2026-07-13 —
      deferred backlog #7.)
- [x] Pool parallelism helper `pool.map(items, fn, {concurrency})` — bounded
      concurrent work across pooled connections, results in order. Honest note:
      lazy blob handles can't cross connections, so parallelize by running the
      *query* per partition inside `fn`, not by sharing handles. 1 test.
- [x] `plans/projection.md` — `SELECT *` rewrite (`expandStar`) — shipped
      2026-07-13 (alias-exact via isc_info_sql_relation_alias, self-join safe)

### M6 — Ecosystem
- [x] Drizzle dialect + adapter (`plans/drizzle.md`) — `@fast-firebird/drizzle`:
      FirebirdDialect (`?` params, upper-folded quoting, FIRST/SKIP pagination,
      multi-row INSERT rewritten to `SELECT … UNION ALL` with per-column CASTs),
      session/prepared-query/transaction, driver `drizzle(attachment)`, Firebird
      column types (timestamp/date/time/blob/blobText). 30 integration tests
      (CRUD, where, pagination, RETURNING, tx commit/rollback, all column types)
      green on FB3/4/5. Surfaced+fixed a core param-coercion/wire-desync bug (below).
- [x] node-firebird2 compat + migration guide — delivered as the `fast-firebird`
      branch of the private `node-firebird2-ext` repo (full internals swap, public API
      unchanged, RO→RW auto-upgrade replicated, MIGRATION.md; 9/9 on FB3/4/5).
      See `plans/nf2-ext-integration.md`. Prereq for deployment: publish core.
- [x] Live demo dashboard (`apps/demo`, React + Fastify): connection/wire info,
      live pool + POST_EVENT (SSE), three-way SQL runner (core/drizzle/compat),
      version feature explorer (FB3/4/5 cards, runnable SQL), row streaming,
      blob round-trip, per-stack micro-benchmark, custom structure benchmark
      (user-defined columns + blob file picker, insert+fetch timings).
- [x] **PUBLISHED 2026-07-18**: `@fast-firebird/core@0.1.0` +
      `@fast-firebird/drizzle@0.1.0` live on npm (repo public, GitHub Release
      v0.1.0). First publish done locally (org 2FA policy blocks token
      publishes from CI — granular token got E404 then EOTP; local
      `pnpm -r publish` with WebAuthn browser auth succeeded; workspace:*
      correctly rewritten to 0.1.0 in drizzle's manifest). Clean-room
      verified: fresh registry install → FB5 query, protocol 19, € intact.
      Trusted Publishing configured on BOTH packages same day (publisher =
      mreis1/fast-firebird + publish.yml, strict "disallow tokens" mode) and
      the granular token deleted — v0.1.1+ publish from CI via OIDC with
      provenance, zero secrets. v0.1.0 has no provenance badge (local
      publish) — cosmetic only.
      2026-07-17: npm org `fast-firebird` registered; per-package READMEs,
      `publishConfig`, release-triggered publish workflow with provenance
      (`.github/workflows/publish.yml`) in place; tarballs verified via
      `npm pack --dry-run`. 2026-07-18: tone pass over other-project mentions
      DONE; history rewrite EXECUTED on GitHub (second remote pending
      decision); repo PUBLIC; Release v0.1.0 created; packages published
      (see above).
- [ ] (post-publish, demand-driven) Drizzle relational `with:` via client-side
      query decomposition — Option B in `plans/drizzle.md` ("Relational with:
      — fix paths"). Upstream FB6 JSON work tracked there too (#5431/#9062;
      JSON AggNodes already written in the Red Database fork, being ported) —
      when FB6 ships, add a capability-gated single-query mode instead.
- [x] CI: GitHub Actions (`.github/workflows/ci.yml`, 2026-07-13) — same
      docker-compose matrix as local dev (FB3/4/5 + legacy), frozen-lockfile
      install with a stub for the gitignored nf2-ext file: dep, typecheck +
      build + 674 core / 30 drizzle tests; validated via clean-clone dry run
- [ ] Benchmarks expansion: tc/toxiproxy latency matrix, blob throughput, charset overhead
- [ ] Docs site / README polish

## Design decisions (locked)

- **Blobs are EAGER by default** — final verdict 2026-07-13. Rationale:
  "SELECT gives me values" is the near-universal driver expectation, and lazy
  leaks transaction-lifetime concerns into ordinary code. Flipping the default
  would also break every existing consumer (compat shim, drizzle, demo) and
  make `db.query` vs `tx.query` return different shapes. Lazy stays one option
  away: `connect({blobs:'lazy'})` connection-wide, or `{blobs:'lazy'}`
  per query/stream (auto-tx `db.query` rejects all lazy modes by design —
  handles would die with the hidden transaction). Subtype shorthands since
  2026-07-13: `'lazy-binary'` (files lazy, memos as strings — the export
  sweet spot) and `'lazy-text'` (inverse).

## Deferred backlog (explicitly parked, in rough priority order)

0a. ~~**Script client-commands**~~ — **SHIPPED 2026-08-20** (phases 1+2 of
   `plans/script-client-commands.md`): executeScript processes RECONNECT /
   COMMIT / ROLLBACK [RETAIN] / SET TRANSACTION / SET AUTODDL driver-side,
   with the unconditional wire guard (transaction control never crosses the
   wire). `Attachment.reconnect()` shipped as a general API. Closed parked
   B2 (autoDdl). Remaining phase 3 (decide-only): `onClientCommand` hook,
   EXIT/QUIT, READ CONSISTENCY isolation level.

0. **Script-runner field-report batch** — see `plans/script-runner-feedback.md`
   (triaged 2026-08-18): executeScript `transactionOptions` + caller-supplied
   `Transaction` (the reported blocker), `StatementResult` error typing +
   gdsCode/sqlState, `ParsedStatement.kind` DDL/DML hint, `commentRanges`/
   `stripComments` parser API, naive-TIMESTAMP + RETURNING docs, services
   nbackup/nrestore. Three planned sessions.

~~1. `SELECT *` projection rewrite~~ — SHIPPED 2026-07-13, see
   `plans/projection.md`.

~~2. Zone-preserving timezone types~~ — SHIPPED 2026-07-13: opt-in
   `timeZones: 'zoned'` connection mode returns `ZonedDate {date, zone}`
   (UTC instant + IANA name or ±HH:MM offset; also bindable as a param, zone
   round-trips). Default 'instant' (plain Date) unchanged. Zone-id table
   generated from Firebird's TimeZones.h (tzdata 2026b; offset ids =
   displacement + 1439). Temporal interop can layer on later.
~~3. Cross-blob pipelining~~ — SHIPPED 2026-07-13, both halves:
   (a) eager batch materialization overlaps open/read/close across blobs
   automatically (`readBlobs`: global 32-deep window across blobs, FIFO
   pending queue, in-order close descriptors, batched flushes, per-blob cap
   ramp; measured 30 ms RTT: 48→21 ms/blob, <1 RTT/blob); (b) opt-in
   `blobReadAhead` (`true | depth | {columns, depth, maxBytes}`, per-query or
   connection default) prefetches upcoming lazy blobs in bounded op-lock
   slices during `queryStream` (exporter loop 136→82 ms/row at 30 ms RTT).
   `prefetchBlobs(handles)` / `Blob.prefetch` bulk helper for buffered-lazy
   patterns shipped 2026-07-13 (one readBlobs pipeline per connection+tx
   group; skips cached/cursor/read-ahead/null entries). FB5 inline blobs
   SHIPPED 2026-07-13 too: protocol 19 negotiated on FB 5.0.2+, op_inline_blob
   consumed in readOp, tx-scoped InlineBlobCache consulted first by every
   blob read path — small blobs/memos cost ZERO round trips
   (`maxInlineBlobSize` default 65535, `maxBlobCacheSize` 10 MiB). Remaining
   follow-up: deepen the streaming prefetcher (overlap next blob's open with
   the current prefetch).
~~4. Per-column blob mode~~ — SHIPPED 2026-07-13, both forms: subtype
   shorthands `'lazy-binary'`/`'lazy-text'`, and the named-column form
   `blobs: {default?, eager: [cols], lazy: [cols]}` (bare or ALIAS.COL,
   case-insensitive, overrides beat the base mode, conflict throws; auto-tx
   guard only fires for lazy-capable configs; composes with blobReadAhead).
~~5. Blob head/resume cursor~~ — SHIPPED 2026-07-13: `blob.head(n)` (raw
   bytes, 2 flushes for a magic number) keeps the handle open at position;
   `buffer()`/`stream()`/`text()` resume from the cursor (no re-open, no
   re-transfer — RT-asserted), widening heads read only the delta, full
   consumption promotes to the cache, `blob.close()` releases an unfinished
   cursor. Composes with blobReadAhead (prefetched heads are free).
~~6. Blob write streaming~~ — SHIPPED 2026-07-13: `Readable`/
   `AsyncIterable<Buffer|string>` bound directly as BLOB params
   (`writeBlobStream`: accumulator re-frames arbitrary chunks into wire-max
   segments, PIPELINE_DEPTH upload window, string chunks via column codec;
   source-throw drains cleanly incl. unflushed segments). Lazy `Blob` handles
   are rejected as params with guidance (same-connection deadlock guard —
   `await blob.buffer()` first).
~~7. core `autoUpgradeReadOnly`~~ — SHIPPED 2026-07-13: opt-in (per-tx or
   connection default, per-tx wins) RO→RW auto-upgrade in core's own API. On
   isc_read_only_trans (335544361) in `tx.query/run/execute`: commit the
   write-free RO tx, reopen read-write (same isolation), replay the statement
   ONCE; `tx.autoUpgraded` reports it. Snapshot moves + prior lazy blob
   handles die (documented). 21 tests.
~~8. Small DX helpers~~ — SHIPPED 2026-07-13: per-query `fetchSize` (ceiling
   for the adaptive fetch plan, clamped 1–65535, run + stream paths);
   `queryOne<T>()` on Attachment/Transaction/Pool/PreparedStatement (first row
   or undefined — full fetch, use FIRST 1 for big sets); typed rows
   `query<T>/run<T>/queryStream<T>` + generic `QueryResult<T>` (compile-time
   only); `Symbol.asyncDispose` on Attachment (disconnect)/Transaction
   (rollback-unless-finished)/Pool (close)/PreparedStatement (close) — `await
   using` works, lib gained ESNext.Disposable; `blob.toFile(path)` streaming
   fs export returning bytes written. 39 tests.
~~9. Drizzle depth~~ — SHIPPED 2026-07-15: core `tx.transaction(fn)` savepoint
   scopes (depth-named FF_SP_n, release-on-success / rollback-to-on-error,
   reset on restart) + drizzle nested `tx.transaction()` on top; plain-SQL
   migrator (`migrate(orm, {migrationsFolder})`, tracking table, AUTODDL-style
   per-statement commits — Firebird DML can't see same-tx DDL, verified);
   RDB$ introspection → `introspectDatabase` + `generateDrizzleSchema`
   (types incl. NUMERIC prec/scale, blob subtypes, composite PKs). Relational
   API boundary DECIDED: flat findMany/findFirst work (plain selects);
   nested `with:` needs JSON aggregation Firebird lacks → clear driver-side
   error with join guidance (dialect override). 36 new drizzle tests (66
   total) + 18 core savepoint tests.
~~10. Services actions~~ — SHIPPED 2026-07-15: `svc.backup(db, fbk)` /
   `svc.restore(fbk, db, {replace?, pageSize?})` — server-side gbak, always
   verbose (output drain doubles as completion signal), create-by-default
   restore. SpbStart IntSpb (`rawInt32`: tag + raw LE, no length byte).
   Constants verified against consts_pub.h (replace=0x1000, create=0x2000).
   6 tests incl. full backup→restore→query round trip.
~~11. DECFLOAT special values~~ — SHIPPED 2026-07-15: decode already handled
   ±Infinity/NaN; encode now emits canonical specials (sign+combo, zero
   payload) so 'Infinity'/'-Infinity'/'NaN' strings AND JS Infinity/NaN
   numbers bind as params. Caveat found: server-side equality comparisons on
   NaN raise Firebird's DECFLOAT trap (server default, not driver). 8 tests.
12. ~~Protocol 10–12 / FB 2.5 legacy support~~ — **WONT DO** (decided
   2026-07-15): EOL upstream, out of scope unless a real migration makes it
   unavoidable.
13. ~~Native/WASM acceleration~~ (SIMD UTF-8, decimal128) — **WONT DO**
   (decided 2026-07-15): out of scope unless benchmarks prove a hard need
   (`plans/architecture.md`).
~~14. FB6 attach options~~ — SHIPPED 2026-07-18 same day: `searchPath`
   (isc_dpb_search_path 105, string|string[], attach+create) and `owner`
   (isc_dpb_owner 102, createDatabase only). Pre-FB6 servers IGNORE the
   unknown tags (verified empirically on FB3/FB5 — early docs assumed
   rejection), so both are safe in version-shared configs. 7 integration
   tests (fb6 lane: search-path resolution incl. SYSTEM auto-append +
   current_schema, string/array forms, mon$owner; FB3/4/5: graceful-ignore).
   Schema-aware Drizzle introspection (RDB$SCHEMAS) still waits for FB6 RC.
15. Drizzle single-query relational mode gated on FB6 JSON — trigger is the
   fb6-json-canary test going red (see plans/drizzle.md). Until then,
   Option B (client-side decomposition) is the demand-driven path.
16. TypeScript 6/7 toolchain upgrade — decided 2026-07-18: NOT before
   v0.1.0 (typecheck is 1.5 s; the risk sits in tsup's d.ts generation via
   the TS compiler API, exactly what the TS7 native rewrite replaced).
   Path: 5.9 → 6.x bridge once stable → 7 when tsup/vitest declare support.
~~17. Wire batch API~~ — SHIPPED 2026-07-20 (plans/batch.md):
   `executeBatch(sql, rows, opts)` on Attachment/Transaction/Pool/
   PreparedStatement — op_batch_create/msg/exec, FB4+/P16+, create+msgs+exec
   in ONE flush (300 cached-stmt rows = 3 RTs incl. tx start/commit,
   asserted). Fixed-format BLR from described inputs (text→varying,
   date/time→timestamp, exact string-decimal scaling); msglen per engine
   layout rules — TZ types use PADDED struct sizes (12/8, found empirically);
   blobs need blr_blob2 (quad hides them from DsqlBatch's format scan) +
   upload/op_batch_regblob. Per-row update counts + status vectors from
   op_batch_cs; `continueOnError` (MULTIERROR) or throw FirebirdBatchError
   with row index; ~8 MiB auto-chunking (server buffer is 16 MiB);
   (async-)iterable row sources. FB3 fails fast with a clear error.
   21 unit + 52 integration tests. Follow-up (demand-driven):
   op_batch_blob_stream inline blob transport (regblob costs 1 RT per blob).
18. Multi-host pool (primary/replica cluster with failover) — node-firebird
   2.14.0 shipped a mysql2-style PoolCluster. Demand-driven; our Pool
   already has validation-on-borrow, so the cluster layer is routing +
   health state on top.
19. Qualified/nested object rows for duplicate JOIN columns — in object
   mode identically-named JOIN columns overwrite; `rowMode:'array'` +
   ColumnInfo.relation already give a correct escape hatch, and Drizzle
   aliases everything, so this is a convenience gap only. If asked for:
   a row-key option (per-table nesting or `REL_COL` qualified keys).

## Testing strategy
- Unit: XDR, SRP vectors, type codec, charset, script parser — no server needed.
- Integration: Docker FB 3/4/5/6-snapshot (`docker/docker-compose.yml`,
  project `fast-firebird-test`), strictly isolated per
  `plans/docker-safety.md`. The fb6 lane is a moving snapshot tag — if an
  upstream snapshot breaks it, set `FB_SKIP_FB6=1` (CI env) as the hotfix
  and investigate; the fb6-json-canary failing is a FEATURE signal, not
  breakage (see backlog #15).
- Regression: `CHARSET NONE` + win1252 round-trips (€, smart quotes, em dash).

## Current status (2026-08-20, session 48)
Script client-commands SHIPPED (phases 1+2 of
`plans/script-client-commands.md` in one session): (1) `Attachment.reconnect()`
— re-attach on the same object (readonly→getter mutability refactor, shared
`establish()` with `open()`, attachment generation counter invalidating
pre-reconnect Transactions/PreparedStatements/lazy blobs with clear
"attachment was reconnected" errors, event listeners get an `'error'`,
cumulative `roundTrips`, pool-safe); (2) parser `classifyClientCommand` +
`kind: 'client'` + `ParsedStatement.client` — total recognizer, head-match =
ours-never-wire, `op: 'unsupported'` carries named rejections; SET
TRANSACTION mapping verified against parse.y (bare READ COMMITTED = NO rec
version — plan table corrected; AUTO COMMIT → autoCommit; VERSION and
RECORD_VERSION spellings); (3) executor `clientCommands: 'process'|'error'`
(default process) + full per-mode dispatch (perScript checkpoints /
COMMIT-RETAIN / dirty-SET TRANSACTION rule / RECONNECT commits-then-reattaches
/ AUTODDL commit-after-DDL; perStatement+none no-ops; caller-tx always
errors) + unconditional wire guard. Demo app gained a Script runner panel
(textarea + tx-mode/clientCommands/continueOnError controls, per-statement
trace table, 5 showcase examples, client-commands reference) over a new
`/api/servers/:id/script` endpoint on a dedicated attachment. Docs: scripts
guide "Client commands" section + README. Suite 1357 → 1453 (63-test parser
unit matrix, 21 reconnect + 60 client-command integration tests), green on
FB3/4/5/6.

## Previous status (2026-08-19, session 47)
Script-runner feedback plan executed end-to-end (all four batches of
`plans/script-runner-feedback.md`, one commit per session): (1) executeScript
`transactionOptions` + caller-supplied `Transaction` (script composes
atomically with caller work, never finishes the caller's tx),
`StatementResult` gains `Error|FirebirdError` typing + lifted
`gdsCode`/`sqlState`, `ParsedStatement.kind` ddl/dml/other +
`classifyStatement()`, naive-TIMESTAMP + RETURNING docs; (2) new
`script/scanner.ts` `regionAt` — single owner of delimiter rules —
`parseScript` rewritten onto it byte-compatibly, public `commentRanges` /
`stripComments` (length-preserving) consistent with the parser by
construction; (3) Services `nbackup`/`nrestore` (level/GUID increments,
online page-level backup, chain restore; constants verified against the
Firebird source). Only B2 ('autoDdl' mode) stays parked, demand-driven.
Suite grown 1292 → 1357 core+drizzle, green on FB3/4/5/6.

## Previous status (2026-08-18, session 46)
Connection-wide `defaultTransaction` (TransactionOptions merged under every
transaction the connection starts — explicit and implicit alike; per-call
options override field-by-field via `mergeTransactionOptions`). Motivation:
the hardcoded implicit default (snapshot / read-write / wait-forever) pins GC
and hangs on contention in high-concurrency services, and there was no escape
hatch short of wrapping every call in `db.transaction(fn, opts)`. Ships with:
`Attachment.run` now routes through `tx.run` so a read-only default
auto-upgrades + replays one-shot writes (`autoUpgradeReadOnly`);
`Attachment.executeBatch` forces `readOnly: false` (DML by contract, not
upgrade-replayed). Pool/drizzle/executeScript inherit via connect options.
Built-in defaults intentionally unchanged (still snapshot/RW/wait) — flipping
them to readCommitted + bounded wait is a separate, breaking decision, parked.
Verified the node-firebird2-ext effective default against its source (see
plans/nf2-ext-integration.md): the recommended high-concurrency preset is
`{ isolation: 'readCommitted', readOnly: true, wait: 5, autoUpgradeReadOnly: true }`.
12 unit (TPB bytes + merge) + 32 integration tests; 1202 core + 90 drizzle
green on FB3/4/5/6. Docs: README + docs/guide/transactions.md sections.

## Previous status (2026-07-21, session 45)
Docs site + FB6 demo. `docs/` is a VitePress workspace package deployed to
GitHub Pages via `.github/workflows/docs.yml` (upload-pages-artifact →
deploy-pages; requires Pages source = "GitHub Actions" in repo settings).
19 guide pages (README content split per topic + a new public
node-firebird → fast-firebird migration guide with side-by-side code groups
and an isolation/feature map) + TypeDoc API reference
(typedoc-plugin-markdown + typedoc-vitepress-theme, generated from
core/src/index.ts into gitignored docs/api/ at build time; config falls back
to an empty API sidebar when absent). Base `/fast-firebird/`; local search.
Doc-accuracy fix found while writing: scaled NUMERIC/DECIMAL decodes to JS
*number* (lossy > 2^53, msgcodec applyScale), not string — types page
documents `int64As` and points exact-money at DECFLOAT/varchar casts.
Demo dashboard: fb6 (port 30507) added to DEFAULT_SERVERS + 4 FB6 feature
explorer entries (schemas, CAST…FORMAT, GREATEST/LEAST/BTRIM, ANY_VALUE) —
each verified FB6-pass/FB5-fail against the live containers before adding;
`current_schema` is reserved (aliased `cur_schema`), AM/PM format token is
`P.M.`. All three lanes (core/drizzle/compat) verified against FB6 via the
demo API.

## Status 2026-07-20 (session 44)
Wire batch API shipped (backlog #17, plans/batch.md): `executeBatch` on
Attachment/Transaction/Pool/PreparedStatement — op_batch_create/msg/exec on
FB4+/P16+, fixed-format BLR from described inputs, exact string-decimal
scaling, blob upload + regblob (blr_blob2 required), per-row counts/errors
from op_batch_cs, `continueOnError`, ~8 MiB chunk cycles, (async-)iterable
row sources. 300 cached-stmt rows = 3 RTs including tx start/commit
(asserted). Traps: TZ msglen uses padded struct sizes (12/8); blr_quad hides
blobs from the format scan. 21 unit + 52 integration tests → **1158 core +
90 drizzle** green on FB3/4/5/6.

## Status 2026-07-20 (session 43)
Named parameters shipped: `@name` markers + an object of values, rewritten
client-side to positional `?` and reordered (`packages/core/src/api/
named-params.ts`). `@` chosen over `:name` because a leading colon is a PSQL
local-variable reference — `@` is unambiguous even inside EXECUTE BLOCK. The
rewrite reuses the script parser's lexing discipline (skips string/quoted-
ident/q-literal/comment regions). Wired at the single execution funnel
(`runStatement`/`streamRows`) so query/execute/stream/pool inherit it;
prepared statements rewrite once at prepare time and carry the ordered names
for per-run binding. Positional arrays unchanged; a named object against
`?`-only SQL throws `FirebirdParamError`. 25 unit + 37 integration tests →
**1085 core + 90 drizzle** green on FB3/4/5/6.

## Status 2026-07-19
Node.js baseline raised to the supported-LTS floor: `engines.node >=22`
(Node 20 went EOL 2026-04-30; 22 is maintenance LTS until 2027-04, 24 is
active LTS until 2028-04). CI + publish workflows run Node 24; local dev on
22.16 keeps the floor exercised. Consumer-facing engines change — lands
with the next release (v0.1.1+). node-firebird follow-up survey
(2.11.0–2.14.0, all Jul 18): nestTables, result metadata/tagged
templates/savepoints, single-byte codepages + batchStream + ESM, and
PoolCluster. Most already exist here (savepoints via `tx.transaction()`,
full single-byte charset table since M0, ESM+CJS exports, `rowMode:'array'`
+ column metadata); genuine gaps became backlog #17 (wire batch API — the
real one) and #18 (multi-host pool).

## Status 2026-07-18
FB6/protocol 20 shipped: PROTOCOL_VERSION20 offered (weight 6), trailing
`p_sqlst_flags` short on op_prepare_statement when v20 negotiated (a v20
server blocks without it — the same bug node-firebird fixed in 2.10.0), fb6
lane (firebirdsql/firebird:6-snapshot, port 30507) in the compose matrix +
both test envs (`FB_SKIP_FB6=1` opt-out). 1016 core + 88 drizzle tests green
on FB3/4/5/6 — FB6 inherits inline blobs (P20 ≥ P19) with zero-RT small-blob
reads verified. Context: node-firebird 2.x modernization sprint (2.4.0→2.10.0,
Jul 13–17: TS, promises, batch API, pool, statement cache, P20) — benchmarks
re-run against 2.10.0, README positioning rewritten for the 2.x reality
(differentiation: wire-first design, RT discipline, 4-server test matrix).

## Previous status (2026-07-13)
M0–M5.5 complete. M6 essentially delivered: Drizzle adapter (30 tests),
node-firebird2-ext swap (branch `fast-firebird`, 9/9), live demo dashboard with
feature explorer + custom benchmark + connection lifecycle/tx-wait/compression/
charset+role pickers, brand assets (SVG/PNG/ICO). DECFLOAT fully decoded AND
encoded — the read+write type system is complete for finite values. Recent
core additions: blob segment pipelining (32-deep; the 2.8→59 MB/s remote-fetch
arc, see diary 07-10/11), Legacy_Auth server-initiated fallback, commit-leak
fix, `ColumnInfo` result metadata (`QueryResult.columns`), abandoned-blob-
stream close. Blobs stay eager by default (see Design decisions). Core: 784
tests green on FB3/4/5 (+66 drizzle); GitHub Actions CI in place. Deferred
backlog CLOSED except by decision: #1–11 shipped (blob suite, TZ types,
autoUpgradeReadOnly, DX helpers, Drizzle depth, gbak services, DECFLOAT
specials); #12 FB2.5 + #13 native/WASM flagged WONT DO. Benchmark expansion
DONE 2026-07-16 (many-small-blobs pairwise scenario + blob strategy matrix:
inline/pipelined/readAhead; README + plans/performance.md refreshed with
re-measured numbers — blob 11–149×). Remaining active M6 work: publish
`@fast-firebird/core` (LICENSE file, FUNDING, CONTRIBUTING/CoC/SECURITY,
NOTICE for IDPL-derived generated files, package.json metadata, npm scope +
provenance publish). README fully caught up 2026-07-15 (all shipped features
+ ecosystem positioning). (Details were in the engineering diary of 2026-07-15/16, now kept separately.)

## Status 2026-12-17 — correctness pass after the node-firebird review
Reviewed node-firebird 2.14.0 → 2.28.0 (diary 2026-12-17). The comparison was
worth more for the bugs it exposed here than for features to copy.

Fixed: hangs/crashes on close (connection, pool, event channel); output blobs
described as `blr_blob2` (FB6 snapshots since Dec 2026 reject the old form);
TIMESTAMP an hour off on DST-change days; years 0–99 read/written as 19xx.

Open, in order:
1. ~~SQL text, column names and errors ignore the connection charset~~ —
   FIXED 2026-12-18 (`connectionTextCodec`; NONE encodes literals only).
2. ~~`Date` bound to TIMESTAMP WITH TIME ZONE is sent as zoneless local time~~ —
   FIXED 2026-12-18: `prepareParams` turns a `Date` bound to a zoned parameter
   into `ZonedDate(date, '+00:00')` (the instant, as executeBatch, pg, Jaybird
   and node-firebird do). Batch TIME WITH TIME ZONE now sends timestamp_tz
   like execute (a region-zone ZonedDate disagreed by the DST hour). Not
   covered, documented: LEGACY bind / DataTypeCompatibility / parameters in
   expressions (described without a zone). Follow-ups: a `sessionTimeZone`
   option (isc_dpb_session_time_zone); Drizzle introspects TZ columns as
   naive `timestamp()`.
3. DM-12 DONE 2026-12-18: the pool skips the borrow ping for connections
   released less than `validateAfterIdleMs` (default 1000) ago. Connection-
   class server errors (SQLSTATE 08xxx, database shutdown) now mark the wire
   broken, so `isAlive` is false and the pool discards the connection: without
   that, a server-killed connection failed twice before being replaced.
4. Feature round, 2026-12-18 (four agents in parallel, each in a git worktree,
   merged into fix/close-lifecycle; full suite green on FB3-6: core 1926
   + 23 skipped, drizzle 119):
   - DM-10 `numerics` ('number'|'safe'|'string') + a real `int64As`; Drizzle
     numeric()/decimal() now exact strings (behavior change).
   - DM-13 `dates` ('date'|'string'|'temporal'), 100µs, binds back exactly.
     Temporal tests need `--harmony-temporal` on Node 22: skipped in CI.
   - DM-11 AbortSignal cancel (op_cancel outside the op lock),
     `statementTimeoutMs` (FB4+ server-side, FB3 emulated), `socketTimeoutMs`,
     keepAlive, bounded `disconnect`/`pool.close`. Found and fixed a
     response-stream desync: deferred-op errors were thrown instead of
     dropped, and the cancel reset rode behind queued deferred ops.
   - DM-19 pool `resetOnRelease` (ALTER SESSION RESET, FB4+; FB3 refused).
   - DM-21 `sessionTimeZone` (DPB, 'auto' = process zone; FB3 ignores it).
   - DM-22 Drizzle `withTimezone` / `mode: 'zoned'`; introspection emits it;
     fixed multi-row inserts casting TZ values to naive timestamp.
   - DM-15 shared snapshots: `atSnapshotNumber`, `getSnapshotNumber()`,
     `readCommittedReadConsistency`, `pool.snapshot` / `pool.mapSnapshot`.
     Fixed a half-written packet when TPB validation threw.
   - DM-14 `authPlugins` allow-list (enforced client-side), crypt plugin
     chosen from the server's list (ChaCha-only servers work), accepted
     plugin remembered per host:port+user (`rememberAuthPlugin`, default on).
   Open from this round: Drizzle multi-row insert omitting a column fails
   ("Token unknown"); a borrower's SET TIME ZONE survives release unless
   `resetOnRelease`; ChaCha as default crypt for a release that may change
   defaults; executeBatch ignores statementTimeoutMs; audit other
   "throw while writing a packet" paths.
   Remaining candidates: DM-16 fbclient, DM-17 WASM (DM-18 diagnostics done: see release note).
   Earlier list: exact numerics, query timeouts/cancel, skipping the ping
   on recently used pool connections, string/Temporal dates, auth/crypt
   negotiation, shared snapshots, optional fbclient backend. (The WONT DO on
   #13 was about native *acceleration*; a backend is a separate question.)
4. Last: re-run benchmarks against a pinned current node-firebird and refresh
   the migration guide.

**v0.4.0 (2026-12-30)** ships diagnostics_channel (DM-18), the generic pool, full
result metadata (DM-26, DM-27), `noDBTriggers` (DM-28) and bounded pool checks
(DM-29); see `CHANGELOG.md`. `@fast-firebird/native` stays private/experimental.

**v0.3.0 (2026-12-21)** ships everything below; the final text is in
`CHANGELOG.md` and the GitHub Release. Draft kept for history:

> **Behavior change (FB4+):** a JS `Date` bound to a `TIMESTAMP/TIME WITH TIME
> ZONE` parameter is now stored as its exact instant with zone `+00:00`, in
> every path (query, execute, prepared statements, streams, Drizzle). Before,
> it was sent as local wall-clock and the server applied the session time
> zone: with the app in Europe/Paris and the session in UTC,
> `new Date('2026-12-18T10:00:00Z')` was stored as 11:00 UTC (executeBatch
> already stored 10:00). Rows written while the two zones differed are off by
> that gap. When they matched, only the stored zone changes (session zone →
> `+00:00`): visible in `EXTRACT(HOUR …)`, `cast(… as varchar)` and
> `timeZones: 'zoned'` reads. Bind a `ZonedDate` to keep a named zone. No
> compatibility switch. Naive TIMESTAMP/DATE/TIME, reads and FB3 are not
> affected. Also: executeBatch now stores a region-zone `ZonedDate` into TIME
> WITH TIME ZONE exactly as execute does.
>
> **Pool:** a connection released less than `validateAfterIdleMs` ago (default
> 1000ms) is borrowed without an `op_ping`, one round trip less per checkout.
> Set `validateAfterIdleMs: 0` for the previous behavior. Server errors of
> SQLSTATE class 08 ("connection shutdown", "connection lost") and "database
> shutdown" now mark the connection dead (`isAlive === false`).
>
> **New (all opt-in unless noted):**
> - `numerics: 'number' | 'safe' | 'string'` for exact NUMERIC/DECIMAL;
>   `int64As` now works. **Drizzle:** `numeric()`/`decimal()` return exact
>   strings (`'1234.50'`); `drizzle(client, { numerics: 'number' })` restores
>   the old values.
> - `dates: 'date' | 'string' | 'temporal'`: full 1/10000 s precision.
> - Cancel with `{ signal }` (`FirebirdCancelledError`); `statementTimeoutMs`
>   (`FirebirdStatementTimeoutError`); `socketTimeoutMs`, `keepAlive`;
>   `disconnect({ timeoutMs })`, `pool.close({ timeoutMs })`.
> - Pool `resetOnRelease` (FB4+) and `Attachment.resetSession()`.
> - `sessionTimeZone` (FB4+), `'auto'` = the app's zone.
> - Drizzle `timestamp/time(name, { withTimezone: true, mode? })`.
> - Shared snapshots (FB4+): `pool.mapSnapshot`, `pool.snapshot`,
>   `tx.getSnapshotNumber()`, `atSnapshotNumber`,
>   `isolation: 'readCommittedReadConsistency'`.
> - `authPlugins` allow-list; `wireCryptPlugin` accepts an ordered list and is
>   chosen from the server's list; the accepted auth plugin is remembered per
>   host:port and user (on by default; `rememberAuthPlugin: false`).
> - Diagnostics through `node:diagnostics_channel`: TracingChannels
>   `fast-firebird:query`, `:connect`, `:transaction`, `:pool:acquire`, plain
>   channel `fast-firebird:pool:release`. Payloads give SQL, operation,
>   database/host/port/user (never the password), protocol version, row
>   counts and the number of round trips. Parameters only with
>   `diagnostics: { includeParams: true }`. Nothing is built when nobody
>   subscribes. See docs/guide/diagnostics.md.
>
> **Behavior changes to note:** `wireCrypt: 'enabled'` against a server with
> `WireCrypt = Disabled` now connects unencrypted, as fbclient does (it used
> to fail; `'required'` still fails). Drizzle numerics as above.
>
> **Fixes:** a late cancel could desync the response stream ("invalid
> transaction handle" on a later query); an invalid transaction option left a
> half-written packet that hung the next operation; Drizzle multi-row
> inserts into WITH TIME ZONE columns shifted the instant; an empty params
> object (`{}`) on SQL without `@name` markers threw `FirebirdParamError`
> instead of running with no parameters (a non-empty object still throws).

Release note: v0.2.0 was tagged before the package.json bump, so its publish
run found "no new packages" and succeeded without publishing. npm is at 0.1.0.
v0.3.0 is therefore the first npm release since 0.1.0; its notes point
readers at the 0.2.0 notes. Release checklist for next time: bump
package.json versions and CHANGELOG.md in the release PR, merge to main,
green CI on main, THEN tag + GitHub Release (publish.yml).

## Status 2026-12-22 — DM-26 full result metadata

`QueryResult.columns` now carries the whole statement describe:
`typeDeclaration` (full text, e.g. `VARCHAR(50)`, `NUMERIC(?,2)`), the raw
describe untouched (`sqlType` = numeric sqltype code without the nullable
bit, `subType`, `rawScale` = sqlscale as sent, `length`), `scale`
(SQL sign, >= 0, exact numerics only), `precision` (DECFLOAT), `charset`
(wire charset: text is transliterated to the connection charset, text blobs
too; NONE/OCTETS never), `charLength`, `alias`, `owner`, `relationAlias`.
`type` unchanged. Derivation is pure (`api/column-info.ts`), built once per
statement (WeakMap on the outputs array), shared with native through
`@fast-firebird/core/internal`.

`QueryOptions.columnMetadata: 'catalog'` (default `'describe'`): one catalog
statement on RDB$RELATION_FIELDS + RDB$FIELDS in the caller's transaction,
after the main statement's responses are drained; adds NUMERIC/DECIMAL
`precision`, `domain` (user domains only), `declaredCharset`. Name chosen to
say where the data comes from and that it costs a catalog read. No cache
(DDL from other attachments is invisible; per-call reads follow the
transaction's snapshot). The SQL is version-neutral; on FB6 a relation.field
matching rows in two schemas is left untouched (the describe has no schema:
`isc_info_sql_relation_schema` = 33 exists in FB6, but older servers answer
unknown describe items with isc_info_error, so adding it needs a
protocol-gated describe — open follow-up). Verified on FB3/4/5/6: no extra
transaction (next transaction id), exactly +1 round trip warm.

Follow-up decision (before release): the first cut put the declaration text
in `sqlType` and only a corrected (positive) scale on `ColumnInfo`, which
loses the exact wire describe. Chosen shape: `sqlType` is the numeric
sqltype code (nullable bit clear; `nullable` carries it), the text moved to
`typeDeclaration`, `scale` stays SQL-style, and `rawScale` (sqlscale as sent,
always present) is added. Both fields were unreleased, so no released API
changes. Native reports the same code and rawScale from getType/getScale.

Open: selectable-procedure outputs (RDB$PROCEDURE_PARAMETERS) are not looked
up; FB6 schema in the describe (item 33) gated on protocol >= 20.


## Status 2026-12-30 — `noDBTriggers` connection option

`noDBTriggers: true` adds `isc_dpb_no_db_triggers` (72, ibase.h; value byte 1,
as gbak sends it; isql sends an int 1, the server reads `getInt() != 0`) to the
attach DPB, in core (`protocol/attach.ts`) and native (`attachment.ts`).
Same item as `isql -nodbtriggers` / `gbak -nodbtriggers`. Default false: the
DPB is byte-for-byte unchanged (unit test). Flows through `ResolvedOptions`,
so pool connections and `reconnect()` carry it (unit tests with a mocked
transport, plus integration). No legacy alias (node-firebird only had the
constant, no option).

Verified on FB3/4/5/6 (core) and through fbclient (native, FB3/4/5/6):
skips ON CONNECT / ON DISCONNECT / ON TRANSACTION START / COMMIT and DDL
triggers (server: `ATT_no_db_triggers` checked in `EXE_execute_db_triggers`
and the DDL trigger path); table triggers still fire. Permission: FB3 —
SYSDBA, owner, or a user connected with role RDB$ADMIN (grant alone is not
enough); FB4+ — system privilege IGNORE_DB_TRIGGERS (custom role verified,
RDB$ADMIN verified, owner verified). A user without it is rejected with
isc_adm_task_denied (335544788, SQLSTATE 28000); FB4+ adds "System privilege
IGNORE_DB_TRIGGERS is missing". Never a silent fallback. ON TRANSACTION
ROLLBACK not exercised by the tests (same server code path).
