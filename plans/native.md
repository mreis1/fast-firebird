# @fast-firebird/native — Firebird client library backend (EXPERIMENTAL)

Status: **prototype** (DevMux point DM-16). Package `packages/native`, marked
`private: true` until the open questions below are settled. Nothing is published.

## Goal and hard constraints

Let applications reach Firebird through the official client library
(fbclient / libEngine), including **embedded mode** (open a local `.fdb` with no
server process), while keeping the `@fast-firebird` API.

Constraints from the maintainer, and how they are met:

| Constraint | How |
|---|---|
| `@fast-firebird/core` keeps zero native deps | core's `dependencies` unchanged (`iconv-lite` only); no optional/peer dep, no dynamic `require` of native code. The binding is a dependency of `@fast-firebird/native` only. |
| Install size / import cost of core unchanged | core gains one subpath entry, `@fast-firebird/core/internal` (re-exports only). `index.cjs` is byte-identical; ESM `index.js` is split into shared chunks with the new entry. Import time measured unchanged within noise (40 alternating runs: median 20.98 ms before, 21.20 ms after, p25 19.95 / 19.61). New files in `dist`: `internal.{js,cjs,d.ts}` (~62 KB cjs). |
| No wire-path regression | No core source file on the wire path changed: the seam is beside core, not inside it (see below). Micro-benchmark before/after on FB5 (500 small param queries + 87k-row fetch, median of 7, 4 interleaved runs) stays within machine noise: e.g. 1129/1061 µs vs 1097/1098 µs per small query, 388/392 ms vs 379/358 ms for the fetch. |
| Pure-JS users see nothing new | They don't install or import `@fast-firebird/native`. In this monorepo, pnpm 10 does not run the binding's install script (only `esbuild` is in `onlyBuiltDependencies`), so contributors compile nothing; the native tests then skip. |
| Same API for native users | `import { connect } from '@fast-firebird/native'` returns a `NativeAttachment` with core's method names, row shapes, `QueryResult`/`ColumnInfo`, options (`numerics`, `dates`, `int64As`, `timeZones`, charset family incl. `charsetNoneEncoding`/`transliterations`/`charsetOverrides`/`transcodeAdapter`, `lowercaseKeys`, `defaultTransaction`, `statementTimeoutMs`, `fetchSize`, `statementCacheSize`, `blobs` incl. lazy handles). 398 of core's own integration tests pass unchanged against it (below). |

## Binding choice: `node-firebird-native-api`

Decision (taken before this work): build on the low-level N-API binding from
https://github.com/asfernandes/node-firebird-drivers, not on
`node-firebird-driver-native` (its own type system; reads SMALLINT/INTEGER/
BIGINT/NUMERIC as DOUBLE), not on a custom C++ addon.

Findings (version 3.3.0, published 2026-08-08):

| Topic | Finding |
|---|---|
| Maintenance | Same author as Firebird's OO API; releases 3.1.3 → 3.3.0 during 2026, CI badge in the repo. |
| Build | `gypfile: true`, **no prebuilt binaries**: node-gyp compiles `fb-native.cpp` at install. Needs a C++ toolchain + Python. Firebird headers are vendored, so no Firebird SDK is needed to compile. |
| Runtime | `getMaster(path)` `dlopen`s the client library: nothing Firebird-specific is linked at build time. Works with any FB3+ fbclient. |
| Node | `engines: >=10.6`, N-API 8. Built and ran on Node 22.23 (linux x64). |
| API shape | Every OO API method in `Sync` and `Async` forms. Async calls run on the libuv thread pool (one hop per call). |
| Interface level | Generated from the **FB3-level** interface set: `IStatement::free`, `cancelOperation`, `ping`, events (`queueEvent`/`cancelEvent`, auto re-queued) are there; **no `IBatch`, no `IStatement::setTimeout`, no `IDecFloat*`/`IInt128`/time-zone utilities, no `IStatus::getErrors`**. |
| Errors | Thrown as a plain `Error` whose message is the formatted status vector. **gds codes and SQLSTATE are not exposed.** |
| Buffers | Message/segment buffers are `Uint8Array`; the binding passes the raw pointer to the worker thread (the JS side must keep the buffer alive — we do, across the `await`). |

