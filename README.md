<p align="center">
  <img src="./assets/logo2-lettering.svg" alt="fast-firebird — The modern, pure-TypeScript Firebird driver for Node.js" width="760">
</p>

<p align="center">
  A next-generation Firebird SQL driver for Node.js — <b>pure TypeScript</b>, zero native
  dependencies, speaking the Firebird wire protocol directly (protocols 13–20) with
  first-class support for <b>Firebird 3, 4, and 5</b> — plus <b>Firebird 6</b> (snapshot, protocol 20).
</p>

<p align="center">
  <a href="https://github.com/mreis1/fast-firebird/actions/workflows/ci.yml"><img src="https://github.com/mreis1/fast-firebird/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522-brightgreen.svg" alt="Node >= 22">
</p>

<p align="center">
  <b>📖 Documentation: <a href="https://mreis1.github.io/fast-firebird/">mreis1.github.io/fast-firebird</a></b> — guides, the
  <a href="https://mreis1.github.io/fast-firebird/guide/migrate-from-node-firebird.html">node-firebird migration guide</a>, and the full API reference.
</p>

```ts
import { connect } from '@fast-firebird/core';

const db = await connect({
  host: 'localhost',
  port: 3050,
  database: '/data/app.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
});

const rows = await db.query('select id, name from users where id = ?', [1]);
const one  = await db.queryOne<{ ID: number; NAME: string }>('select id, name from users where id = ?', [1]);

await db.transaction(async (tx) => {
  await tx.execute('insert into users (id, name) values (?, ?)', [2, 'Alice']);
});

await db.disconnect();      // or: await using db = await connect({ … })
```

## Why another Firebird driver?

The existing Node.js options are projects we learned a lot from, and
`node-firebird` deserves particular respect: it carried this maintainer's
production systems for years, and much of the Node + Firebird community with
it. It grew up in the callback era and spent a decade prioritizing
compatibility with very old Node.js versions; its recent 2.x line has been
modernizing at an impressive pace (TypeScript, promises, protocol 20).
`node-firebird-driver-native` is well-engineered but binds to the native
`fbclient` library, which complicates containers, serverless platforms, and
simple onboarding.

fast-firebird is different by design rather than by patching: it started from
a blank page in 2026 with a modern Node.js baseline (≥ 22), no
backwards-compatibility baggage, and the wire protocol itself as the design
center. Round trips are treated as the scarcest resource — counted, exposed
(`Attachment.roundTrips`), and asserted exactly in the driver's own tests —
which is a property you architect in from the start, not one you retrofit. On
top of that sits a pure-TypeScript, promise-native driver that speaks the
modern wire protocol (up to protocol 20) with Srp256 authentication and
Arc4/ChaCha wire encryption, covers the full FB4/5 type system (DECFLOAT,
INT128, `TIMESTAMP/TIME WITH TIME ZONE` with the zone preserved), rides
FB5/FB6 inline blobs, and ships the surrounding pieces — backpressured
streaming, events, the Services API, a connection pool, a script parser, and a
Drizzle ORM adapter — in one coherent package.

The engineering is test-driven against real servers: **1158 core tests + 90
Drizzle tests** run in CI against a real Firebird 3/4/5/6 container matrix,
many of them asserting exact wire round-trip counts, byte-exact blob content
(SHA-verified), and error-path connection reuse. Design trade-offs are
documented where you'll hit them (eager-by-default blobs, lazy-handle
transaction scoping, the statement-cache metadata-pinning caveat), and the
`plans/` directory records the *why* behind every decision.

## Feature overview

- **Connectivity** — SRP256/Srp/Legacy_Auth, Arc4/ChaCha/ChaCha64 wire crypt, zlib wire compression, connect timeouts covering the whole handshake, FB6 `searchPath`/`owner` attach options
- **Queries** — promise API (`query`, `queryOne`, `run`, `execute`), positional `?` or named `@name` parameters, typed rows `query<T>()`, prepared statements, per-connection LRU statement cache, adaptive batched fetching with per-query `fetchSize`
- **Bulk writes** — `executeBatch` on the FB4+ wire batch API: thousands of DML rows per round trip, streaming (async-iterable) row sources, per-row update counts and errors (`continueOnError`), BLOB support
- **Result shaping** — `ColumnInfo` metadata, `rowMode: 'array'`, `exclude`/`only` column filters, `expandStar` (`select *` rewritten to explicit columns before prepare)
- **Streaming** — `queryStream` async iterator with batch-level backpressure
- **Blobs** — eager or lazy (per subtype, per column), 64KB segments with cross-blob pipelining, partial reads (`head()`) with resume, streaming reads/writes, read-ahead for streams, batch prefetch, `toFile()`, FB5/FB6 inline blobs (small blobs cost zero round trips)
- **Types** — every scalar type including DECFLOAT(16/34), INT128, and zone-preserving `ZonedDate`
- **Transactions** — isolation/read-only/lock-wait options, connection-wide `defaultTransaction`, `restart()`, nested transactions via savepoints, opt-in RO→RW auto-upgrade, `await using` support, FB4+ READ CONSISTENCY and shared snapshots (`pool.mapSnapshot`: consistent parallel reads across connections)
- **Observability** — `node:diagnostics_channel` tracing channels for queries, streams, batches, scripts, connects, transactions and pool checkouts, each with its round-trip count; APM/OpenTelemetry subscribers need no app change, parameters left out unless opted in, zero cost with no subscriber ([guide](docs/guide/diagnostics.md))
- **Ecosystem** — connection pool, `POST_EVENT` listener, Services API (server info, gstat, gbak backup/restore, nbackup incremental backup/restore), isql-faithful script runner (client commands processed driver-side: `COMMIT`/`ROLLBACK`, `SET TRANSACTION`, `SET AUTODDL`, `RECONNECT`), Drizzle ORM adapter (with nested transactions, plain-SQL migrator, RDB$ introspection → schema codegen), legacy `CHARSET NONE` transcoding toolkit

## Queries

### `run` and its shortcuts (`query`, `queryOne`, `execute`)

There is **one** execution primitive — `run()` — that works for any statement
(SELECT, INSERT/UPDATE/DELETE, DDL) and returns everything the server reported:

```ts
const { rows, rowsAffected, columns } = await db.run('update t set x = 1 where y = ?', [2]);
```

