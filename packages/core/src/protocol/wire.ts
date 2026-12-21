import { Transport } from './transport.js';
import { XdrWriter } from './xdr.js';
import { IscArg, Op } from './constants.js';
import {
  FirebirdCancelledError,
  FirebirdError,
  FirebirdStatementTimeoutError,
  ISC_CANCELLED,
  STATEMENT_TIMEOUT_CODES,
  type StatusVectorArg,
} from '../api/errors.js';
import type { ConnectionTextCodec } from '../charset/decoder.js';
import messageTable from './messages.json' with { type: 'json' };

// fb_cancel_operation kinds (consts_pub.h).
const FB_CANCEL_DISABLE = 1;
const FB_CANCEL_ENABLE = 2;
const FB_CANCEL_RAISE = 3;
/** op_cancel(fb_cancel_disable) + op_cancel(fb_cancel_enable). */
const CANCEL_RESET = Buffer.from([0, 0, 0, 91, 0, 0, 0, FB_CANCEL_DISABLE, 0, 0, 0, 91, 0, 0, 0, FB_CANCEL_ENABLE]);

const MESSAGES = messageTable as Record<string, { m: string; s?: string }>;

function formatGdsMessage(code: number, params: string[]): { text: string; sqlState?: string } {
  const entry = MESSAGES[String(code)];
  if (!entry) {
    return { text: `Firebird error ${code}${params.length ? ` (${params.join(', ')})` : ''}` };
  }
  const text = entry.m.replace(/@(\d+)/g, (_, n: string) => params[Number(n) - 1] ?? `@${n}`);
  return { text, sqlState: entry.s };
}

export interface GenericResponse {
  handle: number;
  /** 8-byte object id (blob id, etc.) as received. */
  oid: Buffer;
  data: Buffer;
  warnings: StatusVectorArg[];
}

/**
 * Low-level operation reader/writer over the transport. Owns the packet
 * writer (single-flush discipline) and the incremental XDR read helpers.
 */
export class WireConnection {
  readonly writer = new XdrWriter(4096);
  /** Negotiated protocol version; set by the handshake. */
  protocolVersion = 13;
  /**
   * Packet flushes so far — a faithful proxy for round trips, since every
   * flush is followed by at least one awaited response. First-class metric
   * per plans/performance.md; tests assert budgets against it.
   */
  flushCount = 0;
  /**
   * Set when the server answered with a connection-class error (SQLSTATE
   * 08xxx, e.g. "connection shutdown" after `delete from mon$attachments`, or
   * "database shutdown"): the attachment is gone even though the socket may
   * still be open. `Attachment.isAlive` reads it, so a pool discards the
   * connection at release instead of handing it out again.
   */
  broken = false;
  /** Deferred (lazy-send) operations whose responses are pending, FIFO. */
  private deferredResponses = 0;
  /** A cancel reset must lead the next packet (see queueCancelReset). */
  private cancelResetPending = false;
  /**
   * Max blob size (bytes) the server may inline with row data — written into
   * every op_execute at protocol ≥ 19. 0 = disabled.
   */
  inlineBlobSize = 0;
  /**
   * op_inline_blob consumer (set by the attachment): the server volunteers
   * small blobs ahead of fetch/sql responses; they must be consumed wherever
   * ops are read, so readOp() dispatches them here.
   */
  onInlineBlob?: (txId: number, blobId: Buffer, info: Buffer, data: Buffer) => void;

  /**
   * Connection-charset text: SQL statements out; column names and error
   * messages in. UTF-8 until the attachment installs the real one.
   */
  text: ConnectionTextCodec = { encode: (v) => Buffer.from(v, 'utf8'), decode: (b) => b.toString('utf8') };

  constructor(readonly transport: Transport) {}

  flush(): void {
    if (this.writer.length === 0) return;
    this.flushCount++;
    const packet = this.writer.finish();
    if (this.cancelResetPending) {
      this.cancelResetPending = false;
      this.transport.write(Buffer.concat([CANCEL_RESET, packet]));
      return;
    }
    this.transport.write(packet);
  }

