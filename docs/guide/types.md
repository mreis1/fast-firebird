# Data types

Every Firebird scalar type is supported in both directions — including the
Firebird 4 additions that trip up older drivers.

| Firebird type | JS read value | JS parameter values |
|---|---|---|
| `SMALLINT`, `INTEGER` | `number` | `number`, `bigint`, `string` |
| `BIGINT` | `number` when within `±2^53`, else `bigint` (`int64As: 'auto'`, configurable) | `number`, `bigint`, `string` |
| `INT128` | `bigint` | `bigint`, `number`, `string` |
| `NUMERIC`/`DECIMAL(p,s)` | `number` (lossy beyond 2^53 — see note) | `string` (exact), `number`, `bigint` |
| `FLOAT`, `DOUBLE PRECISION` | `number` | `number` |
| `DECFLOAT(16/34)` | `string` (exact, incl. `'Infinity'`/`'NaN'`) | `string`, `number` |
| `CHAR`, `VARCHAR` | `string` | `string` |
| `DATE`, `TIME`, `TIMESTAMP` | `Date` | `Date` |
| `TIME/TIMESTAMP WITH TIME ZONE` (FB4+) | `Date` (or `ZonedDate`, see below) | `Date` (exact instant, zone `+00:00`), `ZonedDate` |
| `BOOLEAN` | `boolean` | `boolean` |
| `BLOB` | `Buffer`/`string` (eager) or `Blob` handle | `Buffer`, `string`, `Readable`/`AsyncIterable` |

`int64As` (connection option) controls scale-0 `BIGINT` decoding: `'auto'`
(default — `number` when the value fits safely, `bigint` otherwise),
`'bigint'`, or `'number'`.

::: warning Naive TIMESTAMP ⇄ `Date` uses local wall-clock
A JS `Date` binds to a timezone-naive `TIMESTAMP`/`DATE`/`TIME` by its **local
wall-clock components** (`getFullYear()`, `getHours()`, …) — the right
semantics for a column that has no zone, but *not* the UTC instant that
`date.toISOString()` prints. If your process runs at UTC+2, binding
`new Date('2026-08-19T10:00:00Z')` stores `12:00`, and printing the parameter
with `toISOString()` will look two hours off from what lands in the column.
Decoding is symmetric (naive values come back as local-wall-clock `Date`s), so
round-trips are lossless. For instant semantics use `TIMESTAMP WITH TIME ZONE`
(next section).
:::

## Binding a `Date` to `WITH TIME ZONE` (FB4+)

A `Date` is an instant. Bound to a `TIMESTAMP WITH TIME ZONE` parameter it is
stored as **that exact instant, with zone `+00:00`**, whatever the process time
zone (`TZ`) and the session time zone (`SET TIME ZONE`) are. Every path does the
same: `query`, `execute`, prepared statements, streams, transactions,
`executeBatch` and Drizzle. node-postgres, Jaybird and node-firebird bind an
instant the same way.

```ts
// App in Europe/Paris, session time zone UTC.
const at = new Date('2026-12-18T10:00:00Z');
await db.execute('insert into events (id, ts) values (?, ?)', [1, at]);
await db.query("select cast(ts at time zone 'UTC' as varchar(40)) as s from events");
// [{ S: '2026-12-18 10:00:00.0000 UTC' }]
```

::: warning Changed in 0.2.1
Before 0.2.1, `query`/`execute` sent the `Date` without a zone, as local
wall-clock time, and the server read it in the **session** time zone. In the
example above that stored `11:00 UTC`, one hour off, while `executeBatch`
stored `10:00`. Rows written by those versions are off by
(session offset − app offset) whenever the two zones differed. When they were
equal, the instant was right but the stored zone was the session's; it is now
`+00:00`, which shows in `EXTRACT(HOUR …)`, in `cast(… as varchar)` and in
`timeZones: 'zoned'` reads.
:::