`query`, `queryOne`, and `execute` are thin, typed shortcuts over `run()` — they
run the exact same call and just project the field you asked for, with a return
type to match. Reach for the shortcut that fits; drop to `run()` when you want
more than one field back:

```ts
// Each is `async` — await it; the arrow shows what it resolves to.
db.run(sql, p)       // → { rows, rowsAffected, columns }   (the primitive)
db.query(sql, p)     // → run().rows            : Row[]
db.queryOne(sql, p)  // → run().rows[0]         : Row | undefined
db.execute(sql, p)   // → run().rowsAffected    : number
```

```ts
const rows = await db.query('select id, name from users');               // Row[]
const user = await db.queryOne('select * from users where id = ?', [7]); // Row | undefined
const n    = await db.execute('delete from log where created < ?', [cutoff]); // number

// INSERT … RETURNING — run() hands you the returned row AND the count
// (the row rides the execute itself, no extra round trip):
const r = await db.run('insert into users (name) values (?) returning id', ['Ann']);
r.rows[0]!.ID;   // generated key
r.rowsAffected;  // 1

// Compile-time row typing (no runtime validation) flows through the shortcut:
interface User { ID: number; NAME: string }
const typed = await db.query<User>('select id, name from users');
typed[0].NAME; // string
```

`queryOne` returns the first row or `undefined` — the full result set is still
fetched, so add `FIRST 1` (or a unique predicate) when many rows could match.
`execute` ignores any rows a statement produces, so use it for writes/DDL where
you only care about the affected count. All four take the same
`(sql, params, options)` shape and the same positional-or-named parameters
(below). The pool exposes the same `query`/`queryOne`/`run`/`execute` set, each
acquiring a connection for the single call.

### Named parameters (`@name`)

Pass an **object** instead of an array and mark placeholders with `@name`. The
driver rewrites `@name` to positional `?` and reorders the values client-side —
so the object key order is irrelevant, and a name repeated in the SQL is bound
in every slot it appears:

```ts
const rows = await db.query(
  'select * from emp where dept = @dept and sal > @min',
  { dept: 10, min: 5000 },
);

// Works everywhere params do — execute, streams, prepared statements, the pool:
await db.execute('update emp set name = @name where id = @id', { name: 'Ann', id: 1 });

const stmt = await db.prepare('select * from emp where dept = @dept');
await stmt.query({ dept: 10 });   // re-run with different objects
```

We use `@` rather than `:name` on purpose: a leading colon (`:var`) is a
**PSQL local-variable reference** in Firebird — `@name` has no meaning anywhere
in the SQL/PSQL grammar, so it's unambiguous even inside an `EXECUTE BLOCK`
body. Markers inside string literals, quoted identifiers, `q'{…}'` literals and
comments are left untouched. Positional `?` + array params keep working
unchanged; mixing a named object with `?`-only SQL throws a `FirebirdParamError`.

### Bulk writes: `executeBatch` (Firebird 4+)

Inserting rows one `execute()` at a time costs one round trip **per row** — on
a real network that dominates everything else. `executeBatch` uses Firebird's
wire batch API (`op_batch_create/msg/exec`, protocol ≥ 16): all rows travel to
the server together and execute in **one round trip** per ~8 MiB of data.

```ts
const r = await db.executeBatch(
  'insert into orders (id, customer, total) values (?, ?, ?)',
  [
    [1, 'ACME', '99.90'],
    [2, 'Globex', '15.00'],
    [3, 'Initech', '7.50'],
  ],
);
r.rowsAffected;  // 3
r.updateCounts;  // [1, 1, 1] — per-row affected counts
```

Rows are positional arrays or `@name` objects, from an array **or any
(async) iterable** — stream a million rows from a file without holding them in
memory; the driver flushes a wire cycle every ~8 MiB. Works with every
parameter type including BLOBs (uploaded and registered with the batch) and
exact NUMERIC/DECIMAL scaling from strings.

```ts
// UPDATE/DELETE batches get real per-row counts:
const u = await db.executeBatch('update stock set qty = @qty where sku = @sku', updates);

// Default: the first failed row throws FirebirdBatchError (.index tells you
// which) and nothing commits. Opt into per-row error reporting instead:
const r2 = await db.executeBatch(sql, rows, { continueOnError: true });
r2.errors;  // [{ index, error }] — successful rows are committed

// Available on transactions (caller owns the commit), the pool, and prepared
// statements (repeat batches skip the prepare round trip entirely):
await tx.executeBatch(sql, rows);
const stmt = await db.prepare(sql);
await stmt.executeBatch(rowsA);
await stmt.executeBatch(rowsB);
```

On Firebird 3 (protocol 13) the call fails fast with a clear error — loop a
prepared statement there instead.

### Column metadata & array rows

Every `run()`/`QueryResult` carries `columns: ColumnInfo[]` — the row key
(alias-aware), underlying field, source relation, friendly SQL type name, and
nullability, exactly as the columns appear in the rows:

```ts
const { rows, columns } = await db.run('select * from invoices', [], { rowMode: 'array' });
// columns[i].name is the positional header for rows[n][i]
```

