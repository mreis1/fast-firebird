/**
 * Firebird date/time wire representation:
 * - DATE: signed days since 17 November 1898 (the "Modified Julian Day" base).
 * - TIME: unsigned fractions of 1/10000 second since midnight.
 * - TIMESTAMP: both, in that order.
 *
 * JS Dates are lossy beyond milliseconds; sub-millisecond fractions are
 * preserved when encoding values produced by our own decoder via the
 * `fractions` carry, and truncated otherwise.
 */

/** Days between 1898-11-17 and Unix epoch 1970-01-01. */
const EPOCH_DIFF_DAYS = 40_587;
const MS_PER_DAY = 86_400_000;
/** Time fractions per millisecond (Firebird stores 1/10000 s). */
const FRAC_PER_MS = 10;

/** Encodes the DATE portion (UTC calendar date of `d`... local-vs-UTC is decided by the codec layer). */
export function dateToDays(year: number, month: number, day: number): number {
  let utc = Date.UTC(year, month - 1, day);
  // Date.UTC reads years 0-99 as 19xx.
  if (year >= 0 && year < 100) utc = new Date(utc).setUTCFullYear(year, month - 1, day);
  return Math.floor(utc / MS_PER_DAY) + EPOCH_DIFF_DAYS;
}

export function decodeTimeMs(fractions: number): number {
  return fractions / FRAC_PER_MS;
}

export function timeMsToFractions(ms: number): number {
  return Math.round(ms * FRAC_PER_MS);
}

/**
 * Build a local Date from wall-clock components. Never "local midnight plus
 * elapsed ms": on a DST-change day that lands an hour off for every time after
 * the change. (A wall time skipped by DST does not exist locally; JS moves it
 * forward. A repeated one resolves to its first occurrence.)
 */
function localDate(days: number, ms: number): Date {
  const utc = new Date((days - EPOCH_DIFF_DAYS) * MS_PER_DAY);
  const year = utc.getUTCFullYear();
  const date = new Date(year, utc.getUTCMonth(), utc.getUTCDate(), 0, 0, 0, ms);
  if (year >= 0 && year < 100) {
    // The constructor reads years 0-99 as 19xx.
    date.setFullYear(year, utc.getUTCMonth(), utc.getUTCDate());
  }
  return date;
}

/** Decode a wire DATE into local midnight of that calendar day. */
export function decodeLocalDate(days: number): Date {
  return localDate(days, 0);
}

/**
 * Decode a wire TIMESTAMP into a JS Date interpreted as *local* time
 * (Firebird TIMESTAMP without time zone is wall-clock time; matching the
 * behavior users expect from node-firebird).
 */
export function decodeTimestamp(days: number, fractions: number): Date {
  return localDate(days, fractions / FRAC_PER_MS);
}

/**
 * A JS `Date` binds to a timezone-naive TIMESTAMP as LOCAL wall-clock
 * components (`getFullYear()`/`getHours()`, …) — the right semantics for a
 * column with no zone, but NOT the UTC instant `toISOString()` prints. For
 * instant semantics use TIMESTAMP WITH TIME ZONE: a `Date` bound there is
 * sent as its exact instant with zone +00:00 (a `ZonedDate` keeps its zone).
 */
export function encodeTimestamp(value: Date): { days: number; fractions: number } {
  const days = dateToDays(value.getFullYear(), value.getMonth() + 1, value.getDate());
  const ms =
    value.getHours() * 3_600_000 +
    value.getMinutes() * 60_000 +
    value.getSeconds() * 1_000 +
    value.getMilliseconds();
  return { days, fractions: timeMsToFractions(ms) };
}

export function encodeDateOnly(value: Date): number {
  return dateToDays(value.getFullYear(), value.getMonth() + 1, value.getDate());
}

/**
 * Encode the UTC instant of `value` — for WITH TIME ZONE wire values, which
 * Firebird stores in UTC (plain TIMESTAMP uses local wall time instead).
 */
export function encodeTimestampUtc(value: Date): { days: number; fractions: number } {
  const ms = value.getTime();
  const dayMs = 86_400_000;
  const dayIndex = Math.floor(ms / dayMs);
  return { days: dayIndex + 40_587, fractions: (ms - dayIndex * dayMs) * 10 };
}
