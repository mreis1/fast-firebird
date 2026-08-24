/**
 * Transliteration pages — pluggable charset codecs (plans/charset-none.md,
 * "Transliteration pages").
 *
 * A page turns a Firebird codepage into JS strings and back without going
 * through iconv-lite. Single-byte pages are pure data: a 256-character table
 * handed to {@link defineSingleBytePage}, which derives every behavior —
 * decode table, lazy reverse map, scan-then-native fast path, per-byte strict
 * mode — so a community page cannot get the subtle parts wrong. The table is
 * never sourced from `TextDecoder` at runtime: Node resolves some labels to
 * sibling encodings (`iso-8859-9` → `windows-1254`) and decoded `windows-1252`
 * as latin1 through Node 20.
 */

/** How invalid/undefined byte sequences decode: U+FFFD ('replace') or throw ('strict'). */
export type DecodeErrorMode = 'replace' | 'strict';

/** Stateful decoder for chunked decoding (multi-byte pages carry split characters across chunks). */
export interface CharsetStreamDecoder {
  write(chunk: Buffer): string;
  end(): string;
}

/** A pluggable charset codec, matched by name against Firebird charset names and user-facing encoding options. */
export interface CharsetPage {
  /**
   * Primary name first, then aliases. Matching is case-insensitive and
   * ignores `-`, `_` and spaces, so `['WIN1252', 'CP1252']` also matches
   * "win-1252" or "cp_1252".
   */
  names: string[];
  /** Wire bytes per character — sizes CHAR/VARCHAR buffers. 1 for single-byte pages. */
  maxBytesPerChar: number;
  decode(buf: Buffer, onError?: DecodeErrorMode): string;
  /** Mandatory: a decode-only page would fail at the first bound parameter. Unmappable characters become `?`. */
  encode(value: string): Buffer;
  /** Chunk-safe decoding for large blobs. Single-byte pages get a stateless one from the helper. */
  createStreamDecoder?(onError?: DecodeErrorMode): CharsetStreamDecoder;
}

/** Case/separator-insensitive key used to match page names. */
export function normalizePageName(name: string): string {
  return name.toUpperCase().replace(/[-_\s]/g, '');
}

const REPLACEMENT = 0xfffd;
const CHUNK = 4096;

/**
 * Builds a complete single-byte {@link CharsetPage} from a 256-character
 * table: `table[b]` is the character byte `b` decodes to; `U+FFFD` marks a
 * byte the codepage leaves undefined (decodes to U+FFFD in 'replace' mode,
 * throws in 'strict', and never enters the reverse map).
 *
 * Everything else is computed from the table, never declared: which bytes are
 * identity (drives the scan-then-native-latin1 fast path — a page like DOS864
 * that remaps 0x25 below 0x80 is handled automatically), the reverse map
 * (built lazily on first non-trivial encode), and strict-mode validity.
 */
