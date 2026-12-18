import { describe, expect, it } from 'vitest';
import {
  WallTimeVal,
  ZonedTimeVal,
  formatDate,
  formatTime,
  formatTimeTz,
  formatTimestamp,
  formatTimestampTz,
  parseDateTimeString,
  temporalKind,
  temporalParam,
  wallToUtcFixedOffset,
} from '../../src/types/date-modes.js';
import { dateToDays } from '../../src/types/datetime.js';
import { zoneToTzId } from '../../src/types/zoned-date.js';

const tagged = (kind: string, fields: Record<string, unknown>): object => ({ [Symbol.toStringTag]: `Temporal.${kind}`, ...fields });

describe('date string formats (server cast-to-varchar shape)', () => {
  it('naive types', () => {
    expect(formatDate(dateToDays(1, 1, 2))).toBe('0001-01-02');
    expect(formatDate(dateToDays(9999, 12, 31))).toBe('9999-12-31');
    expect(formatTime(0)).toBe('00:00:00.0000');
    expect(formatTime(863_999_999)).toBe('23:59:59.9999');
    expect(formatTimestamp(dateToDays(2026, 3, 29), 5_400_1234 /* 01:30:00.1234 */)).toBe('2026-03-29 01:30:00.1234');
  });

  it('zoned types render the wall time in the stored zone', () => {
    const days = dateToDays(2026, 7, 1);
    // 09:00:00.1234 UTC = 10:00:00.1234 in Lisbon (WEST, +01:00).
    expect(formatTimestampTz(days, 324_001_234, zoneToTzId('Europe/Lisbon'))).toBe('2026-07-01 10:00:00.1234 Europe/Lisbon');
    // 23:00 UTC = 01:30 next day at +02:30.
    expect(formatTimestampTz(days, 828_000_000, zoneToTzId('+02:30'))).toBe('2026-07-02 01:30:00.0000 +02:30');
    expect(formatTimestampTz(days, 1, zoneToTzId('-03:00'))).toBe('2026-06-30 21:00:00.0001 -03:00');
    // TIME WITH TIME ZONE resolves region zones on 2020-01-01 (winter in New York: -05:00).
    expect(formatTimeTz(540_000_000 /* 15:00 UTC */, zoneToTzId('America/New_York'))).toBe('10:00:00.0000 America/New_York');
  });
});

describe('parseDateTimeString', () => {
  it.each([
    ['2026-12-18', { days: dateToDays(2026, 12, 18), fractions: null, zone: null }],
    ['10:00', { days: null, fractions: 360_000_000, zone: null }],
    ['10:00:00.5', { days: null, fractions: 360_005_000, zone: null }],
    ['2026-12-18 10:00:00.1234', { days: dateToDays(2026, 12, 18), fractions: 360_001_234, zone: null }],
    ['2026-12-18T10:00:00.1234Z', { days: dateToDays(2026, 12, 18), fractions: 360_001_234, zone: '+00:00' }],
    ['2026-12-18 10:00:00 Europe/Lisbon', { days: dateToDays(2026, 12, 18), fractions: 360_000_000, zone: 'Europe/Lisbon' }],
    ['10:00:00.0000 -03:30', { days: null, fractions: 360_000_000, zone: '-03:30' }],
  ])('%s', (s, out) => {
    expect(parseDateTimeString(s)).toEqual(out);
  });

  it.each(['tomorrow', '2026-02-30', '24:00', '10:60', '', '2026-12-18 10:00:00.12345'])('rejects %j', (s) => {
    expect(parseDateTimeString(s)).toBeNull();
  });

  it('fixed offsets convert to UTC; region zones are left to the server', () => {
    expect(wallToUtcFixedOffset(dateToDays(2026, 1, 1), 1, '-03:30')).toEqual({ days: dateToDays(2026, 1, 1), fractions: 126_000_001 });
    expect(wallToUtcFixedOffset(dateToDays(2026, 1, 1), 0, '+05:45')).toEqual({ days: dateToDays(2025, 12, 31), fractions: 657_000_000 });
    expect(wallToUtcFixedOffset(0, 0, 'Europe/Lisbon')).toBeNull();
  });
});

describe('Temporal parameters (duck-typed by Symbol.toStringTag: native or polyfill)', () => {
  const time = { hour: 1, minute: 30, second: 0, millisecond: 123, microsecond: 499, nanosecond: 999 };

  it('recognizes Temporal objects only', () => {
    expect(temporalKind(tagged('PlainDate', {}))).toBe('PlainDate');
    expect(temporalKind(new Date())).toBeNull();
    expect(temporalKind(Buffer.alloc(1))).toBeNull();
    expect(temporalKind('2026-01-01')).toBeNull();
  });

  it('Plain* → exact naive wire fields (sub-100 µs truncated)', () => {
    expect(temporalParam(tagged('PlainDate', { year: 2026, month: 3, day: 29 }), false, 0)).toEqual(
      new WallTimeVal('date', dateToDays(2026, 3, 29), 0),
    );
    expect(temporalParam(tagged('PlainTime', time), false, 0)).toEqual(new WallTimeVal('time', 0, 54_001_234));
    expect(temporalParam(tagged('PlainDateTime', { year: 2026, month: 3, day: 29, ...time }), true, 0)).toEqual(
      new WallTimeVal('timestamp', dateToDays(2026, 3, 29), 54_001_234),
    );
  });

  it('ZonedDateTime → UTC fields + zone id; to a naive column → its wall clock', () => {
    // 2026-07-01T10:00:00.1234+01:00[Europe/Lisbon] = 09:00:00.1234 UTC
    const ns = BigInt(Date.UTC(2026, 6, 1, 9)) * 1_000_000n + 123_400_000n;
    const zdt = tagged('ZonedDateTime', { epochNanoseconds: ns, timeZoneId: 'Europe/Lisbon', year: 2026, month: 7, day: 1, hour: 10, minute: 0, second: 0, millisecond: 123, microsecond: 400, nanosecond: 0 });
    expect(temporalParam(zdt, true, 0)).toEqual(new ZonedTimeVal(dateToDays(2026, 7, 1), 324_001_234, zoneToTzId('Europe/Lisbon')));
    expect(temporalParam(zdt, false, 0)).toEqual(new WallTimeVal('timestamp', dateToDays(2026, 7, 1), 360_001_234));
  });

  it('pre-1970 instants floor correctly; Instant binds as +00:00 and refuses naive columns', () => {
    const ns = -1n; // 1969-12-31T23:59:59.999999999Z → truncated to .9999
    expect(temporalParam(tagged('Instant', { epochNanoseconds: ns }), true, 0)).toEqual(
      new ZonedTimeVal(dateToDays(1969, 12, 31), 863_999_999, zoneToTzId('+00:00')),
    );
    expect(() => temporalParam(tagged('Instant', { epochNanoseconds: 0n }), false, 2)).toThrow(/Parameter 3: a Temporal.Instant has no wall clock/);
    expect(() => temporalParam(tagged('Duration', {}), false, 0)).toThrow(/Temporal.Duration cannot be bound/);
  });
});
