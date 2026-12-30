export { connect, create as createDatabase, Attachment, type ConnectInput } from './api/attachment.js';
export { Transaction, type RestartOptions } from './api/transaction.js';
export { PreparedStatement } from './api/prepared.js';
export {
  Pool,
  createPool,
  type PoolOptions,
  type PoolStats,
  type PoolSettings,
  type PoolTarget,
  type PoolConnector,
  type PoolableConnection,
  type PoolTransaction,
} from './pool/pool.js';
export { SharedSnapshot, type SharedSnapshotOptions } from './pool/snapshot.js';
export {
  parseScript,
  classifyStatement,
  classifyClientCommand,
  commentRanges,
  stripComments,
  ScriptParseError,
  type ClientCommand,
  type ParsedStatement,
  type ParseScriptOptions,
  type StatementKind,
} from './script/parser.js';
export {
  type ExecuteScriptOptions,
  type ScriptExecutionResult,
  type StatementResult,
} from './script/execute.js';
export { EventListener, EventChannel } from './events/events.js';
export {
  Service,
  connectService,
  type ServiceConnectOptions,
  type ServerInfo,
  type NBackupOptions,
  type NRestoreOptions,
} from './services/service.js';
export type { QueryResult, Row, QueryOptions, ColumnInfo, ColumnMetadataMode } from './api/session.js';
export { Blob, prefetchBlobs, type BlobHandle } from './api/blob.js';
export {
  DIAGNOSTICS_CHANNELS,
  type DiagnosticsConnectionInfo,
  type QueryOperation,
  type QueryTraceContext,
  type ConnectMode,
  type ConnectTraceContext,
  type TransactionAction,
  type TransactionTraceContext,
  type PoolAcquireTraceContext,
  type PoolReleaseMessage,
} from './api/diagnostics.js';
export { ZonedDate } from './types/zoned-date.js';
export { DEFAULT_LOCK_TIMEOUT_SECONDS, type TransactionOptions, type IsolationLevel } from './protocol/transaction.js';
export type { ParamValue, TemporalValue } from './protocol/msgcodec.js';
export type { NumericsMode } from './types/numeric.js';
export type { DatesMode } from './types/date-modes.js';
export {
  rewriteNamedParams,
  FirebirdParamError,
  type NamedParams,
  type QueryParams,
  type RewrittenSql,
} from './api/named-params.js';
export {
  FirebirdBatchError,
  type BatchOptions,
  type BatchResult,
  type BatchRow,
  type BatchRowError,
  type BatchRows,
} from './api/batch.js';
export type { FirebirdConnectionOptions, LegacyOptionAliases, WireCryptOption, BlobMode, BlobColumnModes, BlobsOption, BlobReadAheadOption } from './api/options.js';
export {
  clearAuthPluginMemory,
  DEFAULT_AUTH_PLUGINS,
  DEFAULT_WIRE_CRYPT_PLUGINS,
  type AuthPluginName,
  type WireCryptPluginName,
} from './protocol/negotiate.js';
export {
  FirebirdError,
  FirebirdAuthError,
  FirebirdConnectionError,
  FirebirdProtocolError,
  FirebirdBlobError,
  FirebirdCancelledError,
  FirebirdStatementTimeoutError,
} from './api/errors.js';
export type { FirebirdTranscodeAdapter, DecodeContext, EncodeContext } from './charset/decoder.js';
export {
  defineSingleBytePage,
  win1252,
  type CharsetPage,
  type CharsetStreamDecoder,
  type DecodeErrorMode,
} from './charset/pages.js';
export { aliasPage } from './charset/alias.js';
