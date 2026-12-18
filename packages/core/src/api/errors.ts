/** One entry of a decoded Firebird status vector. */
export interface StatusVectorArg {
  type: 'gds' | 'string' | 'number' | 'interpreted' | 'sql_state';
  value: number | string;
}

export class FirebirdError extends Error {
  override name = 'FirebirdError';

  constructor(
    message: string,
    /** Primary isc_* / gds error code (first arg_gds in the vector), if any. */
    readonly gdsCode?: number,
    /** SQLSTATE (arg_sql_state) when the server provided one. */
    readonly sqlState?: string,
    /** Full decoded status vector for advanced consumers. */
    readonly statusVector: StatusVectorArg[] = [],
  ) {
    super(message);
  }
}

export class FirebirdConnectionError extends FirebirdError {
  override name = 'FirebirdConnectionError';
}

export class FirebirdAuthError extends FirebirdError {
  override name = 'FirebirdAuthError';
}

export class FirebirdProtocolError extends FirebirdError {
  override name = 'FirebirdProtocolError';
}

/** Misuse of a lazy Blob handle (e.g. read after its transaction closed). */
export class FirebirdBlobError extends FirebirdError {
  override name = 'FirebirdBlobError';
}

/** isc_cancelled: "operation was cancelled" (SQLSTATE HY008). */
export const ISC_CANCELLED = 335544794;

/**
 * Secondary codes the server adds after isc_cancelled when a statement
 * timeout fired: config level (firebird.conf `StatementTimeout`), attachment
 * level (`SET STATEMENT TIMEOUT`) and statement level (`statementTimeoutMs`).
 */
export const STATEMENT_TIMEOUT_CODES: ReadonlySet<number> = new Set([335545127, 335545128, 335545129]);

/**
 * The operation was cancelled: by an `AbortSignal` (the driver sent
 * `op_cancel`, or the signal fired before the statement reached the wire),
 * by another attachment (`delete from mon$statements`), or by a timeout (see
 * {@link FirebirdStatementTimeoutError}). The connection stays usable.
 * `gdsCode` is always isc_cancelled (335544794); when an `AbortSignal` caused
 * it, `cause` holds `signal.reason`.
 */
export class FirebirdCancelledError extends FirebirdError {
  override name = 'FirebirdCancelledError';
}

/**
 * A statement timeout expired: `statementTimeoutMs` (per query or per
 * connection), `SET STATEMENT TIMEOUT`, or the server's `StatementTimeout`
 * setting. A subclass of {@link FirebirdCancelledError}; the connection stays
 * usable.
 */
export class FirebirdStatementTimeoutError extends FirebirdCancelledError {
  override name = 'FirebirdStatementTimeoutError';
}
