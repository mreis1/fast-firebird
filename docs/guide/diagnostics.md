# Diagnostics & tracing

fast-firebird publishes what it does on
[`node:diagnostics_channel`](https://nodejs.org/api/diagnostics_channel.html).
APM agents and OpenTelemetry instrumentations can subscribe to these channels
and record spans for queries, connects, transactions and pool checkouts —
without the application changing a line of code. The driver itself has no
dependency on any tracing library.

When nobody subscribes, the cost is a few boolean checks per operation: no
payload object is built and nothing is published.

## Channels

| Name | Kind | Fires for |
|------|------|-----------|
| `fast-firebird:query` | TracingChannel | `query`, `queryOne`, `run`, `execute` (on a connection or a transaction), `queryStream`, `prepare`, prepared-statement runs, `executeBatch`, `executeScript` |
| `fast-firebird:connect` | TracingChannel | `connect`, `createDatabase`, `attachment.reconnect()` |
| `fast-firebird:transaction` | TracingChannel | transaction start, `commit`, `rollback`, `commitRetaining`, `rollbackRetaining`, `restart` |
| `fast-firebird:pool:acquire` | TracingChannel | `pool.acquire()`, including the wait for a free connection |
| `fast-firebird:pool:release` | plain channel | `pool.release()` |

The names are exported as `DIAGNOSTICS_CHANNELS`, and every payload has an
exported TypeScript type (`QueryTraceContext`, `ConnectTraceContext`,
`TransactionTraceContext`, `PoolAcquireTraceContext`, `PoolReleaseMessage`).
Names and fields are a public contract: fields may be added, never renamed or
removed.

A TracingChannel is five channels: `tracing:<name>:start`, `:end`,
`:asyncStart`, `:asyncEnd` and `:error`. The **same object** travels through
all five events of one operation, so a subscriber can keep its span on it.
For an operation that succeeds the order is `start → end → asyncStart →
asyncEnd`. For one that fails it is `start → end → error → asyncStart →
asyncEnd`. Results (`rowCount`, `roundTrips`, …) are filled in before
`asyncStart` (and before `error`).

`diagnostics_channel.tracingChannel` still carries "Stability: 1 —
Experimental" in the Node 22 docs. If a runtime does not have it, the driver
publishes the same five channel names as plain channels, with the same
payloads. A subscriber that subscribes **by name**
(`diagnostics_channel.subscribe('tracing:fast-firebird:query:start', fn)`)
works either way.

## Payloads

Every operation payload carries a `connection` object, built once per
connection:

```ts
interface DiagnosticsConnectionInfo {
  database: string;
  host: string;
  port: number;
  user: string;
  protocolVersion: number; // 13 = FB3 … 16/17 = FB4/5, 19 = FB5.0.2+, 20 = FB6
}
```

The password is never in any payload.

### `fast-firebird:query`

| Field | Set | Meaning |
|-------|-----|---------|
| `operation` | always | `'query' \| 'stream' \| 'prepare' \| 'prepared' \| 'batch' \| 'script'` |
| `sql` | always | SQL as the application passed it (with `@name` markers; the whole script for `script`) |
| `connection` | always | see above |
| `transactionId` | explicit transactions | handle of the caller's transaction; absent for one-shot calls such as `db.query` |
| `params` | opt-in | the parameters, only with `diagnostics: { includeParams: true }`; never for `batch` and `script` |
| `rowCount` | on completion | rows returned, or rows submitted for `batch` |
| `rowsAffected` | on completion | affected-record count, when the operation reports one |
| `roundTrips` | on completion and on error | packets the driver sent to the server for this operation: the number of network round trips |
| `closedEarly` | `stream` | `true` when the consumer stopped iterating before the last row |
| `result` / `error` | | the return value / the thrown error |

A one-shot call such as `db.query()` runs in its own transaction. Its query
span covers that transaction, so the `fast-firebird:transaction` start and
commit (or rollback) spans appear inside it. `executeScript` produces one
`script` span with one `query` span per statement inside it.

**Streams.** For `queryStream` the span starts on the first `next()` call,
when iteration begins. It ends when the stream finishes: after the last row,
when the consumer `break`s out (`closedEarly: true`), or after an error. The
stream's own cleanup, for example the commit of a one-shot `db.queryStream`,
runs before `asyncStart`/`asyncEnd`, so `roundTrips` includes it. Unlike
the promise-based operations, a stream is published event by event, not
through `tracePromise`: stores bound with `bindStore` do not follow the
stream's iteration.

**Round trips on a shared connection.** `roundTrips` is the difference of the
connection's packet counter between the start and the end of the span. When
one connection runs several operations at the same time (they wait in its
queue), the number includes packets of operations that ran in between. Pooled
and sequential use give exact numbers.

### `fast-firebird:connect`

`{ mode: 'attach' | 'create' | 'reconnect', database, host, port, user }`.
On success it also gets `connection` and `roundTrips` (handshake +
attach).

### `fast-firebird:transaction`

`{ action, connection, transactionId?, options?, roundTrips? }`. `action` is
`'start' | 'commit' | 'rollback' | 'commitRetaining' | 'rollbackRetaining' |
'restart'`. For `start` the `transactionId` is set once the server has
answered, and `options` holds the transaction options (merged over
`defaultTransaction`).

### `fast-firebird:pool:acquire` and `:release`

Acquire: `{ database, host, port, max, waitMs?, connection?, stats?, validateTimeouts? }`.
`waitMs` is the time from `acquire()` to a usable connection, or to the
failure. It includes waiting for a free slot, opening a new connection and
the liveness ping.
`stats` holds the pool counters right after the checkout.
`validateTimeouts` is set when this acquire dropped idle connections whose
ping did not answer within `validateTimeoutMs` (presumed half-open; see
[Pooling](./pooling#bounded-validation-validatetimeoutms)): their count.

Release (plain channel, one synchronous message):
`{ connection, heldMs?, stats }`. `heldMs` is set when the matching acquire
was observed by a subscriber too.

## Parameters are left out by default

Parameters often hold personal data, so they are not in the payloads unless
the connection asks for them:

```ts
const db = await connect({ ...options, diagnostics: { includeParams: true } });
```

The same option works on `createPool`.

## Example: an OpenTelemetry subscriber

The snippet below turns `fast-firebird:query` into OpenTelemetry client
spans. It is an example to adapt, not shipped code. The repository does not
depend on `@opentelemetry/api`.

```ts
import diagnostics_channel from 'node:diagnostics_channel';
import { trace, context, SpanKind, SpanStatusCode, type Span } from '@opentelemetry/api';
import type { QueryTraceContext } from '@fast-firebird/core';

const tracer = trace.getTracer('fast-firebird');
const spans = new WeakMap<QueryTraceContext, Span>();

diagnostics_channel.tracingChannel<unknown, QueryTraceContext>('fast-firebird:query').subscribe({
  start(ctx) {
    const span = tracer.startSpan(
      `${ctx.operation} ${ctx.connection.database}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'db.system.name': 'firebirdsql',
          'db.namespace': ctx.connection.database,
          'db.query.text': ctx.sql,
          'server.address': ctx.connection.host,
          'server.port': ctx.connection.port,
        },
      },
      context.active(),
    );
    spans.set(ctx, span);
  },
  error(ctx) {
    const span = spans.get(ctx);
    span?.recordException(ctx.error as Error);
    span?.setStatus({ code: SpanStatusCode.ERROR });
  },
  asyncEnd(ctx) {
    const span = spans.get(ctx);
    if (!span) return;
    if (ctx.rowCount !== undefined) span.setAttribute('db.response.returned_rows', ctx.rowCount);
    if (ctx.roundTrips !== undefined) span.setAttribute('firebird.round_trips', ctx.roundTrips);
    span.end();
    spans.delete(ctx);
  },
  end() {},
  asyncStart() {},
});
```

To make the driver's spans the parents of whatever the application does
inside them, bind your context store to the `start` channel
(`tracingChannel(...).start.bindStore(store, ctx => …)`). The promise-based
operations run inside `tracePromise`, which applies bound stores.