## The seam

Core's session layer is written against the wire: column readers pull values
straight from the XDR stream (`readInt32`, `readOpaque`), parameters are encoded
as BLR + XDR, blobs and fetches are wire ops with deferred packets. The OO API
exchanges **host-endian message buffers** described by `IMessageMetadata`
(offset + null-indicator per field). So the byte-level codec cannot be shared,
and a "backend interface" inside `session.ts` would put an indirection on the
fetch loop and force a large refactor of core.

Chosen seam: a **sibling implementation of the public API**, reusing every
transport-independent part of core through `@fast-firebird/core/internal`:

```
                  @fast-firebird/core                      @fast-firebird/native
  ┌──────────────────────────────────────────┐   ┌──────────────────────────────────┐
  │ api/attachment, session, transaction ... │   │ NativeAttachment / Transaction / │
  │   (wire path: UNCHANGED)                 │   │ PreparedStatement (same surface) │
  │ protocol/ xdr, wire, msgcodec, blob ...  │   │ codec.ts: message-buffer readers │
  ├──────────────────────────────────────────┤   │   and value-typed input formats  │
  │ /internal (re-exports, no new code):     │◄──┤ errors.ts: message → error class │
  │  resolveOptions, normalizeParams,        │   │ binding.ts: lazy load + library  │
  │  buildTpb, ParamBuffer, resolveTextCodec,│   │   discovery                      │
  │  datetime/numeric/decfloat/zone codecs,  │   └───────────────┬──────────────────┘
  │  date-modes formatters, executeScript    │                   │ N-API
  └──────────────────────────────────────────┘     node-firebird-native-api → fbclient
                                                                       ├─ remote (inet://)
                                                                       └─ embedded (libEngine13)
```

What is reused verbatim: option resolution and validation, named parameters,
TPB building, DPB tagging (`ParamBuffer`), the whole charset stack (codec
resolution, pages, iconv fallback, NONE/win1252), value conversions (dates incl.
`dates: 'string' | 'temporal'`, scaled numerics, DECFLOAT DPD, INT128, zones,
`ZonedDate`), and the script executor (structurally typed against the
attachment, so `executeScript` runs unchanged).

What native implements itself (`packages/native/src`):

- **Message codec** (`codec.ts`): per-column readers at `offset` with the int16
  null indicator; DECFLOAT is host-endian in messages, so bytes are reversed
  before core's DPD decoder; INT128 is two LE 64-bit halves.
- **Input formats**: start from the statement's described input metadata and
  re-type each field after its JS value through `IMetadataBuilder` (string →
  VARYING with the target's charset, int → LONG/INT64, bigint → INT64/INT128,
  Date → TIMESTAMP, ZonedDate → TIMESTAMP_TZ, ...). That is the wire driver's
  "send what you have, the server coerces" contract (value-driven BLR). Formats
  are cached per value-shape signature, VARYING lengths are bucketed so similar
  values share a format.
- **Statement cache** (LRU by SQL, checkout/return, DDL clears it).
- **Fetch strategy** (see Performance).
- **Cancel / timeout** via `IAttachment::cancelOperation(fb_cancel_raise)` on a
  separate status object.

## API (smallest surface)

```ts
import { connect, createDatabase, isNativeAvailable } from '@fast-firebird/native';

const db = await connect({ host: 'db.example', database: '/data/app.fdb', user, password });
const emb = await createDatabase({ database: '/tmp/local.fdb' }); // no host → local / embedded
```

Why a separate `connect` instead of a backend object passed to core's
`connect({ backend })`: a backend option would make core's `connect` know about
a second implementation (types, dispatch, docs), which is exactly what pure-JS
users must not pay for; and the two attachments genuinely differ (no wire
counters, no services API). A separate entry keeps core untouched and makes
the choice explicit at the import line. Code that wants to switch at runtime
can do `const { connect } = useNative ? await import('@fast-firebird/native') : await import('@fast-firebird/core')`.

