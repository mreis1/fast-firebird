/**
 * Exact decoding of scaled integers (NUMERIC/DECIMAL on the wire: SMALLINT,
 * INTEGER, BIGINT or INT128 with a negative scale).
 *
 * The wire value is an unscaled integer `v` and the column value is
 * `v × 10^scale`. JS `number` cannot hold every such value (beyond 2^53, and
 * decimal fractions in binary), so the `numerics` option picks a
 * representation:
 * - 'number': `Number(v) / 10^-scale` — fast, lossy beyond 2^53 (the default).
 * - 'string': the exact decimal, formatted like the server's own
 *   `cast(x as varchar)`: every scale digit kept (`'123.4500'`, `'-0.05'`).
 * - 'safe': a `number` when it prints back as exactly that decimal, else the
 *   exact string.
 */

export type NumericsMode = 'number' | 'safe' | 'string';

/** |unscaled| below this has ≤ 15 significant digits: always round-trips via number. */
const SAFE_DIGITS_LIMIT = 1e15;
const SAFE_DIGITS_LIMIT_BIG = 10n ** 15n;

/** Unscaled integer digits (no sign) → decimal with `frac` fraction digits. */
function placePoint(digits: string, frac: number): string {
  if (frac === 0) return digits;
  if (digits.length <= frac) digits = '0'.repeat(frac - digits.length + 1) + digits;
  const cut = digits.length - frac;
  return `${digits.slice(0, cut)}.${digits.slice(cut)}`;
}

/** Exact decimal string of `v × 10^scale` (bigint unscaled value). */
export function formatScaledBigInt(v: bigint, scale: number): string {
  const neg = v < 0n;
  const abs = (neg ? -v : v).toString();
  const s = scale >= 0 ? (v === 0n ? '0' : abs + '0'.repeat(scale)) : placePoint(abs, -scale);
  return neg ? `-${s}` : s;
}

/** Exact decimal string of `v × 10^scale` (safe-integer unscaled value). */
export function formatScaledNumber(v: number, scale: number): string {
  const neg = v < 0;
  const abs = String(neg ? -v : v);
  const s = scale >= 0 ? (v === 0 ? '0' : abs + '0'.repeat(scale)) : placePoint(abs, -scale);
  return neg ? `-${s}` : s;
}

/** Drop trailing fraction zeros (and a bare point): '1.2300' → '1.23', '5.00' → '5'. */
function trimFraction(s: string): string {
  if (s.indexOf('.') < 0) return s;
  let end = s.length;
  while (s.charCodeAt(end - 1) === 48 /* 0 */) end--;
  if (s.charCodeAt(end - 1) === 46 /* . */) end--;
  return s.slice(0, end);
}

/** 'safe' for an exact decimal string: the number if it prints back identically. */
function safeFromString(s: string): number | string {
  const n = Number(s);
  if (n === 0) return 0; // '-0.00', '0.0000' — zero is exact
  return String(n) === trimFraction(s) ? n : s;
}

/** Decode a scaled bigint per mode (used for BIGINT/INT128 with scale ≠ 0). */
export function scaledBigInt(v: bigint, scale: number, mode: NumericsMode): number | string {
  if (mode === 'number') return scale < 0 ? Number(v) / 10 ** -scale : Number(v) * 10 ** scale;
  if (mode === 'safe' && v < SAFE_DIGITS_LIMIT_BIG && v > -SAFE_DIGITS_LIMIT_BIG) {
    // ≤ 15 significant digits: both operands exact, IEEE division correctly
    // rounded → identical to Number(exactString), which round-trips.
    return scale < 0 ? Number(v) / 10 ** -scale : Number(v) * 10 ** scale;
  }
  const s = formatScaledBigInt(v, scale);
  return mode === 'string' ? s : safeFromString(s);
}

/** Decode a scaled 16/32-bit integer per mode (SMALLINT/INTEGER with scale ≠ 0). */
export function scaledNumber(v: number, scale: number, mode: NumericsMode): number | string {
  // |v| < 2^31 < 1e15: 'safe' is always the number.
  if (mode !== 'string') return scale < 0 ? v / 10 ** -scale : v * 10 ** scale;
  return formatScaledNumber(v, scale);
}
