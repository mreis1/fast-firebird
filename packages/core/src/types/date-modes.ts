/**
 * Date/time values without JS `Date`: the `dates: 'string' | 'temporal'`
 * connection modes, and the parameter values that bind them back.
 *
 * A JS `Date` holds milliseconds (Firebird keeps 1/10000 s) and is an
 * instant, so a naive TIMESTAMP becomes "local wall-clock in the process
 * zone" — which cannot represent a wall time that a DST change skips, and
 * picks one of two for a repeated one. Strings and Temporal Plain* values
 * carry the wall-clock fields exactly, at full 100 µs precision.
 *
 * String formats are the server's own `cast(… as varchar)` output:
 *   DATE                       '2026-12-18'
 *   TIME                       '10:00:00.1234'
 *   TIMESTAMP                  '2026-12-18 10:00:00.1234'
 *   TIME WITH TIME ZONE        '10:00:00.1234 Europe/Lisbon' | '… +02:00'
 *   TIMESTAMP WITH TIME ZONE   '2026-12-18 10:00:00.1234 Europe/Lisbon'
 * (wall-clock time in the stored zone, then the zone name or offset).
 */
import { FirebirdError } from '../api/errors.js';
import { dateToDays } from './datetime.js';
import { tzIdToZone, zoneToTzId } from './zoned-date.js';

export type DatesMode = 'date' | 'string' | 'temporal';

/** Days between 1898-11-17 (Firebird day 0) and 1970-01-01. */
const EPOCH_DIFF_DAYS = 40_587;
const MS_PER_DAY = 86_400_000;
/** 1/10000-second fractions per day. */
const FRAC_PER_DAY = 864_000_000;
/**
 * Firebird anchors TIME WITH TIME ZONE on 2020-01-01 to resolve region
 * zones (TimeZoneUtil::TIME_TZ_BASE_DATE): `time '10:00 America/New_York'`
 * is 15:00 UTC all year.
 */
export const TIME_TZ_BASE_DAYS = 58_849;

// ── Temporal access (no dependency: the runtime's or a user polyfill) ──────

/* eslint-disable @typescript-eslint/no-explicit-any */
type TemporalNs = any;

/** The global Temporal namespace, or null. */
export function temporalOrNull(): TemporalNs | null {
  return (globalThis as any).Temporal ?? null;
}

/** The global Temporal namespace; throws a clear error when absent. */
export function requireTemporal(): TemporalNs {
  const T = temporalOrNull();
  if (!T) {
    throw new FirebirdError(
      "dates: 'temporal' needs the Temporal API (globalThis.Temporal). This runtime has none: " +
        'use a Node.js version that ships it (Node 22/24 only behind --harmony-temporal), or assign a polyfill ' +
        "to globalThis.Temporal before connecting, or use dates: 'string'.",
    );
  }
  return T;
}

/** 'PlainDate' for a Temporal.PlainDate (native or polyfill), else null. */
export function temporalKind(v: unknown): string | null {
  if (typeof v !== 'object' || v === null) return null;
  const tag = (v as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag];
  return typeof tag === 'string' && tag.startsWith('Temporal.') ? tag.slice(9) : null;
}

// ── Calendar helpers ───────────────────────────────────────────────────────

const p2 = (n: number): string => (n < 10 ? `0${n}` : String(n));
const p4 = (n: number): string => String(n).padStart(4, '0');

interface Civil {
  y: number;
  m: number;
  d: number;
}

function civil(days: number): Civil {
  const u = new Date((days - EPOCH_DIFF_DAYS) * MS_PER_DAY);
  return { y: u.getUTCFullYear(), m: u.getUTCMonth() + 1, d: u.getUTCDate() };
}

interface Clock {
  h: number;
  mi: number;
  s: number;
  /** 1/10000 s within the second, 0..9999. */
  f: number;
}

function clock(fractions: number): Clock {
  const secs = Math.floor(fractions / 10_000);
  return { h: Math.floor(secs / 3600), mi: Math.floor(secs / 60) % 60, s: secs % 60, f: fractions % 10_000 };
}

const fmtYmd = (c: Civil): string => `${p4(c.y)}-${p2(c.m)}-${p2(c.d)}`;
const fmtHms = (c: Clock): string => `${p2(c.h)}:${p2(c.mi)}:${p2(c.s)}.${String(c.f).padStart(4, '0')}`;

export const formatDate = (days: number): string => fmtYmd(civil(days));
export const formatTime = (fractions: number): string => fmtHms(clock(fractions));
export const formatTimestamp = (days: number, fractions: number): string =>
  `${fmtYmd(civil(days))} ${fmtHms(clock(fractions))}`;

// ── Wall clock in a stored zone ────────────────────────────────────────────

const OFFSET_RE = /^([+-])(\d{2}):(\d{2})$/;
const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(zone: string): Intl.DateTimeFormat {
  let f = zoneFormatters.get(zone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        era: 'short',
      });
    } catch {
      throw new FirebirdError(`Cannot render time zone '${zone}': this runtime's Intl does not know it`);
    }
    zoneFormatters.set(zone, f);
  }
  return f;
}