Native extras: `clientLibrary` (path; else `FB_CLIENT_LIBRARY`, `$FIREBIRD/lib`,
platform default), `fetchMode`, `config` (raw `isc_dpb_config` lines).
`wireCrypt`, `wireCompression`, `authPlugin(s)` are translated into
`isc_dpb_config` (`WireCrypt = …`, `WireCompression = true`, `AuthClient = …`).

## Supported / not supported (prototype)

| Feature | State |
|---|---|
| connect / createDatabase / dropDatabase, remote (`inet://`) and embedded | yes (FB3/4/5/6 servers with the FB5 client; embedded with FB5 libEngine13) |
| query / queryOne / run / execute, object and array rows, `only`/`exclude`, `columns` | yes |
| full `ColumnInfo` (sqlType code, typeDeclaration, length, scale, rawScale, charset, charLength, …) and `columnMetadata: 'catalog'` | yes — core's derivation fed from IMessageMetadata (getType / getScale give the same sqlType and rawScale as the wire describe); `relationAlias` is never set (the OO API has no FROM-alias getter) |
| named parameters (incl. `{}` = no params) | yes (core's code) |
| transactions, `defaultTransaction`, savepoints (`tx.transaction`), commit/rollback retaining | yes |
| prepared statements (reused across transactions) | yes |
| statement cache | yes (LRU, simplified: no stale-handle re-prepare) |
| queryStream (batch backpressure) | yes |
| blobs: write from string/Buffer/stream, eager read (text decoded per charset) | yes |
| blobs: lazy `Blob` handles (`blobs: 'lazy' / 'lazy-binary' / 'lazy-text' / {default, eager, lazy}`), `head()`/resume, `stream()` with backpressure, `toFile`, `size`, `Blob.prefetch`/`prefetchBlobs`, `blobReadAhead` | yes — native `Blob` class (see "Lazy blobs" below); differences: prefetch is sequential (no cross-blob pipelining), FROM-alias qualifiers match the relation name, `maxInlineBlobSize` is fbclient's business |
| numerics / int64As / dates / timeZones modes, FB4 types (DECFLOAT, INT128, WITH TIME ZONE) | yes |
| charset NONE + win1252, transliterations, charsetOverrides, transcodeAdapter | yes |
| executeScript (SET TERM, client commands) | yes (core's executor) |
| events (POST_EVENT) | yes (binding's `queueEvent`) |
| AbortSignal cancel, statementTimeoutMs | yes, emulated with `cancelOperation` (no `IStatement::setTimeout` in the binding) |
| executeBatch | emulated: one prepared statement, one execute per row (no `IBatch` in the binding); no `continueOnError`, no batch date-string parsing |
| Pool | yes: `createPool` = core's `Pool` over `NativeAttachment` (see "Pool" below); no `resetOnRelease`, no `snapshot`/`mapSnapshot` |
| gdsCode / sqlState on errors | partial: recovered from the message for the codes the driver relies on (cancel, auth, unique/FK violation, deadlock, lock conflict, DSQL, conversion, connection loss) |
| SQL text in non-UTF-8 connection charsets | the binding accepts SQL only as a JS string sent as UTF-8: non-ASCII literals in SQL text under `charset: 'NONE'`/`WIN1252` are not transliterated as core does — bind them as parameters |
| String/Buffer params | max 32765 bytes (VARCHAR in a message); core allows 65535 |
| services API, `resetSession`, `roundTrips`, wire-level options (`srpSeed`, wire crypt plugin choice, inline blobs) | no |

## Pool (decided 2026-12-21: one pool for both backends)

Core's `Pool` is generic: `Pool<C extends PoolableConnection = Attachment, O = PoolOptions>`,
built with `new Pool(options, connect?)` / `createPool(options, connect?)`. No
connector means core's wire `connect`, so every existing call is unchanged.
`@fast-firebird/native` exports `createPool(options)` = core's public
`createPool(options, connect)` (no `/internal` needed).

```
  createPool(opts)              @fast-firebird/core      Pool<Attachment, PoolOptions>
  createPool(opts) ──────────►  createPool(opts, nativeConnect)
  @fast-firebird/native                                  Pool<NativeAttachment, NativePoolOptions>
                                  │
                       pool.ts only touches PoolableConnection:
                       isAlive, ping, disconnect, clearStatementCache,
                       query/queryOne/run/execute/executeBatch/transaction/startTransaction,
                       optional: destroy, resetSession, supportsSessionReset, protocolVersion, diagnosticsInfo
```

| Interface member | Core `Attachment` | `NativeAttachment` | Pool behaviour when absent |
|---|---|---|---|
| `isAlive` | socket open, not detached, wire not broken | not detached, no connection-loss error seen (new `broken` flag set in `call`) | required |
| `ping`, `disconnect`, `clearStatementCache` | op_ping, detach (honours `timeoutMs`), deferred frees + ping | `IAttachment::ping`, detach (ignores `timeoutMs`), frees under the op lock | required |
| `query`…`transaction`, `startTransaction` | yes | yes | required; `pool.transaction`'s `tx` type is `Awaited<ReturnType<C['startTransaction']>>`, `pool.executeBatch` takes `Parameters<C['executeBatch']>` |
| `destroy` | closes the socket now (pending read rejects) | abandons: `broken` + background `disconnect()` queued behind the running fbclient call | background `disconnect()` (used when a liveness check exceeds `validateTimeoutMs`) |
| `resetSession` / `supportsSessionReset` | FB4+ | absent | `resetOnRelease: true` → the first acquire rejects ("not supported by this connection type") |
| lazy cache drop (`session.cache.clear()`) | used (frees ride the next packet) | absent | falls back to the async `clearStatementCache()` (serialized by the native op lock) |
| `diagnosticsInfo` | yes | absent | built from the pool options, `protocolVersion: 0`; host `''` / port `0` when the options have no host |
| `protocolVersion` | yes | absent | `pool.snapshot`/`mapSnapshot` are typed `this: Pool<Attachment>`; a runtime guard rejects other connections |

Wire users: no change in the acquire/release paths (the connector is one
extra property read at connect; diagnostics lookups only run with a
subscriber). Core unit tests: `test/unit/pool-connector.test.ts` (fake
connection, type-level checks); native: `test/pool.test.ts` (11 tests per
target, remote fb3–fb6 + embedded).

### Known limitations

- **`validateTimeoutMs` can only abandon (2026-12-30).** Core's pool bounds
  its liveness check (`ping` on acquire, `resetSession` on release) with
  `validateTimeoutMs` (default 5000) and then calls the optional
  `PoolableConnection.destroy()`. Core's `Attachment.destroy()` closes the
  socket, failing the pending read. `NativeAttachment.destroy()` cannot: fbclient's
  `IAttachment::ping` is not cancellable, so it only sets `broken` (so
  `isAlive` is false) and queues `disconnect()` behind the blocked call. Until
  the OS times the TCP connection out, the abandoned attachment keeps a libuv
  worker thread (default pool of 4), its native handle, and its server-side
  attachment/locks. It no longer counts toward `max`. Detach may then block or
  fail; errors are swallowed. Unit-tested with a fake `IAttachment`
  (`test/pool-abandon.test.ts`); not reproduced against a real half-open
  fbclient connection. Documented in `docs/guide/native.md`, "Known
  limitations". Not planned to change.

## Lazy blobs

Core's `Blob` is wire-bound (op_open_blob2 / op_get_segment / deferred
closes), so native has a sibling class, `packages/native/src/blob.ts`, with the
same public surface. Core gained one type-only export, `BlobHandle` (the
interface both classes implement); nothing on core's wire path changed.

```
  row cell (ISC_QUAD) ── RowShaper.lazyCol[i]? ──no──► materialize(): readBlob → string|Buffer
                                 │yes
                                 ▼
  new Blob(id, subType, scope, textCodec)          scope = { io: tx.blobIo, tx, chunkSize, isAlive }
     buffer()/text()/head()/size()/stream()               │
            │ every call runs on the attachment op-lock   ▼
            └─────────────► NativeBlobIo (per NativeTransaction)
                              open  → IAttachment::openBlob   (handle tracked in tx.openBlobs)
                              read  → IBlob::getSegment(blobReadChunkSize)
                              close → IBlob::close (or release when the tx is gone)
                              info  → IBlob::getInfo(isc_info_blob_total_length)
  tx.commit()/rollback() ──► finished=true, release handles still open (head() cursors)
```

Lifetime: `isAlive()` is `!tx.finished && att.isAlive && att.generation`
unchanged, checked before every client call and again inside the op-lock, so
a handle used after commit, rollback, disconnect or reconnect throws
`FirebirdBlobError` and never touches a released IBlob. A handle is closed
exactly once: the transaction's open-handle set is the single owner (close
removes it first; the transaction end releases whatever is left). `close()` is
idempotent; destroying a stream closes its handle through the lock.

Same rules as core: lazy modes throw on `db.query` and on `stmt.run` without a
transaction; binding a lazy handle as a parameter throws with the
`await blob.buffer()` guidance; `text()` decodes subtype-1 blobs with the
column's codec (NONE + `charsetNoneEncoding`/`transcodeAdapter` included).

Read-ahead (`blobReadAhead` in `queryStream`): `NativeBlobPrefetcher` mirrors
core's contract (depth window, `maxBytes` budget, `take()` once, errors only on
`take()`, unclaimed work dropped on close) with slices of up to 8 segments per
lock. `Blob.prefetch` reads each transaction's handles back to back in one
lock section — the client library has no cross-blob pipelining to exploit.

