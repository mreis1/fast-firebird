# Charset & `CHARSET NONE` Plan

## The real-world problem (from node-firebird2 experience)

Databases declared `CHARSET NONE` whose bytes were written by legacy Delphi apps
as **Windows-1252**. Bytes like `€` (0x80 in win1252) are not valid ISO-8859-1
semantic text and definitely not UTF-8. The driver must not guess UTF-8.

## Design

Connection-level:

```ts
connect({
  charset: "NONE",
  charsetNoneEncoding: "win1252",       // simple path (iconv-lite name)
  transcodeAdapter: { text: { fromDb, toDb }, blobText: { ... } },  // advanced
  charsetOverrides: { "CUSTOMERS.NAME": "win1252" },               // field-level
})
```

Resolution order for decoding a text column:
1. `transcodeAdapter` (text vs blobText by sqltype/blob subtype) — full control,
   receives DecodeContext { charset, declaredCharset, fieldName, relationName, sqlType, blobSubtype }
2. `charsetOverrides["REL.FIELD"]` / `charsetOverrides["FIELD"]`
3. Column's declared charset id from statement metadata (when ≠ NONE and connection charset is NONE... note: with lc_ctype=NONE the server sends raw bytes untranscoded — this is exactly what we want for legacy DBs)
4. `charsetNoneEncoding` when effective charset is NONE
5. Connection charset
6. Fallback: latin1 (byte-preserving), never throw by default; `onDecodeError: 'replace' | 'strict' | 'preserveBuffer'` option

Encoding parameters follows the mirror path (toDb).

## Implementation notes

- Use `iconv-lite` (pure JS, no native deps) for win1252/iso8859-1/etc.
  UTF8 + latin1 fast paths use Buffer native decode (measurably faster).
- Per-column decoder is resolved ONCE at prepare time (metadata is known) and
  cached in the row decoder plan — no per-cell branching.
- `Buffer` return mode (`returnBuffers` or per-query option) skips transcoding.
- Charset id lives in `sqlsubtype & 0xFF` for text types; blob text = subtype 1
  with charset in blob metadata / field metadata.
- OCTETS (charset id 1) always → Buffer.

## Tests (regression-grade)

- Round-trip `€`, `"" ""`, `''`, `—` through NONE+win1252 on FB3/4/5.
- Invalid byte sequences with each onDecodeError mode.
- UTF8 database happy path; WIN1252-declared database; NONE with per-field overrides.
- Blob subtype 1 with blobText adapter; blobAsText compat behavior.
- Benchmark: decode overhead on 100k-row VARCHAR scan (target: within 15% of latin1 fast path).

## Status
Design settled (above); implementation in M2 codec work.

## Transliteration pages (MFF-5, 2026-08-23)

Pluggable charset codecs so codepages become community-authorable data instead
of an iconv-lite monopoly. Design + measurements in Jira MFF-1/MFF-4/MFF-5.

Codec source order inside `codecFor` (resolution order above is unchanged):

```
binary (OCTETS) → user transliteration page → node-native (Buffer) →
built-in page → iconv-lite → throw (named error)
```

- `CharsetPage`: names[], maxBytesPerChar, decode(buf, mode), encode(v) —
  encode is mandatory (a decode-only page would fail at first INSERT) —
  plus optional createStreamDecoder() for chunked blob decode (MFF-3).
- `defineSingleBytePage(names, table256)`: whole page from a 256-char string.
  U+FFFD marks undefined slots. The helper COMPUTES the identity map
  (never trusts declarations — the DOS864 0x25=U+066A trap), derives the
  scan-then-native-latin1 fast path (MFF-2), lazy reverse map, per-byte
  strict mode. TextDecoder is never a table source (Node aliases
  iso-8859-9→windows-1254 silently; win1252→latin1 through Node 20).
- Built-in WIN1252 page: latin1 + 27 C1 patches; the 5 win1252-undefined
  bytes (81 8D 8F 90 9D) PASS THROUGH as C1 controls — Windows/Delphi
  best-fit, full 256-byte bijection (iconv gives lossy U+FFFD there).
  Measured 71–106 ns/cell vs iconv 285–332 (see MFF-4 comment).
- `charsetNoneEncoding` and `charsetOverrides` names resolve through pages
  first, then iconv — `charsetNoneEncoding: 'win1252'` now rides the
  built-in page automatically.
- Phase 2 (next major): iconv-lite moves to a compat addon package; core
  built-ins cover UTF8/ASCII/latin1/WIN1252 with zero deps.

## Status
Resolution pipeline + iconv codecs shipped. Transliteration pages phase 1
IMPLEMENTED (MFF-5, 2026-08-23): charset/pages.ts (CharsetPage,
defineSingleBytePage, built-in win1252), `transliterations` connect option,
page lookup wired into decoder.ts (user page → native → built-in → iconv;
charsetNoneEncoding + charsetOverrides names resolve through pages),
`@fast-firebird/core/charsets` subpath export, README section. 36 new tests
(20 unit + 4 integration × FB3/4/5/6); workspace suite 1491 green.
Phase 2 (iconv → compat addon) waits for the next major.

## SQL text (2026-12-18)
Statement text, describe names and status-vector strings go through
`connectionTextCodec` (charset/decoder.ts), installed on the WireConnection by
the attachment. Connection charset X → whole statement in X. NONE with
`charsetNoneEncoding`/`transcodeAdapter` → `encodeNoneSql`: only string
literals (incl. q'..' forms, skipping comments and quoted identifiers) take
the encoding; identifiers must stay UTF-8 or DDL fails ("unsuccessful metadata
update" / "string truncation" when the server stores a win1252 identifier in
the UTF-8 system tables — seen live on FB3–6). NONE unconfigured → UTF-8, as
before. Incoming NONE text: strict UTF-8 first (metadata names), else the codec
(echoed user text). Known gap: unconfigured NONE still encodes PARAMETERS as
latin1, which turns € into 0xAC silently — pre-existing, documented, untouched.

