# Data types

Every Firebird scalar type is supported in both directions — including the
Firebird 4 additions that trip up older drivers.

| Firebird type | JS read value | JS parameter values |
|---|---|---|
| `SMALLINT`, `INTEGER` | `number` | `number`, `bigint`, `string` |
| `BIGINT` | `number` when within `±2^53`, else `bigint` (`int64As: 'auto'`, configurable) | `number`, `bigint`, `string` |
| `INT128` | `bigint` | `bigint`, `number`, `string` |
| `NUMERIC`/`DECIMAL(p,s)` | `number` (lossy beyond 2^53), or the exact `string` with `numerics: 'string'` / `'safe'` — see below | `string` (exact), `number`, `bigint` |
| `FLOAT`, `DOUBLE PRECISION` | `number` | `number` |
| `DECFLOAT(16/34)` | `string` (exact, incl. `'Infinity'`/`'NaN'`) | `string`, `number` |
| `CHAR`, `VARCHAR` | `string` | `string` |
| `DATE`, `TIME`, `TIMESTAMP` | `Date`, or exact `string` / `Temporal.Plain*` with `dates` (see below) | `Date`, `string`, `Temporal.Plain*` |
| `TIME/TIMESTAMP WITH TIME ZONE` (FB4+) | `Date` (or `ZonedDate`, `string`, `Temporal.ZonedDateTime`, see below) | `Date` (exact instant, zone `+00:00`), `ZonedDate`, `string`, `Temporal.ZonedDateTime`/`Instant` |
| `BOOLEAN` | `boolean` | `boolean` |
| `BLOB` | `Buffer`/`string` (eager) or `Blob` handle | `Buffer`, `string`, `Readable`/`AsyncIterable` |

`int64As` (connection option) controls scale-0 `BIGINT` decoding: `'auto'`
(default — `number` when the value fits safely, `bigint` otherwise),
`'bigint'`, or `'number'` (lossy beyond 2^53). `SMALLINT`/`INTEGER` always
decode to `number` and `INT128` always to `bigint`. Scaled `NUMERIC`/`DECIMAL`
columns are not integers and follow `numerics` instead (next to last section).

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

::: warning Changed in 0.3.0
Before 0.3.0, `query`/`execute` sent the `Date` without a zone, as local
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

## Dates as exact strings or Temporal values

A JS `Date` keeps milliseconds (Firebird keeps 1/10000 s) and is an instant,
so a naive `TIMESTAMP` becomes local wall-clock time in the process zone. On
a daylight-saving day that cannot be exact: `2026-03-29 01:30` does not exist
in `Europe/Lisbon` (JS moves it to `02:30`) and `2026-10-25 01:30` happens
twice. The `dates` option returns the stored fields instead:

```ts
const db = await connect({ …, dates: 'string' });   // 'date' (default) | 'string' | 'temporal'
await db.query('select d, t, ts from log');
// [{ D: '2026-03-29', T: '01:30:00.1234', TS: '2026-03-29 01:30:00.1234' }]
await db.query('select ts from log', [], { dates: 'date' });  // per-query override
```

| Column type | `dates: 'string'` | `dates: 'temporal'` |
|---|---|---|
| `DATE` | `'2026-12-18'` | `Temporal.PlainDate` |
| `TIME` | `'10:00:00.1234'` | `Temporal.PlainTime` |
| `TIMESTAMP` | `'2026-12-18 10:00:00.1234'` | `Temporal.PlainDateTime` |
| `TIMESTAMP WITH TIME ZONE` | `'2026-12-18 10:00:00.1234 Europe/Lisbon'` | `Temporal.ZonedDateTime` |
| `TIME WITH TIME ZONE` | `'10:00:00.1234 -03:00'` | `Temporal.ZonedDateTime` on 2020-01-01 (UTC) |

- **Strings** are the server's own `cast(… as varchar)` text, checked against
  Firebird 3, 4, 5 and 6: four fraction digits, years zero-padded
  (`'0001-01-02'`), and for zoned types the wall-clock time **in the stored
  zone** followed by the zone name or offset.
- **Temporal** values carry the same fields to the nanosecond field (Firebird
  fills down to 100 µs). Zoned columns become a `ZonedDateTime` in the stored
  zone, so both the instant and the zone survive (an `Instant` would drop the
  zone). Temporal has no zoned time-of-day type: `TIME WITH TIME ZONE` comes
  back as a `ZonedDateTime` anchored on 2020-01-01 UTC, the date Firebird
  itself uses to resolve region zones for that type; its time of day and zone
  are what matter, and it binds back unchanged.
- `'temporal'` needs `globalThis.Temporal`. The driver ships no polyfill:
  use a runtime that has Temporal, or assign a polyfill (for example
  `temporal-polyfill`) to `globalThis.Temporal` before connecting. Node 22
  and 24 have it only behind `--harmony-temporal`. Without it, `connect`
  (or a query asking for `dates: 'temporal'`) throws a clear error.
- `timeZones` applies to `'date'` mode only: strings and Temporal values
  always keep the zone.

