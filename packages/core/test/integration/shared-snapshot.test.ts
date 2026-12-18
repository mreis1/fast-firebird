import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createPool, type Attachment, type Pool } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, dropDatabaseAt, freshDb } from './env.js';

/**
 * Shared snapshots (DM-15): isc_tpb_at_snapshot_number lets several
 * connections read the exact same database state (Firebird 4+), and
 * READ COMMITTED READ CONSISTENCY is selectable explicitly.
 */
describe.each(FB_SERVERS)('shared snapshots ($name)', (server) => {
  let seed: Attachment;
  let dbPath: string;
  let pool: Pool;
  const opts = () => ({ ...FB_BASE, port: server.port, database: dbPath });

  beforeAll(async () => {
    seed = await freshDb(server.port);
    dbPath = seed.options.database;
    await seed.execute('create table t_snap (id integer not null primary key)');
    await seed.execute('insert into t_snap (id) values (1)');
    pool = await createPool({ ...opts(), max: 4 });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await pool?.close();
    await seed?.disconnect();
    if (dbPath) await dropDatabaseAt(server.port, dbPath);
  }, HOOK_TIMEOUT);

  const count = async (q: { query: Attachment['query'] }): Promise<number> =>
    ((await q.query<{ N: number }>('select count(*) as n from t_snap'))[0]!.N as number);

  if (server.version === 3) {
    it('Firebird 3: pool.snapshot / mapSnapshot / FB4-only TPB options fail with a clear error', async () => {
      await expect(pool.snapshot(async () => 1)).rejects.toThrow(/require Firebird 4\+/);
      await expect(pool.mapSnapshot([1], async () => 1)).rejects.toThrow(/require Firebird 4\+/);
      await expect(seed.startTransaction({ atSnapshotNumber: 5n })).rejects.toThrow(/requires Firebird 4\+/);
      await expect(seed.startTransaction({ isolation: 'readCommittedReadConsistency' })).rejects.toThrow(
        /requires Firebird 4\+/,
      );
      // The connection is still healthy afterwards (nothing was sent).
      expect(await count(seed)).toBeGreaterThanOrEqual(1);
    });
    return;
  }

  it('a row committed after the shared snapshot started is invisible to every participant, visible to a fresh transaction', async () => {
    const writer = await connect(opts());
    try {
      const before = await count(seed);
      const seen = await pool.snapshot(async (snap) => {
        expect(snap.snapshotNumber).toBeGreaterThan(0n);
        // Commit a new row AFTER the leader started but BEFORE any participant starts.
        await writer.execute('insert into t_snap (id) values (?)', [100000 + Math.floor(Math.random() * 1e6)]);
        const leaderCount = await count(snap.transaction);
        const participantCounts = await snap.map([0, 1, 2, 3, 4, 5, 6, 7], (tx) => count(tx), { concurrency: 4 });
        const viaUse = await snap.use((tx) => count(tx));
        return { leaderCount, participantCounts, viaUse };
      });
      expect(seen.leaderCount).toBe(before);
      expect(seen.participantCounts).toEqual(new Array(8).fill(before));
      expect(seen.viaUse).toBe(before);
      // A fresh transaction sees the new row.
      expect(await count(seed)).toBe(before + 1);
    } finally {
      await writer.disconnect();
    }
  });

  it('mapSnapshot runs on several connections that all report the same snapshot number', async () => {
    const out = await pool.mapSnapshot(
      [0, 1, 2, 3],
      async (tx) => {
        const [row] = await tx.query<{ C: number }>('select current_connection as c from rdb$database');
        // Keep every worker busy long enough that the pool really fans out.
        await new Promise((r) => setTimeout(r, 30));
        return { conn: row!.C, snap: await tx.getSnapshotNumber() };
      },
      { concurrency: 4 },
    );
    expect(new Set(out.map((o) => o.snap)).size).toBe(1);
    expect(new Set(out.map((o) => o.conn)).size).toBeGreaterThan(1);
  });

  it('manual sharing: atSnapshotNumber on another connection; refused once the source transaction is gone', async () => {
    const other = await connect(opts());
    const writer = await connect(opts());
    try {
      const source = await seed.startTransaction({ readOnly: true });
      const n = await source.getSnapshotNumber();
      const before = await count(source);
      await writer.execute('insert into t_snap (id) values (?)', [200000 + Math.floor(Math.random() * 1e6)]);
      const follower = await other.startTransaction({ readOnly: true, atSnapshotNumber: n });
      expect(await follower.getSnapshotNumber()).toBe(n);
      expect(await count(follower)).toBe(before);
      await follower.commit();
      await source.commit();
      // No active transaction holds snapshot n any more.
      await expect(other.startTransaction({ readOnly: true, atSnapshotNumber: n })).rejects.toThrow(
        /snapshot number does not exist/i,
      );
    } finally {
      await other.disconnect();
      await writer.disconnect();
    }
  });

  it("isolation 'readCommittedReadConsistency' reaches the server (mon$isolation_mode = 4)", async () => {
    const mode = await seed.transaction(
      async (tx) =>
        (
          await tx.query<{ M: number }>(
            'select mon$isolation_mode as m from mon$transactions where mon$transaction_id = current_transaction',
          )
        )[0]!.M,
      { isolation: 'readCommittedReadConsistency' },
    );
    expect(mode).toBe(4);
  });

  it('atSnapshotNumber with a read-committed isolation is rejected client-side, leaving the wire clean', async () => {
    await expect(seed.startTransaction({ isolation: 'readCommitted', atSnapshotNumber: 1n })).rejects.toThrow(
      /requires isolation 'snapshot'/,
    );
    await expect(seed.startTransaction({ atSnapshotNumber: 0n })).rejects.toThrow(/positive/);
    // Nothing half-written was queued: the next operation runs normally.
    expect(await count(seed)).toBeGreaterThanOrEqual(1);
  });

  it('the shared snapshot cannot be used after its callback settled; errors roll the leader back', async () => {
    let leaked: import('../../src/index.js').SharedSnapshot | undefined;
    await pool.snapshot(async (snap) => {
      leaked = snap;
    });
    await expect(leaked!.use(async () => 1)).rejects.toThrow(/closed/);
    await expect(
      pool.snapshot(async (snap) => {
        await snap.map([1, 2, 3], async (_tx, i) => {
          if (i === 2) throw new Error('boom');
          return i;
        });
      }),
    ).rejects.toThrow('boom');
    // Every connection came back.
    expect(pool.stats().inUse).toBe(0);
  });
});