| You bind | Stored |
|---|---|
| `Date` → `TIMESTAMP WITH TIME ZONE` | the instant, zone `+00:00` |
| `Date` → `TIME WITH TIME ZONE` | the UTC time of day, zone `+00:00` |
| `ZonedDate` → either | the instant, in its own zone (use it to keep a named zone) |
| `Date` → `TIMESTAMP`/`DATE`/`TIME` | local wall-clock (unchanged, see the warning above) |

The driver picks the encoding from the type the server describes for each
parameter. Where the server describes a zoned value **without** a zone, the
`Date` goes as local wall-clock and the server applies the session time zone:

- `SET BIND OF TIME ZONE TO LEGACY`, a `set_bind` DPB entry, or
  `DataTypeCompatibility = 2.5 / 3.0` in the server config;
- a parameter inside an expression, such as `ts > dateadd(1 day to ?)`.

There, bind a `ZonedDate`, write `cast(? as timestamp with time zone)`, or set
[`sessionTimeZone: 'auto'`](#session-time-zone) so the session zone is the
app's zone and the wall-clock value means the same instant on both sides.
`TIME WITH TIME ZONE` with a named zone depends on the date the server assumes
for daylight saving: prefer `TIMESTAMP WITH TIME ZONE` (Jaybird gives the same
advice).

## Session time zone (FB4+) {#session-time-zone}

The server converts between naive and zoned values in the **session** time
zone: `cast(ts_tz as timestamp)`, comparing a `TIMESTAMP` with a
`TIMESTAMP WITH TIME ZONE`, zoneless parameters (the cases above), and
`LOCALTIMESTAMP` / `LOCALTIME` / `CURRENT_DATE`. Unless told otherwise the
session runs in the **server's OS zone**. The `sessionTimeZone` connection
option sets it at attach (`isc_dpb_session_time_zone`):

```ts
connect({ …, sessionTimeZone: 'auto' });            // this process's zone (Intl), like Jaybird's default
connect({ …, sessionTimeZone: 'Europe/Lisbon' });   // a region name
connect({ …, sessionTimeZone: '+02:00' });          // a fixed offset
```

| Value | Session zone |
|---|---|
| unset (default) | the server's OS zone (unchanged) |
| `'auto'` | `Intl.DateTimeFormat().resolvedOptions().timeZone`, read once per `connect()` |
| region name | checked client-side against Firebird's zone table (case-insensitive), sent in canonical spelling; unknown names throw before connecting |
| `±HH:MM` | normalized to `±HH:MM`, range −14:00 … +14:00 |

It is part of the connection options, so `reconnect()` and every pooled
connection start in the same zone. A later `SET TIME ZONE` changes only the
current session, until the next `reconnect()`. Firebird 3 has no time zone
types and ignores the setting (verified: the attach succeeds, nothing changes).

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

Named zones come from a table generated from the Firebird source (637 zones,
tzdata 2026b); offsets decode as `±HH:MM`. Connection-level option (column
readers are cached per statement). A plain `Date` parameter reads back with zone
`+00:00`; node-firebird writes the named zone `UTC` instead, so rows written by
the two drivers show different zone names for the same instant.

## DECFLOAT and INT128

DECFLOAT and INT128 are fully supported in both directions (strings/bigints
bind losslessly), including the DECFLOAT specials — `'Infinity'`,
`'-Infinity'` and `'NaN'` decode as those strings and bind back as parameters
(JS `Infinity`/`NaN` numbers work too).

## NUMERIC/DECIMAL: numbers out, exact strings in

Scaled `NUMERIC`/`DECIMAL` columns decode to JS `number` — convenient for the
common case, and documented as lossy beyond 2^53 total digits of scaled value.
When you need exactness, keep the money in `DECFLOAT` (decodes to exact
strings) or select `cast(col as varchar(…))`.

**Binding** is exact from strings: `'0.1'` is scaled by string arithmetic,
never via `parseFloat`. This matters doubly in [`executeBatch`](./batch),
where out-of-range and precision-overflow values are rejected client-side with
the offending row's index.

## Character sets

The charset layer is resolved at prepare time (zero per-cell branching): UTF8
and latin1 use native Buffer fast paths, everything else goes through
iconv-lite. Legacy `CHARSET NONE` databases get a dedicated
[transcoding toolkit](./charset-none).