## Performance

The binding's `Async` calls each take a libuv thread-pool hop (~40 µs in the
test container). Fetching row by row with `fetchNextAsync` is therefore ~25x
slower than with `fetchNextSync`, while `fetchNextSync` would block the event
loop whenever the client must go to the network. Measured (FB5, 87k rows,
container under x86 emulation):

| fetch mode | remote | embedded |
|---|---|---|
| `fetchNextAsync` per row | 3976 ms (45.7 µs/row) | 3983 ms |
| `fetchNextSync` per row | 141 ms (1.6 µs/row) | 153 ms |
| hybrid (1st row of each batch async, rest sync) | 147 ms | 168 ms |

Default `fetchMode: 'hybrid'`: the first row of each `fetchSize` batch goes
through the thread pool (it is the one most likely to wait for a network
fetch), the rest are synchronous reads of fbclient's prefetch buffer. The event
loop can still block when fbclient refills its buffer mid-batch; `'async'`
avoids that at the per-row cost. Documented in the guide.

End-to-end inside the same container (x86 emulation inflates the JIT-heavy
pure-JS path much more than fbclient's C++: core's fetch takes 340 ms natively
on the host vs 1388 ms here, so this table is NOT a fair core-vs-native verdict):

| | small param query | 87k-row fetch (4 cols) |
|---|---|---|
| core, remote | 1636 µs | 1388 ms |
| native hybrid, remote | 1744 µs | 697 ms |
| native async, remote | 2709 µs | 9180 ms |
| native hybrid, embedded | 956 µs | 841 ms |

