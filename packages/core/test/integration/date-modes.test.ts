import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, freshDb } from './env.js';

/**
 * `dates: 'string' | 'temporal'`: exact date/time values (1/10000 s, wall
 * clock as stored) that bind back unchanged. The process runs in
 * Europe/Lisbon so DST-change wall times are in play: on 2026-03-29 01:30
 * does not exist locally, on 2026-10-25 01:30 happens twice.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Temporal = (globalThis as any).Temporal;

const NAIVE = `select
  date '0001-01-02' as d,
  time '01:02:03.4567' as t,
  timestamp '2026-03-29 01:30:00.1234' as gap,
  timestamp '2026-10-25 01:30:00.0001' as fold,
  timestamp '9999-12-31 23:59:59.9999' as maxts
from rdb$database`;

const ZONED = `select
  timestamp '2026-07-01 10:00:00.1234 Europe/Lisbon' as tz_region,
  timestamp '2026-01-01 00:00:00.0001 -03:30' as tz_offset,
  time '10:00:00.5 Europe/Lisbon' as tt_region,
  time '23:59:59.9999 +05:45' as tt_offset
from rdb$database`;

const TYPES: Record<string, string> = {
  D: 'date',
  T: 'time',
  GAP: 'timestamp',
  FOLD: 'timestamp',
  MAXTS: 'timestamp',
  TZ_REGION: 'timestamp with time zone',
  TZ_OFFSET: 'timestamp with time zone',
  TT_REGION: 'time with time zone',
  TT_OFFSET: 'time with time zone',
};

/** Feed each value back as a parameter; the server renders what it received. */
async function echo(db: Attachment, row: Record<string, unknown>): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(row)) {
    const [b] = await db.query<{ S: string }>(`select cast(cast(? as ${TYPES[k]}) as varchar(60)) as s from rdb$database`, [v as never]);
    out[k] = b!.S;
  }
  return out;
}

