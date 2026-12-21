# Queries & parameters

## `run` and its shortcuts (`query`, `queryOne`, `execute`)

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

// INSERT … RETURNING — the everywhere-in-Firebird idiom for generated keys.
// The row arrives with the execute (op_execute2, no extra round trip);
// run() hands you both the row and the affected count:
const r = await db.run('insert into users (name) values (?) returning id', ['Ann']);
r.rows[0]!.ID;      // the generated key
r.rowsAffected;     // 1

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

## Named parameters (`@name`)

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

::: tip Why `@name` and not `:name`?
A leading colon (`:var`) is a **PSQL local-variable reference** in Firebird —
`@name` has no meaning anywhere in the SQL/PSQL grammar, so it's unambiguous
even inside an `EXECUTE BLOCK` body.
:::

Markers inside string literals, quoted identifiers, `q'{…}'` literals and
comments are left untouched. Positional `?` + array params keep working
unchanged; mixing a named object with `?`-only SQL throws a `FirebirdParamError`.
An **empty** object (`{}`) is the exception: it means "no parameters", so code
that builds its params object conditionally (an optional search filter, say)
can pass it to SQL that ended up with no markers.

## Column metadata & array rows

Every `run()`/`QueryResult` carries `columns: ColumnInfo[]` — the row key
(alias-aware), underlying field, source relation, friendly SQL type name, and
nullability, exactly as the columns appear in the rows:

```ts
const { rows, columns } = await db.run('select * from invoices', [], { rowMode: 'array' });
// columns[i].name is the positional header for rows[n][i]
```

`rowMode: 'array'` preserves duplicate/aliased column names positionally —
intended for ORM adapters and grid UIs.

## Column filtering & `select *` expansion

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

## Per-query fetch sizing

```ts
await db.query('select * from wide_rows', [], { fetchSize: 50 });
```

Fetching is adaptive by default (batches sized from the described row width
against a byte budget, ramping up across a scan). `fetchSize` — per connection
or per query — is the ceiling on rows per fetch round trip.

## Cancellation and timeouts

Nothing in the driver waits forever unless you let it. Four independent
controls cover the four ways a call can hang:

| Problem | Control | Scope | Result |
|---|---|---|---|
| You no longer want the answer | `signal` (an `AbortSignal`) | per call | `FirebirdCancelledError`, connection usable |
| A query runs too long | `statementTimeoutMs` | per connection, per call | `FirebirdStatementTimeoutError`, connection usable |
| The server or network went silent | `socketTimeoutMs` (+ `keepAlive`) | per connection | `FirebirdConnectionError`, connection closed |
| Closing waits for a runaway query | `disconnect({ timeoutMs })` / `pool.close({ timeoutMs })` | per close | socket closed after the timeout |

### Cancel with an `AbortSignal`

```ts
const ac = new AbortController();
setTimeout(() => ac.abort(), 2_000);

try {
  await db.query('select … very slow …', [], { signal: ac.signal });
} catch (err) {
  if (err instanceof FirebirdCancelledError) {
    // err.gdsCode === 335544794 (isc_cancelled), err.cause === ac.signal.reason
  }
}
await db.query('select 1 from rdb$database'); // the same connection keeps working
```

`signal` works on `query`, `queryOne`, `run`, `execute` and `queryStream`, on
both `Attachment` and `Transaction`, and on prepared statements
(`stmt.query(params, tx, { signal })`). `AbortSignal.timeout(ms)` gives a
client-side deadline in one line.

How it works: while the statement runs on the server, the driver sends
`op_cancel` on the same socket. The packet skips the connection's operation
queue (the statement's response is still awaited) and has no response of its
own: the running statement answers with `isc_cancelled`. If the signal fires
before the statement reaches the server (the call is queued behind another
operation on the connection), nothing is sent and the call rejects as soon as
its turn comes. For a stream, a signal that fires while your loop is busy
stops it at the next fetch. For `query`/`run`/`execute` the implicit
transaction is rolled back, even if the signal fired just after the
statement finished. Inside an explicit transaction only the statement fails:
the transaction stays open and usable.

### Statement timeouts

```ts
const db = await connect({ …, statementTimeoutMs: 30_000 }); // default for every statement
await db.query(reportSql, [], { statementTimeoutMs: 120_000 }); // per call; 0 = none
```

On Firebird 4 and later the server enforces it: the driver sends the timeout
with each execute, at no extra cost. The error carries the secondary code
335545129 "Statement level timeout expired". Firebird 3 has no such field,
so the driver emulates it with a timer that sends `op_cancel`. The result is
the same error class. The clock covers execute and every fetch of the
cursor, so for a stream, time your code spends between rows counts too.
`executeBatch` does not apply it.

### Dead peers: `socketTimeoutMs` and `keepAlive`

```ts
const db = await connect({ …, socketTimeoutMs: 60_000, keepAlive: true });
```

`socketTimeoutMs` fails the connection when a response is awaited and no
byte arrives for that long: the pending call rejects with
`FirebirdConnectionError`, the socket is closed and `isAlive` turns `false`
(a pool discards it). It only counts while a response is awaited, so an idle
pooled connection never times out. A long query also sends nothing until it
finishes, so set it above your slowest statement and bound queries with
`statementTimeoutMs` instead. `keepAlive` turns on TCP keepalive probes
(`keepAliveInitialDelayMs`, default the OS's), which lets the OS notice a
vanished peer on otherwise idle connections. Both are off by default.

### Bounded close

`disconnect()` waits for the operation on the wire before detaching (the
protocol is strictly request/response). With `disconnect({ timeoutMs })`
that wait is bounded: when it expires the socket is closed, the running call
rejects with "Connection closed", and the server, seeing the dropped
connection, cancels the statement and rolls back the attachment's open work
(the attachment disappears from `mon$attachments` within milliseconds). `pool.close({ timeoutMs })`
applies the same bound to every connection.