/**
 * UTC (days, fractions) → wall-clock (days, fractions) in `zone`. Offsets
 * are arithmetic; region zones go through Intl (full ICU tzdata in Node).
 * Zone offsets are whole minutes, so the sub-second part never changes.
 */
function toWall(days: number, fractions: number, zone: string): { days: number; fractions: number } {
  const off = OFFSET_RE.exec(zone);
  let shiftFrac: number;
  if (off) {
    shiftFrac = (off[1] === '-' ? -1 : 1) * (Number(off[2]) * 60 + Number(off[3])) * 600_000;
  } else {
    const utcMs = (days - EPOCH_DIFF_DAYS) * MS_PER_DAY + Math.floor(fractions / 10_000) * 1000;
    const parts = zoneFormatter(zone).formatToParts(utcMs);
    const get = (t: string): number => Number(parts.find((p) => p.type === t)!.value);
    let y = get('year');
    if (parts.find((p) => p.type === 'era')?.value === 'BC') y = 1 - y;
    const wallDays = dateToDays(y, get('month'), get('day'));
    const wallSecs = get('hour') * 3600 + get('minute') * 60 + get('second');
    const utcSecs = Math.floor(fractions / 10_000);
    shiftFrac = ((wallDays - days) * 86_400 + wallSecs - utcSecs) * 10_000;
  }
  let f = fractions + shiftFrac;
  let d = days;
  while (f < 0) {
    f += FRAC_PER_DAY;
    d--;
  }
  while (f >= FRAC_PER_DAY) {
    f -= FRAC_PER_DAY;
    d++;
  }
  return { days: d, fractions: f };
}

export function formatTimestampTz(days: number, fractions: number, tzId: number): string {
  const zone = tzIdToZone(tzId);
  const w = toWall(days, fractions, zone);
  return `${formatTimestamp(w.days, w.fractions)} ${zone}`;
}

export function formatTimeTz(fractions: number, tzId: number): string {
  const zone = tzIdToZone(tzId);
  const w = toWall(TIME_TZ_BASE_DAYS, fractions, zone);
  return `${formatTime(w.fractions)} ${zone}`;
}

// ── Temporal values ────────────────────────────────────────────────────────

export function temporalDate(T: TemporalNs, days: number): unknown {
  const c = civil(days);
  return new T.PlainDate(c.y, c.m, c.d);
}

export function temporalTime(T: TemporalNs, fractions: number): unknown {
  const c = clock(fractions);
  return new T.PlainTime(c.h, c.mi, c.s, Math.floor(c.f / 10), (c.f % 10) * 100, 0);
}

export function temporalDateTime(T: TemporalNs, days: number, fractions: number): unknown {
  const d = civil(days);
  const c = clock(fractions);
  return new T.PlainDateTime(d.y, d.m, d.d, c.h, c.mi, c.s, Math.floor(c.f / 10), (c.f % 10) * 100, 0);
}

/** UTC (days, fractions) + stored zone → Temporal.ZonedDateTime (exact, zone kept). */
export function temporalZoned(T: TemporalNs, days: number, fractions: number, tzId: number): unknown {
  const zone = tzIdToZone(tzId);
  const ns = BigInt(days - EPOCH_DIFF_DAYS) * 86_400_000_000_000n + BigInt(fractions) * 100_000n;
  try {
    return T.Instant.fromEpochNanoseconds(ns).toZonedDateTimeISO(zone);
  } catch (err) {
    throw new FirebirdError(`Cannot build a Temporal.ZonedDateTime in zone '${zone}': ${(err as Error).message}`);
  }
}

// ── Parameter side ─────────────────────────────────────────────────────────

/**
 * A timezone-naive date/time parameter with exact fields: bound as
 * blr_sql_date / blr_sql_time / blr_timestamp. Produced from Temporal
 * Plain* values and from date strings in batches.
 */
export class WallTimeVal {
  constructor(
    readonly kind: 'date' | 'time' | 'timestamp',
    readonly days: number,
    readonly fractions: number,
  ) {}
}

/** A WITH TIME ZONE parameter with exact fields: UTC (days, fractions) + zone id. */
export class ZonedTimeVal {
  constructor(
    readonly days: number,
    readonly fractions: number,
    readonly tzId: number,
  ) {}
}

const TZ_ID_UTC_OFFSET = 1439; // '+00:00'

/** Temporal.PlainTime-like fields → 1/10000 s (sub-100 µs truncated). */
function fieldsToFractions(t: { hour: number; minute: number; second: number; millisecond: number; microsecond: number }): number {
  return (t.hour * 3600 + t.minute * 60 + t.second) * 10_000 + t.millisecond * 10 + Math.floor(t.microsecond / 100);
}

/** Epoch nanoseconds → UTC (days, fractions), sub-100 µs truncated toward the past. */
function nsToUtc(ns: bigint): { days: number; fractions: number } {
  const frac = ns >= 0n ? ns / 100_000n : -((-ns + 99_999n) / 100_000n);
  const perDay = BigInt(FRAC_PER_DAY);
  let day = frac / perDay;
  let rem = frac % perDay;
  if (rem < 0n) {
    rem += perDay;
    day -= 1n;
  }
  return { days: Number(day) + EPOCH_DIFF_DAYS, fractions: Number(rem) };
}

