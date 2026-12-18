# Connection pooling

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
warm statements survive across acquire/release. Acquire is LIFO — the most
recently released (warmest) connection is handed out next, so consecutive
checkouts hit the same hot statement set. The pool enforces `max` concurrency,
validates connections with `op_ping` on borrow, evicts idle connections down
to `min`, and times out `acquire` when saturated.

### Validation on borrow

A connection that came back to the pool less than `validateAfterIdleMs` ago
(default `1000`) is handed out **without** the `op_ping`: its last operation
just proved it alive, and a busy pool saves one round trip per checkout. Past
that window the pool pings it first and replaces it if the ping fails.
pgbouncer (`server_check_delay`) and HikariCP (alive-bypass window) work the
same way.

| Option | Effect |
|---|---|
| `validateAfterIdleMs: 1000` (default) | ping only connections idle for 1 s or more |
| `validateAfterIdleMs: 0` | ping on every borrow (before 0.2.1) |
| `validateOnAcquire: false` | never ping |

The trade-off: a connection that dies inside the window (for example killed
with `delete from mon$attachments`) is handed out, and its first query fails
with SQLSTATE `08003` "connection shutdown". The driver then marks it dead
(`isAlive` is `false`, also outside a pool), so the pool discards it at
release and the next borrow gets a fresh one. Any server error with SQLSTATE
class `08`, or "database shutdown", marks the connection dead the same way.

If a borrowed connection dies, the pool discards it and opens a replacement
for whoever is waiting. If that fails, the waiter gets the connection error
rather than an acquire timeout.

`pool.close()` waits for the operation each borrowed connection has on the
wire, then disconnects it. Anything a borrower issues afterwards is rejected,
so drain your own work first if it must complete. `pool.close({ timeoutMs })`
bounds that wait: a connection still busy when it expires is closed hard and
its running call rejects (see [Cancellation and
timeouts](./queries#cancellation-and-timeouts)).

## Clean sessions for every borrower: `resetOnRelease` (Firebird 4+)

A pooled connection is one long Firebird session shared by successive
borrowers, and session state outlives a checkout: context variables set with
`rdb$set_context('USER_SESSION', …)` (a common way to carry a tenant or user
id into triggers), rows in `on commit preserve rows` GTTs, `SET ROLE`,
`SET TIME ZONE`, `SET BIND`, `SET STATEMENT TIMEOUT`. Opt in to wipe it at
every release:

```ts
const pool = await createPool({ …, resetOnRelease: true });
```

The pool then runs `ALTER SESSION RESET` on each released connection before
it is parked or handed to a waiter. The server clears the state above,
restores the attach-time settings and fires the database's ON DISCONNECT and
ON CONNECT triggers, so keep those cheap.

| Question | Answer |
|---|---|
| Cost | One round trip per release (`op_exec_immediate`, no transaction), run in the background: the borrower who released does not wait for it. The next borrower waits only if it asks for that same connection before the reset is done. |
| Statement cache | Survives. Prepared statements stay valid and warm queries stay one round trip (verified on FB4/5/6). With `statementCache: 'clear-on-release'` the cache frees ride the reset's packet: still one round trip. |
| Borrow ping | The reset proves the connection alive, so the next borrow inside `validateAfterIdleMs` skips the ping. |
| Transaction left open | The server refuses the reset ("Cannot reset user session / There are open transactions"). The pool then **discards** the connection instead of reusing it, and the server rolls the transaction back when it disconnects. |
| Reset fails mid-way | The server shuts the attachment down (SQLSTATE `08003`) and the pool discards it. |
| Firebird 3 | There is no `ALTER SESSION RESET`, so the pool refuses to open connections: the first acquire rejects with "resetOnRelease needs Firebird 4 or later". Skipping the reset silently would leak exactly the state the option promises to clear. Drop the option for Firebird 3 servers. |

`Attachment.resetSession()` runs the same reset by hand on any connection
(`supportsSessionReset` tells whether the server has it).

## Statement cache vs. DDL: `statementCache: 'clear-on-release'`

A live prepared statement — cached or pinned — makes its attachment **refuse
to yield** the relation locks of the tables it references, so DDL from any
other connection blocks for its whole lock wait and fails with
`object … is in use`. For pools that must coexist with schema changes (apps
that run their own migrations, admin tools), opt into:

```ts
const pool = await createPool({ …, statementCache: 'clear-on-release' });
```

Every release then frees the connection's cached statement handles, which
flips the attachment to **yield on demand**: a *waiting* DDL (any `wait`,
including the driver's 10 s default) proceeds in milliseconds. Two honest
caveats: a `wait: false` DDL never asks the holder to yield and may still see
`object … is in use` (only disconnection releases locks unconditionally), and
every statement re-prepares on its next checkout — keep the default `'keep'`
for hot OLTP pools and use the explicit `pool.clearStatementCaches()` before
planned migrations instead.

DDL executed *through* the pool needs no ceremony: the driver clears a
connection's own cache automatically after any DDL statement it runs, and an
attachment's own statements never block its own DDL.

The pool also exposes [`executeBatch`](./batch) directly:

```ts
await pool.executeBatch('insert into t (a) values (?)', rows);
```

## Parallel work: `pool.map`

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
