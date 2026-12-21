/**
 * @fast-firebird/native — EXPERIMENTAL.
 *
 * The @fast-firebird API over the official Firebird client library
 * (fbclient / libEngine), through the `node-firebird-native-api` N-API
 * binding. Use it for embedded databases (no server) or when the client
 * library is a requirement; otherwise prefer the pure-TypeScript
 * `@fast-firebird/core`, which needs no native code at all.
 */
export {
  connect,
  createDatabase,
  connectionString,
  NativeAttachment,
  NativeTransaction,
  NativePreparedStatement,
  NativeEventListener,
  type NativeConnectInput,
  type NativeOptions,
  type FetchMode,
} from './attachment.js';
export { createPool, type NativePool, type NativePoolOptions } from './pool.js';
export { isNativeAvailable } from './binding.js';
export { Blob, prefetchBlobs } from './blob.js';
export type { NativeColumn } from './codec.js';
export {
  FirebirdError,
  FirebirdAuthError,
  FirebirdConnectionError,
  FirebirdCancelledError,
  FirebirdStatementTimeoutError,
  FirebirdBlobError,
  ZonedDate,
  type QueryResult,
  type QueryOptions,
  type Row,
  type ColumnInfo,
  type QueryParams,
  type TransactionOptions,
  type Pool,
  type PoolSettings,
  type PoolStats,
  type BlobHandle,
  type BlobMode,
  type BlobColumnModes,
  type BlobsOption,
  type BlobReadAheadOption,
} from '@fast-firebird/core';