  /** Note one deferred op written (response consumed later, FIFO). */
  markDeferred(): void {
    this.deferredResponses++;
  }

  // ── incremental XDR reads ────────────────────────────────────────────────
  async readInt32(): Promise<number> {
    return (await this.transport.read(4)).readInt32BE(0);
  }

  async readOpaque(): Promise<Buffer> {
    const len = (await this.transport.read(4)).readUInt32BE(0);
    if (len === 0) return Buffer.alloc(0);
    const padded = (len + 3) & ~3;
    const data = await this.transport.read(padded);
    return data.subarray(0, len);
  }

  /** Protocol strings (plugin names, keys): always ASCII/UTF-8. */
  async readString(): Promise<string> {
    return (await this.readOpaque()).toString('utf8');
  }

  /** Server text in the connection charset (status-vector arguments). */
  async readText(): Promise<string> {
    return this.text.decode(await this.readOpaque());
  }

  /**
   * Read the next operation code, skipping op_dummy keep-alives and
   * consuming any deferred-op responses queued before it.
   */
  async readOp(): Promise<number> {
    for (;;) {
      const op = await this.readInt32();
      if (op === Op.dummy) continue;
      if (op === Op.response && this.deferredResponses > 0) {
        this.deferredResponses--;
        // A deferred op's error is dropped by design — and must NOT be
        // thrown: the caller is waiting for its OWN response, which is still
        // unread behind this one. Throwing here used to hand the deferred
        // error to the wrong operation and leave its real response in the
        // stream for the next one (a one-response desync: e.g. a commit's
        // response read as the next transaction's handle). Connection-lost
        // errors still mark the wire broken.
        await this.readResponseBody();
        continue;
      }
      if (op === Op.inline_blob) {
        // P_INLINE_BLOB: tran id (int32), blob id (8 raw), blob info
        // (counted opaque), blob data (counted opaque; UInt16LE-framed
        // segments inside — same framing as op_get_segment responses).
        const txId = await this.readInt32();
        const blobId = Buffer.from(await this.transport.read(8));
        const info = Buffer.from(await this.readOpaque());
        const data = Buffer.from(await this.readOpaque());
        this.onInlineBlob?.(txId, blobId, info, data); // no handler → drop (stay in sync)
        continue;
      }
      return op;
    }
  }

  /** Expect an op_response; parse it and throw on error status. */
  async readResponse(): Promise<GenericResponse> {
    const op = await this.readOp();
    if (op !== Op.response) {
      throw new FirebirdError(`Protocol error: expected op_response(9), got op ${op}`);
    }
    return this.parseResponseBody();
  }

  async parseResponseBody(): Promise<GenericResponse> {
    const { response, error } = await this.readResponseBody();
    if (error) throw error;
    return response;
  }

  /** Read a whole op_response body; a server error is returned, not thrown. */
  private async readResponseBody(): Promise<{ response: GenericResponse; error: FirebirdError | null }> {
    const handle = await this.readInt32();
    const oid = Buffer.from(await this.transport.read(8));
    const data = Buffer.from(await this.readOpaque());
    const { error, warnings } = await this.readStatusVector();
    if (error && isConnectionLost(error)) this.broken = true;
    return { response: { handle, oid, data, warnings }, error };
  }

