/**
 * `@fast-firebird/core/charsets` — the transliteration-page toolkit.
 *
 * Build a pluggable charset codec from a 256-character table and pass it to
 * `connect({ transliterations: [...] })`; see charset/pages.ts for semantics.
 */
export {
  defineSingleBytePage,
  normalizePageName,
  win1252,
  type CharsetPage,
  type CharsetStreamDecoder,
  type DecodeErrorMode,
} from './charset/pages.js';
export { aliasPage } from './charset/alias.js';
export { resolveCharset, type CharsetInfo } from './charset/charsets.js';
