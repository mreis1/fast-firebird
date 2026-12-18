import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT } from './env.js';

/**
 * Exact NUMERIC/DECIMAL decoding (`numerics`) and scale-0 BIGINT decoding
 * (`int64As`). Literal casts only: no DDL on the shared database.
 */
const SQL = `select
  cast(-0.05 as numeric(4,2)) as s_small,
  cast(1234567.89 as numeric(9,2)) as s_int,
  cast('12345678901234567.89' as numeric(18,2)) as s_big,
  cast('123.45' as decimal(18,4)) as s_trail,
  cast(9007199254740993 as bigint) as b_unsafe,
  cast(42 as bigint) as b_safe
from rdb$database`;

describe.each(FB_SERVERS)('numerics / int64As on Firebird $version', ({ port, version }) => {
  let def: Attachment;
  let str: Attachment;
  let safe: Attachment;
  beforeAll(async () => {
    def = await connect({ ...FB_BASE, port });
    str = await connect({ ...FB_BASE, port, numerics: 'string', int64As: 'bigint' });
    safe = await connect({ ...FB_BASE, port, numerics: 'safe', int64As: 'number' });
  }, HOOK_TIMEOUT);
  afterAll(async () => {
    await Promise.all([def?.disconnect(), str?.disconnect(), safe?.disconnect()]);
  });

  it("default: numbers (lossy) and int64As 'auto'", async () => {
    const [r] = await def.query(SQL);
    expect(r).toEqual({
      S_SMALL: -0.05,
      S_INT: 1234567.89,
      S_BIG: 12345678901234567.89,
      S_TRAIL: 123.45,
      B_UNSAFE: 9007199254740993n,
      B_SAFE: 42,
    });
  });

  it("numerics 'string': exact, every scale digit, like cast(… as varchar)", async () => {
    const [r] = await str.query(SQL);
    expect(r).toEqual({
      S_SMALL: '-0.05',
      S_INT: '1234567.89',
      S_BIG: '12345678901234567.89',
      S_TRAIL: '123.4500',
      B_UNSAFE: 9007199254740993n, // int64As 'bigint' — scale 0 is not a NUMERIC concern
      B_SAFE: 42n,
    });
    // Same text the server prints.
    const [v] = await str.query<{ T: string }>("select cast(cast('12345678901234567.89' as numeric(18,2)) as varchar(30)) as t from rdb$database");
    expect(v!.T).toBe(r!.S_BIG);
  });

  it("numerics 'safe': numbers when exact, strings otherwise; int64As 'number'", async () => {
    const [r] = await safe.query(SQL);
    expect(r).toEqual({
      S_SMALL: -0.05,
      S_INT: 1234567.89,
      S_BIG: '12345678901234567.89',
      S_TRAIL: 123.45,
      B_UNSAFE: 9007199254740992, // 'number' is lossy by request
      B_SAFE: 42,
    });
  });

  it('per-query override, on a cached statement, then back to the connection mode', async () => {
    const sql = "select cast('12345678901234567.89' as numeric(18,2)) as n, cast('x' as varchar(5)) as t from rdb$database";
    expect((await def.query(sql))[0]).toEqual({ N: 12345678901234567.89, T: 'x' });
    expect((await def.query(sql, [], { numerics: 'string' }))[0]).toEqual({ N: '12345678901234567.89', T: 'x' });
    expect((await def.query(sql))[0]).toEqual({ N: 12345678901234567.89, T: 'x' });
    expect((await str.query(sql, [], { numerics: 'number' }))[0]).toEqual({ N: 12345678901234567.89, T: 'x' });
  });

  it('per-query override reaches prepared statements, streams, RETURNING-style singletons', async () => {
    const ps = await def.prepare("select cast(? as numeric(18,2)) as n from rdb$database");
    try {
      expect((await ps.query(['92233720368547758.07'], undefined, { numerics: 'string' }))[0]).toEqual({ N: '92233720368547758.07' });
      expect((await ps.query(['-92233720368547758.08'], undefined, { numerics: 'string' }))[0]).toEqual({ N: '-92233720368547758.08' });
    } finally {
      await ps.close();
    }
    const got: unknown[] = [];
    for await (const row of def.queryStream(
      "select cast('0.0001' as numeric(18,4)) as n from rdb$database union all select cast('-12345678901234.5678' as numeric(18,4)) from rdb$database",
      [],
      { numerics: 'string' },
    )) {
      got.push(row.N);
    }
    expect(got).toEqual(['0.0001', '-12345678901234.5678']);
    const [p] = await def.query("execute block returns (n numeric(18,3)) as begin n = 1234567890123456.789; suspend; end", [], { numerics: 'string' });
    expect(p).toEqual({ N: '1234567890123456.789' });
  });

  it('exact strings bind back exactly (read-then-write)', async () => {
    const [r] = await str.query<{ N: string }>("select cast('-12345678901234567.89' as numeric(18,2)) as n from rdb$database");
    const [back] = await str.query<{ N: string }>('select cast(? as numeric(18,2)) as n from rdb$database', [r!.N]);
    expect(back!.N).toBe('-12345678901234567.89');
  });

  it.runIf(version >= 4)('INT128-backed NUMERIC(38,s) (FB4+)', async () => {
    const sql = "select cast('-12345678901234567890123456789012.345678' as numeric(38,6)) as n, cast(170141183460469231731687303715884105727 as int128) as i from rdb$database";
    const [a] = await str.query(sql);
    expect(a).toEqual({ N: '-12345678901234567890123456789012.345678', I: 170141183460469231731687303715884105727n });
    const [b] = await safe.query(sql);
    expect(b!.N).toBe('-12345678901234567890123456789012.345678');
    const [c] = await safe.query("select cast('1.5' as numeric(38,6)) as n from rdb$database");
    expect(c!.N).toBe(1.5);
    const [d] = await def.query(sql);
    expect(typeof d!.N).toBe('number');
  });

  it('rejects an unknown mode', async () => {
    await expect(connect({ ...FB_BASE, port, numerics: 'exact' as never })).rejects.toThrow(/Invalid numerics option 'exact'/);
    await expect(def.query('select 1 from rdb$database', [], { numerics: 'exact' as never })).rejects.toThrow(/Invalid numerics/);
  });
});
