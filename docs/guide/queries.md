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

Each `ColumnInfo` also carries the full describe. It costs no extra round
trip: the prepare already returned it, and the objects are built once per
statement.

| Field | Meaning |
|---|---|
| `name` | Row key (alias, else field; case per `lowercaseKeys`) |
| `field`, `relation`, `alias`, `owner`, `relationAlias` | Source column, table/view, query alias, relation owner, FROM-clause alias (`from invoices i` gives `'I'`). Expressions have no `relation` |
| `type` | Short type name, unchanged since 0.1: `VARCHAR`, `NUMERIC`, `BLOB SUB_TYPE TEXT`, … |
| `typeDeclaration` | Full type text: `VARCHAR(50)`, `CHAR(10)`, `NUMERIC(?,2)`, `NUMERIC(10,2)`, `DECFLOAT(34)`, `BLOB SUB_TYPE BINARY`, `TIMESTAMP WITH TIME ZONE` |
| `sqlType` | Raw Firebird type code (`sqltype`) **without the nullable bit** (that is `nullable`): 448 VARCHAR, 452 CHAR, 500 SMALLINT, 496 INTEGER, 580 BIGINT and NUMERIC/DECIMAL stored as INT64, 32752 INT128, 482 FLOAT, 480 DOUBLE PRECISION, 570 DATE, 560 TIME, 510 TIMESTAMP, 520 BLOB, 32764 BOOLEAN |
| `length` | Bytes on the wire (`sqllen`): characters × bytes per char for text, 8 for a BIGINT |
| `subType` | Raw Firebird sub-type (blob sub-type, NUMERIC=1 / DECIMAL=2, charset word for text) |
| `scale` | Digits after the decimal point, **SQL sign (≥ 0)**: `NUMERIC(9,2)` gives `2`. Set only for SMALLINT/INTEGER/BIGINT/INT128/NUMERIC/DECIMAL |
| `rawScale` | The scale **exactly as the server sent it** (`sqlscale`), always present, never corrected: `-2` for `NUMERIC(9,2)`, `0` for an INTEGER, the charset id for a BLOB SUB_TYPE TEXT |
| `precision` | DECFLOAT: 16 / 34. NUMERIC/DECIMAL: only with `columnMetadata: 'catalog'`, else `undefined` (and `?` in `typeDeclaration`) |
| `charset` | CHAR/VARCHAR/text blob: the charset the value **arrives in** (see below) |
| `charLength` | CHAR/VARCHAR length in characters |
| `domain`, `declaredCharset` | `columnMetadata: 'catalog'` only (see below) |

`charset` is the charset on the wire, not the declared one. The server
converts text to the connection charset, so on a `UTF8` connection a
`WIN1252` column reports `charset: 'UTF8'`, `length: 80`, `charLength: 20`.
`NONE` and `OCTETS` columns are never converted. On a `charset: 'NONE'`
connection every column reports its own charset.

`sqlType`, `subType`, `rawScale` and `length` are the server's describe as
it arrived, untouched. They are there for consumers that need the exact wire
describe, e.g. to rebuild `NUMERIC(p,s)` themselves or cross-check byte
lengths. `typeDeclaration` and `scale` are the readable versions of the same
data:

```ts
// select price from invoices   -- price numeric(10,2)
// → { type: 'NUMERIC', sqlType: 580, subType: 1, rawScale: -2, scale: 2,
//     length: 8, typeDeclaration: 'NUMERIC(?,2)' }
```

### Precision and other catalog data (`columnMetadata: 'catalog'`)

The precision of a NUMERIC/DECIMAL column is not sent with the statement
describe: `NUMERIC(10,2)` and `NUMERIC(18,2)` both arrive as a BIGINT with
scale -2. To get it, ask for the catalog:

```ts
const { columns } = await tx.run('select price, cash, legacy from invoices', [], { columnMetadata: 'catalog' });
// price  → { typeDeclaration: 'NUMERIC(10,2)', precision: 10, scale: 2 }
// cash   → { typeDeclaration: 'NUMERIC(12,3)', precision: 12, domain: 'D_MONEY' }
// legacy → { charset: 'UTF8', declaredCharset: 'WIN1252' }
```

- The driver runs **one** extra statement on `RDB$RELATION_FIELDS` /
  `RDB$FIELDS` **in the same transaction as the query**. It starts no
  transaction and commits nothing, and it sees the catalog as that
  transaction sees it. Once its statement is in the statement cache, that is
  one more round trip per call.
- Only columns with a source table or view are looked up. A view column has
  its own catalog row, so views work. Expressions (`price * 2`,
  `cast(… as numeric(9,2))`) and selectable-procedure outputs keep
  `precision: undefined`.
- `domain` is set only for user domains (not the implicit `RDB$nnn` ones).
- Nothing is cached between calls. The driver cannot see DDL run by other
  connections, so a cache could go stale. If you need the metadata on every
  call of the same query, keep the `columns` from the first call yourself.
- Firebird 6: the describe does not say which schema a relation came from. If
  the same relation name exists in more than one schema, the driver cannot
  tell which row is the right one, so it leaves those columns unchanged.
- The option has no effect on `queryStream`, which returns no `columns`.
- `@fast-firebird/native` returns the same fields and supports the option.
  `relationAlias` is never set there, because the OO API does not expose the
  FROM-clause alias.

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
