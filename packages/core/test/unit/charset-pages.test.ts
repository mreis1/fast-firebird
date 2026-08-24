import { describe, expect, it } from 'vitest';
import iconv from 'iconv-lite';
import { defineSingleBytePage, lookupPage, normalizePageName, win1252 } from '../../src/charset/pages.js';
import { resolveTextCodec } from '../../src/charset/decoder.js';
import { CS_NONE } from '../../src/charset/charsets.js';

describe('defineSingleBytePage validation', () => {
  it('rejects tables that are not exactly 256 characters', () => {
    expect(() => defineSingleBytePage('SHORT', 'abc')).toThrow(/256 characters/);
    let long = '';
    for (let i = 0; i < 257; i++) long += 'a';
    expect(() => defineSingleBytePage('LONG', long)).toThrow(/256 characters/);
  });

  it('rejects astral (non-BMP) mappings', () => {
    // 😀 is U+1F600 — two UTF-16 units, so it both breaks the length-256
    // contract and must be named as the reason when lengths happen to match.
    let t = '';
    for (let i = 0; i < 255; i++) t += String.fromCharCode(i);
    expect(() => defineSingleBytePage('ASTRAL', t + '😀')).toThrow(/BMP|256 characters/);
  });

  it('requires at least one non-empty name', () => {
    let t = '';
    for (let i = 0; i < 256; i++) t += String.fromCharCode(i);
    expect(() => defineSingleBytePage([], t)).toThrow(/name/);
    expect(() => defineSingleBytePage([''], t)).toThrow(/name/);
  });
});

describe('built-in win1252 page', () => {
  it('agrees with iconv-lite on every defined byte, both directions', () => {
    for (let b = 0; b < 256; b++) {
      const buf = Buffer.from([b]);
      const viaIconv = iconv.decode(buf, 'win1252');
      if (viaIconv === '�') continue; // the 5 undefined bytes — see next test
      expect(win1252.decode(buf)).toBe(viaIconv);
      expect([...win1252.encode(viaIconv)]).toEqual([...iconv.encode(viaIconv, 'win1252')]);
    }
  });

  it('is a full 256-byte bijection (undefined bytes pass through as C1 controls)', () => {
    for (let b = 0; b < 256; b++) {
      const buf = Buffer.from([b]);
      expect([...win1252.encode(win1252.decode(buf))]).toEqual([b]);
    }
    // Windows/Delphi best-fit: 0x81 is the C1 control, not U+FFFD.
    expect(win1252.decode(Buffer.from([0x81]))).toBe('\u0081');
  });

  it('round-trips the legacy sample set', () => {
    for (const s of ['€', 'Olá “mundo”', 'd’água', 'em—dash', 'café ± 20°', 'ŠŒŽšœžŸƒ™‰']) {
      expect(win1252.decode(win1252.encode(s))).toBe(s);
    }
    expect([...win1252.encode('€')]).toEqual([0x80]);
  });

  it('encodes unmappable characters as ? like iconv', () => {
    expect([...win1252.encode('中')]).toEqual([0x3f]);
    expect([...win1252.encode('a中b')]).toEqual([0x61, 0x3f, 0x62]);
  });

  it('fuzz: decode matches a byte-at-a-time reference on random buffers', () => {
    // Deterministic LCG so failures reproduce.
    let seed = 0x2f6e2b1;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 256;
    for (let round = 0; round < 200; round++) {
      const len = 1 + (rnd() % 80);
      const buf = Buffer.alloc(len);
      for (let i = 0; i < len; i++) buf[i] = rnd();
      let ref = '';
      for (let i = 0; i < len; i++) ref += win1252.decode(buf.subarray(i, i + 1));
      expect(win1252.decode(buf)).toBe(ref);
      expect([...win1252.encode(win1252.decode(buf))]).toEqual([...buf]);
    }
  });

  it('provides a chunk-safe stream decoder', () => {
    const bytes = win1252.encode('Preço: 100€ — “ótimo”');
    const dec = win1252.createStreamDecoder!();
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) out += dec.write(bytes.subarray(i, i + 3));
    out += dec.end();
    expect(out).toBe('Preço: 100€ — “ótimo”');
  });
});

