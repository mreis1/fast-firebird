import { afterAll, describe, expect, it } from 'vitest';
import { dateToDays, decodeLocalDate, decodeTimestamp, encodeDateOnly, encodeTimestamp } from '../../src/types/datetime.js';

const originalTz = process.env.TZ;
const HOUR = 36_000_000; // 1/10000 s

/** Local wall-clock rendering, independent of the zone's offset. */
const wall = (d: Date): string => {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getFullYear(), 4)}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

// CI runs in UTC, where none of this can fail — so each case sets its zone.
describe.each(['UTC', 'Europe/Lisbon', 'America/New_York', 'Australia/Lord_Howe', 'America/Sao_Paulo'])(
  'TIMESTAMP is wall-clock time in %s',
  (tz) => {
    afterAll(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    it('reads noon as noon on every day of the year, and round-trips', () => {
      process.env.TZ = tz;
      for (const year of [2018, 2026]) {
        const first = dateToDays(year, 1, 1);
        for (let i = 0; i < 365; i++) {
          const day = new Date(Date.UTC(year, 0, 1 + i)).toISOString().slice(0, 10);
          const read = decodeTimestamp(first + i, 12 * HOUR + 1230);
          expect(wall(read)).toBe(`${day} 12:00:00.123`);
          expect(encodeTimestamp(read)).toEqual({ days: first + i, fractions: 12 * HOUR + 1230 });
        }
      }
    });

    it('reads every unambiguous hour of the DST-change days correctly', () => {
      process.env.TZ = tz;
      for (const [m, d] of [[3, 29], [10, 25], [3, 8], [11, 1], [4, 5], [10, 4]] as const) {
        const days = dateToDays(2026, m, d);
        for (let h = 4; h < 24; h++) {
          const read = decodeTimestamp(days, h * HOUR);
          expect([read.getDate(), read.getHours()]).toEqual([d, h]);
        }
      }
    });

    it('keeps years before 100 (not 19xx)', () => {
      process.env.TZ = tz;
      const days = dateToDays(50, 3, 1);
      expect(days).toBeLessThan(dateToDays(1900, 1, 1));
      expect(decodeTimestamp(days, 12 * HOUR).getFullYear()).toBe(50);
      expect(decodeLocalDate(days).getFullYear()).toBe(50);
      expect(encodeDateOnly(decodeLocalDate(days))).toBe(days);
    });

    it('DATE reads as the same calendar day', () => {
      process.env.TZ = tz;
      const first = dateToDays(2018, 1, 1);
      for (let i = 0; i < 365; i++) expect(encodeDateOnly(decodeLocalDate(first + i))).toBe(first + i);
    });
  },
);