describe.each(FB_SERVERS)('dates modes on Firebird $version', ({ port, version }) => {
  const originalTz = process.env.TZ;
  let str: Attachment;
  let def: Attachment;
  let own: Attachment;
  let ownPath = '';
  beforeAll(async () => {
    process.env.TZ = 'Europe/Lisbon';
    str = await connect({ ...FB_BASE, port, dates: 'string' });
    def = await connect({ ...FB_BASE, port });
    own = await freshDb(port, { dates: 'string' });
    ownPath = own.options.database;
    const zoned = version >= 4 ? ', TSZ timestamp with time zone, TTZ time with time zone' : '';
    await ddl(own, `recreate table DM (ID integer not null primary key, D date, T time, TS timestamp${zoned})`);
  }, HOOK_TIMEOUT);
  afterAll(async () => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    await Promise.all([str?.disconnect(), def?.disconnect()]);
    await own?.dropDatabase();
  });

  it("'string' matches the server's own cast(… as varchar), 100 µs and DST wall times included", async () => {
    const [r] = await str.query(NAIVE);
    expect(r).toEqual({
      D: '0001-01-02',
      T: '01:02:03.4567',
      GAP: '2026-03-29 01:30:00.1234',
      FOLD: '2026-10-25 01:30:00.0001',
      MAXTS: '9999-12-31 23:59:59.9999',
    });
    const [cast] = await str.query(
      "select cast(timestamp '2026-03-29 01:30:00.1234' as varchar(30)) as s, cast(time '01:02:03.4567' as varchar(20)) as t from rdb$database",
    );
    expect(cast).toEqual({ S: r!.GAP, T: r!.T });
    // The same wall time is unrepresentable as a local Date: JS moves it.
    const [dr] = await def.query<{ GAP: Date }>(NAIVE);
    expect(dr!.GAP.getHours()).toBe(2);
  });

  it("'string' values bind back exactly (read-then-write)", async () => {
    const [r] = await str.query<Record<string, unknown>>(NAIVE);
    expect(await echo(str, r!)).toEqual(r);
  });

  it.runIf(version >= 4)("'string' zoned values: wall time in the stored zone + zone, and back (FB4+)", async () => {
    const [r] = await str.query<Record<string, unknown>>(ZONED);
    expect(r).toEqual({
      TZ_REGION: '2026-07-01 10:00:00.1234 Europe/Lisbon',
      TZ_OFFSET: '2026-01-01 00:00:00.0001 -03:30',
      TT_REGION: '10:00:00.5000 Europe/Lisbon',
      TT_OFFSET: '23:59:59.9999 +05:45',
    });
    const [cast] = await str.query("select cast(timestamp '2026-07-01 10:00:00.1234 Europe/Lisbon' as varchar(60)) as s from rdb$database");
    expect(cast!.S).toBe(r!.TZ_REGION);
    expect(await echo(str, r!)).toEqual(r);
  });

  it('per-query override, on a cached statement, then back', async () => {
    const sql = "select timestamp '2026-03-29 01:30:00.1234' as ts, cast(1.5 as numeric(9,2)) as n from rdb$database";
    expect((await def.query(sql))[0]!.TS).toBeInstanceOf(Date);
    expect((await def.query(sql, [], { dates: 'string' }))[0]).toEqual({ TS: '2026-03-29 01:30:00.1234', N: 1.5 });
    expect((await def.query(sql, [], { dates: 'string', numerics: 'string' }))[0]).toEqual({ TS: '2026-03-29 01:30:00.1234', N: '1.50' });
    expect((await def.query(sql))[0]!.TS).toBeInstanceOf(Date);
    expect((await str.query(sql, [], { dates: 'date' }))[0]!.TS).toBeInstanceOf(Date);
  });

  it('table round trip at 100 µs: execute and stream', async () => {
    await own.execute('delete from DM');
    const zoned = version >= 4;
    const cols = zoned ? 'ID, D, T, TS, TSZ, TTZ' : 'ID, D, T, TS';
    const vals = ['2026-10-25', '01:30:00.0007', '2026-10-25 01:30:00.0007', ...(zoned ? ['2026-10-25 01:30:00.0007 Europe/Lisbon', '12:00:00.0001 -01:00'] : [])];
    await own.execute(`insert into DM (${cols}) values (${cols.split(',').map(() => '?').join(', ')})`, [1, ...vals]);
    const [r] = await own.query<Record<string, unknown>>(`select ${cols} from DM`);
    expect(Object.values(r!).slice(1)).toEqual(vals);
    // Write the read values into a second row, compare server-side.
    await own.execute(`insert into DM (${cols}) select 2, ${cols.split(', ').slice(1).map(() => '?').join(', ')} from rdb$database`, Object.values(r!).slice(1) as never[]);
    const [same] = await own.query<{ N: number }>(
      `select count(*) as n from DM a join DM b on a.ID = 1 and b.ID = 2 and a.D = b.D and a.T = b.T and a.TS = b.TS${zoned ? ' and a.TSZ = b.TSZ and a.TTZ = b.TTZ' : ''}`,
    );
    expect(same!.N).toBe(1);
    const streamed: unknown[] = [];
    for await (const row of own.queryStream('select TS from DM order by ID')) streamed.push(row.TS);
    expect(streamed).toEqual(['2026-10-25 01:30:00.0007', '2026-10-25 01:30:00.0007']);
  });

  it.runIf(version >= 4)('executeBatch accepts the string forms (FB4+)', async () => {
    await own.execute('delete from DM');
    const res = await own.executeBatch('insert into DM (ID, D, T, TS, TSZ, TTZ) values (?, ?, ?, ?, ?, ?)', [
      [1, '2026-03-29', '01:30:00.1234', '2026-03-29 01:30:00.1234', '2026-03-29 01:30:00.1234 +02:00', '10:00:00.0001 Z'],
      [2, '0001-01-01', '23:59:59.9999', '9999-12-31T23:59:59.9999', '2026-07-01T10:00:00.5-03:00', '10:00 +05:45'],
    ]);
    expect(res.errors).toEqual([]);
    const rows = await own.query('select D, T, TS, TSZ, TTZ from DM order by ID');
    expect(rows).toEqual([
      { D: '2026-03-29', T: '01:30:00.1234', TS: '2026-03-29 01:30:00.1234', TSZ: '2026-03-29 01:30:00.1234 +02:00', TTZ: '10:00:00.0001 +00:00' },
      { D: '0001-01-01', T: '23:59:59.9999', TS: '9999-12-31 23:59:59.9999', TSZ: '2026-07-01 10:00:00.5000 -03:00', TTZ: '10:00:00.0000 +05:45' },
    ]);
    await expect(
      own.executeBatch('insert into DM (ID, TSZ) values (?, ?)', [[3, '2026-07-01 10:00:00 Europe/Lisbon']]),
    ).rejects.toThrow(/region zone/);
    await expect(own.executeBatch('insert into DM (ID, TS) values (?, ?)', [[3, 'tomorrow']])).rejects.toThrow(/cannot read 'tomorrow'/);
  });

  it("'temporal' without a Temporal API: clear error at connect and per query", async () => {
    const g = globalThis as { Temporal?: unknown };
    const saved = g.Temporal;
    delete g.Temporal;
    try {
      await expect(connect({ ...FB_BASE, port, dates: 'temporal' })).rejects.toThrow(/needs the Temporal API/);
      await expect(def.query('select current_date from rdb$database', [], { dates: 'temporal' })).rejects.toThrow(/needs the Temporal API/);
      // The connection is still usable.
      expect((await def.query('select 1 as one from rdb$database'))[0]).toEqual({ ONE: 1 });
    } finally {
      if (saved !== undefined) g.Temporal = saved;
    }
  });

  describe.runIf(Temporal)('Temporal (runtime has globalThis.Temporal)', () => {
    let tmp: Attachment;
    beforeAll(async () => {
      tmp = await connect({ ...FB_BASE, port, dates: 'temporal' });
    }, HOOK_TIMEOUT);
    afterAll(async () => {
      await tmp?.disconnect();
    });

    it('naive types → Plain*, exact, and back', async () => {
      const [r] = await tmp.query<Record<string, { toString(): string }>>(NAIVE);
      expect(Object.fromEntries(Object.entries(r!).map(([k, v]) => [k, `${v[Symbol.toStringTag as never]} ${v.toString()}`]))).toEqual({
        D: 'Temporal.PlainDate 0001-01-02',
        T: 'Temporal.PlainTime 01:02:03.4567',
        GAP: 'Temporal.PlainDateTime 2026-03-29T01:30:00.1234',
        FOLD: 'Temporal.PlainDateTime 2026-10-25T01:30:00.0001',
        MAXTS: 'Temporal.PlainDateTime 9999-12-31T23:59:59.9999',
      });
      expect(await echo(tmp, r!)).toEqual({
        D: '0001-01-02',
        T: '01:02:03.4567',
        GAP: '2026-03-29 01:30:00.1234',
        FOLD: '2026-10-25 01:30:00.0001',
        MAXTS: '9999-12-31 23:59:59.9999',
      });
    });

    it.runIf(version >= 4)('zoned types → ZonedDateTime with the stored zone, and back (FB4+)', async () => {
      const [r] = await tmp.query<Record<string, { toString(): string }>>(ZONED);
      expect(Object.fromEntries(Object.entries(r!).map(([k, v]) => [k, v.toString()]))).toEqual({
        TZ_REGION: '2026-07-01T10:00:00.1234+01:00[Europe/Lisbon]',
        TZ_OFFSET: '2026-01-01T00:00:00.0001-03:30[-03:30]',
        // TIME WITH TIME ZONE: anchored on Firebird's base date (2020-01-01 UTC).
        TT_REGION: '2020-01-01T10:00:00.5+00:00[Europe/Lisbon]',
        TT_OFFSET: '2020-01-01T23:59:59.9999+05:45[+05:45]',
      });
      expect(await echo(tmp, r!)).toEqual({
        TZ_REGION: '2026-07-01 10:00:00.1234 Europe/Lisbon',
        TZ_OFFSET: '2026-01-01 00:00:00.0001 -03:30',
        TT_REGION: '10:00:00.5000 Europe/Lisbon',
        TT_OFFSET: '23:59:59.9999 +05:45',
      });
      // An Instant binds as UTC (+00:00), like a Date.
      const [i] = await tmp.query<{ S: string }>(
        'select cast(cast(? as timestamp with time zone) as varchar(60)) as s from rdb$database',
        [Temporal.Instant.from('2026-07-01T10:00:00.0001Z')],
      );
      expect(i!.S).toBe('2026-07-01 10:00:00.0001 +00:00');
    });

    it.runIf(version >= 4)('executeBatch binds Temporal values exactly (FB4+)', async () => {
      await own.execute('delete from DM');
      const res = await own.executeBatch('insert into DM (ID, D, T, TS, TSZ, TTZ) values (?, ?, ?, ?, ?, ?)', [
        [
          1,
          Temporal.PlainDate.from('2026-03-29'),
          Temporal.PlainTime.from('01:30:00.1234'),
          Temporal.PlainDateTime.from('2026-03-29T01:30:00.1234'),
          Temporal.ZonedDateTime.from('2026-07-01T10:00:00.1234[Europe/Lisbon]'),
          Temporal.ZonedDateTime.from('2020-01-01T10:00:00.0001+05:45[+05:45]'),
        ],
      ]);
      expect(res.errors).toEqual([]);
      expect(await own.query('select D, T, TS, TSZ, TTZ from DM')).toEqual([
        { D: '2026-03-29', T: '01:30:00.1234', TS: '2026-03-29 01:30:00.1234', TSZ: '2026-07-01 10:00:00.1234 Europe/Lisbon', TTZ: '10:00:00.0001 +05:45' },
      ]);
    });
  });
});