/** Zone id of a Temporal.ZonedDateTime (spec: timeZoneId; older builds: timeZone). */
function zdtZone(v: any): string {
  return String(v.timeZoneId ?? v.timeZone?.id ?? v.timeZone);
}

/**
 * Convert a Temporal value to its wire form for a parameter. `zonedTarget`
 * says whether the described parameter is WITH TIME ZONE. Returns null when
 * `v` is not a Temporal value.
 */
export function temporalParam(v: unknown, zonedTarget: boolean, index: number): WallTimeVal | ZonedTimeVal | null {
  const kind = temporalKind(v);
  if (!kind) return null;
  const t = v as any;
  switch (kind) {
    case 'PlainDate':
      return new WallTimeVal('date', dateToDays(t.year, t.month, t.day), 0);
    case 'PlainTime':
      return new WallTimeVal('time', 0, fieldsToFractions(t));
    case 'PlainDateTime':
      return new WallTimeVal('timestamp', dateToDays(t.year, t.month, t.day), fieldsToFractions(t));
    case 'ZonedDateTime': {
      if (!zonedTarget) {
        // A naive column stores the wall clock the value shows.
        return new WallTimeVal('timestamp', dateToDays(t.year, t.month, t.day), fieldsToFractions(t));
      }
      const { days, fractions } = nsToUtc(BigInt(t.epochNanoseconds));
      return new ZonedTimeVal(days, fractions, zoneToTzId(zdtZone(t)));
    }
    case 'Instant': {
      if (!zonedTarget) {
        throw new FirebirdError(
          `Parameter ${index + 1}: a Temporal.Instant has no wall clock for a column without time zone — ` +
            'bind instant.toZonedDateTimeISO(zone).toPlainDateTime() (or a ZonedDateTime)',
        );
      }
      const { days, fractions } = nsToUtc(BigInt(t.epochNanoseconds));
      return new ZonedTimeVal(days, fractions, TZ_ID_UTC_OFFSET);
    }
    default:
      throw new FirebirdError(`Parameter ${index + 1}: Temporal.${kind} cannot be bound to a date/time parameter`);
  }
}

// ── Parsing the string forms (batches: typed messages, no server parsing) ──

const DATE_TIME_RE =
  /^\s*(?:(\d{1,4})-(\d{1,2})-(\d{1,2}))?(?:(?:^|[ T])\s*(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,4}))?)?)?\s*(?:(Z)|([+-]\d{2}:?\d{2})|([A-Za-z][A-Za-z0-9_+\-/]*))?\s*$/;

export interface ParsedDateTime {
  days: number | null;
  fractions: number | null;
  zone: string | null;
}

/**
 * Parse this driver's string forms (and ISO-8601 'T' / 'Z' variants):
 * '2026-12-18', '10:00[:00[.1234]]', '2026-12-18 10:00:00.1234', each
 * optionally followed by a zone ('Z', '+02:00', 'Europe/Lisbon'). Returns
 * null for anything else (the server's own parser accepts more; batches
 * cannot use it).
 */
export function parseDateTimeString(s: string): ParsedDateTime | null {
  const m = DATE_TIME_RE.exec(s);
  if (!m) return null;
  const hasDate = m[1] !== undefined;
  const hasTime = m[4] !== undefined;
  if (!hasDate && !hasTime) return null;
  let days: number | null = null;
  if (hasDate) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    days = dateToDays(y, mo, d);
    if (formatDate(days) !== `${p4(y)}-${p2(mo)}-${p2(d)}`) return null; // 2026-02-30
  }
  let fractions: number | null = null;
  if (hasTime) {
    const h = Number(m[4]);
    const mi = Number(m[5]);
    const sec = m[6] ? Number(m[6]) : 0;
    if (h > 23 || mi > 59 || sec > 59) return null;
    const f = m[7] ? Number(m[7].padEnd(4, '0')) : 0;
    fractions = (h * 3600 + mi * 60 + sec) * 10_000 + f;
  }
  const zone = m[8] ? '+00:00' : (m[9] ?? m[10] ?? null);
  return { days, fractions, zone };
}

/**
 * Wall clock (days, fractions) in a fixed-offset zone → UTC. Region zones
 * are not resolved here (their DST rules belong to the server): null.
 */
export function wallToUtcFixedOffset(days: number, fractions: number, zone: string): { days: number; fractions: number } | null {
  const off = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
  if (!off) return null;
  const shift = (off[1] === '-' ? -1 : 1) * (Number(off[2]) * 60 + Number(off[3])) * 600_000;
  let f = fractions - shift;
  let d = days;
  while (f < 0) {
    f += FRAC_PER_DAY;
    d--;
  }
  while (f >= FRAC_PER_DAY) {
    f -= FRAC_PER_DAY;
    d++;
  }
  return { days: d, fractions: f };
}
/* eslint-enable @typescript-eslint/no-explicit-any */
