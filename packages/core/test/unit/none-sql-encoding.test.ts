import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import { connectionTextCodec, encodeNoneSql } from '../../src/charset/decoder.js';

const win = (s: string) => iconv.encode(s, 'win1252');
/** Render the result showing which runs became single-byte. */
const enc = (sql: string) => encodeNoneSql(sql, win);

describe('encodeNoneSql: only literals take the NONE encoding', () => {
  it('encodes literals and leaves identifiers UTF-8', () => {
    const sql = `select "Preço" from "Ações" where m = 'Preço 10€'`;
    const expected = Buffer.concat([Buffer.from(`select "Preço" from "Ações" where m = `), win(`'Preço 10€'`)]);
    expect(enc(sql)).toEqual(expected);
  });

  it.each([
    ['doubled quotes inside a literal', `x = 'd''água €' and y = 1`, [`x = `, `'d''água €'`, ` and y = 1`]],
    ['a quote inside a line comment', `-- it's “here”\nselect 'é'`, [`-- it's “here”\nselect `, `'é'`, ``]],
    ['a quote inside a block comment', `/* it's € */ select 'é'`, [`/* it's € */ select `, `'é'`, ``]],
    ['a quote inside a quoted identifier', `select "it's" from t where a = 'é'`, [`select "it's" from t where a = `, `'é'`, ``]],
    ['q-literals with any delimiter', `select q'{it's €}', Q'!a!' from t`, [`select `, `q'{it's €}'`, `, `, `Q'!a!'`, ` from t`]],
  ])('%s', (_name, sql, runs) => {
    const expected = Buffer.concat((runs as string[]).map((r, i) => (i % 2 ? win(r) : Buffer.from(r))));
    expect(enc(sql as string)).toEqual(expected);
  });

  it('keeps _UTF8-introduced literals in UTF-8', () => {
    expect(enc(`select _utf8 'ação', 'ação' from t`)).toEqual(Buffer.concat([Buffer.from(`select _utf8 'ação', `), win(`'ação'`), Buffer.from(' from t')]));
  });

  it('is plain UTF-8 when there is nothing to encode', () => {
    expect(enc('select 1 from rdb$database')).toEqual(Buffer.from('select 1 from rdb$database'));
  });
});

describe('connectionTextCodec', () => {
  it('WIN1252 connections encode the whole statement in WIN1252', () => {
    const c = connectionTextCodec({ connectionCharset: 'WIN1252' });
    expect(c.encode(`select 'é€' as "Preço"`)).toEqual(win(`select 'é€' as "Preço"`));
    expect(c.decode(win('Preço €'))).toBe('Preço €');
  });

  it('NONE without configuration stays UTF-8 both ways', () => {
    const c = connectionTextCodec({ connectionCharset: 'NONE' });
    expect(c.encode(`'€'`)).toEqual(Buffer.from(`'€'`));
    expect(c.decode(Buffer.from('ação'))).toBe('ação');
  });

  it('NONE with an encoding reads UTF-8 names and single-byte echoes', () => {
    const c = connectionTextCodec({ connectionCharset: 'NONE', charsetNoneEncoding: 'win1252' });
    expect(c.decode(Buffer.from('Preço'))).toBe('Preço'); // metadata name
    expect(c.decode(win('10€'))).toBe('10€'); // user text echoed back
  });
});
