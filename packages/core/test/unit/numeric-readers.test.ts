import { describe, expect, it } from 'vitest';
import { makeColumnReader, DEFAULT_VALUE_MODES, type ValueModes } from '../../src/protocol/msgcodec.js';
import { SqlType } from '../../src/protocol/constants.js';
import type { SqlVarDesc } from '../../src/protocol/info.js';

/**
 * Regression guard: the wire readers must never lose precision on
 * NUMERIC / DECIMAL / BIGINT / INT128 values unless the caller asked for a
 * JS `number`. Before 0.3.0 scaled NUMERIC/DECIMAL always became a lossy
 * `number` and `int64As` was never wired to the readers.
 *
 * These tests feed raw XDR bytes (exactly what the server sends) to the
 * per-column readers, so they cover every storage width without a server.
 */

/** Minimal stand-in for WireConnection: only what the numeric readers touch. */
function fakeWire(bytes: Buffer) {
  let pos = 0;
  const take = (n: number): Buffer => {
    if (pos + n > bytes.length) throw new Error(`read past end: ${pos}+${n} > ${bytes.length}`);
    const b = bytes.subarray(pos, pos + n);
    pos += n;
    return b;
  };
  return {
    transport: { read: async (n: number) => take(n) },
    readInt32: async () => take(4).readInt32BE(0),
    get remaining() {
      return bytes.length - pos;
    },
  };
}

const i32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(v, 0);
  return b;
};
const i64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(v, 0);
  return b;
};
const i128 = (v: bigint) => {
  const b = Buffer.alloc(16);
  const u = BigInt.asUintN(128, v);
  b.writeBigUInt64BE(u >> 64n, 0);
  b.writeBigUInt64BE(u & 0xffff_ffff_ffff_ffffn, 8);
  return b;
};

const desc = (type: SqlType, scale: number, subType = 1): SqlVarDesc => ({
  type,
  nullable: false,
  subType, // 1 = NUMERIC, 2 = DECIMAL
  scale,
  length: type === SqlType.INT128 ? 16 : type === SqlType.INT64 ? 8 : type === SqlType.SHORT ? 2 : 4,
});

async function decode(d: SqlVarDesc, bytes: Buffer, modes: Partial<ValueModes> = {}): Promise<unknown> {
  const wire = fakeWire(bytes);
  const v = await makeColumnReader(d, null, { ...DEFAULT_VALUE_MODES, ...modes })(wire as never);
  expect(wire.remaining).toBe(0); // reader consumed exactly the column's wire width
  return v;
}

/** JS's shortest round-trip text for `n`, with any exponent expanded. */
function plainDecimal(n: number): string {
  const s = String(n);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', expStr] = m;
  const digits = int! + frac;
  const exp = Number(expStr) - frac.length;
  if (exp >= 0) return sign + digits + '0'.repeat(exp);
  const pad = digits.padStart(-exp + 1, '0');
  return trimZeros(sign + pad.slice(0, exp) + '.' + pad.slice(exp));
}

/** '123.4500' → '123.45', '7.00' → '7'. */
const trimZeros = (s: string): string => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

const MAX_I64 = 2n ** 63n - 1n;
const MIN_I64 = -(2n ** 63n);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

describe('BIGINT (scale 0) never loses precision by default', () => {
  it.each([
    [0n, 0],
    [42n, 42],
    [MAX_SAFE, Number.MAX_SAFE_INTEGER],
    [-MAX_SAFE, -Number.MAX_SAFE_INTEGER],
  ])("'auto' (default): %s fits a double → number", async (v, out) => {
    expect(await decode(desc(SqlType.INT64, 0), i64(v))).toBe(out);
  });

  it.each([MAX_SAFE + 1n, MAX_SAFE + 2n, -MAX_SAFE - 1n, -MAX_SAFE - 2n, MAX_I64, MIN_I64])(
    "'auto' (default): %s beyond ±(2^53−1) → exact bigint",
    async (v) => {
      expect(await decode(desc(SqlType.INT64, 0), i64(v))).toBe(v);
    },
  );

  it("'bigint': always bigint, even small values", async () => {
    expect(await decode(desc(SqlType.INT64, 0), i64(42n), { int64As: 'bigint' })).toBe(42n);
    expect(await decode(desc(SqlType.INT64, 0), i64(MAX_I64), { int64As: 'bigint' })).toBe(MAX_I64);
  });

  it("'number': lossy only because the caller asked for it", async () => {
    expect(await decode(desc(SqlType.INT64, 0), i64(MAX_SAFE + 2n), { int64As: 'number' })).toBe(Number(MAX_SAFE + 2n));
  });

  it('the int64As option reaches the reader (regression: it used to be hard-coded)', async () => {
    const v = MAX_SAFE + 2n;
    const auto = await decode(desc(SqlType.INT64, 0), i64(v), { int64As: 'auto' });
    const num = await decode(desc(SqlType.INT64, 0), i64(v), { int64As: 'number' });
    expect(auto).not.toBe(num);
  });
});

