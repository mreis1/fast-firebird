import {
  FirebirdAuthError,
  FirebirdCancelledError,
  FirebirdConnectionError,
  FirebirdError,
  FirebirdStatementTimeoutError,
} from '@fast-firebird/core';
import { ISC_CANCELLED } from '@fast-firebird/core/internal';

/**
 * node-firebird-native-api throws a plain `Error` whose message is the
 * client's formatted status vector — the gds codes and SQLSTATE are NOT
 * exposed. We recover the codes the driver itself relies on from the first
 * message line (the server's message text is stable across versions);
 * everything else becomes a `FirebirdError` without `gdsCode`.
 */
const KNOWN: { re: RegExp; code: number; sqlState?: string; cls?: typeof FirebirdError }[] = [
  { re: /^operation was cancelled/im, code: ISC_CANCELLED, sqlState: 'HY008', cls: FirebirdCancelledError },
  { re: /^Your user name and password are not defined/im, code: 335544472, sqlState: '28000', cls: FirebirdAuthError },
  { re: /^Error occurred during login/im, code: 335545106, sqlState: '28000', cls: FirebirdAuthError },
  { re: /^violation of PRIMARY or UNIQUE KEY constraint/im, code: 335544665, sqlState: '23000' },
  { re: /^violation of FOREIGN KEY constraint/im, code: 335544466, sqlState: '23000' },
  { re: /^deadlock/im, code: 335544336, sqlState: '40001' },
  { re: /^lock conflict on no wait transaction/im, code: 335544345, sqlState: '40001' },
  { re: /^unsuccessful metadata update/im, code: 335544351, sqlState: '42000' },
  { re: /^Dynamic SQL Error/im, code: 335544569, sqlState: '42000' },
  { re: /^arithmetic exception, numeric overflow, or string truncation/im, code: 335544321, sqlState: '22000' },
  { re: /^conversion error from string/im, code: 335544334, sqlState: '22018' },
  { re: /^validation error for column/im, code: 335544347, sqlState: '23000' },
  { re: /^I\/O error during|^Unable to complete network request|^Error reading data from the connection|^Error writing data to the connection|^connection lost to database|^connection shutdown/im, code: 335544721, sqlState: '08006', cls: FirebirdConnectionError },
];

/** Statement-timeout messages (config, attachment and statement level). */
const TIMEOUT_RE = /statement timeout|Attachment level timeout expired|Statement level timeout expired|Config level timeout expired/i;

export function translateError(err: unknown, hint?: { timedOut?: boolean; cause?: unknown }): Error {
  if (err instanceof FirebirdError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (hint?.timedOut || TIMEOUT_RE.test(message)) {
    return new FirebirdStatementTimeoutError(message, ISC_CANCELLED, 'HY008');
  }
  for (const k of KNOWN) {
    if (k.re.test(message)) {
      const Cls = k.cls ?? FirebirdError;
      const e = new Cls(message, k.code, k.sqlState);
      if (hint?.cause !== undefined && Cls === FirebirdCancelledError) (e as Error).cause = hint.cause;
      return e;
    }
  }
  return new FirebirdError(message);
}
