import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { connect, ZonedDate, type Attachment } from '@fast-firebird/core';
import {
  drizzle,
  firebirdTable,
  generateDrizzleSchema,
  integer,
  introspectDatabase,
  migrate,
  time,
  timestamp,
  type FirebirdDatabase,
} from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, freshDb } from './env.js';

/**
 * WITH TIME ZONE columns in the Drizzle layer (FB4+): `withTimezone: true`
 * declares the zoned SQL type, `mode` picks Date or ZonedDate, and
 * introspection emits the option.
 */
describe('timestamp()/time() withTimezone: SQL types (no server)', () => {
  const t = firebirdTable('TZ_DECL', {
    naive: timestamp('NAIVE'),
    ts: timestamp('TS', { withTimezone: true }),
    tsz: timestamp('TSZ', { withTimezone: true, mode: 'zoned' }),
    tt: time('TT', { withTimezone: true }),
    ttz: time('TTZ', { withTimezone: true, mode: 'zoned' }),
    plainTime: time('PT'),
  });

  it('getSQLType', () => {
    expect(t.naive.getSQLType()).toBe('timestamp');
    expect(t.ts.getSQLType()).toBe('timestamp with time zone');
    expect(t.tsz.getSQLType()).toBe('timestamp with time zone');
    expect(t.tt.getSQLType()).toBe('time with time zone');
    expect(t.ttz.getSQLType()).toBe('time with time zone');
    expect(t.plainTime.getSQLType()).toBe('time');
  });

  it('types: Date by default, ZonedDate in zoned mode', () => {
    expectTypeOf<(typeof t.$inferSelect)['ts']>().toEqualTypeOf<Date | null>();
    expectTypeOf<(typeof t.$inferSelect)['tsz']>().toEqualTypeOf<ZonedDate | null>();
    expectTypeOf<(typeof t.$inferInsert)['tsz']>().toEqualTypeOf<ZonedDate | null | undefined>();
    expectTypeOf<(typeof t.$inferSelect)['ttz']>().toEqualTypeOf<ZonedDate | null>();
  });

  it("mode 'zoned' without withTimezone is refused", () => {
    // @ts-expect-error — mode 'zoned' requires withTimezone: true
    expect(() => timestamp('X', { mode: 'zoned' })).toThrow(/requires withTimezone: true/);
  });
});