A fair comparison needs native arm64 fbclient on the host or an amd64 host.

## Test strategy

- `packages/native/test/native.test.ts`: the native suite, per target
  (remote FB3/4/5/6 + embedded). 90 tests; FB4+ types skip on FB3.
- `packages/native/test/lazy-blobs.test.ts`: lazy handles per target — small
  and multi-segment (300 KB at `blobReadChunkSize: 4096`) binary and text,
  modes, NONE + win1252 memo (€, smart quotes, dashes), stream backpressure,
  `toFile`, early destroy, use after commit/rollback, guards, `prefetchBlobs`,
  `blobReadAhead`. 11 tests × 5 targets.
- `packages/native/test/gc-safety.test.ts`: guards for the binding's GC
  use-after-free bugs (one Master per process across module re-evaluation,
  `keepAlive`); the native configs run with `--expose-gc`.
- `packages/native/vitest.compat.config.ts`: **core's own integration tests,
  unmodified**, against the native backend. Their `../../src/index.js` import
  is aliased to `test/compat/shim.ts`, which re-exports core and swaps in the
  native `connect`/`createDatabase`. 14 files that test the public API.
- Both suites skip cleanly (`describe.skipIf`) when the binding or a client
  library is missing (`isNativeAvailable()`); `FB_NATIVE_REQUIRED=1` turns the
  skip into a failure (set by the docker runner).
