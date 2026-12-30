import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Blob, FirebirdBlobError, createDatabase, prefetchBlobs, type NativeAttachment } from '../src/index.js';
import { AUTH, EMBEDDED, SERVERS, SKIP, embeddedDbPath, remoteDbPath } from './env.js';

interface Target {
  label: string;
  open: (extra?: Record<string, unknown>) => Promise<NativeAttachment>;
  connectSame: (db: string, extra?: Record<string, unknown>) => Promise<NativeAttachment>;
}

const targets: Target[] = SERVERS.map((s) => ({
  label: `remote ${s.name}`,
  open: (extra = {}) => createDatabase({ ...AUTH, host: s.host, port: s.port, database: remoteDbPath(s.port), ...extra }),
  connectSame: async (database, extra = {}) =>
    (await import('../src/index.js')).connect({ ...AUTH, host: s.host, port: s.port, database, ...extra }),
}));
if (EMBEDDED) {
  targets.push({
    label: 'embedded',
    open: (extra = {}) => createDatabase({ ...AUTH, database: embeddedDbPath(), ...extra }),
    connectSame: async (database, extra = {}) => (await import('../src/index.js')).connect({ ...AUTH, database, ...extra }),
  });
}

const BIG = Buffer.alloc(300_000);
for (let i = 0; i < BIG.length; i++) BIG[i] = i % 251;
const BIG_TEXT = 'é€ “x” — '.repeat(20_000);
const CHUNK = 4096; // blobReadChunkSize: the 300 KB blob takes ~74 segments

/** Internal peek: lazy handles opened in a transaction and not yet closed. */
const openHandles = (tx: unknown) => (tx as { openBlobs: Set<unknown> }).openBlobs.size;

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 5));
}

