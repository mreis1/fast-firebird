/**
 * `@fast-firebird/core/internal` — building blocks shared with sibling
 * packages of this monorepo (today: `@fast-firebird/native`).
 *
 * NOT a public API: no semver guarantee, may change in any release. It only
 * re-exports pure, transport-independent helpers (option resolution, value
 * codecs, charset codecs, named parameters, TPB building) so a second backend
 * can produce exactly the same values and options as the wire driver without
 * duplicating them. Nothing here touches the socket path, and importing the
 * main entry does not load this module.
 */
export {
  resolveOptions,
  type ResolvedOptions,
  NUMERICS_MODES,
  oneOf,
  resolveDatesMode,
  clampTimeout,
  blobsMayProduceLazy,
  resolveReadAhead,
  type ResolvedReadAhead,
} from './api/options.js';
export { normalizeParams, rewriteNamedParams, bindNamedParams, isNamedParams, isEmptyParamsObject } from './api/named-params.js';
export { ParamBuffer } from './protocol/buffers.js';
export { buildTpb, mergeTransactionOptions } from './protocol/transaction.js';
export { resolveTextCodec, connectionTextCodec, encodeNoneSql, type TextCodec, type TextCodecOptions, type ColumnTextMeta } from './charset/decoder.js';
export { CHARSETS_BY_ID, resolveCharset } from './charset/charsets.js';
export {
  decodeLocalDate,
  decodeTimeMs,
  decodeTimestamp,
  encodeTimestamp,
  encodeTimestampUtc,
  encodeDateOnly,
} from './types/datetime.js';
export { scaledBigInt, scaledNumber } from './types/numeric.js';
export { decodeDecFloat, encodeDecFloat } from './types/decfloat.js';
export { tzIdToZone, zoneToTzId } from './types/zoned-date.js';
export {
  TIME_TZ_BASE_DAYS,
  WallTimeVal,
  ZonedTimeVal,
  formatDate,
  formatTime,
  formatTimeTz,
  formatTimestamp,
  formatTimestampTz,
  requireTemporal,
  temporalDate,
  temporalDateTime,
  temporalKind,
  temporalParam,
  temporalTime,
  temporalZoned,
} from './types/date-modes.js';
export { ISC_CANCELLED, STATEMENT_TIMEOUT_CODES } from './api/errors.js';
export { executeScript } from './script/execute.js';
export {
  describeColumn,
  columnTypeName,
  renderSqlType,
  catalogRelations,
  catalogSql,
  applyCatalog,
  type ColumnDescribe,
} from './api/column-info.js';