describe('computed identity map (no trusted declarations)', () => {
  // A DOS864-style page: remaps a byte BELOW 0x80 (0x25 '%' → U+066A).
  function dos864ish() {
    let t = '';
    for (let b = 0; b < 256; b++) t += b === 0x25 ? '٪' : String.fromCharCode(b);
    return defineSingleBytePage('DOS864ISH', t);
  }

  it('the fast path never skips a remapped low byte', () => {
    const page = dos864ish();
    expect(page.decode(Buffer.from('100%', 'latin1'))).toBe('100٪');
    expect([...page.encode('100٪')]).toEqual([0x31, 0x30, 0x30, 0x25]);
    // And '%' itself is no longer reachable by identity encode.
    expect([...page.encode('%')]).toEqual([0x3f]);
  });
});

describe('strict mode', () => {
  function pageWithHole() {
    let t = '';
    for (let b = 0; b < 256; b++) t += b === 0x9d ? '�' : String.fromCharCode(b);
    return defineSingleBytePage('HOLEY', t);
  }

  it('replace mode yields U+FFFD, strict throws naming byte and offset', () => {
    const page = pageWithHole();
    expect(page.decode(Buffer.from([0x41, 0x9d]))).toBe('A�');
    expect(() => page.decode(Buffer.from([0x41, 0x9d]), 'strict')).toThrow(/0x9d.*offset 1.*HOLEY/);
  });

  it('undefined slots never enter the reverse map', () => {
    const page = pageWithHole();
    expect([...page.encode('�')]).toEqual([0x3f]);
  });
});

describe('page lookup', () => {
  it('normalizes names', () => {
    expect(normalizePageName('win-1252')).toBe('WIN1252');
    expect(lookupPage('windows-1252')).toBe(win1252);
    expect(lookupPage('cp_1252')).toBe(win1252);
    expect(lookupPage('KLINGON')).toBeNull();
  });

  it('user pages shadow built-ins, first claim wins', () => {
    let t = '';
    for (let b = 0; b < 256; b++) t += String.fromCharCode(b === 0x80 ? 0x58 : b); // 0x80 → 'X'
    const custom = defineSingleBytePage('WIN1252', t);
    const user = [custom];
    expect(lookupPage('win1252', user)).toBe(custom);
    expect(lookupPage('win1252')).toBe(win1252);
  });
});

describe('resolveTextCodec integration', () => {
  it('charsetNoneEncoding win1252 rides the built-in page (bijective on undefined bytes)', () => {
    const codec = resolveTextCodec(
      { charsetId: CS_NONE },
      { connectionCharset: 'NONE', charsetNoneEncoding: 'win1252' },
    );
    expect(codec.decode(Buffer.from([0x80]))).toBe('€');
    // iconv would give U+FFFD here; the page passes the C1 control through.
    expect(codec.decode(Buffer.from([0x81]))).toBe('\u0081');
    expect([...(codec.encode('\u0081'))]).toEqual([0x81]);
  });

  it('declared WIN1252 column (id 53) decodes via the built-in page', () => {
    const codec = resolveTextCodec({ charsetId: 53 }, { connectionCharset: 'NONE' });
    expect(codec.decode(Buffer.from([0x93, 0x80, 0x94]))).toBe('“€”');
  });

  it('user transliteration overrides the built-in for a declared charset', () => {
    let t = '';
    for (let b = 0; b < 256; b++) t += String.fromCharCode(b === 0x80 ? 0x58 : b); // 0x80 → 'X'
    const custom = defineSingleBytePage('WIN1252', t);
    const codec = resolveTextCodec(
      { charsetId: 53 },
      { connectionCharset: 'NONE', transliterations: [custom] },
    );
    expect(codec.decode(Buffer.from([0x80]))).toBe('X');
  });

  it('user transliteration can override a Buffer-native charset (ISO8859_1)', () => {
    // The mislabeled-legacy trick as a page: ISO8859_1-declared columns decoded as win1252.
    let t = '';
    for (let b = 0; b < 256; b++) t += win1252.decode(Buffer.from([b]));
    const isoAsWin = defineSingleBytePage('ISO8859_1', t);
    const codec = resolveTextCodec(
      { charsetId: 21 },
      { connectionCharset: 'NONE', transliterations: [isoAsWin] },
    );
    expect(codec.decode(Buffer.from([0x80]))).toBe('€');
    // Without the page, native latin1 keeps the C1 control.
    const plain = resolveTextCodec({ charsetId: 21 }, { connectionCharset: 'NONE' });
    expect(plain.decode(Buffer.from([0x80]))).toBe('\u0080');
  });

  it('charsetOverrides may name a custom page directly', () => {
    let t = '';
    for (let b = 0; b < 256; b++) t += String.fromCharCode(b === 0x24 ? 0x20ac : b); // '$' → '€'
    const funny = defineSingleBytePage('MY-FUNNY-PAGE', t);
    const codec = resolveTextCodec(
      { charsetId: CS_NONE, fieldName: 'MEMO', relationName: 'T' },
      { connectionCharset: 'NONE', charsetOverrides: { 'T.MEMO': 'my_funny page' }, transliterations: [funny] },
    );
    expect(codec.decode(Buffer.from('100$', 'latin1'))).toBe('100€');
  });

  it('strict onDecodeError flows through to pages', () => {
    let t = '';
    for (let b = 0; b < 256; b++) t += b === 0x9d ? '�' : String.fromCharCode(b);
    const holey = defineSingleBytePage('HOLEY', t);
    const codec = resolveTextCodec(
      { charsetId: CS_NONE },
      { connectionCharset: 'NONE', charsetNoneEncoding: 'HOLEY', transliterations: [holey], onDecodeError: 'strict' },
    );
    expect(() => codec.decode(Buffer.from([0x9d]))).toThrow(/HOLEY/);
  });
});