**Binding back** is exact in every mode:

| You bind | Sent as |
|---|---|
| a date/time `string` | text; the server parses it (it accepts these formats, and its own: `'today'`, `'18.12.2026'`, …) |
| `Temporal.PlainDate` / `PlainTime` / `PlainDateTime` | the exact fields, as a date / time / timestamp |
| `Temporal.ZonedDateTime` → zoned column | the exact instant with its own zone |
| `Temporal.ZonedDateTime` → naive column | its wall-clock date and time |
| `Temporal.Instant` → zoned column | the exact instant, zone `+00:00` (like a `Date`) |
| `Temporal.Instant` → naive column | rejected: an instant has no wall clock; convert it first |

[`executeBatch`](./batch) sends typed messages, so the server does not parse
there: the driver reads the formats above (`'YYYY-MM-DD'`,
`'HH:MM:SS[.ffff]'`, `'YYYY-MM-DD HH:MM:SS[.ffff]'`, ISO `T`/`Z` accepted).
For a zoned column a batch string needs a fixed offset (`'… +02:00'` or `Z`);
a region zone name needs the server's daylight-saving rules, so bind a
`ZonedDate` or Temporal value, or use `execute`. Temporal values work in
batches as everywhere else.

::: tip Repeated wall times
In string form a zoned value inside a daylight-saving fold
(`2026-10-25 01:30 Europe/Lisbon` happens twice) is ambiguous, exactly as the
server's own text is. `'temporal'` (the `ZonedDateTime` keeps its offset) and
`timeZones: 'zoned'` keep the exact instant.
:::

## DECFLOAT and INT128

DECFLOAT and INT128 are fully supported in both directions (strings/bigints
bind losslessly), including the DECFLOAT specials — `'Infinity'`,
`'-Infinity'` and `'NaN'` decode as those strings and bind back as parameters
(JS `Infinity`/`NaN` numbers work too).

## NUMERIC/DECIMAL: exact strings on request

Scaled `NUMERIC`/`DECIMAL` columns (stored as SMALLINT, INTEGER, BIGINT or,
on FB4+, INT128 with a scale) decode to JS `number` by default: convenient,
but a `number` holds about 15–17 significant digits and no exact decimal
fractions, so `NUMERIC(18,2)` `12345678901234567.89` reads as
`12345678901234568`. The `numerics` connection option picks another
representation:

| `numerics` | `NUMERIC(18,2)` `12345678901234567.89` | `NUMERIC(18,4)` `123.45` | `NUMERIC(4,2)` `-0.05` |
|---|---|---|---|
| `'number'` (default) | `12345678901234568` | `123.45` | `-0.05` |
| `'string'` | `'12345678901234567.89'` | `'123.4500'` | `'-0.05'` |
| `'safe'` | `'12345678901234567.89'` | `123.45` | `-0.05` |

- `'string'` is the exact decimal with every scale digit, the same text the
  server prints for `cast(x as varchar(…))`. It binds back exactly (see below).
- `'safe'` returns a `number` when that number prints back as exactly the
  stored decimal (always true up to 15 significant digits), and the exact
  string otherwise. Check `typeof` before doing arithmetic.

::: warning `'safe'` numbers print exactly, but they are still doubles
"Prints back" means JavaScript's shortest text for the number (`String(n)`,
`JSON.stringify`) equals the stored decimal. The double behind it is the
closest binary value, not the decimal itself: `NUMERIC(16,1)`
`999999999999999.2` comes back as the number `999999999999999.2`, but
`toFixed(1)` gives `'999999999999999.3'`, and arithmetic accumulates binary
error (`0.1 + 0.2 !== 0.3`). For money, totals and anything you compute on, use
`'string'` and do the arithmetic on integers (`bigint` in the smallest unit) or
with a decimal library.
:::

```ts
const db = await connect({ …, numerics: 'string' });
await db.query('select price from items');                         // [{ PRICE: '1234.50' }]
await db.query('select price from items', [], { numerics: 'number' }); // per-query override
```

The option is per connection and can be overridden per query
(`QueryOptions.numerics`; prepared statements and streams accept it too).
Scale-0 integers are not affected: `BIGINT` follows `int64As`, `INT128` is
always a `bigint`. For arbitrary-precision arithmetic, hand the strings to a
decimal library. node-postgres returns `NUMERIC` as a string by default.

The [Drizzle adapter](./drizzle#numeric-and-decimal) asks for exact strings
on its column-mapped queries, so Drizzle's `numeric()` is exact.

**Binding** is exact from strings: `'0.1'` is scaled by string arithmetic,
never via `parseFloat`. This matters doubly in [`executeBatch`](./batch),
where out-of-range and precision-overflow values are rejected client-side with
the offending row's index. `DECFLOAT` columns always decode to exact strings.

## Character sets

The charset layer is resolved at prepare time (zero per-cell branching): UTF8
and latin1 use native Buffer fast paths, everything else goes through
iconv-lite. Legacy `CHARSET NONE` databases get a dedicated
[transcoding toolkit](./charset-none).