Each column also carries `typeDeclaration` (`VARCHAR(50)`, `NUMERIC(10,2)`, …),
the raw describe (`sqlType` code without the nullable bit, `subType`,
`rawScale`, `length`), `scale` (SQL sign: 2 for `NUMERIC(9,2)`), `charset`,
`charLength`, `alias`, `owner` and `relationAlias`, at no extra round trip.
`{ columnMetadata: 'catalog' }` adds NUMERIC/DECIMAL `precision`, `domain` and
`declaredCharset` with one catalog lookup in the query's own transaction. See
[docs/guide/queries.md](docs/guide/queries.md#column-metadata-array-rows).

`rowMode: 'array'` preserves duplicate/aliased column names positionally —
intended for ORM adapters and grid UIs.

### Column filtering & `select *` expansion

```ts
await db.query('select * from docs', [], { exclude: ['PHOTO'] });   // or { only: [...] }
await db.query('select * from docs', [], { exclude: ['PHOTO'], expandStar: true });
```

Without `expandStar`, `exclude`/`only` filter at decode time (blob columns are
then never fetched, scalars still cross the wire). With `expandStar: true` the
driver rewrites top-level `*` / `alias.*` / `table.*` into an explicit column
list *before* preparing, so excluded columns are genuinely never sent by the
server. Rewrites cost one extra prepare per unique (sql, only, exclude), are
cached, and are invalidated by DDL. Top-level `UNION` is not supported, and
Firebird itself rejects a bare `*` mixed with other select items — qualify it
(`select t.*, 1 as x from t`).

### Per-query fetch sizing

```ts
await db.query('select * from wide_rows', [], { fetchSize: 50 });
```

Fetching is adaptive by default (batches sized from the described row width
against a byte budget, ramping up across a scan). `fetchSize` — per connection
or per query — is the ceiling on rows per fetch round trip.

### Cancellation & timeouts

```ts
await db.query(slowSql, [], { signal: AbortSignal.timeout(5_000) }); // op_cancel → FirebirdCancelledError
await db.query(slowSql, [], { statementTimeoutMs: 30_000 });         // FirebirdStatementTimeoutError
const db2 = await connect({ …, statementTimeoutMs: 30_000, socketTimeoutMs: 60_000, keepAlive: true });
await db2.disconnect({ timeoutMs: 2_000 });                          // never hangs on a runaway query
```

An aborted signal sends `op_cancel` while the statement runs; the call rejects
with `FirebirdCancelledError` and the connection stays usable. `statementTimeoutMs`
(connection default or per call) is enforced by the server on Firebird 4+ and
emulated with `op_cancel` on Firebird 3. `socketTimeoutMs` fails a connection
whose server went silent while a response was awaited (idle connections never
time out). All are off by default. See the
[queries guide](docs/guide/queries.md#cancellation-and-timeouts).

## Transactions

```ts
const tx = await db.startTransaction({ isolation: 'readCommitted', readOnly: true });
const rows = await tx.query('select first 1 1 as v from rdb$database');

await tx.restart();                        // commit + reopen, same strategy
await tx.restart({ action: 'rollback' });  // rollback + reopen, same strategy
await tx.restart({ readOnly: false });     // commit + reopen with a new strategy

await tx.execute('insert into t (id) values (?) returning id', [1]);
await tx.commit();
```

`restart` reuses the same `Transaction` object (its `handle` changes) — handy
for long-running loops that periodically checkpoint. Lazy blob handles from
before a restart become invalid (reading one throws `FirebirdBlobError`).

### Connection-wide transaction defaults

Without options, every transaction — including the implicit one behind
`db.query`/`execute`/`executeBatch`/`queryStream`/`executeScript` — uses
snapshot / read-write / **lock wait 10 s**. The isolation and access mode are
Firebird's classic defaults; the lock wait deliberately is not: Firebird's
native default is WAIT with no timeout, which turns any lock conflict (or DDL
against metadata pinned by a prepared statement anywhere) into an unbounded
hang. With the driver default, blocked work fails after 10 s with a clear
"lock time-out on wait transaction" error; opt back into unbounded waiting
explicitly with `wait: true`. Snapshot isolation still pins garbage
collection, so high-concurrency services usually want read committed too —
set it once with `defaultTransaction`; per-call options still override
field-by-field:

```ts
const db = await connect({
  // …
  defaultTransaction: {
    isolation: 'readCommitted',   // per-statement visibility, GC-friendly
    readOnly: true,               // reads are near-free for the server
    wait: 5,                      // lock conflicts fail after 5s, never hang
    autoUpgradeReadOnly: true,    // one-shot writes upgrade + replay transparently
  },
});

await db.query('select …');                        // read committed, read-only
await db.execute('insert …');                      // auto-upgrades to read-write
await db.transaction(fn, { isolation: 'snapshot' }); // per-call override wins
```

The pool passes connect options through, so pooled connections inherit the
same defaults. `executeBatch` is the one exception: it always opens its
implicit transaction read-write (batch is DML by contract and is not
upgrade-replayed).

### Nested transactions (savepoints)

`tx.transaction(fn)` runs `fn` inside a SAVEPOINT: released on success,
rolled back to on error — the outer transaction survives either way, and
scopes nest arbitrarily:

```ts
await db.transaction(async (tx) => {
  await tx.execute('insert into audit (msg) values (?)', ['always kept']);
  await tx.transaction(async () => {
    await tx.execute('insert into risky (x) values (?)', [1]);
    throw new Error('undo just this part');
  }).catch(() => {});
  // the audit row survives; the risky row was rolled back
});
```

### `await using` (explicit resource management)

`Attachment`, `Transaction`, `Pool`, and `PreparedStatement` implement
`Symbol.asyncDispose`:

```ts
{
  await using tx = await db.startTransaction();
  await tx.execute('insert into t (id) values (1)');
  await tx.commit();        // without this line, scope exit ROLLS BACK
}
```

Disposal semantics: an attachment disconnects, an uncommitted transaction
rolls back, a pool closes, a prepared statement is freed.

### Read-only auto-upgrade (opt-in)

Some codebases run read-mostly transactions and occasionally write. With
`autoUpgradeReadOnly` (per transaction, or as a connection-wide default), a
write that fails with *"attempted update during read-only transaction"* makes
the driver commit the (write-free) read-only transaction, reopen it read-write
with the same isolation, and replay that statement once:

```ts
const tx = await db.startTransaction({ readOnly: true, autoUpgradeReadOnly: true });
await tx.execute('insert into audit (msg) values (?)', ['late write']); // upgrades + replays
tx.autoUpgraded; // true
```

Honest caveats: the upgrade is a real commit + new transaction (the snapshot
moves forward and earlier lazy blob handles die), and only
`query`/`run`/`execute` replay — `queryStream` and prepared statements don't.
Off by default.

## Streaming large result sets

`queryStream` yields rows lazily in adaptively-sized batches — the next
`op_fetch` only fires as you consume, so a huge table never lands in memory at
once and an early `break` stops after just a batch or two:

```ts
for await (const row of db.queryStream<Order>('select * from big_table order by id')) {
  process(row);            // backpressure-friendly; break any time
}

// Node stream ergonomics:
import { Readable } from 'node:stream';
const stream = Readable.from(db.queryStream('select * from big_table'));
```

`db.queryStream` runs in its own transaction (committed at end, rolled back on
error/break); `tx.queryStream` streams within a transaction you own. Don't run
other statements on the *same* connection mid-stream — use another connection
or the pool for concurrency.

## Blobs

### Eager by default, lazy on request

By default blob columns are materialized during decode — text blobs (memos)
arrive as decoded strings, binary blobs as Buffers. This default is
deliberate: *"SELECT gives me values" is the near-universal driver
expectation, and lazy leaks transaction-lifetime concerns into ordinary code.*

For big or optional blobs, lazy modes return a `Blob` handle per non-null
cell — nothing is fetched until you ask, so blobs you don't touch cost
**zero** round trips:

```ts
blobs: 'lazy'          // every blob column → Blob handle
blobs: 'lazy-binary'   // binary blobs lazy, memos eager (the file-export sweet spot)
blobs: 'lazy-text'     // memos lazy, binary eager
blobs: { default: 'lazy-binary', eager: ['THUMB'], lazy: ['A.HUGE_XML'] } // per column
```

Available per query or as a connection default. Column names are alias-aware
(`'DOC'` or `'A.DOC'`, case-insensitive); naming a column in both lists throws.

```ts
await db.transaction(async (tx) => {
  for await (const row of tx.queryStream('select id, photo, notes from docs', [], { blobs: 'lazy-binary' })) {
    // row.NOTES is already a string (eager memo); row.PHOTO is a Blob handle
    if (wanted(row.ID)) await (row.PHOTO as Blob).toFile(`out/${row.ID}.jpg`);
  }
});
```

`Blob` handles are **transaction-scoped** — read them before the transaction
ends (a stale handle throws `FirebirdBlobError`). Lazy-capable configurations
therefore require `tx.query`/`queryStream`; `db.query` with a lazy config
throws with guidance.

### Reading: buffer, text, stream, file, size

```ts
const buf  = await blob.buffer();                    // whole blob, cached
const txt  = await blob.text();                      // subtype-1 decoded via column charset
const size = await blob.size();                      // op_info_blob, 1 round trip
const n    = await blob.toFile('/exports/doc.pdf');  // streamed to disk, returns bytes

await pipeline(blob.stream({ chunkSize: 64 * 1024 }), fs.createWriteStream('out.jpg'));
```

Streams are backpressured and one-shot; abandoning one (destroy, `break`, or
error) closes the server-side handle immediately — nothing leaks until
transaction end.

### Partial reads: `head()` + resume

For magic-number sniffing and content-type detection:

```ts
const magic = await blob.head(16);      // first 16 bytes, cursor stays open
if (isPng(magic)) {
  const all = await blob.buffer();      // RESUMES — no re-open, no re-transfer
} else {
  await blob.close();                   // release the cursor early
}
```

`head(n)` keeps the server handle open at its position; a later `buffer()`,
`stream()` or wider `head()` continues from byte n instead of starting over.
Reading to the end promotes the bytes into the regular cache.

### Writing: Buffers, strings, streams

Blob parameters accept `Buffer`, `string` (encoded via the column charset) —
or any `Readable`/`AsyncIterable<Buffer | string>`, uploaded in pipelined
64KB segments without buffering the source in memory:

```ts
await tx.execute('insert into files (id, doc) values (?, ?)', [1, fs.createReadStream('big.iso')]);
```

(A lazy `Blob` handle can't be bound directly as a parameter — it would
deadlock the connection's operation lock; pass `await blob.buffer()`.)

### Performance: pipelining, read-ahead, prefetch, inline

Blob transfer is round-trip-bound, so the driver attacks round trips:

- **64KB segments + cross-blob pipelining** — batch reads keep a deep window
  of segment requests in flight *across* blobs (openings pipelined ahead,
  closes deferred), instead of one segment per round trip.
- **`blobReadAhead`** (lazy blobs in `queryStream`) — while you process row N,
  the driver prefetches upcoming rows' blob contents in bounded background
  slices, so `.buffer()/.text()/.stream()` usually resolve without touching
  the wire. `true` | depth | `{ columns, depth, maxBytes }` (default 16MiB
  budget), per query or as a connection default; purely an optimization —
  skipped rows and budget overruns fall back to on-demand reads.

  ```ts
  for await (const row of tx.queryStream(sql, [], { blobs: 'lazy', blobReadAhead: 2 })) {
    await (row.DOC as Blob).toFile(path(row));   // usually zero extra round trips
  }
  ```

- **`prefetchBlobs(blobs)`** — batch-fetch an explicit set of handles (e.g.
  every `THUMB` of a page of rows) in one pipelined burst before use.
- **FB5 inline blobs (protocol 19, Firebird 5.0.2+)** — small blobs/memos ride
  *with the row data*: zero extra round trips, no opt-in needed. The driver
  announces `maxInlineBlobSize` (default 65535 bytes, `0` disables) on every
  execute; received-but-unread inline blobs are budgeted by
  `maxBlobCacheSize` (default 10MiB) and scoped to their transaction. All
  read paths — eager, lazy, streams, read-ahead — consult the inline cache
  first.

## Exact NUMERIC/DECIMAL (`numerics`, `int64As`)

Scaled `NUMERIC`/`DECIMAL` columns decode to `number` by default (lossy beyond
2^53). Ask for the exact decimal instead, per connection or per query:

```ts
const db = await connect({ …, numerics: 'string' });   // 'number' (default) | 'safe' | 'string'
await db.query('select price from items');              // [{ PRICE: '12345678901234567.89' }]
await db.query(sql, [], { numerics: 'safe' });           // number when exact, else string
```

`'string'` matches the server's own `cast(… as varchar)` text (`'123.4500'`,
`'-0.05'`), for SMALLINT/INTEGER/BIGINT/INT128 storage alike. Scale-0 `BIGINT`
follows `int64As`: `'auto'` (default, `number` when safe, else `bigint`),
`'bigint'` or `'number'`. The Drizzle adapter uses exact strings for
`numeric()`. Details in [Data types](docs/guide/types.md).

## Dates as exact strings or Temporal values (`dates`)

A JS `Date` holds milliseconds and cannot show a wall time that a DST change
skips. `dates: 'string'` returns the server's own text at full 1/10000 s
precision; `dates: 'temporal'` returns `Temporal.PlainDate` / `PlainTime` /
`PlainDateTime` / `ZonedDateTime` (needs `globalThis.Temporal`; no polyfill is
bundled). Both bind back exactly, per connection or per query:

```ts
const db = await connect({ …, dates: 'string' });   // 'date' (default) | 'string' | 'temporal'
await db.query('select ts, tsz from log');
// [{ TS: '2026-03-29 01:30:00.1234', TSZ: '2026-07-01 10:00:00.1234 Europe/Lisbon' }]
```

Details, formats and batch rules in [Data types](docs/guide/types.md).

## Zone-preserving time zone types (FB4+)

By default, `TIMESTAMP/TIME WITH TIME ZONE` columns decode to JS `Date` — the
exact UTC instant, zone dropped. Opt in to keep the zone:

```ts
const db = await connect({ …, timeZones: 'zoned' });

const [row] = await db.query("select ts from events");
const z = row.TS;            // ZonedDate { date: Date(UTC instant), zone: 'Europe/Lisbon' | '+02:30' }
z.toString();                // 2026-07-13T14:30:00.000Z[Europe/Lisbon]
z.date.toLocaleString('pt-PT', { timeZone: z.zone });  // wall-clock rendering via Intl

await db.execute('insert into events (ts) values (?)',
  [new ZonedDate(new Date('2026-07-13T14:30:00Z'), 'Europe/Lisbon')]);  // round-trips zone + instant
```

A plain `Date` bound to a `WITH TIME ZONE` parameter is stored as its exact
instant with zone `+00:00`, in every path (query, prepared, batch, Drizzle),
whatever the process and session time zones. **Changed in 0.3.0:** earlier
versions sent it as local wall-clock and let the server apply the session zone,
which was off by the gap between the two zones. A `Date` bound to a naive
`TIMESTAMP`/`DATE`/`TIME` uses its local wall-clock components. Details and
limits in [Data types](docs/guide/types.md).

`sessionTimeZone` sets the session time zone at attach (FB4+; FB3 ignores it):
`'auto'` (the process zone, like Jaybird's default), a region name such as
`'Europe/Lisbon'` (validated client-side) or an offset such as `'+02:00'`.
The server uses it for `LOCALTIMESTAMP`/`CURRENT_DATE` and every naive ⇄
zoned conversion; unset (the default) leaves the server's OS zone. It
survives `reconnect()` and applies to every pooled connection.

```ts
const db = await connect({ …, sessionTimeZone: 'auto' });
```

Named zones come from a table generated from the Firebird source (637 zones,
tzdata 2026b); offsets decode as `±HH:MM`. Connection-level option (column
readers are cached per statement). DECFLOAT and INT128 are likewise fully
supported in both directions (strings/bigints bind losslessly), including the
DECFLOAT specials — `'Infinity'`, `'-Infinity'` and `'NaN'` decode as those
strings and bind back as parameters (JS `Infinity`/`NaN` numbers work too).

## Prepared statements & the statement cache

Every connection keeps an LRU cache of prepared statements keyed by SQL text
(`statementCacheSize`, default 64; `0` disables). Measured round trips,
asserted by integration tests on FB 3/4/5/6:

| Operation (inside an open transaction) | Round trips |
|-----------------------------------------|-------------|
| cold query (prepare → rows)             | 2           |
| warm query, one batch                   | **1** (execute + fetch coalesced) |
| warm DML including affected count       | **1** (execute + counts coalesced) |

For hot paths you can also pin a statement explicitly:

```ts
await using stmt = await db.prepare('select name from users where id = ?');
const rows = await stmt.query([42], tx);       // 1 round trip per execution
const one  = await stmt.queryOne([42], tx);
```

> **Metadata-lock caveat** (standard Firebird behavior): a prepared statement —
> cached or pinned — holds existence locks on the objects it references, so
> DDL on those tables from *other* connections waits until the statement is
> released. DDL executed through the same connection clears the cache
> automatically; `db.clearStatementCache()` / `pool.clearStatementCaches()`
> release the handles explicitly before external migrations.

## Connection pooling

```ts
import { createPool } from '@fast-firebird/core';

const pool = await createPool({ host, database, user, password, min: 2, max: 10 });

const rows = await pool.query('select * from users where id = ?', [1]); // acquire→run→release
const one  = await pool.queryOne('select * from users where id = ?', [1]);
await pool.transaction(async (tx) => { /* … */ });
await pool.use(async (conn) => { /* borrow explicitly */ });

await pool.close();          // or: await using pool = await createPool({ … })
```

Each pooled connection is a full `Attachment` with its own statement cache, so
warm statements survive across acquire/release (acquire is LIFO — the warmest
connection is handed out next). The pool enforces `max` concurrency, validates
connections with `op_ping` on borrow, evicts idle connections down to `min`,
and times out `acquire` when saturated. The borrow ping is bounded by
`validateTimeoutMs` (default 5000 ms): a half-open idle connection that never
answers is closed hard and replaced instead of hanging `acquire()`.

For DDL-heavy deployments (apps that migrate themselves, admin tools),
`statementCache: 'clear-on-release'` frees each connection's cached statements
at every release: an idle pool member then yields its metadata locks on demand,
so a *waiting* `recreate`/`alter`/`drop` from any other connection proceeds in
milliseconds instead of blocking for its whole lock wait. The price is a
re-prepare per statement on the next checkout — keep the default (`'keep'`)
for hot OLTP pools.

`resetOnRelease: true` (Firebird 4+) runs `ALTER SESSION RESET` on every
released connection, in the background, before the next borrower gets it: context
variables, session GTT rows, role and session settings never leak between
checkouts. It costs one round trip per release, and cached statements survive.
A connection released with an open transaction is discarded. Firebird 3 has no
such statement, so the pool refuses to connect there instead of silently skipping
the reset. See the [pooling guide](docs/guide/pooling.md).

For parallel work, `pool.map` runs a function over items across connections
with bounded concurrency (results in input order):

```ts
const parts = await pool.map(idRanges, (conn, range) =>
  conn.query('select * from big where id between ? and ?', [range.lo, range.hi]),
  { concurrency: 4 },
);
```

(A lazy `Blob` handle is bound to the connection+transaction that produced it,
so parallelize by running the *query* per partition — not by sharing handles.)

On Firebird 4+, `pool.mapSnapshot` does the same but every partition reads
the **same database snapshot** (`isc_tpb_at_snapshot_number`): rows committed
while the partitions run are invisible to all of them, so the parts add up.
`pool.snapshot(async (snap) => …)` gives the same guarantee for any mix of
`snap.use` / `snap.map` calls, and `tx.getSnapshotNumber()` +
`startTransaction({ atSnapshotNumber })` share a snapshot by hand.

```ts
const parts = await pool.mapSnapshot(idRanges, (tx, range) =>
  tx.query('select * from big where id between ? and ?', [range.lo, range.hi]),
  { concurrency: 4 },
);
```

## Drizzle ORM adapter

`@fast-firebird/drizzle` plugs the driver into [Drizzle](https://orm.drizzle.team):

```ts
import { connect } from '@fast-firebird/core';
import { drizzle, firebirdTable, integer, varchar, timestamp } from '@fast-firebird/drizzle';
import { eq } from 'drizzle-orm';

const users = firebirdTable('users', {
  id: integer('id').primaryKey(),
  name: varchar('name', { length: 40 }),
  created: timestamp('created'),
});

const orm = drizzle(await connect({ … }));
const rows = await orm.select().from(users).where(eq(users.id, 1));
```

Firebird is Postgres-shaped, so the adapter reuses Drizzle's pg-core query
builder with a Firebird dialect (parameter binding, `FIRST/SKIP` pagination,
`RETURNING`) and Firebird-correct date/time/blob column types. Nested
`tx.transaction()` works via savepoints. 119 integration tests against FB 3/4/5/6.

**`WITH TIME ZONE` columns** (FB4+): `timestamp(name, { withTimezone: true })`
and `time(name, { withTimezone: true })` declare `timestamp/time with time
zone` and read as `Date` (the instant); add `mode: 'zoned'` to read and write
`ZonedDate` (needs the connection option `timeZones: 'zoned'`). Introspection
emits the option. See [Drizzle guide](docs/guide/drizzle.md).

**Relational queries**: flat `db.query.users.findMany()`/`findFirst()`
(columns/where/orderBy/limit/offset) work — they compile to plain selects.
Nested `with:` is rejected with guidance: it requires JSON aggregation
functions Firebird doesn't have; use explicit joins instead.

**Migrations**: drizzle-kit can't generate for Firebird, so the package ships
a plain-SQL migrator — `.sql` files applied in name order, recorded in a
tracking table, full isql syntax per file (incl. `SET TERM`/PSQL). Statements
commit individually (isql AUTODDL-style — Firebird DML can't see a table
created in the same uncommitted transaction), so keep migrations small and
idempotent:

```ts
import { migrate } from '@fast-firebird/drizzle';
await migrate(orm, { migrationsFolder: './migrations' }); // 0001_init.sql, 0002_…
```

**Introspection**: generate a Drizzle schema from an existing database's RDB$
metadata (tables, column types incl. NUMERIC precision/scale and blob
subtypes, nullability, single & composite primary keys):

```ts
import { introspectDatabase, generateDrizzleSchema } from '@fast-firebird/drizzle';
const tables = await introspectDatabase(att);
await fs.writeFile('schema.ts', generateDrizzleSchema(tables));
```

## Multi-statement scripts

```ts
await db.executeScript(`
  set term ^ ;
  create or alter procedure add_log (msg varchar(100)) as
  begin
    insert into audit_log (message) values (:msg);
  end^
  set term ; ^
  execute procedure add_log('migrated');
`);
```

The parser is isql-faithful: honors `SET TERM`, PSQL bodies (no naive `;`
splitting), string/quoted-identifier/`q'…'` literals, and `--` / `/* */`
comments, with line/column error positions. `executeScript` supports
`transaction: 'perScript' | 'perStatement' | 'none'` — or a caller-supplied
`Transaction` (the script runs on YOUR transaction and never finishes it) —
plus `transactionOptions` for the modes that open one, `continueOnError`
(failed statements carry `gdsCode`/`sqlState` for retry-vs-stop
classification), and an `onProgress` callback. `parseScript(sql)` is also
exported standalone; each statement carries a
`kind: 'ddl' | 'dml' | 'other' | 'client'` leading-keyword hint for
commit-after-DDL policies.

Client-side script commands are processed driver-side, isql-style —
`COMMIT`/`ROLLBACK` `[RETAIN]` checkpoint the script's transaction,
`SET TRANSACTION …` maps onto `TransactionOptions`, `SET AUTODDL ON` commits
after each DDL statement, and `RECONNECT` re-attaches via the new
`Attachment.reconnect()` (same object; pools keep working). Transaction
control is **never** forwarded to the server — a server-executed `COMMIT`
would silently desync the script's transaction — and unmappable
`SET TRANSACTION` clauses are rejected by name. See the
[scripts guide](https://mreis1.github.io/fast-firebird/guide/scripts.html)
for the per-mode semantics table.

## Events (POST_EVENT)

```ts
const events = await db.events(['order_placed', 'stock_low']);
events.on('order_placed', (count) => refreshOrders());
events.on('post', (name, count) => console.log(name, count));
// … later
await events.close();
```

Uses Firebird's async event channel (a separate socket), so it never blocks
queries on the connection. The first delivery per event is a silent baseline —
only posts occurring after subscription fire. Firebird's one-shot requests are
re-armed automatically. *(Docker note: the async channel needs a fixed,
published `RemoteAuxPort` — see `docker/docker-compose.yml`.)*

## Services API

```ts
import { connectService } from '@fast-firebird/core';

const svc = await connectService({ host, user: 'SYSDBA', password: 'masterkey' });
const info = await svc.getServerInfo();      // version, implementation, security db
const stats = await svc.getStatistics('/data/app.fdb');  // gstat output

// Server-side gbak (both paths are SERVER paths); returns the verbose log.
await svc.backup('/data/app.fdb', '/backups/app.fbk');
await svc.restore('/backups/app.fbk', '/data/app_copy.fdb');            // create
await svc.restore('/backups/app.fbk', '/data/app.fdb', { replace: true }); // overwrite

// Physical incremental backup (nbackup) — page-level, database stays ONLINE;
// the fast path for multi-GB maintenance windows where gbak is too slow:
await svc.nbackup('/data/app.fdb', '/backups/app.nbk0', { level: 0 });  // full
await svc.nbackup('/data/app.fdb', '/backups/app.nbk1', { level: 1 });  // delta
await svc.nrestore(['/backups/app.nbk0', '/backups/app.nbk1'], '/data/restored.fdb');

await svc.disconnect();
```

## Legacy `CHARSET NONE` databases (the € problem)

Databases declared `NONE` whose bytes were written as Windows-1252 by legacy
(Delphi) software round-trip cleanly:

```ts
const db = await connect({
  database: '/data/legacy.fdb',
  charset: 'NONE',
  charsetNoneEncoding: 'win1252',        // simple strategy
  // or full control (node-firebird2-compatible):
  // transcodeAdapter: { text: { fromDb: b => iconv.decode(b, 'win1252'),
  //                             toDb:  s => iconv.encode(s, 'win1252') } },
  // or per-field:
  // charsetOverrides: { 'HISTORY.MEMO': 'win1252' },
});

const rows = await db.query("select memo from history where memo like ?", ['%€%']);
```

`win1252` (any spelling: `cp1252`, `windows-1252`) is served by a built-in
zero-dependency codec that is byte-for-byte faithful to Windows/Delphi —
including the five bytes Windows-1252 leaves undefined (`0x81 0x8D 0x8F 0x90
0x9D`), which pass through as C1 controls instead of an irreversible `U+FFFD`,
so any byte sequence round-trips unchanged. Declared `WIN1252` columns use the
same codec.

### Transliteration pages (pluggable codepages)

Any single-byte codepage — including ones the driver doesn't ship — can be
supplied as a *transliteration page*: pure data, one character per byte value.
The driver derives both directions, the fast paths, and strict-mode validation
from the table (`U+FFFD` marks bytes the codepage leaves undefined):

```ts
import { aliasPage, defineSingleBytePage } from '@fast-firebird/core/charsets';

// Community/own page: the 256-character decode table IS the whole codec.
const myPage = defineSingleBytePage(['MYPAGE', 'X-MYPAGE'], table256);

// Mislabeled legacy columns: DB declared ISO8859_1, bytes really win1252
// (Delphi on Windows renders through CP1252 regardless of the DB label).
// aliasPage makes one charset name decode/encode as another — the target
// resolves through the built-in pages first, then iconv-lite, so multi-byte
// targets work too: aliasPage('ISO8859_1', 'shiftjis').
const db = await connect({
  database: '/data/legacy.fdb',
  charset: 'NONE',
  transliterations: [aliasPage('ISO8859_1', 'win1252'), myPage],
});
```

User pages win over the driver's own codec for the same name (they're explicit
per-connection config); names nothing claims fall back to the built-in pages
and then iconv-lite. Pages also apply wherever an encoding is named:
`charsetNoneEncoding: 'MYPAGE'` and `charsetOverrides: { 'T.MEMO': 'MYPAGE' }`
both resolve through them.

## Firebird 6 (protocol 20, schemas)

Against an FB6 server the driver negotiates protocol 20 automatically (inline
blobs included), and the new attach-time options are exposed:

```ts
// Schema search path — how unqualified names resolve (FB6 default: PUBLIC, SYSTEM)
const db = await connect({ host, database, searchPath: ['APP', 'PUBLIC'] });
await db.query('select * from settings');   // finds APP.SETTINGS

// Create a database owned by another user
await createDatabase({ host, database, owner: 'APP_OWNER' });
```

Both options are silently ignored by pre-FB6 servers, so they're safe to set
in configs shared across versions. FB6 support is tracked against the
`firebirdsql/firebird:6-snapshot` image in CI (the same suite as FB3/4/5); a
canary test watches for the arrival of upstream JSON support.

## Attaching without database triggers (`noDBTriggers`)

`noDBTriggers: true` attaches without firing database-level triggers
(`isc_dpb_no_db_triggers`, as `isql -nodbtriggers` / `gbak -nodbtriggers`):
ON CONNECT / ON DISCONNECT, ON TRANSACTION START / COMMIT / ROLLBACK and DDL
triggers are skipped; table (DML) triggers still fire. Useful to read a
database copy exactly as it is (comparison / audit tools), or to recover from
a broken ON CONNECT trigger. Applies to pool connections and `reconnect()`.

```ts
const db = await connect({ host, database, user: 'SYSDBA', password, noDBTriggers: true });
```

**Permission required** — otherwise the connection is rejected
(`isc_adm_task_denied`, SQLSTATE 28000), never opened with the triggers on:
Firebird 3 — SYSDBA, the database owner, or a user connected with the
`RDB$ADMIN` role; Firebird 4+ — the `IGNORE_DB_TRIGGERS` system privilege
(`RDB$ADMIN` has it; `create role r set system privileges to
IGNORE_DB_TRIGGERS; grant r to u;` then connect with `role: 'R'`). See the
[getting-started guide](docs/guide/getting-started.md#attaching-without-database-triggers-nodbtriggers).

## Authentication, encryption & compression

`wireCrypt` is `'enabled'` by default (`'required'` / `'disabled'`
available). `wireCompression` (zlib) is off by default and requires
`WireCompression = true` on the server; when both are on, the wire is
compressed then encrypted, matching fbclient.

| Option | Default | Meaning |
| --- | --- | --- |
| `wireCrypt` | `'enabled'` | Encrypt when the server offers it; `'required'` fails otherwise, `'disabled'` never encrypts. |
| `wireCryptPlugin` | `['Arc4', 'ChaCha64', 'ChaCha']` | Cipher preference matched against the list the server sends; one name falls back to Arc4, an array is exact (`['ChaCha64', 'ChaCha']` on FB4+). |
| `authPlugins` | `['Srp256', 'Srp', 'Legacy_Auth']` | Ordered auth allow-list; `['Srp256', 'Srp']` excludes Legacy_Auth (enforced client-side, even when the server asks for it). |
| `authPlugin` | — | Put one plugin first; alone, `'Legacy_Auth'` = Legacy_Auth only. |
| `rememberAuthPlugin` | `true` | Offer the plugin the server accepted last time (per host:port + user) first; saves a round trip when the server declines the first one. |

See the [security guide](docs/guide/security.md) for the negotiation details.

For migrating from legacy setups (`AuthServer = Legacy_Auth`):

```ts
const db = await connect({
  host, database, user: 'MYUSER', password: 'secret',
  authPlugin: 'Legacy_Auth',
  wireCrypt: 'disabled',   // Legacy_Auth servers typically disable wire crypt
});
```

Uses the DES `crypt(3)` hash (UTF-8 password bytes, matching node-firebird and
fbclient). SRP256/SRP remain the default for modern servers.

## Performance vs node-firebird

Measured against `node-firebird` **2.10.0** (the current, substantially
modernized 2.x line — re-measured 2026-07-18) on Firebird 5 with an
in-process latency proxy (`pnpm --filter @fast-firebird/benchmarks bench`),
defaults vs defaults. Columns are one-way link delay (RTT ≈ 2×):

| Scenario | 0ms | 2ms | 10ms |
|---|---|---|---|
| warm select ×200 (open tx) | 3.0× | 3.1× | 3.1× |
| 10k-row scan | 1.1× | 1.3× | 1.7× |
| 300-row insert (1 tx) | 1.7× | 1.6× | 1.9× |
| **1MB blob write+read** | **21×** | **115×** | **152×** |
| **scan 300 rows × 8KB blobs** | **33×** | **124×** | **140×** |

Blobs dominate because node-firebird reads each blob sequentially through a
per-blob open/read/close cycle in 1KB chunks (its default
`blobReadChunkSize`) — ~1000 round trips per MB; fast-firebird uses 64KB
segments with deep pipelining — and on FB 5.0.2+ small blobs ride inline with
the rows for zero extra round trips. The one case where fast-firebird is
slower — bare connect+detach on a 0ms link (0.8×) — is because it encrypts
the wire by default (SRP256 + `op_crypt`); pass `wireCrypt: 'disabled'` to
match.

### Where the blob speedup comes from

The same 300×8KB scan run under each of fast-firebird's blob strategies
(round trips include prepare/execute/fetch; the scan itself is ~21):

| Strategy | 0ms | 2ms | 10ms |
|---|---|---|---|
| eager + FB5 inline blobs (default) | 32 ms (21 RT) | 159 ms (21 RT) | 582 ms (21 RT) |
| eager, inline off (pipelined open/read/close) | 60 ms (217 RT) | 400 ms (217 RT) | 1740 ms (217 RT) |
| `queryStream` lazy, on-demand | 314 ms (607 RT) | 3700 ms (607 RT) | 14695 ms (607 RT) |
| `queryStream` lazy + `blobReadAhead`, 10ms/row consumer work | 3295 ms | 3867 ms | 14566 ms |
| `queryStream` lazy on-demand, 10ms/row consumer work | 3725 ms | 7352 ms | 17902 ms |

Reading the table: FB5 inline blobs eliminate blob round trips entirely (21
vs 217); eager pipelining amortizes open/read/close across the batch (~0.7 RT
per blob vs 2 sequential ones on the lazy path). `blobReadAhead` doesn't cut
round trips — it overlaps them with your per-row processing: with 10ms of
consumer work per row (a disk write, an image resize), read-ahead hides the
blob fetches almost completely at 2ms link delay (3.9s ≈ the 3.7s pure-fetch
floor, vs 7.4s on-demand). Use eager (the default) when rows fit in memory;
stream + read-ahead when they don't.

## Design highlights

- **Round-trip frugality**: statement allocate+prepare pipelined into one round
  trip (lazy-send), execute+first-fetch and execute+record-counts coalesced
  into single packets, deferred `op_free_statement`/`op_close_blob`, adaptive
  fetch batching sized from the described row width. `Attachment.roundTrips`
  exposes the flush counter for your own budget assertions — many of the
  driver's own tests assert exact counts.
- **Modern protocol**: offers protocols 13–16, 19 and 20 (FB3 negotiates 15,
  FB4 → 16, FB5 → 19, FB6 → 20), which is what unlocks FB5/FB6 inline blobs.
- **Faithful SRP**: Firebird's non-standard SRP-6a variant (modPow proof mixing,
  `(a + u·x) mod N`, SHA-1 session key) implemented with `node:crypto` + BigInt.
- **Real error messages**: complete gds→message table (2539 entries) generated
  from the Firebird source, with SQLSTATE and the full status vector on every
  `FirebirdError`.
- **Charset layer resolved at prepare time**: zero per-cell branching; UTF8 and
  latin1 use native Buffer fast paths, everything else iconv-lite.
- **Tested against real servers**: 1158 core + 90 Drizzle tests across a
  Firebird 3/4/5/6-snapshot (+ Legacy_Auth) Docker matrix, in CI on every
  push — the same compose file as local development, so the environments
  cannot drift.

## Live demo dashboard

`apps/demo` is an interactive dashboard that exercises the whole stack against
real Firebird 3/4/5/6 servers: connection/pool introspection (wire protocol,
encryption, compression, charset), a SQL runner that executes the same query
through core, Drizzle and the compat layer side by side, a feature explorer
for what each Firebird version unlocks, live `POST_EVENT`s, backpressured row
streaming, blob round-trips, and per-stack micro-benchmarks.

```sh
pnpm fb:up                        # start the isolated FB 3/4/5/6 containers
pnpm --filter @fast-firebird/demo dev
```

<p align="center">
  <img src="./assets/png/demo-dashboard.png" alt="fast-firebird live demo dashboard" width="820">
</p>

## Monorepo layout

```
packages/core          @fast-firebird/core — the wire-protocol driver
packages/drizzle       @fast-firebird/drizzle — Drizzle ORM adapter
packages/benchmarks    driver-vs-driver benchmarks (latency-proxy harness)
apps/demo              live demo dashboard (feature explorer + benchmarks)
plans/                 living design docs (architecture, performance, charsets, …)
plans/research/        protocol notes extracted from node-firebird(2), jaybird,
                       rsfbclient and the Firebird core source
docker/                isolated FB 3/4/5/6 test matrix (compose project fast-firebird-test)
scripts/               codegen + safe docker cleanup
```

## Development

```sh
pnpm install
pnpm fb:up            # start isolated Firebird 3/4/5/6 containers (ports 30503-30507)
pnpm test             # unit + integration
pnpm fb:down          # remove ONLY this project's containers/volumes/network
```

Docker usage follows strict isolation rules (`plans/docker-safety.md`): every
resource is named `fast-firebird-test-*`, cleanup is scoped to the compose
project, and no global prune command is ever used. CI (GitHub Actions) runs
the identical compose matrix.

## Status & roadmap

Core protocol work (M0–M5) and the ecosystem milestone (M6) are essentially
complete; see `plans/000-roadmap.md` for the live roadmap, the design-decision
log, and the deferred backlog.