describe('aliasPage', () => {
  it('single-byte target rides the built-in page (byte-faithful win1252)', async () => {
    const { aliasPage } = await import('../../src/charset/alias.js');
    const page = aliasPage('ISO8859_1', 'win1252');
    expect(page.names).toEqual(['ISO8859_1']);
    expect(page.decode(Buffer.from([0x80, 0x93]))).toBe('€“');
    expect([...page.encode('€“')]).toEqual([0x80, 0x93]);
    // bijective like the built-in: undefined win1252 bytes pass through
    expect([...page.encode(page.decode(Buffer.from([0x81])))]).toEqual([0x81]);
  });

  it('multi-byte target falls back to iconv (mislabeled SJIS)', async () => {
    const { aliasPage } = await import('../../src/charset/alias.js');
    const page = aliasPage('ISO8859_1', 'shiftjis');
    const sjis = iconv.encode('こんにちは', 'shiftjis');
    expect(page.decode(sjis)).toBe('こんにちは');
    expect(Buffer.compare(page.encode('こんにちは'), sjis)).toBe(0);
    expect(() => page.decode(Buffer.from([0x81, 0xff]), 'strict')).toThrow(/shiftjis/);
  });

  it('unknown target and self-alias throw named errors', async () => {
    const { aliasPage } = await import('../../src/charset/alias.js');
    expect(() => aliasPage('ISO8859_1', 'KLINGON')).toThrow(/ISO8859_1.*KLINGON/);
    expect(() => aliasPage('win-1252', 'WIN1252')).toThrow(/alias itself/);
  });

  it('works end to end through resolveTextCodec for a declared column', async () => {
    const { aliasPage } = await import('../../src/charset/alias.js');
    const codec = resolveTextCodec(
      { charsetId: 21 },
      { connectionCharset: 'NONE', transliterations: [aliasPage('ISO8859_1', 'win1252')] },
    );
    expect(codec.decode(Buffer.from([0x80]))).toBe('€');
    expect([...codec.encode('€')]).toEqual([0x80]);
  });
});

describe('native-first codec internals (v4)', () => {
  it('astral input encodes as two ? (surrogate units are unmappable)', () => {
    expect([...win1252.encode('a𝄞b')]).toEqual([0x61, 0x3f, 0x3f, 0x62]);
  });

  it('shared regex state survives repeated and interleaved calls', () => {
    // The global encode regex is reused across calls; lastIndex must reset.
    for (let i = 0; i < 5; i++) {
      expect([...win1252.encode('€x€')]).toEqual([0x80, 0x78, 0x80]);
      expect([...win1252.encode('plain')]).toEqual([0x70, 0x6c, 0x61, 0x69, 0x6e]);
      expect(win1252.decode(Buffer.from([0x80, 0x41]))).toBe('€A');
    }
  });

  it('strict mode still throws after the native clean-scan pass', () => {
    let t = '';
    for (let b = 0; b < 256; b++) t += b === 0x9d ? '�' : String.fromCharCode(b);
    const holey = defineSingleBytePage('HOLEY2', t);
    expect(() => holey.decode(Buffer.from([0x41, 0x9d]), 'strict')).toThrow(/0x9d.*offset 1/);
    expect(holey.decode(Buffer.from('clean', 'latin1'), 'strict')).toBe('clean');
  });
});