export function defineSingleBytePage(names: string | string[], table: string): CharsetPage {
  const nameList = (Array.isArray(names) ? names : [names]).map(String);
  if (nameList.length === 0 || nameList.some((n) => n.length === 0)) {
    throw new Error('defineSingleBytePage: at least one non-empty name is required');
  }
  const chars = [...table];
  if (chars.length !== 256) {
    throw new Error(
      `defineSingleBytePage(${nameList[0]}): table must be exactly 256 characters, got ${chars.length}`,
    );
  }
  const toCode = new Uint16Array(256);
  // 1 where decoding byte b needs the table (TO_CODE[b] !== b) — the decode
  // fast path scans for these and otherwise hands off to native latin1.
  const needsMap = new Uint8Array(256);
  // 1 where char code c (< 0x100) encodes to byte c untouched — the encode fast path.
  const identityChar = new Uint8Array(256);
  for (let b = 0; b < 256; b++) {
    const cp = chars[b]!.codePointAt(0)!;
    if (cp > 0xffff) {
      throw new Error(
        `defineSingleBytePage(${nameList[0]}): byte 0x${b.toString(16)} maps outside the BMP (U+${cp.toString(16).toUpperCase()}); single-byte pages must map into the BMP`,
      );
    }
    toCode[b] = cp;
    if (cp !== b) needsMap[b] = 1;
    else identityChar[b] = 1;
  }

  let reverse: Map<number, number> | null = null;
  function reverseMap(): Map<number, number> {
    if (!reverse) {
      reverse = new Map();
      for (let b = 0; b < 256; b++) {
        const cp = toCode[b]!;
        if (cp !== REPLACEMENT && !reverse.has(cp)) reverse.set(cp, b);
      }
    }
    return reverse;
  }

  const name = nameList[0]!;

  // Native-first strategy (benchmarked 2026-08-24, see Jira MFF-5): both
  // directions run entirely in native code for clean values, with V8's regex
  // engine doing the scanning — JS touches only the exception characters.
  // Both character classes are DERIVED from the table, never declared.
  const u = (c: number) => `\\u${c.toString(16).padStart(4, '0')}`;
  // Decode: chars of the latin1-decoded string whose byte needs the table.
  let decodeClass = '';
  for (let b = 0; b < 256; b++) if (needsMap[b]) decodeClass += u(b);
  const decodeDirty = decodeClass === '' ? null : new RegExp(`[${decodeClass}]`);
  // Encode: chars that native latin1 cannot encode by identity — everything
  // above 0xFF, plus any low char the table remapped away (DOS864-style).
  let encodeClass = '';
  for (let c = 0; c < 256; c++) if (!identityChar[c]) encodeClass += u(c);
  const encodeDirty = new RegExp(`[${encodeClass}\\u0100-\\uffff]`, 'g');

  function decode(buf: Buffer, onError: DecodeErrorMode = 'replace'): string {
    const s = buf.toString('latin1'); // native; ~7 GB/s
    if (decodeDirty === null || !decodeDirty.test(s)) return s; // native scan — clean values are done
    const strict = onError === 'strict';
    const n = buf.length;
    const codes = new Array<number>(n);
    for (let j = 0; j < n; j++) {
      const c = toCode[buf[j]!]!;
      if (strict && c === REPLACEMENT) {
        throw new Error(
          `Byte 0x${buf[j]!.toString(16).padStart(2, '0')} at offset ${j} is undefined in charset ${name}`,
        );
      }
      codes[j] = c;
    }
    if (n <= CHUNK) return String.fromCharCode(...codes);
    let out = '';
    for (let j = 0; j < n; j += CHUNK) out += String.fromCharCode(...codes.slice(j, j + CHUNK));
    return out;
  }

  function encode(value: string): Buffer {
    encodeDirty.lastIndex = 0;
    let m = encodeDirty.exec(value); // native scan
    // Native latin1 encode is identity-correct for every char the regex did
    // NOT match; matched positions are patched in place below (Buffers are
    // mutable — no O(n) rebuild). A surrogate pair patches as two 0x3f.
    const out = Buffer.from(value, 'latin1');
    if (m === null) return out;
    const rev = reverseMap();
    do {
      out[m.index] = rev.get(value.charCodeAt(m.index)) ?? 0x3f;
    } while ((m = encodeDirty.exec(value)) !== null);
    return out;
  }

  return {
    names: nameList,
    maxBytesPerChar: 1,
    decode,
    encode,
    // Single-byte pages are stateless — a chunk boundary can never split a character.
    createStreamDecoder(onError?: DecodeErrorMode): CharsetStreamDecoder {
      return { write: (chunk) => decode(chunk, onError), end: () => '' };
    },
  };
}

/**
 * Windows-1252 code points for the 27 bytes in 0x80–0x9F where the codepage
 * differs from Latin-1 (WHATWG index, fixed spec values). The 5 bytes
 * Windows-1252 leaves undefined (0x81 0x8D 0x8F 0x90 0x9D) are deliberately
 * NOT marked undefined here: they pass through as their C1 control code
 * points — the Windows/Delphi best-fit behavior — making the page a full
 * 256-byte bijection, which is exactly what byte-faithful legacy round-trips
 * need (iconv-lite decodes them to an irreversible U+FFFD instead).
 */
const WIN1252_C1: Readonly<Record<number, number>> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d,
  0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

function win1252Table(): string {
  let t = '';
  for (let b = 0; b < 256; b++) t += String.fromCharCode(WIN1252_C1[b] ?? b);
  return t;
}

/**
 * Built-in Windows-1252 page — the codepage of the legacy-Delphi databases
 * this driver exists for. Decodes/encodes without touching iconv-lite;
 * benchmarked ~3–4× faster per cell than the iconv path (Jira MFF-4).
 */
export const win1252: CharsetPage = defineSingleBytePage(['WIN1252', 'CP1252', 'WINDOWS-1252'], win1252Table());

const BUILTIN_PAGES = new Map<string, CharsetPage>();
for (const page of [win1252]) {
  for (const n of page.names) BUILTIN_PAGES.set(normalizePageName(n), page);
}

/** Per-array name index for user-supplied `transliterations`, built once per array instance. */
const userPageIndexes = new WeakMap<CharsetPage[], Map<string, CharsetPage>>();

/**
 * Finds the page for a charset/encoding name: user-supplied pages first
 * (config wins over built-ins), then the built-in registry. Returns null when
 * no page claims the name — the caller falls through to its next codec source.
 */
export function lookupPage(name: string, userPages?: CharsetPage[]): CharsetPage | null {
  const key = normalizePageName(name);
  if (userPages && userPages.length > 0) {
    let index = userPageIndexes.get(userPages);
    if (!index) {
      index = new Map();
      // First page claiming a name wins, mirroring array order.
      for (const page of userPages) {
        for (const n of page.names) {
          const k = normalizePageName(n);
          if (!index.has(k)) index.set(k, page);
        }
      }
      userPageIndexes.set(userPages, index);
    }
    const hit = index.get(key);
    if (hit) return hit;
  }
  return BUILTIN_PAGES.get(key) ?? null;
}
