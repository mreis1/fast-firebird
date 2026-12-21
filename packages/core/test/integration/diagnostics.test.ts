import * as dc from 'node:diagnostics_channel';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  DIAGNOSTICS_CHANNELS,
  FirebirdError,
  connect,
  createPool,
  type Attachment,
  type ConnectTraceContext,
  type PoolAcquireTraceContext,
  type PoolReleaseMessage,
  type QueryTraceContext,
  type TransactionTraceContext,
} from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, freshDb } from './env.js';

const EVENTS = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'] as const;
type Ev = (typeof EVENTS)[number];
interface Entry<C> {
  channel: string;
  ev: Ev;
  ctx: C;
}

/** Records every event of the given TracingChannels, in publish order. */
class Recorder {
  readonly log: Entry<any>[] = [];
  private readonly offs: Array<() => void> = [];

  constructor(names: string[]) {
    for (const name of names) {
      for (const ev of EVENTS) {
        const fn = (ctx: unknown) => this.log.push({ channel: name, ev, ctx });
        dc.subscribe(`tracing:${name}:${ev}`, fn);
        this.offs.push(() => dc.unsubscribe(`tracing:${name}:${ev}`, fn));
      }
    }
  }

  /** Events of one channel whose payload belongs to `db` (connection identity). */
  of<C>(channel: string, db?: Attachment): Entry<C>[] {
    return this.log.filter(
      (e) => e.channel === channel && (!db || (e.ctx as { connection?: unknown }).connection === db.diagnosticsInfo),
    );
  }

  done<C>(channel: string, db?: Attachment): C[] {
    return this.of<C>(channel, db)
      .filter((e) => e.ev === 'asyncEnd')
      .map((e) => e.ctx);
  }

  off(): void {
    for (const o of this.offs.splice(0)) o();
  }
}

const Q = DIAGNOSTICS_CHANNELS.query;
const T = DIAGNOSTICS_CHANNELS.transaction;
const C = DIAGNOSTICS_CHANNELS.connect;
const ALL = [Q, T, C, DIAGNOSTICS_CHANNELS.poolAcquire];