describe.each(FB_SERVERS.filter((s) => s.version >= 4))('WITH TIME ZONE columns on FB $version', ({ port, version }) => {
  const originalTz = process.env.TZ;
  let att: Attachment;
  let zonedAtt: Attachment;
  let db: FirebirdDatabase<Record<string, never>>;
  let zdb: FirebirdDatabase<Record<string, never>>;
  const name = `DZ_TZC_${version}`;
  const events = firebirdTable(name, {
    id: integer('ID').primaryKey(),
    at: timestamp('HAPPENED', { withTimezone: true }),
    tod: time('TOD', { withTimezone: true }),
  });
  const zonedEvents = firebirdTable(name, {
    id: integer('ID').primaryKey(),
    at: timestamp('HAPPENED', { withTimezone: true, mode: 'zoned' }),
    tod: time('TOD', { withTimezone: true, mode: 'zoned' }),
  });

  beforeAll(async () => {
    process.env.TZ = 'Europe/Paris';
    att = await freshDb(port);
    const database = (att as unknown as { options: { database: string } }).options.database;
    await ddl(att, `recreate table ${name} (ID integer not null primary key, HAPPENED timestamp with time zone, TOD time with time zone)`);
    zonedAtt = await connect({ ...FB_BASE, port, database, timeZones: 'zoned' });
    // Session zone differs from the app zone: the case that shifts instants
    // when a value travels zoneless.
    await att.execute(`set time zone 'America/Sao_Paulo'`);
    db = drizzle(att);
    zdb = drizzle(zonedAtt);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    await zonedAtt?.disconnect();
    await att?.dropDatabase();
  });

  it("mode 'date': a Date round-trips its instant, single and multi-row insert", async () => {
    const a = new Date('2026-12-18T10:00:00Z');
    const b = new Date('2026-07-01T23:30:00.123Z');
    await db.delete(events);
    await db.insert(events).values({ id: 1, at: a });
    // Multi-row insert casts each parameter to getSQLType(): with
    // withTimezone the cast is to `timestamp with time zone`, so the Date
    // keeps its instant (a plain timestamp() cast would go through the
    // session zone).
    await db.insert(events).values([
      { id: 2, at: b, tod: null },
      { id: 3, at: a, tod: null },
    ]);
    const rows = await db.select().from(events).orderBy(events.id);
    expect(rows.map((r) => r.at!.toISOString())).toEqual([a.toISOString(), b.toISOString(), a.toISOString()]);
    expect((await db.select().from(events).where(eq(events.at, b))).map((r) => r.id)).toEqual([2]);
  });

  it("mode 'date' stays Date on a timeZones: 'zoned' connection", async () => {
    const [r] = await drizzle(zonedAtt).select().from(events).where(eq(events.id, 1));
    expect(r!.at).toBeInstanceOf(Date);
    expect(r!.at!.toISOString()).toBe('2026-12-18T10:00:00.000Z');
    expect(r!.tod).toBeNull();
  });

  it("mode 'zoned' round-trips instant and zone", async () => {
    await zdb.delete(zonedEvents);
    const at = new ZonedDate(new Date('2026-07-13T14:30:00Z'), 'Europe/Lisbon');
    const tod = new ZonedDate(new Date('1970-01-01T08:15:00Z'), '+02:00');
    await zdb.insert(zonedEvents).values({ id: 1, at, tod });
    await zdb.insert(zonedEvents).values([
      { id: 2, at: new ZonedDate(new Date('2026-12-18T10:00:00Z'), 'Asia/Tokyo'), tod },
      { id: 3, at, tod },
    ]);
    const rows = await zdb.select().from(zonedEvents).orderBy(zonedEvents.id);
    expect(rows.map((r) => r.at!.toString())).toEqual([
      '2026-07-13T14:30:00.000Z[Europe/Lisbon]',
      '2026-12-18T10:00:00.000Z[Asia/Tokyo]',
      '2026-07-13T14:30:00.000Z[Europe/Lisbon]',
    ]);
    expect(rows.map((r) => r.tod!.toString())).toEqual(Array(3).fill('1970-01-01T08:15:00.000Z[+02:00]'));
  });

  it("mode 'zoned' through an 'instant' connection throws with guidance", async () => {
    await expect(db.select().from(zonedEvents).where(eq(zonedEvents.id, 1))).rejects.toThrow(/timeZones: 'zoned'/);
  });

  it('introspection emits withTimezone, and a migration-created zoned column is read back as such', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ff-tz-mig-'));
    try {
      await writeFile(
        join(dir, '0001_tz.sql'),
        `create table MIG_TZ_${version} (id integer not null primary key, ts timestamp with time zone, tt time with time zone, naive timestamp);`,
      );
      expect((await migrate(att, { migrationsFolder: dir })).applied).toEqual(['0001_tz.sql']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const tables = await introspectDatabase(att);
    const mig = tables.find((t) => t.name === `MIG_TZ_${version}`)!;
    const byName = Object.fromEntries(mig.columns.map((c) => [c.name, c]));
    expect(byName.TS!.sqlType).toBe('TIMESTAMP WITH TIME ZONE');
    expect(byName.TS!.builder).toBe(`timestamp('TS', { withTimezone: true })`);
    expect(byName.TT!.builder).toBe(`time('TT', { withTimezone: true })`);
    expect(byName.NAIVE!.builder).toBe(`timestamp('NAIVE')`);
    const code = generateDrizzleSchema([mig]);
    expect(code).toContain(`ts: timestamp('TS', { withTimezone: true }),`);
    expect(code).toContain(`tt: time('TT', { withTimezone: true }),`);

    // The generated declaration matches the server's column type.
    const generated = firebirdTable(`MIG_TZ_${version}`, {
      id: integer('ID').primaryKey(),
      ts: timestamp('TS', { withTimezone: true }),
      tt: time('TT', { withTimezone: true }),
      naive: timestamp('NAIVE'),
    });
    const [f] = await att.query<{ T: number }>(
      `select f.rdb$field_type as t from rdb$relation_fields rf join rdb$fields f on f.rdb$field_name = rf.rdb$field_source
        where rf.rdb$relation_name = 'MIG_TZ_${version}' and rf.rdb$field_name = 'TS'`,
    );
    expect(f!.T).toBe(29); // timestamp with time zone
    expect(generated.ts.getSQLType()).toBe('timestamp with time zone');
    const at = new Date('2026-03-29T01:30:00Z');
    await db.insert(generated).values([1, 2].map((id) => ({ id, ts: at, tt: null, naive: null })));
    expect((await db.select().from(generated)).map((r) => r.ts!.toISOString())).toEqual([at.toISOString(), at.toISOString()]);
  });
});