describe.skipIf(SKIP).each(targets)('native lazy blobs: $label', (t) => {
  let db: NativeAttachment;
  let dbPath: string;

  beforeAll(async () => {
    db = await t.open({ blobReadChunkSize: CHUNK });
    dbPath = (db as unknown as { raw: { database: string } }).raw.database;
    await db.execute('create table t_lb (id integer not null primary key, memo blob sub_type text, bin blob)');
    await db.transaction(async (tx) => {
      await tx.execute('insert into t_lb values (?, ?, ?)', [1, 'memo € “ok” — 1', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])]);
      await tx.execute('insert into t_lb (id) values (?)', [2]); // NULL blobs
      await tx.execute('insert into t_lb values (?, ?, ?)', [3, BIG_TEXT, BIG]);
      for (let i = 10; i < 30; i++) await tx.execute('insert into t_lb values (?, ?, ?)', [i, `memo-${i} €`, Buffer.from(`bin-${i}`)]);
    });
  });

  afterAll(async () => {
    await db?.dropDatabase();
  });

  it('small binary and text blobs come back as handles and read lazily', async () => {
    await db.transaction(async (tx) => {
      const [row] = await tx.query('select memo, bin from t_lb where id = 1', [], { blobs: 'lazy' });
      expect(row!.MEMO).toBeInstanceOf(Blob);
      expect(row!.BIN).toBeInstanceOf(Blob);
      const memo = row!.MEMO as Blob;
      const bin = row!.BIN as Blob;
      expect(memo.subType).toBe(1);
      expect(bin.subType).toBe(0);
      expect(await memo.text()).toBe('memo € “ok” — 1');
      const b1 = await bin.buffer();
      expect(b1).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
      expect(await bin.buffer()).toBe(b1); // cached
      expect(await bin.size()).toBe(7);
      expect(await memo.size()).toBe(Buffer.byteLength('memo € “ok” — 1'));
      const [nul] = await tx.query('select memo, bin from t_lb where id = 2', [], { blobs: 'lazy' });
      expect(nul).toEqual({ MEMO: null, BIN: null });
    });
  });

  it('large multi-segment binary and text blobs: buffer, text, size, head + resume', async () => {
    await db.transaction(async (tx) => {
      const [row] = await tx.query('select memo, bin from t_lb where id = 3', [], { blobs: 'lazy' });
      const bin = row!.BIN as Blob;
      const memo = row!.MEMO as Blob;
      expect(await bin.size()).toBe(BIG.length);
      const head = await bin.head(16);
      expect(head).toEqual(BIG.subarray(0, 16));
      expect(openHandles(tx)).toBe(1); // cursor kept open at its position
      expect((await bin.buffer()).equals(BIG)).toBe(true); // resumes from the cursor
      expect(openHandles(tx)).toBe(0);
      expect(await memo.text()).toBe(BIG_TEXT);
      expect(await memo.size()).toBe(Buffer.byteLength(BIG_TEXT));
    });
  });

  it('blob modes: lazy-binary, lazy-text and per-column overrides', async () => {
    await db.transaction(async (tx) => {
      const sql = 'select memo, bin from t_lb where id = 1';
      const [a] = await tx.query(sql, [], { blobs: 'lazy-binary' });
      expect(typeof a!.MEMO).toBe('string');
      expect(a!.BIN).toBeInstanceOf(Blob);
      const [b] = await tx.query(sql, [], { blobs: 'lazy-text' });
      expect(b!.MEMO).toBeInstanceOf(Blob);
      expect(Buffer.isBuffer(b!.BIN)).toBe(true);
      const [c] = await tx.query(sql, [], { blobs: { default: 'lazy', eager: ['memo'] } });
      expect(typeof c!.MEMO).toBe('string');
      expect(c!.BIN).toBeInstanceOf(Blob);
      const [d] = await tx.query(sql, [], { blobs: { lazy: ['T_LB.BIN'] } }); // qualified by relation name
      expect(typeof d!.MEMO).toBe('string');
      expect(d!.BIN).toBeInstanceOf(Blob);
      const [arr] = await tx.query<unknown[]>(sql, [], { blobs: 'lazy', rowMode: 'array' });
      expect(arr![0]).toBeInstanceOf(Blob);
      await expect(tx.query(sql, [], { blobs: { eager: ['BIN'], lazy: ['bin'] } })).rejects.toThrow(/both eager and lazy/);
    });
  });

  it('CHARSET NONE + win1252: a lazy text blob decodes €, smart quotes and em dash', async () => {
    const none = await t.connectSame(dbPath, { charset: 'NONE', charsetNoneEncoding: 'win1252' });
    try {
      await none.execute('create table t_lb_none (id integer, memo blob sub_type text character set none)');
      const s = 'Preço 10€ “quoted” ‘single’ — em dash – en dash';
      await none.execute('insert into t_lb_none values (1, ?)', [s]);
      await none.transaction(async (tx) => {
        const [row] = await tx.query('select memo from t_lb_none where id = 1', [], { blobs: 'lazy' });
        const memo = row!.MEMO as Blob;
        expect(await memo.text()).toBe(s);
        const raw = await memo.buffer();
        expect(raw.includes(0x80)).toBe(true); // € in win1252
        expect(raw.includes(0x97)).toBe(true); // — in win1252
        expect(raw.length).toBe(s.length); // one byte per character
        expect(await memo.text('latin1')).not.toBe(s); // explicit encoding bypasses the column codec
      });
      // Eager and lazy agree.
      expect((await none.queryOne<{ MEMO: string }>('select memo from t_lb_none where id = 1'))!.MEMO).toBe(s);
    } finally {
      await none.disconnect();
    }
  });

  it('streams with backpressure in chunkSize pieces', async () => {
    await db.transaction(async (tx) => {
      const [row] = await tx.query('select bin from t_lb where id = 3', [], { blobs: 'lazy' });
      const rs = (row!.BIN as Blob).stream({ chunkSize: 1000 });
      rs.pause();
      rs.read(0); // start filling, then do not consume
      await new Promise((r) => setTimeout(r, 300));
      // Filling stops at the highWaterMark: nowhere near the 300 KB blob.
      expect(rs.readableLength).toBeGreaterThan(0);
      expect(rs.readableLength).toBeLessThanOrEqual(rs.readableHighWaterMark + 1000);
      expect(rs.readableLength).toBeLessThan(BIG.length / 2);
      // Flowing mode: every 'data' event is one pushed segment (≤ chunkSize);
      // a slow consumer pauses the source.
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        rs.on('data', (c: Buffer) => {
          chunks.push(c);
          if (chunks.length % 50 === 0) {
            rs.pause();
            setTimeout(() => rs.resume(), 2);
          }
        });
        rs.on('end', resolve);
        rs.on('error', reject);
        rs.resume();
      });
      expect(chunks.slice(1).every((c) => c.length <= 1000)).toBe(true); // [0] = what was buffered while paused
      expect(chunks.length).toBeGreaterThan(200);
      expect(Buffer.concat(chunks).equals(BIG)).toBe(true);
      expect(openHandles(tx)).toBe(0);
    });
  });

  it('toFile streams to disk', async () => {
    const path = join(tmpdir(), `native-lazy-${process.pid}-${Date.now()}.bin`);
    try {
      await db.transaction(async (tx) => {
        const [row] = await tx.query('select bin from t_lb where id = 3', [], { blobs: 'lazy' });
        expect(await (row!.BIN as Blob).toFile(path)).toBe(BIG.length);
      });
      expect(readFileSync(path).equals(BIG)).toBe(true);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it('early destroy closes the handle; the connection stays usable', async () => {
    await db.transaction(async (tx) => {
      const [row] = await tx.query('select bin from t_lb where id = 3', [], { blobs: 'lazy' });
      const blob = row!.BIN as Blob;
      let first: Buffer | null = null;
      for await (const c of blob.stream()) {
        first = c as Buffer;
        break; // destroys the Readable mid-blob
      }
      expect(first![0]).toBe(0);
      await until(() => openHandles(tx) === 0);
      expect(openHandles(tx)).toBe(0);
      // Destroying a never-read stream opens nothing.
      blob.stream().destroy();
      await new Promise((r) => setTimeout(r, 25));
      expect(openHandles(tx)).toBe(0);
      expect((await blob.buffer()).equals(BIG)).toBe(true);
      expect((await tx.queryOne<{ ID: number }>('select id from t_lb where id = 3'))!.ID).toBe(3);
    });
  });

  it('handles are transaction-scoped: use after commit throws FirebirdBlobError', async () => {
    let memo!: Blob;
    let bin!: Blob;
    let cursor!: Blob;
    let cached!: Blob;
    await db.transaction(async (tx) => {
      const [row] = await tx.query('select memo, bin from t_lb where id = 1', [], { blobs: 'lazy' });
      memo = row!.MEMO as Blob;
      bin = row!.BIN as Blob;
      const [big] = await tx.query('select memo, bin from t_lb where id = 3', [], { blobs: 'lazy' });
      cursor = big!.BIN as Blob;
      await cursor.head(10); // left open: released with the transaction
      cached = big!.MEMO as Blob;
      await cached.buffer();
    });
    await expect(memo.text()).rejects.toBeInstanceOf(FirebirdBlobError);
    await expect(bin.buffer()).rejects.toBeInstanceOf(FirebirdBlobError);
    await expect(bin.size()).rejects.toBeInstanceOf(FirebirdBlobError);
    expect(() => bin.stream()).toThrow(FirebirdBlobError);
    await expect(cursor.buffer()).rejects.toBeInstanceOf(FirebirdBlobError);
    await cursor.close(); // idempotent, no native call on a released handle
    await cursor.close();
    expect(await cached.text()).toBe(BIG_TEXT); // already materialized: still served
    // Rolled back the same way.
    const tx = await db.startTransaction();
    const [r] = await tx.query('select bin from t_lb where id = 1', [], { blobs: 'lazy' });
    await tx.rollback();
    await expect((r!.BIN as Blob).buffer()).rejects.toThrow(/transaction closed/);
    expect((await db.queryOne<{ ID: number }>('select id from t_lb where id = 1'))!.ID).toBe(1);
  });

  it('lazy modes need an explicit transaction or a stream, as in core', async () => {
    await expect(db.query('select bin from t_lb where id = 1', [], { blobs: 'lazy' })).rejects.toBeInstanceOf(FirebirdBlobError);
    const stmt = await db.prepare('select bin from t_lb where id = ?');
    try {
      await expect(stmt.query([1], undefined, { blobs: 'lazy' })).rejects.toBeInstanceOf(FirebirdBlobError);
      await db.transaction(async (tx) => {
        const [row] = await stmt.query([1], tx, { blobs: 'lazy' });
        expect((await (row!.BIN as Blob).buffer()).length).toBe(7);
      });
    } finally {
      await stmt.close();
    }
    // db.queryStream owns its transaction: handles are valid during iteration.
    for await (const row of db.queryStream('select memo from t_lb where id = 1', [], { blobs: 'lazy' })) {
      expect(await (row.MEMO as Blob).text()).toBe('memo € “ok” — 1');
    }
  });

  it('prefetchBlobs materializes a set of handles in one go', async () => {
    let rows: Record<string, unknown>[] = [];
    await db.transaction(async (tx) => {
      rows = await tx.query('select id, memo, bin from t_lb where id >= 10 order by id', [], { blobs: 'lazy' });
      await prefetchBlobs([...rows.map((r) => r.BIN as Blob), null, undefined, rows[0]!.BIN as Blob]);
      await Blob.prefetch(rows.map((r) => r.MEMO as Blob));
    });
    // Served from memory after the transaction ended.
    for (const r of rows) {
      expect((await (r.BIN as Blob).buffer()).toString()).toBe(`bin-${r.ID}`);
      expect(await (r.MEMO as Blob).text()).toBe(`memo-${r.ID} €`);
    }
    const tx = await db.startTransaction();
    const [late] = await tx.query('select bin from t_lb where id = 10', [], { blobs: 'lazy' });
    await tx.commit();
    await expect(prefetchBlobs([late!.BIN as Blob])).rejects.toBeInstanceOf(FirebirdBlobError);
  });

  it('queryStream with blobReadAhead serves handles from the read-ahead store', async () => {
    await db.transaction(async (tx) => {
      let n = 0;
      for await (const row of tx.queryStream('select id, memo, bin from t_lb where id >= 10 order by id', [], {
        blobs: 'lazy',
        blobReadAhead: { depth: 3 },
        fetchSize: 5,
      })) {
        expect(await (row.MEMO as Blob).text()).toBe(`memo-${row.ID} €`);
        expect((await (row.BIN as Blob).buffer()).toString()).toBe(`bin-${row.ID}`);
        n++;
      }
      expect(n).toBe(20);
      // Skipped handles and early exit: the remaining reads fall back on demand.
      const kept: Blob[] = [];
      for await (const row of tx.queryStream('select bin from t_lb where id >= 10 order by id', [], { blobs: 'lazy', blobReadAhead: 2 })) {
        kept.push(row.BIN as Blob);
        if (kept.length === 4) break;
      }
      expect((await kept[3]!.buffer()).toString()).toBe('bin-13');
      expect((await kept[0]!.stream().toArray()).map(String).join('')).toBe('bin-10');
      await until(() => openHandles(tx) === 0);
      expect(openHandles(tx)).toBe(0);
    });
  });
});