describe.each(FB_SERVERS)('diagnostics_channel on Firebird $version', ({ port, version }) => {
  let db: Attachment;
  let database: string;
  let rec: Recorder | null = null;

  beforeAll(async () => {
    db = await freshDb(port);
    database = db.options.database;
    await ddl(db, 'recreate table t_diag (id integer not null primary key, name varchar(20))');
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await db?.dropDatabase();
  });

  afterEach(() => {
    rec?.off();
    rec = null;
  });

  const listen = () => (rec = new Recorder(ALL));

  it('works with nobody subscribed', async () => {
    expect(dc.channel(`tracing:${Q}:start`).hasSubscribers).toBe(false);
    const rows = await db.query<{ X: number }>('select 1 as x from rdb$database');
    expect(rows).toEqual([{ X: 1 }]);
  });

  it('connect: payload without password, protocol and round trips on success', async () => {
    const r = listen();
    const other = await connect({ ...FB_BASE, port, database });
    try {
      const events = r.of<ConnectTraceContext>(C);
      expect(events.map((e) => e.ev)).toEqual(['start', 'end', 'asyncStart', 'asyncEnd']);
      const ctx = events[3]!.ctx;
      expect(ctx).toMatchObject({ mode: 'attach', database, host: FB_BASE.host, port, user: FB_BASE.user });
      expect(ctx.connection).toBe(other.diagnosticsInfo);
      expect(ctx.connection!.protocolVersion).toBe(other.protocolVersion);
      expect(ctx.roundTrips).toBeGreaterThanOrEqual(2);
      const { result: _att, ...plain } = ctx;
      expect(JSON.stringify(plain)).not.toContain(FB_BASE.password);
    } finally {
      await other.disconnect();
    }
  });

  it('connect failure publishes error', async () => {
    const r = listen();
    await expect(connect({ ...FB_BASE, port, database, password: 'wrong-password' })).rejects.toThrow();
    const events = r.of<ConnectTraceContext>(C);
    expect(events.map((e) => e.ev)).toEqual(['start', 'end', 'error', 'asyncStart', 'asyncEnd']);
    expect(JSON.stringify({ ...events[2]!.ctx, error: undefined })).not.toContain('wrong-password');
  });

  it('db.query: one query span wrapping its one-shot transaction, params excluded', async () => {
    const r = listen();
    const before = db.roundTrips;
    await db.query('select cast(? as integer) as x from rdb$database', [42]);
    const spent = db.roundTrips - before;

    const mine = r.log.filter((e) => (e.ctx as { connection?: unknown }).connection === db.diagnosticsInfo);
    const order = mine.map((e) => `${e.channel === Q ? 'q' : (e.ctx as TransactionTraceContext).action}:${e.ev}`);
    expect(order[0]).toBe('q:start');
    expect(order.at(-1)).toBe('q:asyncEnd');
    expect(order).toContain('start:asyncEnd');
    expect(order).toContain('commit:asyncEnd');

    const [q] = r.done<QueryTraceContext>(Q, db);
    expect(q).toMatchObject({ operation: 'query', sql: 'select cast(? as integer) as x from rdb$database', rowCount: 1, rowsAffected: 0 });
    expect(q!.roundTrips).toBe(spent);
    expect(q!.roundTrips).toBeGreaterThanOrEqual(1);
    expect('params' in q!).toBe(false);
    expect(q!.transactionId).toBeUndefined();

    const [start] = r.done<TransactionTraceContext>(T, db).filter((t) => t.action === 'start');
    expect(typeof start!.transactionId).toBe('number');
  });

  it('params are included when the connection opts in', async () => {
    const withParams = await connect({ ...FB_BASE, port, database, diagnostics: { includeParams: true } });
    try {
      const r = listen();
      await withParams.query('select cast(@v as integer) as x from rdb$database', { v: 7 });
      const [q] = r.done<QueryTraceContext>(Q, withParams);
      expect(q!.params).toEqual({ v: 7 });
    } finally {
      await withParams.disconnect();
    }
  });

  it('error path: error event carries the FirebirdError and round trips', async () => {
    const r = listen();
    await expect(db.query('select nope from rdb$database')).rejects.toThrow(FirebirdError);
    const events = r.of<QueryTraceContext>(Q, db);
    expect(events.map((e) => e.ev)).toEqual(['start', 'end', 'error', 'asyncStart', 'asyncEnd']);
    expect(events[2]!.ctx.error).toBeInstanceOf(FirebirdError);
    expect(events[2]!.ctx.roundTrips).toBeGreaterThanOrEqual(1);
    // the one-shot transaction was rolled back inside the span
    expect(r.done<TransactionTraceContext>(T, db).map((t) => t.action)).toEqual(['start', 'rollback']);
  });

  it('explicit transaction: transactionId on statements, lifecycle actions', async () => {
    const r = listen();
    const tx = await db.startTransaction();
    const id = tx.handle;
    await tx.execute('insert into t_diag (id, name) values (?, ?)', [1, 'a']);
    await tx.commitRetaining();
    await tx.execute('update t_diag set name = ? where id = ?', ['b', 1]);
    await tx.rollback();
    const qs = r.done<QueryTraceContext>(Q, db);
    expect(qs.map((q) => [q.transactionId, q.rowsAffected])).toEqual([
      [id, 1],
      [id, 1],
    ]);
    expect(r.done<TransactionTraceContext>(T, db).map((t) => [t.action, t.transactionId])).toEqual([
      ['start', id],
      ['commitRetaining', id],
      ['rollback', id],
    ]);
  });

  it('stream: end fires when iteration completes, closedEarly on break', async () => {
    const r = listen();
    const sql = 'select r.rdb$relation_id from rdb$relations r';
    let n = 0;
    for await (const _ of db.queryStream(sql)) n++;
    for await (const _ of db.queryStream(sql)) break;
    const [full, early] = r.done<QueryTraceContext>(Q, db);
    expect(full).toMatchObject({ operation: 'stream', sql, rowCount: n });
    expect(full!.closedEarly).toBeUndefined();
    expect(early).toMatchObject({ operation: 'stream', rowCount: 1, closedEarly: true });
    // the one-shot commit/rollback ran before the stream span closed
    const mine = r.log.filter((e) => (e.ctx as { connection?: unknown }).connection === db.diagnosticsInfo);
    const lastQ = mine.map((e) => e.channel).lastIndexOf(Q);
    expect(mine.slice(lastQ + 1)).toEqual([]);
  });

  it('prepare + prepared execute + transaction stream', async () => {
    const r = listen();
    const stmt = await db.prepare('select name from t_diag where id = @id');
    try {
      await stmt.query({ id: 1 });
      await db.transaction(async (tx) => {
        for await (const _ of tx.queryStream('select 1 from rdb$database')) void _;
      });
    } finally {
      await stmt.close();
    }
    const qs = r.done<QueryTraceContext>(Q, db);
    expect(qs.map((q) => q.operation)).toEqual(['prepare', 'prepared', 'stream']);
    expect(qs[1]!.sql).toBe('select name from t_diag where id = @id');
    expect(qs[1]!.rowCount).toBe(1); // row 1 survived via commitRetaining
    expect(typeof qs[2]!.transactionId).toBe('number');
  });

  it('executeScript: a script span with nested statement spans', async () => {
    const r = listen();
    await db.executeScript(`
      insert into t_diag (id, name) values (10, 'x');
      delete from t_diag where id = 10;
    `);
    const qs = r.of<QueryTraceContext>(Q, db);
    expect(qs[0]).toMatchObject({ ev: 'start' });
    expect(qs[0]!.ctx.operation).toBe('script');
    expect(qs.at(-1)!.ctx.operation).toBe('script');
    expect(qs.at(-1)!.ev).toBe('asyncEnd');
    const inner = r.done<QueryTraceContext>(Q, db).filter((q) => q.operation === 'query');
    expect(inner.map((q) => q.rowsAffected)).toEqual([1, 1]);
  });

  it.runIf(version >= 4)('executeBatch: rowCount and round trips', async () => {
    const r = listen();
    await db.executeBatch('insert into t_diag (id, name) values (?, ?)', [
      [100, 'a'],
      [101, 'b'],
      [102, 'c'],
    ]);
    const [b] = r.done<QueryTraceContext>(Q, db);
    expect(b).toMatchObject({ operation: 'batch', rowCount: 3, rowsAffected: 3 });
    expect(b!.roundTrips).toBeGreaterThanOrEqual(1);
    expect('params' in b!).toBe(false);
  });

  it('reconnect publishes a connect span with mode reconnect', async () => {
    const other = await connect({ ...FB_BASE, port, database });
    try {
      const r = listen();
      await other.reconnect();
      const [c] = r.done<ConnectTraceContext>(C);
      expect(c).toMatchObject({ mode: 'reconnect', database });
      expect(c!.connection).toBe(other.diagnosticsInfo);
    } finally {
      await other.disconnect();
    }
  });

  it('pool: acquire span with wait time, release event with hold time', async () => {
    const pool = await createPool({ ...FB_BASE, port, database, max: 1 });
    const releases: PoolReleaseMessage[] = [];
    const onRelease = (m: unknown) => releases.push(m as PoolReleaseMessage);
    dc.subscribe(DIAGNOSTICS_CHANNELS.poolRelease, onRelease);
    try {
      const r = listen();
      const first = await pool.acquire();
      const waiting = pool.acquire(); // waits for the only slot
      await new Promise((res) => setTimeout(res, 30));
      pool.release(first);
      const second = await waiting;
      pool.release(second);
      const acquires = r.done<PoolAcquireTraceContext>(DIAGNOSTICS_CHANNELS.poolAcquire);
      expect(acquires).toHaveLength(2);
      expect(acquires[0]).toMatchObject({ database, port, max: 1 });
      expect(acquires[0]!.connection).toBe(first.diagnosticsInfo);
      expect(acquires[1]!.waitMs).toBeGreaterThanOrEqual(25);
      expect(acquires[1]!.stats).toMatchObject({ inUse: 1 });
      expect(releases).toHaveLength(2);
      expect(releases[0]!.connection).toBe(first.diagnosticsInfo);
      expect(releases[0]!.heldMs).toBeGreaterThanOrEqual(25);
      expect(releases[0]!.stats.inUse).toBe(1);
    } finally {
      dc.unsubscribe(DIAGNOSTICS_CHANNELS.poolRelease, onRelease);
      await pool.close();
    }
  });
});