describe('INT128 (scale 0) is always an exact bigint', () => {
  it.each([0n, 1n, -1n, 2n ** 100n, -(2n ** 127n), 2n ** 127n - 1n])('%s', async (v) => {
    expect(await decode(desc(SqlType.INT128, 0), i128(v))).toBe(v);
    // int64As does not apply to INT128.
    expect(await decode(desc(SqlType.INT128, 0), i128(v), { int64As: 'number' })).toBe(v);
  });
});

describe("NUMERIC/DECIMAL with numerics: 'string' are exact for every storage width", () => {
  const cases: [string, SqlType, Buffer, number, string][] = [
    ['NUMERIC(4,2) on SMALLINT', SqlType.SHORT, i32(-5), -2, '-0.05'],
    ['NUMERIC(4,2) on SMALLINT, max', SqlType.SHORT, i32(32767), -2, '327.67'],
    ['NUMERIC(9,2) on INTEGER', SqlType.LONG, i32(123456789), -2, '1234567.89'],
    ['NUMERIC(9,4) on INTEGER, min', SqlType.LONG, i32(-2147483648), -4, '-214748.3648'],
    ['DECIMAL(18,4) trailing zeros kept', SqlType.INT64, i64(1234500n), -4, '123.4500'],
    ['NUMERIC(18,2) above 2^53', SqlType.INT64, i64(1234567890123456789n), -2, '12345678901234567.89'],
    ['NUMERIC(18,4) max', SqlType.INT64, i64(MAX_I64), -4, '922337203685477.5807'],
    ['NUMERIC(18,4) min', SqlType.INT64, i64(MIN_I64), -4, '-922337203685477.5808'],
    ['NUMERIC(18,18) tiny', SqlType.INT64, i64(1n), -18, '0.000000000000000001'],
    ['NUMERIC(38,6) on INT128', SqlType.INT128, i128(-12345678901234567890123456n), -6, '-12345678901234567890.123456'],
    ['NUMERIC(38,2) on INT128, max', SqlType.INT128, i128(2n ** 127n - 1n), -2, '1701411834604692317316873037158841057.27'],
    ['NUMERIC(38,2) on INT128, min', SqlType.INT128, i128(-(2n ** 127n)), -2, '-1701411834604692317316873037158841057.28'],
  ];
  it.each(cases)('%s', async (_n, type, bytes, scale, out) => {
    expect(await decode(desc(type, scale), bytes, { numerics: 'string' })).toBe(out);
    // DECIMAL (subType 2) decodes the same way.
    expect(await decode(desc(type, scale, 2), bytes, { numerics: 'string' })).toBe(out);
  });

  it("int64As does not change scaled values ('string' wins)", async () => {
    expect(await decode(desc(SqlType.INT64, -2), i64(1234567890123456789n), { numerics: 'string', int64As: 'number' })).toBe(
      '12345678901234567.89',
    );
  });
});

describe("NUMERIC/DECIMAL with numerics: 'safe' never returns an inexact number", () => {
  it.each([
    [SqlType.SHORT, i32(-5), -2, -0.05],
    [SqlType.LONG, i32(1050), -2, 10.5],
    [SqlType.INT64, i64(1234567890123456n), -2, 12345678901234.56],
    [SqlType.INT64, i64(0n), -4, 0],
  ])('exact as a double → number (%s)', async (type, bytes, scale, out) => {
    expect(await decode(desc(type, scale), bytes, { numerics: 'safe' })).toBe(out);
  });

  it.each([
    [SqlType.INT64, i64(1234567890123456789n), -2, '12345678901234567.89'],
    [SqlType.INT64, i64(900719925474099300n), -2, '9007199254740993.00'],
    [SqlType.INT64, i64(MAX_I64), -4, '922337203685477.5807'],
    [SqlType.INT128, i128(2n ** 100n), -2, '12676506002282294014967032053.76'],
  ])('not representable → exact string (%s)', async (type, bytes, scale, out) => {
    expect(await decode(desc(type, scale), bytes, { numerics: 'safe' })).toBe(out);
  });

  it("every 'safe' number prints back as the exact stored decimal", async () => {
    // Sweep magnitudes around the 15–17 significant-digit boundary.
    for (let digits = 1; digits <= 19; digits++) {
      for (const scale of [-1, -2, -4, -8]) {
        const unscaled = BigInt('9'.repeat(digits)) - 7n;
        if (unscaled > MAX_I64) continue;
        const exact = (await decode(desc(SqlType.INT64, scale), i64(unscaled), { numerics: 'string' })) as string;
        const safe = await decode(desc(SqlType.INT64, scale), i64(unscaled), { numerics: 'safe' });
        if (typeof safe === 'number') {
          // A number is only allowed when its decimal value equals the exact one.
          expect(Number(exact)).toBe(safe);
          // …and JS prints it back (shortest round-trip form) as exactly the
          // stored decimal, trailing scale zeros aside.
          expect(plainDecimal(safe)).toBe(trimZeros(exact));
        } else {
          expect(safe).toBe(exact);
        }
      }
    }
  });
});

describe("numerics: 'number' (default) is the documented lossy mode", () => {
  it('above 2^53 the default number differs from the exact decimal', async () => {
    const d = desc(SqlType.INT64, -2);
    const bytes = i64(1234567890123456789n);
    const n = await decode(d, bytes);
    expect(typeof n).toBe('number');
    expect(String(n)).not.toBe('12345678901234567.89');
  });
});
