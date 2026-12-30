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

The same `Pool` also pools connections opened by another backend:
`createPool` from `@fast-firebird/native` returns this pool over
`NativeAttachment`s (same options and methods; see [Native client
library](./native#connection-pool) for what differs). Any connection type with
the methods the pool uses (`PoolableConnection`) can be pooled with
`createPool(options, connect)`, and `acquire()` returns that type.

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
| `validateAfterIdleMs: 0` | ping on every borrow (before 0.3.0) |
| `validateOnAcquire: false` | never ping |

The trade-off: a connection that dies inside the window (for example killed
with `delete from mon$attachments`) is handed out, and its first query fails
with SQLSTATE `08003` "connection shutdown". The driver then marks it dead
(`isAlive` is `false`, also outside a pool), so the pool discards it at
release and the next borrow gets a fresh one. Any server error with SQLSTATE
class `08`, or "database shutdown", marks the connection dead the same way.

### Bounded validation: `validateTimeoutMs`

The ping on borrow (and the reset on release, see `resetOnRelease` below)
waits at most `validateTimeoutMs` (default `5000`). That matters for
**half-open** connections: the server went away, a firewall or NAT dropped
the idle TCP mapping, and no FIN or RST ever reached the client. Writing the
ping succeeds, the answer never comes, and without a bound `acquire()` would
wait as long as `socketTimeoutMs` (default: forever).

When the limit expires the pool:

1. treats the connection as dead and closes its socket at once (no detach
   round trip: it would queue behind the unanswered ping);
2. removes it from the pool, so it is never lent, not even if the ping
   answers later;
3. carries on with the next idle connection, or opens a new one if there is
   room under `max` (otherwise the acquire keeps waiting within
   `acquireTimeoutMs`).

| Option | Effect |
|---|---|
| `validateTimeoutMs: 5000` (default) | a borrow check unanswered for 5 s drops the connection |
| `validateTimeoutMs: 0` | no limit (the behaviour before this option existed) |

Each dead idle connection can cost up to `validateTimeoutMs` of borrow
latency, one after the other, so keep it well below `acquireTimeoutMs`. A
healthy ping costs nothing extra. With diagnostics on, the
`fast-firebird:pool:acquire` context reports `validateTimeouts`: how many
connections this acquire dropped this way (see [Diagnostics](./diagnostics)).
To detect half-open connections that are **borrowed** (mid-query), use
`socketTimeoutMs`, which bounds every read on the socket.

With `@fast-firebird/native` the bound holds for the pool, but the timed-out
connection can only be abandoned, not closed: see [Native client
library](./native#known-limitations).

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
| Reset never answers | Bounded by `validateTimeoutMs` (default 5 s, ON DISCONNECT / ON CONNECT triggers included): the connection is closed hard and its slot goes to the next borrower. Raise the limit if your triggers legitimately take longer. |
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

Each `pool.map` call runs in its own transaction, so partitions can see
different data if other connections commit meanwhile. For a consistent view,
use `pool.mapSnapshot`.

## Consistent parallel reads: `pool.snapshot`

On Firebird 4+, `pool.snapshot` opens ONE database snapshot and shares it
across pooled connections (`isc_tpb_at_snapshot_number`, see
[Transactions](./transactions#shared-snapshots-firebird-4)). Every
participant reads exactly the same committed data, so a report split over
four connections adds up as if it ran in one transaction:

```ts
// map over items, all reading the same snapshot:
const parts = await pool.mapSnapshot(idRanges, (tx, range) =>
  tx.query('select * from big where id between ? and ?', [range.lo, range.hi]),
  { concurrency: 4 },
);

// or compose freely:
const [orders, total] = await pool.snapshot(async (snap) => {
  console.log(snap.snapshotNumber);              // bigint
  return Promise.all([
    snap.use((tx) => tx.query('select * from orders')),
    snap.use((tx) => tx.queryOne('select sum(amount) as s from order_lines')),
  ]);
});
```

```
pool.snapshot(fn)
  leader conn ── start SNAPSHOT tx ── getSnapshotNumber() = N ──────────── commit
                         │
  snap.use / snap.map ── conn 2: start tx at N ── reads ── commit
                     ── conn 3: start tx at N ── reads ── commit
```

| API | What it does |
| --- | --- |
| `pool.snapshot(fn, { readOnly?, wait? })` | Borrows a leader connection, starts a SNAPSHOT transaction, reads its number, runs `fn(snap)`, then commits (rolls back on error) and releases. |
| `pool.mapSnapshot(items, fn, { concurrency?, readOnly?, wait? })` | `snapshot` + `snap.map`. |
| `snap.map(items, (tx, item, i) => …, { concurrency? })` | Worker 0 runs on the leader transaction; each other worker borrows ONE connection and starts ONE transaction for all its items, so `concurrency: n` costs n−1 extra transactions, not one per item. After the first failure no new items start; it waits for the running ones, then rejects with that error. |
| `snap.use((tx, conn) => …)` | One borrowed connection, one transaction at the snapshot, committed after `fn`. |
| `snap.begin(conn)` | Start a transaction at the snapshot on a connection you hold; you commit it. |
| `snap.transaction`, `snap.connection`, `snap.snapshotNumber` | The leader transaction, its connection, and the shared number. |

Notes:

- Read-only by default (`readOnly: false` to allow writes). The participants
  never auto-upgrade, because a restart would leave the snapshot.
- `snap` is valid only inside the callback; using it later throws.
- Each participant holds a pooled connection, and the leader holds one for
  the whole callback: do not call `snap.use` from inside a `snap.map`
  callback (a nested borrow can wait for the pool forever).
- Firebird 3: `pool.snapshot` / `pool.mapSnapshot` throw a clear "require
  Firebird 4+" error.
