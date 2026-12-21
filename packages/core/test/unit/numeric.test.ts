import { describe, expect, it } from 'vitest';
import { formatScaledBigInt, formatScaledNumber, scaledBigInt, scaledNumber } from '../../src/types/numeric.js';

describe('exact NUMERIC/DECIMAL formatting', () => {
  it.each([
    [12345n, -2, '123.45'],
    [-5n, -2, '-0.05'],
    [5n, -4, '0.0005'],
    [0n, -2, '0.00'],
    [1234500n, -4, '123.4500'],
    [1234567890123456789n, -2, '12345678901234567.89'],
    [-(2n ** 63n), -4, '-922337203685477.5808'],
    [-12345678901234567890123456n, -6, '-12345678901234567890.123456'],
    [7n, 0, '7'],
    [7n, 2, '700'],
    [0n, 2, '0'],
  ])('%s scale %s → %s', (v, scale, out) => {
    expect(formatScaledBigInt(v, scale)).toBe(out);
    if (v >= -(2n ** 31n) && v < 2n ** 31n) expect(formatScaledNumber(Number(v), scale)).toBe(out);
  });
});

describe('numerics modes', () => {
  it("'number' keeps the historical lossy behavior", () => {
    expect(scaledBigInt(1234567890123456789n, -2, 'number')).toBe(Number(1234567890123456789n) / 100);
    expect(scaledNumber(-5, -2, 'number')).toBe(-0.05);
  });

  it("'string' is exact for every storage", () => {
    expect(scaledBigInt(1234567890123456789n, -2, 'string')).toBe('12345678901234567.89');
    expect(scaledNumber(-5, -2, 'string')).toBe('-0.05');
    expect(scaledNumber(1050, -2, 'string')).toBe('10.50');
  });

  it("'safe' returns a number only when it prints back as the exact decimal", () => {
    expect(scaledBigInt(12345n, -2, 'safe')).toBe(123.45);
    expect(scaledNumber(1050, -2, 'safe')).toBe(10.5);
    expect(scaledBigInt(0n, -4, 'safe')).toBe(0);
    // 17 significant digits: not representable → string.
    expect(scaledBigInt(1234567890123456789n, -2, 'safe')).toBe('12345678901234567.89');
    // 16 digits that a double does hold exactly → number.
    expect(scaledBigInt(1234567890123456n, -2, 'safe')).toBe(12345678901234.56);
    // ≥ 1e15 unscaled but trailing zeros make it short → number.
    expect(scaledBigInt(1000000000000000000n, -4, 'safe')).toBe(100000000000000);
    // 2^53 + 1 as an integer-valued NUMERIC: not a double → string.
    expect(scaledBigInt(9007199254740993n * 100n, -2, 'safe')).toBe('9007199254740993.00');
  });
});
