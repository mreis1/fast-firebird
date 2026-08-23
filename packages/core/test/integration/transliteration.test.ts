import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import iconv from 'iconv-lite';
import { connect, createDatabase, defineSingleBytePage, win1252, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT } from './env.js';

/**
 * Transliteration pages end to end (plans/charset-none.md, MFF-5):
 * the built-in WIN1252 page replaces iconv for declared WIN1252 columns and
 * for charsetNoneEncoding, and user pages can re-label a mislabeled legacy
 * charset (columns declared ISO8859_1 that really hold win1252 bytes).
 */
describe.each(FB_SERVERS)('transliteration pages on Firebird $version', ({ port, version }) => {
  const dbPath = `/var/lib/firebird/data/translit_${version}.fdb`;
  const SAMPLE = 'Preço: 100€ — “ótimo” d’água';
  const RAW = iconv.encode(SAMPLE, 'win1252');

  beforeAll(async () => {
    const db = await createDatabase({ ...FB_BASE, port, database: dbPath, charset: 'NONE' });
    await db.execute(`create table legacy (
      id integer not null primary key,
      memo_none varchar(120),
      memo_win varchar(120) character set win1252,
      memo_iso varchar(120) character set iso8859_1
    )`);
    // Store identical raw win1252 bytes in all three columns through a NONE
    // connection (no transliteration server-side) — the Delphi write path.
    // NONE/ISO8859_1 columns encode byte-preserving latin1, so they take the
    // byte-masked string; the WIN1252-declared column has a real win1252
    // codec, so it takes the actual text (and must produce the same bytes).
    await db.execute('insert into legacy (id, memo_none, memo_win, memo_iso) values (?,?,?,?)', [
      1,
      RAW.toString('latin1'),
      SAMPLE,
      RAW.toString('latin1'),
    ]);
    await db.disconnect();
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    const db = await connect({ ...FB_BASE, port, database: dbPath, charset: 'NONE' });
    await db.dropDatabase();
  });

  it('declared WIN1252 column decodes via the built-in page', async () => {
    const db = await connect({ ...FB_BASE, port, database: dbPath, charset: 'NONE' });
    try {
      const [r] = await db.query('select memo_win from legacy where id = 1');
      expect(r!.MEMO_WIN).toBe(SAMPLE);
    } finally {
      await db.disconnect();
    }
  });

  it('charsetNoneEncoding win1252 round-trips through the built-in page, including a bound parameter', async () => {
    const db = await connect({
      ...FB_BASE, port, database: dbPath,
      charset: 'NONE', charsetNoneEncoding: 'win1252',
    });
    try {
      const [r] = await db.query('select memo_none from legacy where id = 1');
      expect(r!.MEMO_NONE).toBe(SAMPLE);
      const [m] = await db.query('select id from legacy where memo_none = ?', [SAMPLE]);
      expect(m!.ID).toBe(1);
    } finally {
      await db.disconnect();
    }
  });

  it('a user page re-labels a mislabeled ISO8859_1 column (Delphi legacy)', async () => {
    // ISO8859_1 columns really holding win1252 bytes: decode them with a page
    // that claims the ISO8859_1 name but carries the win1252 table.
    let table = '';
    for (let b = 0; b < 256; b++) table += win1252.decode(Buffer.from([b]));
    const isoAsWin = defineSingleBytePage('ISO8859_1', table);

    const plain = await connect({ ...FB_BASE, port, database: dbPath, charset: 'NONE' });
    const relabeled = await connect({
      ...FB_BASE, port, database: dbPath,
      charset: 'NONE', transliterations: [isoAsWin],
    });
    try {
      // Without the page: native latin1 keeps € as the invisible C1 control.
      const [before] = await plain.query('select memo_iso from legacy where id = 1');
      expect(before!.MEMO_ISO).not.toBe(SAMPLE);
      expect(Buffer.from(before!.MEMO_ISO as string, 'latin1').equals(RAW)).toBe(true);
      // With the page: Delphi-identical text, and parameters encode back to the same bytes.
      const [after] = await relabeled.query('select memo_iso from legacy where id = 1');
      expect(after!.MEMO_ISO).toBe(SAMPLE);
      const [m] = await relabeled.query('select id from legacy where memo_iso = ?', [SAMPLE]);
      expect(m!.ID).toBe(1);
    } finally {
      await plain.disconnect();
      await relabeled.disconnect();
    }
  });

  it('page-decoded text blob round-trips', async () => {
    const db = await connect({
      ...FB_BASE, port, database: dbPath,
      charset: 'NONE', charsetNoneEncoding: 'win1252',
    });
    try {
      await db.execute('recreate table tblob (id integer primary key, body blob sub_type text)');
      const long = `${SAMPLE}\n`.repeat(2000);
      await db.execute('insert into tblob (id, body) values (?, ?)', [1, long]);
      const [r] = await db.query('select body from tblob where id = 1');
      expect(r!.BODY).toBe(long);
    } finally {
      await db.disconnect();
    }
  });
});
