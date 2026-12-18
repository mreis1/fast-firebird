import { connect as netConnect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connect,
  FirebirdConnectionError,
  FirebirdCancelledError,
  FirebirdStatementTimeoutError,
  type Attachment,
} from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT } from './env.js';
import { freeStatement } from '../../src/protocol/statement.js';
import { FreeStatement } from '../../src/protocol/constants.js';

/** Runs for minutes unless cancelled (no table access, no DDL). */
const ENDLESS = `execute block returns (n integer) as
  declare i bigint = 0;
begin
  while (i < 4000000000) do i = i + 1;
  n = 1;
  suspend;
end`;

/** Many rows, cheap per row: a stream that needs several fetch batches. */
const MANY_ROWS = `select a.rdb$relation_id as id from rdb$relations a cross join rdb$relations b`;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function elapsed<T>(p: Promise<T>): Promise<{ ms: number; result?: T; error?: unknown }> {
  const t0 = Date.now();
  try {
    const result = await p;
    return { ms: Date.now() - t0, result };
  } catch (error) {
    return { ms: Date.now() - t0, error };
  }
}

describe.each(FB_SERVERS)('cancellation and timeouts on Firebird $version', ({ port, version }) => {
  let db: Attachment;
  beforeAll(async () => {
    db = await connect({ ...FB_BASE, port });
  }, HOOK_TIMEOUT);
  afterAll(async () => {
    await db?.disconnect();
  });

  it('an AbortSignal cancels a running query; the connection stays usable', async () => {
    const ac = new AbortController();
    const running = elapsed(db.query(ENDLESS, [], { signal: ac.signal }));
    await delay(300);
    ac.abort(new Error('user gave up'));
    const r = await running;
    expect(r.error).toBeInstanceOf(FirebirdCancelledError);
    expect(r.error).not.toBeInstanceOf(FirebirdStatementTimeoutError);
    expect((r.error as FirebirdCancelledError).gdsCode).toBe(335544794);
    expect((r.error as Error).cause).toEqual(new Error('user gave up'));
    expect(r.ms).toBeLessThan(5000);
    expect(db.isAlive).toBe(true);
    expect(await db.query('select 1 as one from rdb$database')).toEqual([{ ONE: 1 }]);
  });

  it.each([
    { label: 'zlib compression + wire crypt', wireCompression: true, wireCrypt: 'enabled' as const },
    { label: 'wire crypt disabled', wireCompression: false, wireCrypt: 'disabled' as const },
  ])('cancel works over $label', async ({ wireCompression, wireCrypt }) => {
    const t = await connect({ ...FB_BASE, port, wireCompression, wireCrypt });
    try {
      expect(t.wireCompressed).toBe(wireCompression);
      const ac = new AbortController();
      const running = elapsed(t.query(ENDLESS, [], { signal: ac.signal }));
      await delay(200);
      ac.abort();
      const r = await running;
      expect(r.error).toBeInstanceOf(FirebirdCancelledError);
      expect(r.ms).toBeLessThan(5000);
      expect(await t.query('select 1 as one from rdb$database')).toEqual([{ ONE: 1 }]);
    } finally {
      await t.disconnect();
    }
  });

  it('cancels a statement inside an explicit transaction, which stays usable', async () => {
    const tx = await db.startTransaction();
    const ac = new AbortController();
    const running = tx.query(ENDLESS, [], { signal: ac.signal });
    await delay(200);
    ac.abort();
    await expect(running).rejects.toBeInstanceOf(FirebirdCancelledError);
    expect(await tx.query('select 2 as two from rdb$database')).toEqual([{ TWO: 2 }]);
    await tx.commit();
  });

  it('cancels a prepared statement run', async () => {
    const stmt = await db.prepare(ENDLESS);
    try {
      const ac = new AbortController();
      const running = stmt.query([], undefined, { signal: ac.signal });
      await delay(200);
      ac.abort();
      await expect(running).rejects.toBeInstanceOf(FirebirdCancelledError);
    } finally {
      await stmt.close();
    }
    expect(await db.query('select 3 as three from rdb$database')).toEqual([{ THREE: 3 }]);
  });

  it('an already-aborted signal rejects without touching the wire', async () => {
    const before = db.roundTrips;
    await expect(db.query('select 1 from rdb$database', [], { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      FirebirdCancelledError,
    );
    expect(db.roundTrips).toBe(before);
  });

  it('a stream stops at the next batch after its signal aborts', async () => {
    const ac = new AbortController();
    let seen = 0;
    const run = async () => {
      for await (const _row of db.queryStream(MANY_ROWS, [], { signal: ac.signal, fetchSize: 50 })) {
        seen++;
        if (seen === 10) ac.abort();
      }
    };
    await expect(run()).rejects.toBeInstanceOf(FirebirdCancelledError);
    expect(seen).toBeGreaterThanOrEqual(10);
    expect(seen).toBeLessThan(1000);
    expect(await db.query('select 4 as four from rdb$database')).toEqual([{ FOUR: 4 }]);
  });

  it('statementTimeoutMs per query fails the statement; the connection stays usable', async () => {
    const r = await elapsed(db.query(ENDLESS, [], { statementTimeoutMs: 300 }));
    expect(r.error).toBeInstanceOf(FirebirdStatementTimeoutError);
    expect(r.error).toBeInstanceOf(FirebirdCancelledError);
    expect(r.ms).toBeGreaterThanOrEqual(250);
    expect(r.ms).toBeLessThan(5000);
    expect(await db.query('select 5 as five from rdb$database')).toEqual([{ FIVE: 5 }]);
    if (version >= 4) {
      // Enforced by the server: the secondary code names the statement level.
      const codes = (r.error as FirebirdStatementTimeoutError).statusVector.filter((a) => a.type === 'gds').map((a) => a.value);
      expect(codes).toContain(335545129);
    }
  });

  it('statementTimeoutMs as a connection default; a per-query 0 disables it', async () => {
    const t = await connect({ ...FB_BASE, port, statementTimeoutMs: 300 });
    try {
      await expect(t.query(ENDLESS)).rejects.toBeInstanceOf(FirebirdStatementTimeoutError);
      // A quick statement is not affected.
      expect(await t.query('select 6 as six from rdb$database')).toEqual([{ SIX: 6 }]);
      // Override: a 0 per call means no timeout (cancel it ourselves instead).
      const ac = new AbortController();
      const running = elapsed(t.query(ENDLESS, [], { statementTimeoutMs: 0, signal: ac.signal }));
      await delay(800);
      ac.abort();
      const r = await running;
      expect(r.error).toBeInstanceOf(FirebirdCancelledError);
      expect(r.error).not.toBeInstanceOf(FirebirdStatementTimeoutError);
      expect(r.ms).toBeGreaterThanOrEqual(700);
    } finally {
      await t.disconnect();
    }
  });

  it('a cancel that arrives after its statement finished does not fail the next call', async () => {
    const t = await connect({ ...FB_BASE, port });
    try {
      // A raise with nothing running is dropped by the server; the reset the
      // driver queues after every cancel it sent rides the next packet.
      t.wire.sendCancel();
      await delay(100);
      t.wire.queueCancelReset();
      expect(await t.query('select 7 as seven from rdb$database')).toEqual([{ SEVEN: 7 }]);
      // The abort/complete race through the public API: whichever wins, the
      // next statement is never hit by a stale cancel.
      for (let i = 0; i < 200; i++) {
        const ac = new AbortController();
        const p = t.query('select 8 as eight from rdb$database', [], { signal: ac.signal });
        if (i % 3 === 0) queueMicrotask(() => ac.abort());
        else if (i % 3 === 1) setImmediate(() => ac.abort());
        else setTimeout(() => ac.abort(), i % 4);
        await p.catch((e: unknown) => expect(e).toBeInstanceOf(FirebirdCancelledError));
        expect(await t.query('select 9 as nine from rdb$database')).toEqual([{ NINE: 9 }]);
      }
    } finally {
      await t.disconnect();
    }
  });

  it('a deferred op that fails never desynchronizes the response stream', async () => {
    // Deterministic form of the abort race above: a stale cancel used to fail
    // the cursor's deferred DSQL_close, and that deferred error was thrown at
    // the NEXT operation, whose own response was then read by the one after.
    const t = await connect({ ...FB_BASE, port });
    try {
      freeStatement(t.wire, 0xfff0, FreeStatement.DSQL_drop); // bogus handle → error response
      expect(await t.query('select 10 as ten from rdb$database')).toEqual([{ TEN: 10 }]);
      expect(await t.query('select 11 as eleven from rdb$database')).toEqual([{ ELEVEN: 11 }]);
      expect(t.isAlive).toBe(true);
    } finally {
      await t.disconnect();
    }
  });

  it('disconnect({ timeoutMs }) does not wait for a runaway statement', async () => {
    const t = await connect({ ...FB_BASE, port });
    const attId = (await t.query<{ ID: number }>('select current_connection as id from rdb$database'))[0]!.ID;
    const running = t.query(ENDLESS).then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    await delay(200);
    const closing = await elapsed(t.disconnect({ timeoutMs: 300 }));
    expect(closing.error).toBeUndefined();
    expect(closing.ms).toBeLessThan(3000);
    expect(await running).toMatch(/closed/i);
    expect(t.isAlive).toBe(false);
    // The server notices the dropped socket and stops the statement too.
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) {
      await delay(100);
      const n = await db.query('select count(*) as n from mon$attachments where mon$attachment_id = ?', [attId]);
      gone = n[0]!.N === 0;
    }
    expect(gone).toBe(true);
  });
});

/**
 * A TCP relay in front of a real server whose server→client direction can be
 * frozen: the server keeps working, but its answers never reach the driver —
 * exactly what a dead peer or a silent network drop looks like.
 */
async function stallableProxy(targetPort: number): Promise<{ port: number; stall(): void; close(): Promise<void> }> {
  let stalled = false;
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    const upstream = netConnect({ host: FB_BASE.host, port: targetPort });
    sockets.add(client).add(upstream);
    client.on('data', (d) => upstream.write(d));
    upstream.on('data', (d) => {
      if (!stalled) client.write(d);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    stall: () => {
      stalled = true;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

describe.each(FB_SERVERS)('socketTimeoutMs on Firebird $version', ({ port }) => {
  it('a server that stops answering fails the connection instead of hanging', async () => {
    const proxy = await stallableProxy(port);
    try {
      const t = await connect({ ...FB_BASE, port: proxy.port, socketTimeoutMs: 400, keepAlive: true });
      expect(await t.query('select 1 as one from rdb$database')).toEqual([{ ONE: 1 }]);
      await delay(600); // idle longer than the window: still fine
      expect(t.isAlive).toBe(true);
      proxy.stall();
      const r = await elapsed(t.query('select 2 from rdb$database'));
      expect(r.error).toBeInstanceOf(FirebirdConnectionError);
      expect((r.error as Error).message).toMatch(/Socket timeout/);
      expect(r.ms).toBeGreaterThanOrEqual(350);
      expect(r.ms).toBeLessThan(3000);
      expect(t.isAlive).toBe(false);
      const closing = await elapsed(t.disconnect());
      expect(closing.ms).toBeLessThan(1000);
    } finally {
      await proxy.close();
    }
  });
});
