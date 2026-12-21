import iconv from 'iconv-lite';
import { CHARSETS_BY_ID, CS_NONE, CS_OCTETS, type CharsetInfo, resolveCharset } from './charsets.js';
import { type CharsetPage, type DecodeErrorMode, lookupPage } from './pages.js';

export type { DecodeErrorMode } from './pages.js';

/** Context passed to transcode adapters when decoding a value read from the server. */
export interface DecodeContext {
  /** Effective charset name used for this value. */
  charset: string;
  /** Charset declared in the column metadata, if known. */
  declaredCharset?: string;
  fieldName?: string;
  relationName?: string;
  sqlType?: string;
  blobSubtype?: number;
}

/** Context passed to transcode adapters when encoding a parameter for the server. */
export interface EncodeContext {
  charset: string;
  declaredCharset?: string;
  parameterIndex?: number;
  sqlType?: string;
  blobSubtype?: number;
}

export interface FirebirdTranscodeAdapter {
  text?: {
    fromDb(buffer: Buffer, context: DecodeContext): string;
    toDb(value: string, context: EncodeContext): Buffer;
  };
  blobText?: {
    fromDb(buffer: Buffer, context: DecodeContext): string;
    toDb(value: string, context: EncodeContext): Buffer;
  };
}

export interface TextCodecOptions {
  /** Connection charset (lc_ctype) name, e.g. "UTF8" or "NONE". */
  connectionCharset: string;
  /** How to decode text when the effective charset is NONE (e.g. "win1252"). */
  charsetNoneEncoding?: string;
  transcodeAdapter?: FirebirdTranscodeAdapter;
  /** "REL.FIELD" or "FIELD" → charset name override. */
  charsetOverrides?: Record<string, string>;
  /**
   * Transliteration pages (see charset/pages.ts): pluggable codecs consulted
   * by name before the built-in pages and iconv-lite. Codec source order for
   * a charset name: user page → Buffer-native → built-in page → iconv-lite.
   */
  transliterations?: CharsetPage[];
  onDecodeError?: DecodeErrorMode;
}

export interface ColumnTextMeta {
  /** Firebird charset id from column metadata (sqlsubtype & 0xff for text). */
  charsetId: number;
  fieldName?: string;
  relationName?: string;
  sqlType?: string;
  blobSubtype?: number;
}

export interface TextCodec {
  /** Decode bytes from the wire to a JS value. Returns Buffer for OCTETS. */
  decode(buf: Buffer): string | Buffer;
  /** Encode a JS string for the wire. */
  encode(value: string): Buffer;
}

function iconvDecode(buf: Buffer, encoding: string, mode: DecodeErrorMode): string {
  const s = iconv.decode(buf, encoding);
  if (mode === 'strict' && s.includes('�') && !buf.includes(0xef)) {
    throw new Error(`Invalid byte sequence for encoding ${encoding}`);
  }
  return s;
}

function pageCodec(page: CharsetPage, opts: TextCodecOptions): TextCodec {
  const mode = opts.onDecodeError ?? 'replace';
  return {
    decode: (buf) => page.decode(buf, mode),
    encode: (v) => page.encode(v),
  };
}

/** Page for an encoding/charset name, honoring user `transliterations` before built-ins. */
function pageFor(name: string, opts: TextCodecOptions): CharsetPage | null {
  return lookupPage(name, opts.transliterations);
}

/**
 * Resolves the codec for one column/parameter ONCE (at prepare time) so row
 * decoding has zero per-cell branching. Resolution order (see plans/charset-none.md):
 * transcodeAdapter → charsetOverrides → declared column charset →
 * charsetNoneEncoding (when effective charset is NONE) → connection charset.
 */
