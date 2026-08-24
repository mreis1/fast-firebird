import iconv from 'iconv-lite';
import { lookupPage, normalizePageName, type CharsetPage } from './pages.js';

/**
 * A transliteration page that makes one charset name decode/encode as another
 * — the one-line fix for mislabeled legacy columns (Jira MFF-4):
 *
 * ```ts
 * // Columns DECLARED ISO8859_1 whose bytes are really win1252 (Delphi/CP1252):
 * connect({ charset: 'NONE', transliterations: [aliasPage('ISO8859_1', 'win1252')] })
 * ```
 *
 * The target resolves through the built-in transliteration pages first (so
 * `'win1252'` rides the byte-faithful built-in codec), then falls back to
 * iconv-lite — which is what makes multi-byte targets work too:
 * `aliasPage('ISO8859_1', 'shiftjis')` for columns mislabeled around SJIS
 * data. An unknown target throws immediately with both names, never silently
 * falling back to a different encoding.
 */
export function aliasPage(claimedNames: string | string[], targetName: string): CharsetPage {
  const names = (Array.isArray(claimedNames) ? claimedNames : [claimedNames]).map(String);
  if (names.length === 0 || names.some((n) => n.length === 0)) {
    throw new Error('aliasPage: at least one non-empty claimed name is required');
  }
  if (names.some((n) => normalizePageName(n) === normalizePageName(targetName))) {
    throw new Error(`aliasPage: '${targetName}' cannot alias itself`);
  }

  const targetPage = lookupPage(targetName);
  if (targetPage) {
    return {
      names,
      maxBytesPerChar: targetPage.maxBytesPerChar,
      decode: (buf, onError) => targetPage.decode(buf, onError),
      encode: (v) => targetPage.encode(v),
      createStreamDecoder: targetPage.createStreamDecoder?.bind(targetPage),
    };
  }

  if (!iconv.encodingExists(targetName)) {
    throw new Error(
      `aliasPage(${names[0]} → ${targetName}): no transliteration page or iconv-lite encoding named '${targetName}'`,
    );
  }
  return {
    names,
    // Not consulted for iconv targets today; 4 is a safe upper bound (GB18030).
    maxBytesPerChar: 4,
    decode: (buf, onError) => {
      const s = iconv.decode(buf, targetName);
      // Strict here is byte-honest, unlike the legacy heuristic: iconv only
      // emits U+FFFD for undecodable input in these encodings.
      if (onError === 'strict' && s.includes('�')) {
        throw new Error(`Invalid byte sequence for encoding ${targetName}`);
      }
      return s;
    },
    encode: (v) => iconv.encode(v, targetName),
  };
}
