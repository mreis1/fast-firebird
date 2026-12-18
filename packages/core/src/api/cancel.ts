import type { WireConnection } from '../protocol/wire.js';
import { FirebirdCancelledError, FirebirdStatementTimeoutError, ISC_CANCELLED } from './errors.js';

/**
 * Cancellation for one statement run (one call, or one whole stream).
 *
 * The run's wire work happens in "sections" (each holds the op lock). An
 * abort — from the caller's AbortSignal, or from the Firebird 3 statement
 * timeout emulation — that lands INSIDE a section sends op_cancel at once:
 * the server stops the statement and the op answers with isc_cancelled. An
 * abort that lands BETWEEN sections (queued behind another op, or a stream
 * whose consumer is busy) sends nothing: the next section refuses to start.
 * So op_cancel is only ever sent while this run's own op is on the wire, and
 * can never hit an unrelated operation.
 *
 * After a section in which op_cancel was sent, a cancel reset rides the next
 * packet (see WireConnection.queueCancelReset): if the statement had already
 * finished when the cancel arrived, the server would otherwise fail the
 * connection's next call.
 */
export class CancelScope {
  private active = false;
  private sent = false;
  private timedOut = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onAbort = (): void => this.trigger();

  /**
   * @param emulatedTimeoutMs client-side statement timeout (Firebird 3, which
   *   has no p_sqldata_timeout); its clock starts at the first section.
   */
  constructor(
    private readonly wire: WireConnection,
    private readonly signal: AbortSignal | undefined,
    private readonly emulatedTimeoutMs = 0,
  ) {
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  /** Nothing to watch: the caller can skip the scope entirely. */
  static needed(signal: AbortSignal | undefined, emulatedTimeoutMs: number): boolean {
    return signal !== undefined || emulatedTimeoutMs > 0;
  }

  private trigger(): void {
    if (this.active && !this.sent) {
      this.sent = true;
      this.wire.sendCancel();
    }
  }

  /** Throw if the run was aborted or timed out (call between sections too). */
  throwIfCancelled(): void {
    if (this.timedOut) {
      throw new FirebirdStatementTimeoutError(
        `Statement timeout of ${this.emulatedTimeoutMs}ms expired (statementTimeoutMs)`,
        ISC_CANCELLED,
        'HY008',
      );
    }
    if (this.signal?.aborted) throw abortedError(this.signal);
  }

  /** Run one wire section (the caller holds the op lock). */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    this.throwIfCancelled();
    if (this.emulatedTimeoutMs > 0 && !this.timer) {
      this.timer = setTimeout(() => {
        this.timedOut = true;
        this.trigger();
      }, this.emulatedTimeoutMs);
      this.timer.unref?.();
    }
    this.active = true;
    try {
      return await fn();
    } catch (err) {
      throw this.translate(err);
    } finally {
      this.active = false;
      if (this.sent) {
        this.sent = false;
        this.wire.queueCancelReset();
      }
    }
  }

  /** Give the server's isc_cancelled the cause the caller can recognize. */
  private translate(err: unknown): unknown {
    if (!(err instanceof FirebirdCancelledError)) return err;
    if (this.timedOut && !(err instanceof FirebirdStatementTimeoutError)) {
      const t = new FirebirdStatementTimeoutError(
        `Statement timeout of ${this.emulatedTimeoutMs}ms expired (statementTimeoutMs): ${err.message}`,
        err.gdsCode,
        err.sqlState,
        err.statusVector,
      );
      return t;
    }
    if (this.signal?.aborted && err.cause === undefined) err.cause = this.signal.reason;
    return err;
  }

  dispose(): void {
    this.signal?.removeEventListener('abort', this.onAbort);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** The error a run rejects with when its signal fired before the server saw it. */
export function abortedError(signal: AbortSignal): FirebirdCancelledError {
  const err = new FirebirdCancelledError('Operation aborted (AbortSignal)', ISC_CANCELLED, 'HY008');
  err.cause = signal.reason;
  return err;
}

/** Reject at once if the signal already fired. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortedError(signal);
}
