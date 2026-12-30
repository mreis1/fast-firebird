# Native client library (experimental)

::: warning Experimental
`@fast-firebird/native` is a prototype. It is not published yet, and its API
and supported features may change. For production use today, use
`@fast-firebird/core`.
:::

`@fast-firebird/core` speaks the Firebird wire protocol in pure TypeScript and
needs no native code. `@fast-firebird/native` is an **optional** companion
that runs the same API through the official Firebird client library
(fbclient). Use it when:

- you want **embedded mode**: open a local `.fdb` file with no server process
  (the Firebird engine runs inside your Node.js process), or
- your deployment requires the official client library.

If neither applies, stay on `@fast-firebird/core`: installing it adds no native
code, and nothing in core changes when the native package exists.

## Install

```sh
npm i @fast-firebird/native
```

The package depends on
[`node-firebird-native-api`](https://www.npmjs.com/package/node-firebird-native-api),
which is compiled at install time: you need a C++ toolchain and Python
(node-gyp). At runtime you need a Firebird 3+ client installation:

| Platform | Default library looked up |
|---|---|
| Linux | `$FIREBIRD/lib/libfbclient.so`, `/opt/firebird/lib/libfbclient.so`, then the loader path |
| macOS | `$FIREBIRD/lib/libfbclient.dylib`, `/Library/Frameworks/Firebird.framework/Libraries/libfbclient.dylib` |
| Windows | `%FIREBIRD%\fbclient.dll`, then `fbclient.dll` on the path |

Override with the `clientLibrary` option or the `FB_CLIENT_LIBRARY`
environment variable. Embedded mode also needs the engine plugin
(`plugins/libEngine13`) from a full Firebird installation.

## Use

```ts
import { connect, createDatabase, isNativeAvailable } from '@fast-firebird/native';

// Remote server, through fbclient
const db = await connect({ host: 'db.example', database: '/data/app.fdb', user: 'SYSDBA', password: 'masterkey' });

// Embedded: no host → the file is opened locally, no server needed
const local = await createDatabase({ database: '/var/app/local.fdb' });

const rows = await db.query('select id, name from customers where id = ?', [42]);
await db.transaction(async (tx) => {
  await tx.execute('insert into audit (msg) values (@msg)', { msg: 'hello' });
});
```

The attachment has the same methods and row shapes as core's `Attachment`:
`query`, `queryOne`, `run`, `execute`, `transaction`, `startTransaction`,
`prepare`, `queryStream`, `executeScript`, `events`, `executeBatch`, `ping`,
`disconnect`, `dropDatabase`. Options such as `numerics`, `dates`, `int64As`,
`timeZones`, `charset`, `charsetNoneEncoding`, `transliterations`,
`charsetOverrides`, `lowercaseKeys`, `defaultTransaction`, `statementTimeoutMs`
and `fetchSize` behave as in core.

`isNativeAvailable()` returns `{ available: true, library }` or
`{ available: false, reason }` without throwing, so you can fall back:

```ts
const { connect } = isNativeAvailable().available
  ? await import('@fast-firebird/native')
  : await import('@fast-firebird/core');
```

### Connection pool

`createPool` is core's `Pool` with the native `connect` plugged in: same
options (`min`, `max`, `acquireTimeoutMs`, `idleTimeoutMs`,
`validateOnAcquire`, `validateAfterIdleMs`, `validateTimeoutMs`, `statementCache`) and the same
`acquire` / `release` / `use` / `map` / `query` / `transaction` / `close` /
`stats` behaviour. `acquire()` returns a `NativeAttachment`.

```ts
import { createPool } from '@fast-firebird/native';

await using pool = await createPool({ host: 'db.example', database: '/data/app.fdb', user, password, max: 8 });
const rows = await pool.query('select * from customers where id = ?', [42]);
await pool.use(async (conn) => { /* conn: NativeAttachment */ });
```

| Pool option or method | With native connections |
|---|---|
| `validateOnAcquire`, `validateAfterIdleMs` | Same: the borrow check is fbclient's `ping`. |
| `validateTimeoutMs` | The pool stops waiting after the limit and never lends the connection, but fbclient's `ping` cannot be cancelled: the connection is **abandoned**, not closed. See [Known limitations](#known-limitations). |
| `statementCache: 'keep'` / `'clear-on-release'`, `clearStatementCaches()` | Same: frees the native statement cache. A borrowed connection frees it after the operation it is running. |
| `resetOnRelease` | Not supported: the first `acquire` rejects (no `resetSession()` yet). |
| `pool.snapshot`, `pool.mapSnapshot` | Not available (type error; shared snapshots are core-only). |
| `close({ timeoutMs })` | The timeout is ignored: closing waits for each connection's running call. |
| Broken connections | A call that fails with a connection-loss error sets `isAlive` to `false`, and the pool discards the connection at release. |
| Diagnostics | `fast-firebird:pool:acquire` / `pool:release` fire. The connection is described from the pool options, with `protocolVersion: 0`. |

### Blobs

Blob columns work as in core (see [Blobs](./blobs)): eager by default (memos
as strings, binary blobs as Buffers), or lazy handles with `blobs: 'lazy'`,
`'lazy-binary'`, `'lazy-text'` or the per-column form. Import `Blob` and
`prefetchBlobs` from `@fast-firebird/native`, not from core: native handles are
a separate class with the same methods (`buffer`, `text`, `stream`, `toFile`,
`size`, `head`, `close`, `Blob.prefetch`). Code that must accept handles from
either package can use core's `BlobHandle` type.

```ts
import { connect, type Blob } from '@fast-firebird/native';

await db.transaction(async (tx) => {
  for await (const row of tx.queryStream('select id, photo from docs', [], { blobs: 'lazy-binary', blobReadAhead: 2 })) {
    await (row.PHOTO as Blob).toFile(`out/${row.ID}.jpg`);
  }
});
```

The rules are the same as in core: handles belong to their transaction (a
handle used after commit or rollback throws `FirebirdBlobError`), lazy modes
need `tx.query`, `tx.queryStream`, `db.queryStream` or a prepared statement
run in a transaction, reads use `blobReadChunkSize` bytes per segment, streams
apply backpressure, and destroying a stream early closes the blob. Charset
handling (including `charset: 'NONE'` with `charsetNoneEncoding` or a
`transcodeAdapter`) applies to `text()` exactly as for eager memos.

What differs from core:

| | Core | Native |
|---|---|---|
| `prefetchBlobs` / `Blob.prefetch` | one pipelined burst over the wire | the blobs are read one after another in one locked section (the client library has no cross-blob pipelining); afterwards reads are served from memory, as in core |
| `blobReadAhead` | prefetch slices over the wire | prefetch slices through the client library; they run on the libuv thread pool, so they overlap your own JS work |
| Column names qualified with a FROM alias (`'A.DOC'`) | match the FROM alias | match the relation name (`'DOCS.DOC'`): the client library does not report FROM aliases |
| FB5 inline blobs (`maxInlineBlobSize`, `maxBlobCacheSize`) | driver options | ignored: whether small blobs travel with the rows is up to fbclient's own settings (Firebird 5.0.2+ clients) |

### Native-only options

| Option | Meaning |
|---|---|
| `clientLibrary` | Path of the client library to load. |
| `fetchMode` | `'hybrid'` (default), `'async'` or `'sync'`; see below. |
| `config` | Extra `firebird.conf`-style lines for this attachment (`isc_dpb_config`). |

`noDBTriggers` works as in core (same DPB item, same
[permission rules](./getting-started#attaching-without-database-triggers-nodbtriggers)).
`wireCrypt`, `wireCompression` and `authPlugin`/`authPlugins` are passed to
fbclient as configuration (`WireCrypt`, `WireCompression`, `AuthClient`).

### How rows are fetched

Each asynchronous call into the client library goes through the libuv thread
pool, which costs tens of microseconds. Fetching every row that way is about
25 times slower than reading rows from fbclient's buffer synchronously. The
default `fetchMode: 'hybrid'` fetches the first row of each batch
asynchronously (that is when the client usually waits for the network) and the
rest of the batch synchronously. fbclient can still refill its buffer in the
middle of a batch and block the event loop for one network round trip. If that
matters more than throughput, use `fetchMode: 'async'`.

## Not supported yet

| Feature | Status |
|---|---|
| `executeBatch` | Runs one execute per row (the binding has no batch API). No `continueOnError`. |
| Error codes | `gdsCode`/`sqlState` are filled in only for common errors (cancel, login, key violations, deadlock, lock conflict, conversion, connection loss): the binding only exposes the error text. |
| Non-ASCII text **inside SQL** with `charset: 'NONE'` or `'WIN1252'` | SQL text is sent as UTF-8. Pass such values as parameters. |
| String or Buffer parameters over 32765 bytes | Use a BLOB column. |
| Services API, `resetSession` (so no pool `resetOnRelease`), `roundTrips` | Not available. |

Statement timeouts and `AbortSignal` cancellation work, through fbclient's
cancel call.

## Known limitations

### A timed-out pool ping can only be abandoned

The pool bounds its liveness check with `validateTimeoutMs` (default 5 s; see
[Pooling](./pooling#bounded-validation-validatetimeoutms)). With core's wire
connections an unanswered ping is ended by closing the socket. With native
connections the socket belongs to fbclient and `IAttachment::ping` cannot be
cancelled or interrupted from JavaScript, so when the limit expires the pool
can only **abandon** the connection:

| What happens | Detail |
|---|---|
| The pool stops waiting | `acquire()` moves on to the next idle connection or opens a new one, as with core. |
| The connection is never lent | `isAlive` turns `false` at once; a ping that answers later changes nothing. |
| The detach is deferred | `disconnect()` (rollback of open transactions, statement frees, `detach`) is queued behind the blocked ping and runs in the background once fbclient returns. Its errors are swallowed; nothing is rejected unhandled. |

Side effects until fbclient gives up on the call, which on a half-open TCP
connection is when the operating system times the connection out (TCP
retransmission or keepalive limits: often minutes):

| Resource | Held by the abandoned connection |
|---|---|
| libuv worker thread | One per blocked ping. The threadpool has 4 threads by default (`UV_THREADPOOL_SIZE`), shared with every async native call, `fs` and `dns.lookup`: several abandoned connections at once can starve them. Raise `UV_THREADPOOL_SIZE` if the network can drop many connections together. |
| fbclient attachment handle and its status object | Not released until the call returns and the detach has run. |
| Server side | The server keeps the attachment, and any locks its open transactions hold, until it notices the dead client itself (its own keepalive / `ConnectionTimeout` settings). |
| The background detach | May itself block, then fail, on the same dead connection. |
| Pool slot | **Not** held: the abandoned connection no longer counts toward `max`, so the process can briefly have more native attachments than `max`. |

A blocked ping does not block the event loop (it runs on a worker thread).
`validateTimeoutMs: 0` restores the unbounded wait. This limitation is
inherent to the client library and is not planned to change.
