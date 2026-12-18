# Drizzle ORM adapter

`@fast-firebird/drizzle` plugs the driver into
[Drizzle ORM](https://orm.drizzle.team):

::: code-group

```sh [pnpm]
pnpm add @fast-firebird/core @fast-firebird/drizzle drizzle-orm
```

```sh [npm]
npm install @fast-firebird/core @fast-firebird/drizzle drizzle-orm
```

:::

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
`tx.transaction()` works via savepoints. 119 integration tests against
FB 3/4/5/6.

## `WITH TIME ZONE` columns (FB4+)

Declare them with `withTimezone: true`, as in pg-core:

```ts
import { ZonedDate } from '@fast-firebird/core';

const events = firebirdTable('EVENTS', {
  id: integer('ID').primaryKey(),
  at: timestamp('AT', { withTimezone: true }),                     // Date
  local: timestamp('LOCAL_AT', { withTimezone: true, mode: 'zoned' }), // ZonedDate
  opens: time('OPENS', { withTimezone: true }),                    // Date
});
```

| Declaration | SQL type | JS type |
|---|---|---|
| `timestamp(n)` / `time(n)` | `timestamp` / `time` | `Date` (local wall-clock) |
| `timestamp(n, { withTimezone: true })` | `timestamp with time zone` | `Date`, the exact instant |
| `timestamp(n, { withTimezone: true, mode: 'zoned' })` | `timestamp with time zone` | `ZonedDate` (instant + stored zone) |
| `time(n, { withTimezone: true[, mode: 'zoned'] })` | `time with time zone` | same as `timestamp` |

- `mode: 'date'` (the default) always returns a `Date`, also on a connection
  opened with `timeZones: 'zoned'` (the column unwraps the `ZonedDate`).
  A `Date` you write keeps its instant and is stored with zone `+00:00`.
- `mode: 'zoned'` returns and accepts `ZonedDate`, so a named zone such as
  `Europe/Lisbon` survives the round trip. It needs the connection option
  `timeZones: 'zoned'`: through a connection that decodes zoned values as
  `Date`, the stored zone is not on the wire and reading the column throws.
- The SQL type matters beyond DDL: multi-row inserts cast every parameter to
  the column's type. A plain `timestamp()` mapped onto a `WITH TIME ZONE`
  column casts to naive `timestamp`, and the server then converts in the
  session time zone, shifting the instant when the app and session zones
  differ. Declare such columns with `withTimezone: true` (introspection now
  does).

`mode: 'zoned'` without `withTimezone: true` is a type error (and throws).

## NUMERIC and DECIMAL

`numeric()` and `decimal()` return the **exact decimal string**, every scale
digit kept (`'1234.50'`, `'-12345678901234567.89'`), as they do over
node-postgres. Their `mode: 'number'` and `mode: 'bigint'` convert from that
string. `sum()`/`avg()` over a NUMERIC column come back exact too. The adapter
runs its column-mapped queries with the core option
[`numerics: 'string'`](./types#numeric-decimal-exact-strings-on-request);
`db.execute(sql…)` returns raw rows and keeps the connection's own setting.

::: warning Changed behavior
Before this option, `numeric()` returned `String()` of the core driver's lossy
`number`: `'1234.5'` instead of `'1234.50'`, and a rounded value beyond 2^53.
To keep the old values, pass `drizzle(client, { numerics: 'number' })`.
:::

`timestamp()`, `date()` and `time()` are typed `Date`, so the adapter reads
them as `Date` even when the connection uses
[`dates: 'string'` or `'temporal'`](./types#dates-as-exact-strings-or-temporal-values).

## Relational queries

Flat `db.query.users.findMany()`/`findFirst()`
(columns/where/orderBy/limit/offset) work — they compile to plain selects.
Nested `with:` is rejected with guidance: it requires JSON aggregation
functions Firebird doesn't have; use explicit joins instead.

## Migrations

drizzle-kit can't generate for Firebird, so the package ships a plain-SQL
migrator — `.sql` files applied in name order, recorded in a tracking table,
full isql syntax per file (incl. `SET TERM`/PSQL). Statements commit
individually (isql AUTODDL-style — Firebird DML can't see a table created in
the same uncommitted transaction), so keep migrations small and idempotent:

```ts
import { migrate } from '@fast-firebird/drizzle';
await migrate(orm, { migrationsFolder: './migrations' }); // 0001_init.sql, 0002_…
```

## Introspection → schema codegen

Generate a Drizzle schema from an existing database's RDB$ metadata (tables,
column types incl. NUMERIC precision/scale and blob subtypes, nullability,
single & composite primary keys; `WITH TIME ZONE` columns are emitted as
`timestamp(…, { withTimezone: true })` / `time(…, { withTimezone: true })`):

```ts
import { introspectDatabase, generateDrizzleSchema } from '@fast-firebird/drizzle';
const tables = await introspectDatabase(att);
await fs.writeFile('schema.ts', generateDrizzleSchema(tables));
```