  /** Decode the status vector; returns an Error if it carries one. */
  async readStatusVector(): Promise<{ error: FirebirdError | null; warnings: StatusVectorArg[] }> {
    interface Cluster {
      code: number;
      warning: boolean;
      params: string[];
      interpreted?: string;
    }
    const args: StatusVectorArg[] = [];
    const clusters: Cluster[] = [];
    let current: Cluster | null = null;
    let sqlState: string | undefined;

    for (;;) {
      const arg = await this.readInt32();
      if (arg === IscArg.end) break;
      switch (arg) {
        case IscArg.gds:
        case IscArg.warning: {
          const code = await this.readInt32();
          if (code !== 0) {
            args.push({ type: 'gds', value: code });
            current = { code, warning: arg === IscArg.warning, params: [] };
            clusters.push(current);
          }
          break;
        }
        case IscArg.string:
        case IscArg.cstring: {
          const s = await this.readText();
          args.push({ type: 'string', value: s });
          current?.params.push(s);
          break;
        }
        case IscArg.interpreted: {
          const s = await this.readText();
          args.push({ type: 'interpreted', value: s });
          if (current) current.interpreted = s;
          break;
        }
        case IscArg.sql_state: {
          const s = await this.readText();
          args.push({ type: 'sql_state', value: s });
          sqlState = s;
          break;
        }
        case IscArg.number: {
          const n = await this.readInt32();
          args.push({ type: 'number', value: n });
          current?.params.push(String(n));
          break;
        }
        default:
          throw new FirebirdError(`Unexpected status vector argument type ${arg}`);
      }
    }

    const errors = clusters.filter((c) => !c.warning);
    if (errors.length === 0) return { error: null, warnings: args };

    const lines: string[] = [];
    let tableSqlState: string | undefined;
    for (const c of errors) {
      const { text, sqlState: s } = formatGdsMessage(c.code, c.params);
      lines.push(c.interpreted ?? text);
      tableSqlState ??= s;
    }
    const first = errors[0]!;
    const ErrorClass =
      first.code !== ISC_CANCELLED
        ? FirebirdError
        : errors.some((c) => STATEMENT_TIMEOUT_CODES.has(c.code))
          ? FirebirdStatementTimeoutError
          : FirebirdCancelledError;
    return {
      error: new ErrorClass(lines.join('\n'), first.code, sqlState ?? tableSqlState, args),
      warnings: [],
    };
  }

  /**
   * Ask the server to cancel the operation running on this attachment
   * (op_cancel, fb_cancel_raise; protocol >= 12). Sent at once, straight to
   * the transport, while another op is waiting for its response: it bypasses
   * the op lock and the packet writer (which holds only complete deferred
   * packets at that point, so nothing is torn). op_cancel has no response:
   * the running op itself answers, with isc_cancelled. The server handles the
   * packet out of band only when it arrives alone in a network packet with
   * nothing else queued, hence a single 8-byte write.
   */
  sendCancel(): void {
    if (!this.transport.isOpen) return;
    const pkt = Buffer.allocUnsafe(8);
    pkt.writeInt32BE(Op.cancel, 0);
    pkt.writeInt32BE(FB_CANCEL_RAISE, 4);
    try {
      this.transport.write(pkt);
    } catch {
      // The transport failed meanwhile: the pending read rejects on its own.
    }
  }

  /**
   * Clear a cancel request that reached the server too late to stop its
   * operation. A raise that arrives while nothing runs is dropped by the
   * server ("nothing to cancel"), but one processed in the last moments of
   * the call — after its final cancel check, before the call returns — stays
   * as a flag on the attachment and fails the NEXT call with isc_cancelled.
   * fb_cancel_disable clears that flag and fb_cancel_enable turns cancelling
   * back on. Neither has a response, so both ride the next packet: no round
   * trip. TCP order puts them after the raise.
   *
   * They go at the HEAD of that packet, ahead of anything already queued:
   * deferred ops written during the cancelled section (the cursor's
   * DSQL_close, a statement drop) are server calls too, and a stale flag
   * would cancel the first of them.
   */
  queueCancelReset(): void {
    this.cancelResetPending = true;
  }

  close(): void {
    this.transport.close();
  }
}

/**
 * Codes after which the attachment is gone, wherever they sit in the vector:
 * isc_att_shutdown "connection shutdown" (08003), isc_lost_db_connection
 * (08006), and isc_shutdown "database @1 shutdown" (HY000, but attachments
 * are killed).
 */
const LOST_CODES = new Set([335544856, 335544741, 335544528]);

/** A server error after which the attachment is unusable (SQLSTATE class 08, as JDBC pools treat it). */
export function isConnectionLost(err: FirebirdError): boolean {
  if (err.sqlState?.startsWith('08')) return true;
  return err.statusVector.some((a) => a.type === 'gds' && LOST_CODES.has(a.value as number));
}
