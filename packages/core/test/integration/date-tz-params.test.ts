import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, ZonedDate, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, freshDb } from './env.js';

/**
 * A JS Date bound to a TIMESTAMP/TIME WITH TIME ZONE parameter must keep its
 * instant whatever the app's zone (process TZ) and the session's zone
 * (SET TIME ZONE) are, and every bind path must agree.
 *
 * The case that started it, measured on Firebird 5 before the fix: app in
 * Europe/Paris, session in UTC, `new Date('2026-12-18T10:00:00Z')` was stored
 * as 11:00 UTC by execute() and as 10:00 UTC by executeBatch(). execute()
 * sent the Date zoneless (local wall-clock 11:00) and the server read it in
 * the session zone (UTC).
 *
 * TZ types exist since FB4 — FB3 is excluded.
 */
const UTC_TEXT = (col: string) => `cast(${col} at time zone '+00:00' as varchar(48))`;

describe.each(FB_SERVERS.filter((s) => s.version >= 4))('Date params into WITH TIME ZONE, Firebird $version', ({ port, version }) => {
  const originalTz = process.env.TZ;
  let db: Attachment;
  let zoned: Attachment;
  const t = `T_DTZ_${version}`;

  const setTz = (tz: string) => {
    process.env.TZ = tz;
  };

  beforeAll(async () => {
    db = await freshDb(port);
    await ddl(db, `recreate table ${t} (id integer not null primary key, ts timestamp with time zone, tt time with time zone, naive timestamp)`);
    zoned = await connect({ ...FB_BASE, port, database: (db as any).options.database, timeZones: 'zoned' });
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    await zoned?.disconnect();
    await db?.dropDatabase();
  });

  /** Write `value` into ts through every bind path; return the UTC text the server stored for each. */
  async function writeAllPaths(value: Date, base: number): Promise<string[]> {
    await db.execute(`delete from ${t}`);
    await db.execute(`insert into ${t} (id, ts) values (?, ?)`, [base + 1, value]);
    await db.transaction((tx) => tx.execute(`insert into ${t} (id, ts) values (?, ?)`, [base + 2, value]));
    const stmt = await db.prepare(`insert into ${t} (id, ts) values (?, ?)`);
    try {
      await stmt.execute([base + 3, value]);
    } finally {
      await stmt.close();
    }
    await db.executeBatch(`insert into ${t} (id, ts) values (?, ?)`, [[base + 4, value]]);
    const rows = await db.query<{ S: string }>(`select ${UTC_TEXT('ts')} as s from ${t} order by id`);
    return rows.map((r) => r.S.trim());
  }

  it.each([
    { app: 'Europe/Paris', session: 'UTC' },
    { app: 'Asia/Tokyo', session: 'America/Sao_Paulo' },
    { app: 'America/Los_Angeles', session: 'Europe/Lisbon' },
    { app: 'Europe/Paris', session: 'Europe/Paris' },
  ])('app $app, session $session: every path stores the same instant', async ({ app, session }) => {
    setTz(app);
    await db.execute(`set time zone '${session}'`);
    const value = new Date('2026-12-18T10:00:00Z');
    const stored = await writeAllPaths(value, 0);
    expect(stored).toEqual(Array(4).fill('2026-12-18 10:00:00.0000 +00:00'));
    // Read back: the exact instant.
    const back = await db.query<{ TS: Date }>(`select ts from ${t}`);
    for (const r of back) expect(r.TS.getTime()).toBe(value.getTime());
  });

  it('the example in docs/guide/types.md', async () => {
    setTz('Europe/Paris');
    await db.execute(`set time zone 'UTC'`);
    await db.execute(`delete from ${t}`);
    await db.execute(`insert into ${t} (id, ts) values (?, ?)`, [1, new Date('2026-12-18T10:00:00Z')]);
    expect(await db.query(`select cast(ts at time zone 'UTC' as varchar(40)) as s from ${t}`)).toEqual([{ S: '2026-12-18 10:00:00.0000 UTC' }]);
  });

  it('a Date is stored with zone +00:00 (a ZonedDate keeps its own zone)', async () => {
    setTz('Europe/Paris');
    await db.execute(`set time zone 'Europe/Paris'`);
    await db.execute(`delete from ${t}`);
    await db.execute(`insert into ${t} (id, ts) values (?, ?)`, [1, new Date('2026-07-13T14:30:00Z')]);
    await db.execute(`insert into ${t} (id, ts) values (?, ?)`, [2, new ZonedDate(new Date('2026-07-13T14:30:00Z'), 'Europe/Lisbon')]);
    const rows = await zoned.query<{ TS: ZonedDate }>(`select ts from ${t} order by id`);
    expect(rows.map((r) => r.TS.toString())).toEqual([
      '2026-07-13T14:30:00.000Z[+00:00]',
      '2026-07-13T14:30:00.000Z[Europe/Lisbon]',
    ]);
  });

  it.each([
    '2026-10-25T00:30:00Z', // 02:30 CEST, before the fall-back fold in Paris
    '2026-10-25T01:30:00Z', // 02:30 CET, after it: same wall time
    '2026-03-29T01:30:00Z', // 03:30 CEST, just after the spring-forward gap
    '1965-05-01T08:15:30.123Z', // before 1970
  ])('%s keeps its instant across DST and before 1970 (session Europe/Paris)', async (iso) => {
    setTz('America/New_York');
    await db.execute(`set time zone 'Europe/Paris'`);
    const value = new Date(iso);
    await db.execute(`delete from ${t}`);
    await db.execute(`insert into ${t} (id, ts) values (?, ?)`, [1, value]);
    await db.executeBatch(`insert into ${t} (id, ts) values (?, ?)`, [[2, value]]);
    const back = await db.query<{ TS: Date }>(`select ts from ${t} order by id`);
    expect(back.map((r) => r.TS.toISOString())).toEqual([value.toISOString(), value.toISOString()]);
  });

  it('TIME WITH TIME ZONE from a Date: UTC time of day, +00:00, same in execute and batch', async () => {
    setTz('Europe/Paris');
    await db.execute(`set time zone 'America/Sao_Paulo'`);
    await db.execute(`delete from ${t}`);
    const value = new Date('2026-12-18T10:15:30Z');
    await db.execute(`insert into ${t} (id, tt) values (?, ?)`, [1, value]);
    await db.executeBatch(`insert into ${t} (id, tt) values (?, ?)`, [[2, value]]);
    const rows = await db.query<{ S: string }>(`select cast(tt as varchar(40)) as s from ${t} order by id`);
    expect(rows.map((r) => r.S.trim())).toEqual(['10:15:30.0000 +00:00', '10:15:30.0000 +00:00']);
  });

  it('TIME WITH TIME ZONE from a ZonedDate with a region zone: execute and batch agree', async () => {
    setTz('UTC');
    await db.execute(`set time zone 'UTC'`);
    await db.execute(`delete from ${t}`);
    // 10:00 in Paris on a summer day.
    const value = new ZonedDate(new Date('2026-07-01T08:00:00Z'), 'Europe/Paris');
    await db.execute(`insert into ${t} (id, tt) values (?, ?)`, [1, value]);
    await db.executeBatch(`insert into ${t} (id, tt) values (?, ?)`, [[2, value]]);
    const rows = await db.query<{ S: string }>(`select cast(tt as varchar(48)) as s from ${t} order by id`);
    expect(rows[0]!.S.trim()).toBe('10:00:00.0000 Europe/Paris');
    expect(rows[1]!.S.trim()).toBe(rows[0]!.S.trim());
  });

  it('parameters typed by context: WHERE, cast(), coalesce()', async () => {
    setTz('Europe/Paris');
    await db.execute(`set time zone 'UTC'`);
    await db.execute(`delete from ${t}`);
    const value = new Date('2026-12-18T10:00:00Z');
    await db.execute(`insert into ${t} (id, ts) values (?, ?)`, [1, value]);
    expect(await db.query(`select id from ${t} where ts = ?`, [value])).toEqual([{ ID: 1 }]);
    expect(await db.query(`select id from ${t} where ts between ? and ?`, [value, value])).toEqual([{ ID: 1 }]);
    const [c] = await db.query<{ S: string }>(`select ${UTC_TEXT('cast(? as timestamp with time zone)')} as s from rdb$database`, [value]);
    expect(c!.S.trim()).toBe('2026-12-18 10:00:00.0000 +00:00');
    const [k] = await db.query<{ S: string }>(`select ${UTC_TEXT('coalesce(?, ts)')} as s from ${t}`, [value]);
    expect(k!.S.trim()).toBe('2026-12-18 10:00:00.0000 +00:00');
  });

  it('NULL and undefined still bind as NULL', async () => {
    await db.execute(`delete from ${t}`);
    await db.execute(`insert into ${t} (id, ts, tt) values (?, ?, ?)`, [1, null, undefined]);
    expect(await db.query(`select ts, tt from ${t}`)).toEqual([{ TS: null, TT: null }]);
  });

  it('naive TIMESTAMP is unchanged: the Date’s local wall-clock', async () => {
    setTz('Europe/Paris');
    await db.execute(`set time zone 'UTC'`);
    await db.execute(`delete from ${t}`);
    await db.execute(`insert into ${t} (id, naive) values (?, ?)`, [1, new Date('2026-12-18T10:00:00Z')]);
    const [r] = await db.query<{ S: string }>(`select cast(naive as varchar(24)) as s from ${t}`);
    expect(r!.S).toBe('2026-12-18 11:00:00.0000'); // 10:00Z is 11:00 in Paris
  });

  it('an invalid Date fails in the driver', async () => {
    await expect(db.execute(`insert into ${t} (id, ts) values (?, ?)`, [9, new Date('nope')])).rejects.toThrow(/invalid Date/);
  });
});
