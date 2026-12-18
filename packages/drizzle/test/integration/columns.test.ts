import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql, sum } from 'drizzle-orm';
import { connect, type Attachment } from '@fast-firebird/core';
import {
  drizzle,
  firebirdTable,
  integer,
  numeric,
  decimal,
  doublePrecision,
  bigint,
  timestamp,
  date,
  time,
  blob,
  blobText,
  type FirebirdDatabase,
} from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, ddl, freshDb } from './env.js';

describe.each(FB_SERVERS)('drizzle Firebird column types on FB $version', ({ port, version }) => {
  let att: Attachment;
  let db: FirebirdDatabase<Record<string, never>>;

  const rows = firebirdTable(`DZ_TYPES_${version}`, {
    id: integer('ID').primaryKey(),
    price: numeric('PRICE', { precision: 9, scale: 2 }),
    ratio: doublePrecision('RATIO'),
    big: bigint('BIG', { mode: 'bigint' }),
    born: date('BORN'),
    wake: time('WAKE'),
    created: timestamp('CREATED'),
    payload: blob('PAYLOAD'),
    notes: blobText('NOTES'),
  });

  beforeAll(async () => {
    att = await freshDb(port);
    db = drizzle(att);
    await ddl(
      att,
      `recreate table DZ_TYPES_${version} (
        ID integer not null primary key,
        PRICE numeric(9,2),
        RATIO double precision,
        BIG bigint,
        BORN date,
        WAKE time,
        CREATED timestamp,
        PAYLOAD blob sub_type binary,
        NOTES blob sub_type text
      )`,
    );
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await att?.dropDatabase();
  });

  it('round-trips temporal, numeric, bigint and blob types', async () => {
    const born = new Date(1985, 2, 3);
    const wake = new Date(1970, 0, 1, 7, 30, 15, 250);
    const created = new Date(2024, 5, 15, 12, 34, 56, 789);
    const payload = Buffer.from([0, 1, 2, 250, 251, 252]);
    const notes = 'blob text with unicode: ação é € — ok';

    await db.insert(rows).values({
      id: 1,
      price: '1234.56',
      ratio: 0.5,
      big: 9007199254740993n,
      born,
      wake,
      created,
      payload,
      notes,
    });

    const [r] = await db.select().from(rows).where(eq(rows.id, 1));
    expect(r).toBeDefined();
    expect(r!.price).toBe('1234.56'); // exact decimal string, as over node-postgres
    expect(r!.ratio).toBe(0.5);
    expect(r!.big).toBe(9007199254740993n);
    expect((r!.born as Date).getFullYear()).toBe(1985);
    expect((r!.born as Date).getMonth()).toBe(2);
    const w = r!.wake as Date;
    expect([w.getHours(), w.getMinutes(), w.getSeconds(), w.getMilliseconds()]).toEqual([7, 30, 15, 250]);
    expect((r!.created as Date).toISOString()).toBe(created.toISOString());
    expect(Buffer.isBuffer(r!.payload)).toBe(true);
    expect(Buffer.compare(r!.payload as Buffer, payload)).toBe(0);
    expect(r!.notes).toBe(notes);
  });

  it('numeric()/decimal() return exact decimals; mode number/bigint convert from them', async () => {
    const money = firebirdTable(`DZ_MONEY_${version}`, {
      id: integer('ID').primaryKey(),
      big: numeric('BIG', { precision: 18, scale: 2 }),
      dec: decimal('AMOUNT', { precision: 18, scale: 4 }),
      asNum: numeric('AS_NUM', { precision: 9, scale: 2, mode: 'number' }),
      whole: numeric('WHOLE', { precision: 18, scale: 0, mode: 'bigint' }),
    });
    await ddl(
      att,
      `recreate table DZ_MONEY_${version} (ID integer not null primary key, BIG numeric(18,2), AMOUNT decimal(18,4), AS_NUM numeric(9,2), WHOLE numeric(18,0))`,
    );
    await db.insert(money).values({ id: 1, big: '-12345678901234567.89', dec: '0.0500', asNum: 10.5, whole: 9007199254740993n });
    const [r] = await db.select().from(money).where(eq(money.id, 1));
    expect(r).toEqual({ id: 1, big: '-12345678901234567.89', dec: '0.0500', asNum: 10.5, whole: 9007199254740993n });

    // Aggregates over NUMERIC come back exact too (sum() is typed string).
    const [s] = await db.select({ total: sum(money.big) }).from(money);
    expect(s!.total).toBe('-12345678901234567.89');

    // Raw db.execute keeps the connection's own decoding (number by default).
    const raw = await db.execute(sql`select BIG from DZ_MONEY_${sql.raw(String(version))}`);
    expect(typeof (raw.rows[0] as { BIG: unknown }).BIG).toBe('number');

    // Opt-out: the earlier behavior (core number, stringified by numeric()).
    const legacy = drizzle(att, { numerics: 'number' });
    const [l] = await legacy.select({ big: money.big }).from(money);
    expect(l!.big).toBe(String(-12345678901234567.89));
  });

  it("timestamp()/date()/time() stay Dates on a connection using dates: 'string'", async () => {
    const strAtt = await connect({ ...FB_BASE, port, database: att.options.database, dates: 'string' });
    try {
      const orm = drizzle(strAtt);
      const [r] = await orm.select({ born: rows.born, created: rows.created }).from(rows).where(eq(rows.id, 1));
      expect(r!.born).toBeInstanceOf(Date);
      expect(r!.created).toBeInstanceOf(Date);
    } finally {
      await strAtt.disconnect();
    }
  });

  it('reports the correct Firebird SQL types', () => {
    expect(rows.born.getSQLType()).toBe('date');
    expect(rows.wake.getSQLType()).toBe('time');
    expect(rows.created.getSQLType()).toBe('timestamp');
    expect(rows.payload.getSQLType()).toBe('blob sub_type binary');
    expect(rows.notes.getSQLType()).toBe('blob sub_type text');
  });
});

/**
 * A plain timestamp() column mapped onto TIMESTAMP WITH TIME ZONE (what
 * introspection emitted before withTimezone existed): a single-row insert
 * keeps the instant even when the app's and the session's zones differ.
 * Declared columns use timestamp(name, { withTimezone: true }) — see
 * tz-columns.test.ts.
 */
describe.each(FB_SERVERS.filter((s) => s.version >= 4))('drizzle Date into TIMESTAMP WITH TIME ZONE on FB $version', ({ port, version }) => {
  const originalTz = process.env.TZ;
  let att: Attachment;
  let db: FirebirdDatabase<Record<string, never>>;
  const events = firebirdTable(`DZ_TZ_${version}`, {
    id: integer('ID').primaryKey(),
    at: timestamp('HAPPENED_AT'),
  });

  beforeAll(async () => {
    process.env.TZ = 'Europe/Paris';
    att = await freshDb(port);
    db = drizzle(att);
    await ddl(att, `recreate table DZ_TZ_${version} (ID integer not null primary key, HAPPENED_AT timestamp with time zone)`);
    await att.execute(`set time zone 'UTC'`);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    await att?.dropDatabase();
  });

  it('insert then select round-trips the instant', async () => {
    const at = new Date('2026-12-18T10:00:00Z');
    await db.insert(events).values({ id: 1, at });
    const [r] = await db.select().from(events).where(eq(events.at, at));
    expect((r!.at as Date).toISOString()).toBe('2026-12-18T10:00:00.000Z');
  });
});