- Runner: `bash packages/native/scripts/test-docker.sh` (and
  `NATIVE_TESTS=compat …`). Builds the project-owned image
  `fast-firebird-native-test:fb5` from `docker/native-test/Dockerfile` (node:22 +
  `/opt/firebird` copied from `firebirdsql/firebird:5` + binding compiled for
  linux), copies `packages/{core,native}` into the container, and talks to the
  running `fast-firebird-test-fb*` containers on `fast-firebird-test-net`.
  Nothing is installed on the host.

Results (2026-12-21):

| Suite | Result |
|---|---|
| native suite (native + lazy-blobs + gc-safety) | 148 passed, 1 skipped (FB4+ types on FB3) — remote fb3, fb4, fb5, fb6 + embedded (2026-12-22: +5 open-transaction disconnect, +4 gc-safety) |
| native pool suite (`test/pool.test.ts`) | 54 passed, 1 skipped (server-side kill test, remote only) — 11 tests × remote fb3, fb4, fb5, fb6 + embedded |
| core compat subset (14 files × fb3/4/5/6) | 398 passed, 15 skipped (Temporal: no `globalThis.Temporal` in Node 22), 11 failed — all known gaps: emulated batch date strings (3), 65535 vs 32765 param limit message (4), `roundTrips` counter (4). The 4 former "lazy text blob" failures pass since lazy handles landed. |
| core's blob suites, run ad hoc (8 files: blob-modes, blob-head, lazy-blobs, prefetch-blobs, blob-readahead, blob-write-stream, procedure-blobs, blob-pipeline; not in the compat list) | 300 passed, 92 failed of 392. Every failure asserts wire internals (`roundTrips`, `wire.deferredResponses`, the wire writer) except two: FROM-alias qualifiers in `blob-modes` (4, documented difference) and `blob-readahead`'s connection-level test (4: after its `roundTrips` assertion fails, the native `disconnect()` rethrows fbclient's "cannot disconnect database with open transactions" and leaves the client attachment open, while core swallows the detach error and closes the socket — a pre-existing native difference, filed below as open question 8). blob-write-stream and procedure-blobs pass entirely. |

## GC-related crashes in the binding (found and mitigated 2026-12-22)

The intermittent worker death of the compat runs ("Error: Channel closed /
ERR_IPC_CHANNEL_CLOSED" from tinypool with forks, SIGSEGV / exit 139 with
`--pool threads`) was **two use-after-free bugs in node-firebird-native-api
3.3.0**, both triggered by the garbage collector, not by fbclient and not by
our blob/pool code. It was never specific to the blob suites: the 14-file
compat set alone crashed on every commit since the prototype.

Crash counts, `NATIVE_TESTS=compat bash packages/native/scripts/test-docker.sh`
(amd64 image, emulated on an arm64 host), before the fix:

| Commit | Crashed runs |
|---|---|
| 9c1a588 (prototype, eager blobs) | 3 / 10 |
| f92dced (unified Pool) | 6 / 10 |
| 2b24094 (lazy blobs) | 5 / 10 |
| c0650f7 (tests/docs) | 3 / 11 |
| with the mitigation (3278d94 + 0256031) | **0 / 12** (every run 398 passed / 11 known failures / 15 skipped) |
| compat + blob-modes, blob-write-stream, procedure-blobs: c0650f7 → mitigated | 1 / 6 → **0 / 6** |

Native arm64 image with gdb (`--pool threads` so the crash stays in the
gdb-run process; `firebirdsql/firebird:5` is multi-arch, so
`docker build --platform linux/arm64` of `docker/native-test/Dockerfile` works
once libtommath is copied from `/usr/lib/aarch64-linux-gnu` and gdb is added;
built locally as `fast-firebird-native-test:fb5-arm64-gdb`, same suite): 4 / 4 runs crashed
before, 0 / 6 after (the threads pool adds 7 time-zone failures: worker
threads share one `TZ`; unrelated). Every crash backtrace:

```
Thread "libuv-worker" received signal SIGSEGV
#0 formatStatus[abi:cxx11](Firebird::IStatus*)        addon.node
#1 PromiseWorker<Firebird::IStatement*>::Execute()     addon.node   (a failing prepareAsync)
#2 Napi::AsyncWorker::OnAsyncWorkExecute               addon.node
   ldr x0, [x1, #8]    ; first masterHandles node -> Master* (ObjectWrap)
   ldr x0, [x0, #32]   ; Master->interface  = 0x60 (freed, reused memory)
=> ldr x1, [x0, #8]    ; IMaster vtable      -> fault
```

**Bug 1 — stale `Master*` in `formatStatus` (the compat crash).** The addon
keeps every `getMaster()` result in a static `unordered_map<Master*, Handle>`
and formats the error of EVERY failing `*Async` call, on the worker thread,
through `masterHandles.begin()->first->interface`. Entries are removed only by
`disposeMaster()`; a Master whose JS object is garbage collected stays in the
map as a dangling pointer. Vitest evaluates our modules once per test file, so
each file loaded its own Master (`binding.ts` kept its client cache per module
instance) and the previous file's Master became garbage. After a GC, the
first SQL error of a later file (savepoints, streaming: "propagates SQL
errors") read the freed wrapper and died. Production code with one module
instance is exposed whenever the module is evaluated more than once: test
runners with per-file isolation, hot reload, two bundled copies.
*Mitigation (ours):* the loaded clients live in a process-wide registry on
`globalThis[Symbol.for('@fast-firebird/native.clients')]`, keyed by binding
module and library path and never dropped — one Master per library per
process, referenced forever. Guard: `test/gc-safety.test.ts` (the Master is
the same object across `vi.resetModules()`).

**Bug 2 — `*Async` methods do not keep their wrappers alive.** Each generated
`xxxStart()` captures raw `ObjectWrap*` pointers of `this` and of the
interface arguments (Status, Transaction, MessageMetadata, …) in the lambda
that later runs on the libuv pool, with no JS reference on them (only typed
array buffers get a `Napi::Reference`). If the JS wrapper becomes unreachable
while the call is queued or running, `ObjectWrap` deletes it and the worker
reads `obj->interface` from freed memory. In our code the exposed site was
`executeStatement`'s `await rs.closeAsync(status)` (no use of `rs` after the
await, so V8 does not keep it in the suspended frame); `NativeEventListener
.close()` (`cancelEvent(cb.handle)`) and `cancelRunning()` had the same shape.
*Mitigation (ours):* `keepAlive(promise, ...refs)` in `binding.ts` holds the
refs in the promise's reaction closure until it settles; used at those three
sites. Other call sites pass closures to `call()`/read the object after the
await, which keeps it in the suspended frame. Rule for new code: a native
`*Async` call whose receiver/arguments are not used after the await goes
through `keepAlive`.

**Deterministic repro, no fast-firebird code:** `packages/native/scripts/repro-gc-uaf.cjs`
(header has the `docker run` line). Default mode: one pool thread kept busy by
a slow `execute block` on a second attachment, `rs.closeAsync()` queued with
the last `rs` reference dropped, `gc()` → the ResultSet wrapper is finalized
before the close runs → SIGSEGV in `ResultSet::closeStart` lambda (exit 139,
every run; `--keep` → exit 0). `--mode=master`: eight `getMaster()`, keep the
oldest, `gc()`, make an attach fail → SIGSEGV in `formatStatus` (every run).

Draft upstream issue (asfernandes/node-firebird-drivers — **not filed**):

> **node-firebird-native-api: use-after-free when wrappers are garbage
> collected (formatStatus / async methods)**
>
> Version 3.3.0, Node 22, Linux x64 and arm64, Firebird 5 client.
>
> 1. `formatStatus()` (fb-native.cpp) formats errors through
>    `masterHandles.begin()->first->interface`. `masterHandles` stores the
>    `Master*` ObjectWrap pointer and is only cleaned by `disposeMaster()`;
>    if a Master JS object is collected, the next failing `*Async` call
>    dereferences freed memory on the worker thread (SIGSEGV). Happens as soon
>    as `getMaster()` is called more than once in a process and one result is
>    dropped (module re-evaluation in test runners, hot reload). Suggested
>    fix: store the `IMaster*`/`IUtil*` (or the library handle) instead of the
>    wrapper pointer, remove the entry in the Master finalizer, or format with
>    the util of the client that produced the status.
> 2. Generated `xxxStart()` functions capture `ObjectWrap*` pointers of `this`
>    and interface arguments for the worker without holding a reference.
>    `const p = (() => rs.closeAsync(status))(); gc();` can finalize `rs`
>    before the worker runs → SIGSEGV in the `closeStart` lambda. Suggested
>    fix: capture `interface` pointers (not wrappers) on the main thread, and
>    keep `Napi::Reference`s to `this`/arguments in the PromiseWorker until
>    `OnOK`, as is already done for typed arrays.
>
> Repro script attached (repro-gc-uaf.cjs): single pool thread, a slow
> statement to keep it busy, `--expose-gc`; exits 139 every run.

Unrelated to the crash, but found on the way and fixed: `disconnect()` with an
open transaction (open question 8). fbclient refuses to detach then, so the
native attachment stayed open while marked closed. `disconnect()` now rolls
back the transactions still open on the attachment, frees statements and
detaches, and — like core — does not report a failing detach. `reconnect()`
and `dropDatabase()` roll back open transactions first too. Test in
`native.test.ts`.

The blob suites can now be considered for `vitest.compat.config.ts` (their
failures are wire-internal assertions, see the table above).

## Open questions (for the maintainer)

1. **Publish shape**: keep `@fast-firebird/native` in this monorepo (current) or
   separate repo? It drags node-gyp into the lockfile (download only).
2. **Prebuilt binaries**: the binding compiles at install. Do we accept that, ask
   upstream for prebuilds (prebuildify / node-gyp-build), or vendor a fork?
3. **Upstream requests** (would remove most gaps): expose `IStatus` errors (gds
   codes + SQLSTATE), `IBatch`, `IStatement::setTimeout`, SQL text as
   `Uint8Array` (non-UTF-8 charsets), FB4+ utility interfaces.
4. ~~**Pool**~~ — closed 2026-12-21: core's `Pool` is generic over
   `PoolableConnection` + an injected `connect`; native's `createPool` reuses
   it (see "Pool" above). Follow-up: a native `resetSession()` (needs a cheap
   server-version check for the FB3 refusal) would enable `resetOnRelease`.
5. ~~**Lazy blobs**~~: decided — implemented as a native `Blob` class with
   core's surface and semantics (see "Lazy blobs"). The worker crash once
   attributed to it was the binding's GC bugs ("GC-related crashes").
6. `@fast-firebird/core/internal` is a no-semver subpath. Keep it versioned in
   lockstep with native, or graduate a few helpers to public API?
7. Drizzle over native: the drizzle session takes core's `Attachment`; a
   structural type would let it accept `NativeAttachment` too.
8. ~~`disconnect()` with an open transaction~~ — closed 2026-12-22: native
   rolls back open transactions, then detaches, and swallows a failing detach
   like core.
9. Report the two binding use-after-free bugs upstream (draft in "GC-related
   crashes")? Our mitigations hold either way.