export function resolveTextCodec(meta: ColumnTextMeta, opts: TextCodecOptions): TextCodec {
  const declared: CharsetInfo | undefined = CHARSETS_BY_ID.get(meta.charsetId);
  const isBlobText = meta.blobSubtype === 1;

  // 1. Adapter has absolute priority.
  const adapter = isBlobText ? (opts.transcodeAdapter?.blobText ?? opts.transcodeAdapter?.text) : opts.transcodeAdapter?.text;
  if (adapter) {
    const dctx: DecodeContext = {
      charset: declared?.name ?? 'NONE',
      declaredCharset: declared?.name,
      fieldName: meta.fieldName,
      relationName: meta.relationName,
      sqlType: meta.sqlType,
      blobSubtype: meta.blobSubtype,
    };
    const ectx: EncodeContext = {
      charset: declared?.name ?? 'NONE',
      declaredCharset: declared?.name,
      sqlType: meta.sqlType,
      blobSubtype: meta.blobSubtype,
    };
    return {
      decode: (buf) => adapter.fromDb(buf, dctx),
      encode: (v) => adapter.toDb(v, ectx),
    };
  }

  // 2. Field-level override.
  const overrides = opts.charsetOverrides;
  if (overrides && meta.fieldName) {
    const qualified = meta.relationName ? `${meta.relationName}.${meta.fieldName}` : undefined;
    const overrideName = (qualified && overrides[qualified]) || overrides[meta.fieldName];
    if (overrideName) {
      // A transliteration page may claim the override name directly (it need
      // not be a Firebird charset — e.g. a custom community page).
      const page = pageFor(overrideName, opts);
      if (page) return pageCodec(page, opts);
      return codecFor(resolveCharset(overrideName), opts);
    }
  }

  // 3. OCTETS → raw buffers, always.
  if (meta.charsetId === CS_OCTETS) {
    return { decode: (buf) => Buffer.from(buf), encode: () => { throw new Error('Cannot encode string into OCTETS column; pass a Buffer'); } };
  }

  // 4. Declared charset when meaningful; NONE falls through to the configured strategy.
  let effective: CharsetInfo | undefined = declared && declared.id !== CS_NONE ? declared : undefined;

  if (!effective) {
    // Effective charset is NONE (or unknown): honor charsetNoneEncoding.
    if (opts.charsetNoneEncoding) {
      const enc = opts.charsetNoneEncoding;
      const page = pageFor(enc, opts);
      if (page) return pageCodec(page, opts);
      const mode = opts.onDecodeError ?? 'replace';
      return {
        decode: (buf) => iconvDecode(buf, enc, mode),
        encode: (v) => iconv.encode(v, enc),
      };
    }
    // No strategy configured: NONE decodes byte-preserving as latin1.
    const connection = opts.connectionCharset ? resolveCharset(opts.connectionCharset) : undefined;
    effective = connection && connection.id !== CS_NONE ? connection : resolveCharset('ISO8859_1');
  }

  return codecFor(effective, opts);
}

function codecFor(cs: CharsetInfo, opts: TextCodecOptions): TextCodec {
  if (cs.binary) {
    return { decode: (buf) => Buffer.from(buf), encode: () => { throw new Error('Cannot encode string into OCTETS; pass a Buffer'); } };
  }
  // User-supplied transliteration pages beat everything (explicit per-connection
  // config), including the Buffer-native fast path.
  if (opts.transliterations) {
    const userPage = lookupPage(cs.name, opts.transliterations);
    if (userPage && opts.transliterations.includes(userPage)) return pageCodec(userPage, opts);
  }
  if (cs.node) {
    const enc = cs.node;
    return { decode: (buf) => buf.toString(enc), encode: (v) => Buffer.from(v, enc) };
  }
  // Built-in pages cover what Buffer can't, without iconv (currently WIN1252).
  const builtin = lookupPage(cs.name);
  if (builtin) return pageCodec(builtin, opts);
  const enc = cs.iconv;
  if (!enc || !iconv.encodingExists(enc)) {
    throw new Error(`No decoder available for Firebird charset ${cs.name}`);
  }
  const mode = opts.onDecodeError ?? 'replace';
  return {
    decode: (buf) => iconvDecode(buf, enc, mode),
    encode: (v) => iconv.encode(v, enc),
  };
}

/**
 * How text that is not column data crosses the wire: SQL statements going
 * out, column names and error messages coming back.
 */
export interface ConnectionTextCodec {
  encode(value: string): Buffer;
  decode(buf: Buffer): string;
}

