import { afterEach, describe, expect, it } from 'vitest';
import { resolveOptions, resolveSessionTimeZone } from '../../src/api/options.js';

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe('resolveSessionTimeZone', () => {
  it('unset stays unset (no DPB item)', () => {
    expect(resolveSessionTimeZone(undefined)).toBeNull();
    expect(resolveSessionTimeZone(null)).toBeNull();
    expect(resolveOptions({ database: 'x' }).sessionTimeZone).toBeNull();
  });

  it('canonicalizes region names', () => {
    expect(resolveSessionTimeZone('Europe/Lisbon')).toBe('Europe/Lisbon');
    expect(resolveSessionTimeZone(' america/sao_paulo ')).toBe('America/Sao_Paulo');
    expect(resolveSessionTimeZone('utc')).toBe('UTC');
  });

  it('normalizes offsets', () => {
    expect(resolveSessionTimeZone('+02:00')).toBe('+02:00');
    expect(resolveSessionTimeZone('-3:30')).toBe('-03:30');
    expect(resolveSessionTimeZone('+0530')).toBe('+05:30');
    expect(resolveSessionTimeZone('+14:00')).toBe('+14:00');
    expect(() => resolveSessionTimeZone('+14:01')).toThrow(/out of range/);
    expect(() => resolveSessionTimeZone('+02:60')).toThrow(/out of range/);
  });

  it("'auto' resolves to the process zone", () => {
    process.env.TZ = 'Asia/Tokyo';
    expect(resolveSessionTimeZone('auto')).toBe('Asia/Tokyo');
    process.env.TZ = 'America/New_York';
    expect(resolveOptions({ database: 'x', sessionTimeZone: 'auto' }).sessionTimeZone).toBe('America/New_York');
  });

  it('rejects unknown names', () => {
    expect(() => resolveSessionTimeZone('Mars/Olympus')).toThrow(/unknown time zone 'Mars\/Olympus'/);
    expect(() => resolveSessionTimeZone('')).toThrow(/unknown time zone/);
  });
});
