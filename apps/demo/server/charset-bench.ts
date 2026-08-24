import iconv from 'iconv-lite';
import { connect, win1252, type Attachment, type CharsetPage } from '@fast-firebird/core';
import { connectOptsFor, type ServerState } from './servers.js';

/**
 * Charset codec benchmark — makes the built-in win1252 page's gains visible
 * on LIVE data (Jira MFF-5, v4 native-first codec, commit 8240be5).
 *
 * Two measurements over the same server-side table:
 *  1. End-to-end: the identical `select` run on two attachments that differ
 *     ONLY in codec — one with an iconv-wrapped page shadowing the WIN1252
 *     name via `transliterations`, one on the shipped built-in page.
 *  2. In-process: the raw cell bytes (fetched once as Buffers via an OCTETS
 *     override) decoded/encoded in a tight loop per codec, so the per-cell
 *     numbers show without wire noise. `latin1` is the native floor, not a
 *     correct win1252 codec — it's the speed-of-light reference.
 */

const TABLE = 'FF_DEMO_CHARSET';

/** Forces the pre-page code path: iconv for every value, like the driver before MFF-5. */
const iconvPage: CharsetPage = {
  names: ['WIN1252'],
  maxBytesPerChar: 1,
  decode: (buf) => iconv.decode(buf, 'win1252'),
  encode: (v) => iconv.encode(v, 'win1252'),
};

export interface CodecStat {
  codec: string;
  nsPerCell: number;
  mbPerSec: number;
}

export interface CharsetBenchResult {
  rows: number;
  bytes: number;
  specialsPct: number;
  passes: number;
  decode: CodecStat[];
  encode: CodecStat[];
  /** Median of `reps` full-table selects per lane, ms. */
  liveQuery: { codec: string; ms: number; rows: number }[];
}

function memoFor(i: number): string {
  // ~80% clean (ASCII + accented latin1 — both take the native fast path),
  // ~20% carrying win1252-only specials (€ smart quotes em dash …).
  if (i % 5 === 0) return `Fatura ${i}: total 1.299,90€ — “pago” d’água… № ok`;
  if (i % 3 === 0) return `Preço médio ${i}: ótimo, açúcar, für Straße nº ${i % 97}`;
  return `Order ${i} / SKU-${(i * 7919) % 99991} / qty ${i % 64} / status OK`;
}

async function seed(state: ServerState): Promise<void> {
  const base = connectOptsFor(state.config);
  // The built-in page encodes the seed literals; column is DECLARED win1252.
  const att = await connect({ ...base, charset: 'NONE', charsetNoneEncoding: undefined, transliterations: undefined });
  try {
    await state.pool.clearStatementCaches();
    await att.transaction(async (tx) => {
      await tx.execute(`recreate table ${TABLE} (ID integer not null primary key, MEMO varchar(120) character set WIN1252)`);
    }, { wait: 10 });
    // 140 seed rows, then one cross-join insert -> ~19.7k rows in 2 statements.
    const S = 140;
    await att.transaction(async (tx) => {
      for (let i = 1; i <= S; i++) await tx.execute(`insert into ${TABLE} (ID, MEMO) values (?, ?)`, [i, memoFor(i)]);
      await tx.execute(`insert into ${TABLE} (ID, MEMO) select r1.ID * ${S} + r2.ID, r2.MEMO from ${TABLE} r1, ${TABLE} r2 where r1.ID <= ${S} and r2.ID <= ${S}`);
    });
  } finally {
    await att.disconnect().catch(() => void 0);
  }
}

function bench(cells: Buffer[] | string[], passes: number, totalBytes: number, fn: (v: any) => unknown): { nsPerCell: number; mbPerSec: number } {
  fn(cells[0]); // warm
  const t0 = process.hrtime.bigint();
  for (let p = 0; p < passes; p++) for (let i = 0; i < cells.length; i++) fn(cells[i]);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return {
    nsPerCell: +(ms / passes / cells.length * 1e6).toFixed(0),
    mbPerSec: +(totalBytes * passes / 1048576 / (ms / 1000)).toFixed(0),
  };
}

export async function charsetBenchmark(state: ServerState): Promise<CharsetBenchResult> {
  await seed(state);
  const base = connectOptsFor(state.config);
  const plain = { ...base, charset: 'NONE', charsetNoneEncoding: undefined, transliterations: undefined };

  // ── raw bytes, fetched once (OCTETS override -> Buffers, no decoding) ──
  const rawAtt = await connect({ ...plain, charsetOverrides: { [`${TABLE}.MEMO`]: 'binary' } });
  let cells: Buffer[];
  try {
    cells = (await rawAtt.query(`select MEMO from ${TABLE}`)).map((r: any) => r.MEMO as Buffer);
  } finally {
    await rawAtt.disconnect().catch(() => void 0);
  }
  const bytes = cells.reduce((a, b) => a + b.length, 0);
  const specials = cells.filter((b) => { for (let i = 0; i < b.length; i++) { const x = b[i]!; if (x >= 0x80 && x < 0xa0) return true; } return false; }).length;
  const passes = Math.max(3, Math.ceil(600_000 / cells.length)); // ~600k decodes per codec

  const decode: CodecStat[] = [
    { codec: 'iconv-lite (pre-MFF-5)', ...bench(cells, passes, bytes, (b) => iconv.decode(b, 'win1252')) },
    { codec: 'built-in page (v4)', ...bench(cells, passes, bytes, (b) => win1252.decode(b)) },
    { codec: 'native latin1 (floor, NOT win1252-correct)', ...bench(cells, passes, bytes, (b) => b.toString('latin1')) },
  ];
  const strings = cells.map((b) => win1252.decode(b));
  const encode: CodecStat[] = [
    { codec: 'iconv-lite (pre-MFF-5)', ...bench(strings, passes, bytes, (v) => iconv.encode(v, 'win1252')) },
    { codec: 'built-in page (v4)', ...bench(strings, passes, bytes, (v) => win1252.encode(v)) },
    { codec: 'native latin1 (floor, NOT win1252-correct)', ...bench(strings, passes, bytes, (v) => Buffer.from(v, 'latin1')) },
  ];

  // ── end-to-end: identical select, codec is the ONLY difference ──
  const REPS = 5;
  const liveQuery: CharsetBenchResult['liveQuery'] = [];
  for (const [codec, transliterations] of [
    ['iconv page via transliterations', [iconvPage]],
    ['built-in page (shipped default)', undefined],
  ] as const) {
    const att: Attachment = await connect({ ...plain, transliterations: transliterations as CharsetPage[] | undefined });
    try {
      const times: number[] = [];
      let rows = 0;
      for (let r = 0; r < REPS; r++) {
        const t0 = performance.now();
        rows = (await att.query(`select ID, MEMO from ${TABLE}`)).length;
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      liveQuery.push({ codec, ms: +times[times.length >> 1]!.toFixed(1), rows });
    } finally {
      await att.disconnect().catch(() => void 0);
    }
  }

  return { rows: cells.length, bytes, specialsPct: +(specials / cells.length * 100).toFixed(0), passes, decode, encode, liveQuery };
}
