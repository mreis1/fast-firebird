import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { connect, createPool, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, freshDb } from './env.js';

/**
 * `sessionTimeZone` (isc_dpb_session_time_zone, FB4+): the zone the server
 * uses for naive ⇄ zoned conversions and LOCALTIMESTAMP. Without it the
 * session runs in the server's OS zone.
 */
const ZONE_SQL = `select rdb$get_context('SYSTEM','SESSION_TIMEZONE') as z from rdb$database`;
const originalTz = process.env.TZ;
const restoreTz = () => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
};

describe.each(FB_SERVERS.filter((s) => s.version >= 4))('sessionTimeZone, Firebird $version', ({ port, version }) => {
  let db: Attachment;
  let database: string;
  const t = `T_STZ_${version}`;

  beforeAll(async () => {
    db = await freshDb(port);
    database = (db as any).options.database;
    await ddl(db, `recreate table ${t} (id integer not null primary key, ts timestamp with time zone)`);
  }, HOOK_TIMEOUT);

  afterEach(restoreTz);

  afterAll(async () => {
    restoreTz();
    await db?.dropDatabase();
  });

  const zoneOf = async (c: Attachment) => ((await c.query<{ Z: string }>(ZONE_SQL))[0]!.Z);

  it.each(['Asia/Tokyo', 'America/Sao_Paulo', '+02:00', '-03:30'])('%s is the session zone, LOCALTIMESTAMP follows it', async (zone) => {
    const c = await connect({ ...FB_BASE, port, database, sessionTimeZone: zone });
    try {
      expect(await zoneOf(c)).toBe(zone);
      // LOCALTIMESTAMP is CURRENT_TIMESTAMP's wall clock in the session zone.
      const [r] = await c.query<{ D: number }>(
        `select datediff(minute from cast(current_timestamp at time zone '${zone}' as timestamp) to localtimestamp) as d from rdb$database`,
      );
      expect(Math.abs(r!.D)).toBeLessThanOrEqual(1);
      // And it differs from the UTC wall clock by the zone's offset.
      const [u] = await c.query<{ S: string }>(`select cast(current_timestamp at time zone '${zone}' as varchar(60)) as s from rdb$database`);
      expect(u!.S.trim().endsWith(zone)).toBe(true);
    } finally {
      await c.disconnect();
    }
  });

  it('names are matched case-insensitively and sent in canonical spelling', async () => {
    const c = await connect({ ...FB_BASE, port, database, sessionTimeZone: 'europe/lisbon' });
    try {
      expect(await zoneOf(c)).toBe('Europe/Lisbon');
    } finally {
      await c.disconnect();
    }
  });

  it("'auto' uses the process zone (process.env.TZ = Asia/Tokyo)", async () => {
    process.env.TZ = 'Asia/Tokyo';
    const c = await connect({ ...FB_BASE, port, database, sessionTimeZone: 'auto' });
    try {
      expect(await zoneOf(c)).toBe('Asia/Tokyo');
    } finally {
      await c.disconnect();
    }
  });

  it('unknown zone fails before connecting, naming the zone', async () => {
    await expect(connect({ ...FB_BASE, port, database, sessionTimeZone: 'Nowhere/Bogus' })).rejects.toThrow(/unknown time zone 'Nowhere\/Bogus'/);
  });

  it('survives reconnect()', async () => {
    const c = await connect({ ...FB_BASE, port, database, sessionTimeZone: 'Asia/Kolkata' });
    try {
      await c.execute(`set time zone 'UTC'`);
      expect(await zoneOf(c)).toBe('UTC');
      await c.reconnect();
      expect(await zoneOf(c)).toBe('Asia/Kolkata');
    } finally {
      await c.disconnect();
    }
  });

  it('every pooled connection gets it', async () => {
    const pool = await createPool({ ...FB_BASE, port, database, sessionTimeZone: 'Pacific/Auckland', max: 2 });
    try {
      const a = await pool.acquire();
      const b = await pool.acquire();
      expect([await zoneOf(a), await zoneOf(b)]).toEqual(['Pacific/Auckland', 'Pacific/Auckland']);
      pool.release(a);
      pool.release(b);
    } finally {
      await pool.close();
    }
  });

  it("SET BIND OF TIME ZONE TO LEGACY + 'auto': a Date written into a TZ column keeps its instant", async () => {
    process.env.TZ = 'Asia/Tokyo';
    const value = new Date('2026-12-18T10:00:00Z');
    const writeLegacy = async (sessionTimeZone: string | undefined) => {
      const c = await connect({ ...FB_BASE, port, database, sessionTimeZone });
      try {
        await c.execute('set bind of time zone to legacy');
        await c.execute(`delete from ${t}`);
        // Under LEGACY the parameter is described as naive TIMESTAMP: the
        // driver sends the Date's local wall clock (19:00 Tokyo), and the
        // server reads it in the session zone.
        await c.execute(`insert into ${t} (id, ts) values (?, ?)`, [1, value]);
      } finally {
        await c.disconnect();
      }
      const [r] = await db.query<{ S: string }>(`select cast(ts at time zone '+00:00' as varchar(48)) as s from ${t}`);
      return r!.S.trim();
    };
    expect(await writeLegacy('auto')).toBe('2026-12-18 10:00:00.0000 +00:00');
    // Control: a session zone other than the app's shifts the instant —
    // the case sessionTimeZone exists for.
    expect(await writeLegacy('UTC')).toBe('2026-12-18 19:00:00.0000 +00:00');
  });

  it('cast(ts_tz as timestamp) gives the wall clock in the session zone', async () => {
    const c = await connect({ ...FB_BASE, port, database, sessionTimeZone: 'America/New_York' });
    try {
      const [r] = await c.query<{ S: string }>(
        `select cast(cast(timestamp '2026-12-18 10:00:00 UTC' as timestamp) as varchar(24)) as s from rdb$database`,
      );
      expect(r!.S).toBe('2026-12-18 05:00:00.0000');
    } finally {
      await c.disconnect();
    }
  });
});

describe.each(FB_SERVERS.filter((s) => s.version === 3))('sessionTimeZone on Firebird $version', ({ port }) => {
  it('is ignored by the server: attach succeeds and queries run', async () => {
    const c = await connect({ ...FB_BASE, port, sessionTimeZone: 'Asia/Tokyo' });
    try {
      expect(await c.query('select 1 as x from rdb$database')).toEqual([{ X: 1 }]);
    } finally {
      await c.disconnect();
    }
  });
});