const UTF8_TEXT: ConnectionTextCodec = {
  encode: (v) => Buffer.from(v, 'utf8'),
  decode: (b) => b.toString('utf8'),
};
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The server reads SQL text in the attachment charset and answers in it, so
 * a WIN1252 connection must send `'10€'` as 3 bytes, not as UTF-8.
 *
 * NONE is special. With `charsetNoneEncoding` or a `transcodeAdapter`, SQL
 * goes out the way parameters do. Without either, it stays UTF-8 (the
 * historical behavior; latin1 would silently turn `€` into another byte).
 * Coming back, NONE is a mix: metadata names arrive as UTF-8 while echoed
 * user text keeps whatever bytes were sent, so valid UTF-8 wins and anything
 * else goes through the configured codec.
 */
export function connectionTextCodec(opts: TextCodecOptions): ConnectionTextCodec {
  const cs = resolveCharset(opts.connectionCharset || 'UTF8');
  if (cs.id === CS_NONE) {
    if (!opts.transcodeAdapter?.text && !opts.charsetNoneEncoding) return UTF8_TEXT;
    const codec = resolveTextCodec({ charsetId: CS_NONE, sqlType: 'sql' }, { ...opts, charsetOverrides: undefined });
    return {
      // Identifiers end up in UTF-8 system tables, so only literals take the
      // configured encoding (bytes `'…'` exactly as a bound parameter would).
      encode: (v) => encodeNoneSql(v, (literal) => codec.encode(literal)),
      decode: (b) => {
        try {
          return strictUtf8.decode(b);
        } catch {
          const s = codec.decode(b);
          return typeof s === 'string' ? s : b.toString('latin1');
        }
      },
    };
  }
  if (cs.binary || cs.node === 'utf8') return UTF8_TEXT;
  const codec = codecFor(cs, opts);
  return {
    encode: (v) => codec.encode(v),
    decode: (b) => {
      const s = codec.decode(b);
      return typeof s === 'string' ? s : b.toString('utf8');
    },
  };
}

/**
 * SQL text for a NONE connection: string literals through `encodeLiteral`,
 * everything else (keywords, identifiers, comments) as UTF-8. Skips comments
 * and double-quoted identifiers so a quote inside them cannot open a literal,
 * and understands Firebird's q'{...}' alternative literals. A literal with a
 * charset introducer (`_UTF8 'x'`) keeps UTF-8 bytes for `_UTF8`.
 */
export function encodeNoneSql(sql: string, encodeLiteral: (literal: string) => Buffer): Buffer {
  const parts: Buffer[] = [];
  let plainStart = 0;
  let i = 0;
  const n = sql.length;
  const flushPlain = (end: number) => {
    if (end > plainStart) parts.push(Buffer.from(sql.slice(plainStart, end), 'utf8'));
  };
  while (i < n) {
    const c = sql[i]!;
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      i = nl < 0 ? n : nl + 1;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === '"') {
      i++;
      while (i < n && !(sql[i] === '"' && sql[i + 1] !== '"')) i += sql[i] === '"' ? 2 : 1;
      i++;
    } else if (c === "'" || ((c === 'q' || c === 'Q') && sql[i + 1] === "'" && !/[\w$]/.test(sql[i - 1] ?? ''))) {
      const start = i;
      if (c === "'") {
        i++;
        while (i < n && !(sql[i] === "'" && sql[i + 1] !== "'")) i += sql[i] === "'" ? 2 : 1;
        i++;
      } else {
        const open = sql[i + 2] ?? '';
        const close = ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[open] ?? open;
        const end = sql.indexOf(close + "'", i + 3);
        i = end < 0 ? n : end + 2;
      }
      const introducer = /_(\w+)\s*$/.exec(sql.slice(Math.max(plainStart, start - 40), start));
      if (introducer && /^(UTF8|UNICODE_FSS)$/i.test(introducer[1]!)) continue; // stays in the UTF-8 run
      flushPlain(start);
      parts.push(encodeLiteral(sql.slice(start, i)));
      plainStart = i;
    } else {
      i++;
    }
  }
  flushPlain(n);
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
}
