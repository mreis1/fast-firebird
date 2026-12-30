# Getting started

## Requirements

- **Node.js ≥ 22**
- A **Firebird 3, 4, 5, or 6** server. No client library is needed — the
  driver speaks the wire protocol directly, so there's nothing native to
  install.

## Install

::: code-group

```sh [pnpm]
pnpm add @fast-firebird/core
```

```sh [npm]
npm install @fast-firebird/core
```

```sh [yarn]
yarn add @fast-firebird/core
```

:::

The package ships ESM and CJS builds with full TypeScript declarations.

## Connect and query

```ts
import { connect } from '@fast-firebird/core';

const db = await connect({
  host: 'localhost',
  port: 3050,                  // default
  database: '/data/app.fdb',   // server-side path or alias
  user: 'SYSDBA',
  password: 'masterkey',
});

const rows = await db.query('select id, name from users where id = ?', [1]);
const one  = await db.queryOne<{ ID: number; NAME: string }>(
  'select id, name from users where id = ?', [1],
);

await db.transaction(async (tx) => {
  await tx.execute('insert into users (id, name) values (?, ?)', [2, 'Alice']);
});

await db.disconnect();          // or: await using db = await connect({ … })
```

A few things worth knowing on day one:

- `query`/`queryOne`/`execute` are shortcuts over one primitive, `run()` —
  see [Queries & parameters](./queries).
- Column keys arrive as Firebird reports them — uppercase unless you quoted
  the identifier at DDL time (`row.NAME`, not `row.name`).
- Without an explicit transaction, each call runs in its own auto-committed
  transaction. Use `db.transaction(fn)` (or `startTransaction`) to group work —
  see [Transactions](./transactions).
- Wire encryption (Arc4) is **on by default**; see
  [Auth, encryption & compression](./security).

## Connecting to different setups

```ts
// Embedded-style alias defined in databases.conf:
const db = await connect({ host: 'db.example.com', database: 'myapp', user, password });

// Old server with Legacy_Auth only:
const legacy = await connect({
  host, database, user, password,
  authPlugin: 'Legacy_Auth',
  wireCrypt: 'disabled',
});

// Legacy CHARSET NONE database written as Windows-1252 (Delphi era):
const delphi = await connect({
  host, database, user, password,
  charset: 'NONE',
  charsetNoneEncoding: 'win1252',
});
```

See [Legacy CHARSET NONE](./charset-none) for the full transcoding toolkit.

## Attaching without database triggers (`noDBTriggers`)

`noDBTriggers: true` attaches without running the database's **database-level
triggers**. It sends `isc_dpb_no_db_triggers`, the same item as
`isql -nodbtriggers` and `gbak -nodbtriggers`. Use it to:

- read a database copy exactly as it is (comparison or audit tools), without
  ON CONNECT logic writing rows or changing context variables;
- get back into a database whose ON CONNECT trigger is broken and refuses
  every connection.

```ts
const db = await connect({ host, database, user: 'SYSDBA', password, noDBTriggers: true });
```

| Trigger kind | With `noDBTriggers: true` |
| --- | --- |
| `ON CONNECT` / `ON DISCONNECT` | skipped |
| `ON TRANSACTION START` / `COMMIT` / `ROLLBACK` | skipped |
| DDL triggers (`BEFORE` / `AFTER ANY DDL STATEMENT`, FB3+) | skipped |
| Table triggers (`BEFORE INSERT` on a table, …) | **still fire** |

It applies to every connection a pool opens and survives `reconnect()`.
Default `false`: without it the attach packet is exactly as before.

::: warning Permission required
Not every user may skip database triggers. A user without the right is
**rejected** at connect time: the server never silently attaches with the
triggers on. The error is a `FirebirdError` with `gdsCode` 335544788
(`isc_adm_task_denied`) and SQLSTATE `28000`: "Unable to perform operation",
plus "System privilege IGNORE_DB_TRIGGERS is missing" on Firebird 4+.

- **Firebird 3**: SYSDBA, the database owner, or a user connected with the
  `RDB$ADMIN` role (`role: 'RDB$ADMIN'`; having it granted is not enough, the
  connection must use it).
- **Firebird 4+**: the `IGNORE_DB_TRIGGERS` system privilege. SYSDBA, the owner
  and `RDB$ADMIN` have it; a custom role can be given it:

  ```sql
  create role trigger_free set system privileges to IGNORE_DB_TRIGGERS;
  grant trigger_free to auditor;
  ```

  then connect with `user: 'AUDITOR', role: 'TRIGGER_FREE'`.
:::

## Creating a database

```ts
import { createDatabase } from '@fast-firebird/core';

const db = await createDatabase({
  host: 'localhost',
  database: '/data/new.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
  pageSize: 8192,          // optional
});
await db.disconnect();
```

## A production shape

Most applications want the [connection pool](./pooling) plus the
[statement cache](./prepared-statements) (on by default):

```ts
import { createPool } from '@fast-firebird/core';

const pool = await createPool({ host, database, user, password, min: 2, max: 10 });

const users = await pool.query('select * from users where dept = ?', [10]);
await pool.transaction(async (tx) => { /* … */ });

await pool.close();
```

## Where to next

- [Queries & parameters](./queries) — the execution API, named parameters, result shaping
- [Bulk writes](./batch) — thousands of rows per round trip on FB4+
- [Blobs](./blobs) — eager/lazy strategies, streaming, performance
- [Drizzle ORM](./drizzle) — the `@fast-firebird/drizzle` adapter
- [Migrating from node-firebird](./migrate-from-node-firebird) — side-by-side equivalents
