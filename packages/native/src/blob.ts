/**
 * Lazy blob handles over the Firebird client library (IBlob).
 *
 * Same public surface and semantics as `@fast-firebird/core`'s `Blob`
 * (`head`, `close`, `buffer`, `text`, `toFile`, `size`, `stream`,
 * `Blob.prefetch` / `prefetchBlobs`); core's class is bound to the wire
 * protocol, so this is a sibling implementation of the shared `BlobHandle`
 * interface. Every client call runs on the attachment's operation lock (the
 * attachment's IStatus is not thread-safe), exactly like core serializes
 * wire ops.
 */
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FirebirdBlobError, type BlobHandle } from '@fast-firebird/core';
import type { ResolvedReadAhead, TextCodec } from '@fast-firebird/core/internal';
import type * as Fb from 'node-firebird-native-api';

/**
 * Client-library blob primitives bound to one transaction, provided by the
 * attachment. `open`/`read`/`close`/`totalLength` must run under `lock`.
 * @internal
 */
export interface NativeBlobIo {
  lock<T>(fn: () => Promise<T>): Promise<T>;
  /** IAttachment::openBlob in the owning transaction. */
  open(id: Uint8Array): Promise<Fb.Blob>;
  /** One IBlob::getSegment into `buf`: byte count, or null at end of blob. */
  read(h: Fb.Blob, buf: Buffer): Promise<number | null>;
  /** Close (or, when the transaction is gone, just release) a handle. Never throws. */
  close(h: Fb.Blob, alive: boolean): Promise<void>;
  /** isc_info_blob_total_length of an open handle. */
  totalLength(h: Fb.Blob): Promise<number>;
}

/** Everything a lazy handle needs to fetch itself later. @internal */
export interface NativeBlobScope {
  io: NativeBlobIo;
  /** Grouping key for bulk prefetch: the owning ITransaction. */
  tx: object;
  /** Buffer size per getSegment call (blobReadChunkSize). */
  chunkSize: number;
  /** True while the owning transaction and attachment are usable. */
  isAlive(): boolean;
  /** queryStream read-ahead store (blobReadAhead). */
  prefetch?: { take(idHex: string): Promise<Buffer> | null; has(idHex: string): boolean };
}

const STALE = "blob handle used after its transaction closed — read lazy blobs before commit, or use blobs:'eager'";

/** Read the rest of an open handle (call under the lock). */
async function drain(io: NativeBlobIo, h: Fb.Blob, chunkSize: number, into: Buffer[]): Promise<number> {
  const scratch = Buffer.allocUnsafe(chunkSize);
  let total = 0;
  for (;;) {
    const n = await io.read(h, scratch);
    if (n === null) return total;
    into.push(Buffer.from(scratch.subarray(0, n)));
    total += n;
  }
}

/** Open, read whole, close (call under the lock). */
async function readWhole(io: NativeBlobIo, id: Uint8Array, chunkSize: number): Promise<Buffer> {
  const h = await io.open(id);
  const parts: Buffer[] = [];
  let total: number;
  try {
    total = await drain(io, h, chunkSize, parts);
  } catch (err) {
    await io.close(h, true);
    throw err;
  }
  await io.close(h, true);
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, total);
}

/**
 * A lazy handle to a Firebird blob. Nothing is fetched until you call a
 * method. VALID ONLY until its transaction closes — Firebird blob ids are
 * transaction-scoped; reading one after commit throws `FirebirdBlobError`.
 *
 * `head(n)` reads just the first bytes and KEEPS the client handle open at
 * its position — a later `buffer()`/`stream()` resumes from there.
 */
export class Blob implements BlobHandle {
  private cached: Buffer | null = null;
  private consumed: Buffer[] = [];
  private consumedBytes = 0;
  private cursor: Fb.Blob | null = null;
  private atEof = false;
  private hex: string | undefined;

  /** @internal */
  constructor(
    private readonly id: Uint8Array,
    /** Blob subtype: 0 = binary, 1 = text. */
    readonly subType: number,
    private readonly scope: NativeBlobScope,
    private readonly textCodec: TextCodec | null,
  ) {}

  private get idHex(): string {
    return (this.hex ??= Buffer.from(this.id).toString('hex'));
  }

  private assertAlive(): void {
    if (!this.scope.isAlive()) throw new FirebirdBlobError(STALE);
  }

  /**
   * Bulk-materialize many lazy handles. With the client library there is no
   * cross-blob pipelining to win (each segment is one client call), so the
   * blobs of each transaction are read back to back in ONE operation-lock
   * section; afterwards `buffer()`/`text()`/`stream()` are served from
   * memory. Same convenience rules as core: `null`/`undefined`, duplicates,
   * cached blobs, blobs with an open `head()` cursor and blobs owned by a
   * `blobReadAhead` store are skipped. Throws if a target transaction is
   * closed or a read fails.
   */
  static async prefetch(blobs: ReadonlyArray<Blob | null | undefined>): Promise<void> {
    const groups = new Map<object, Blob[]>();
    const seen = new Set<Blob>();
    for (const b of blobs) {
      if (!(b instanceof Blob) || seen.has(b)) continue;
      seen.add(b);
      if (b.cached !== null || b.cursor !== null || b.consumedBytes > 0) continue;
      if (b.scope.prefetch?.has(b.idHex)) continue;
      const g = groups.get(b.scope.tx) ?? [];
      groups.set(b.scope.tx, g);
      g.push(b);
    }
    for (const group of groups.values()) {
      const scope = group[0]!.scope;
      if (!scope.isAlive()) throw new FirebirdBlobError('prefetchBlobs: a blob handle belongs to an already-closed transaction');
      await scope.io.lock(async () => {
        for (const b of group) {
          if (b.cached !== null) continue;
          if (!scope.isAlive()) throw new FirebirdBlobError('prefetchBlobs: a blob handle belongs to an already-closed transaction');
          b.cached = await readWhole(scope.io, b.id, scope.chunkSize);
        }
      });
    }
  }

  /**
   * Read the first `n` bytes and keep the handle open at its position: a
   * later `buffer()`, `stream()` or `head(m > n)` RESUMES. Raw bytes (no
   * charset decode); fewer than `n` when the blob is shorter. Release an
   * unfinished cursor early with `close()`.
   */
  async head(n: number): Promise<Buffer> {
    if (n <= 0) return Buffer.alloc(0);
    if (this.cached) return this.cached.subarray(0, Math.min(n, this.cached.length));
    this.assertAlive();
    if (this.scope.prefetch?.has(this.idHex)) {
      const full = await this.buffer();
      return full.subarray(0, Math.min(n, full.length));
    }
    if (!this.atEof && this.consumedBytes < n) {
      const { io, chunkSize } = this.scope;
      await io.lock(async () => {
        if (this.atEof || this.consumedBytes >= n) return;
        if (!this.scope.isAlive()) throw new FirebirdBlobError(STALE);
        if (this.cursor === null) this.cursor = await io.open(this.id);
        const scratch = Buffer.allocUnsafe(chunkSize);
        while (!this.atEof && this.consumedBytes < n) {
          const got = await io.read(this.cursor, scratch);
          if (got === null) {
            await this.finishCursor();
          } else {
            this.consumed.push(Buffer.from(scratch.subarray(0, got)));
            this.consumedBytes += got;
          }
        }
      });
    }
    this.promoteIfComplete();
    const have = this.cached ?? Buffer.concat(this.consumed, this.consumedBytes);
    return have.subarray(0, Math.min(n, have.length));
  }

  /** End of blob on the cursor: close it (under the lock). */
  private async finishCursor(): Promise<void> {
    this.atEof = true;
    const h = this.cursor;
    this.cursor = null;
    if (h !== null) await this.scope.io.close(h, true);
  }

  private promoteIfComplete(): void {
    if (this.atEof && this.cached === null) {
      this.cached = Buffer.concat(this.consumed, this.consumedBytes);
      this.consumed = [];
    }
  }

  /**
   * Release an open `head()` cursor without finishing the read. Resets the
   * cursor — a later read starts from byte 0. Idempotent; no-op when nothing
   * is open.
   */
  async close(): Promise<void> {
    const h = this.cursor;
    this.cursor = null;
    this.consumed = [];
    this.consumedBytes = 0;
    this.atEof = false;
    if (h === null) return;
    await this.scope.io.lock(() => this.scope.io.close(h, this.scope.isAlive())).catch(() => undefined);
  }

  /** Materialize the full blob as a Buffer (cached; subsequent calls are free). */
  async buffer(): Promise<Buffer> {
    if (this.cached) return this.cached;
    this.assertAlive();
    const prefetched = this.scope.prefetch?.take(this.idHex);
    if (prefetched) {
      this.cached = await prefetched;
      return this.cached;
    }
    const { io, chunkSize } = this.scope;
    const data = await io.lock(async () => {
      if (this.cached) return this.cached;
      if (!this.scope.isAlive()) throw new FirebirdBlobError(STALE);
      if (this.cursor === null && this.consumedBytes === 0 && !this.atEof) return readWhole(io, this.id, chunkSize);
      // Resume from the head() cursor: no re-open, no re-transfer.
      if (this.cursor !== null) {
        const parts: Buffer[] = [];
        let more: number;
        try {
          more = await drain(io, this.cursor, chunkSize, parts);
        } catch (err) {
          const h = this.cursor;
          this.cursor = null;
          this.consumed = [];
          this.consumedBytes = 0;
          await io.close(h, true);
          throw err;
        }
        for (const p of parts) this.consumed.push(p);
        this.consumedBytes += more;
        await this.finishCursor();
      }
      return Buffer.concat(this.consumed, this.consumedBytes);
    });
    this.cached = data;
    this.consumed = [];
    return data;
  }

  /**
   * Materialize as a decoded string. Subtype-1 (text) blobs use the column's
   * charset codec (charset NONE → charsetNoneEncoding / transcodeAdapter, as
   * in core); binary blobs use `encoding` (default utf8).
   */
  async text(encoding?: BufferEncoding): Promise<string> {
    const buf = await this.buffer();
    if (this.subType === 1 && this.textCodec && !encoding) {
      const decoded = this.textCodec.decode(buf);
      return typeof decoded === 'string' ? decoded : decoded.toString('utf8');
    }
    return buf.toString(encoding ?? 'utf8');
  }

  /** Stream the blob into a file (created or truncated). Returns bytes written. */
  async toFile(path: string): Promise<number> {
    let bytes = 0;
    await pipeline(
      this.stream(),
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const c of chunks) {
          bytes += c.length;
          yield c;
        }
      },
      createWriteStream(path),
    );
    return bytes;
  }

  /** Total byte length (isc_info_blob_total_length; opens + closes the blob). */
  async size(): Promise<number> {
    if (this.cached) return this.cached.length;
    this.assertAlive();
    const { io } = this.scope;
    return io.lock(async () => {
      if (!this.scope.isAlive()) throw new FirebirdBlobError(STALE);
      const h = await io.open(this.id);
      try {
        return await io.totalLength(h);
      } finally {
        await io.close(h, true);
      }
    });
  }

  /**
   * Stream the blob in backpressured chunks (one getSegment per pull, at
   * most `chunkSize` bytes — default blobReadChunkSize). One-shot. Abandoning
   * the stream early (`destroy()`, `break` out of for-await, an error)
   * closes the client handle.
   */
  stream(opts: { chunkSize?: number } = {}): Readable {
    this.assertAlive();
    this.promoteIfComplete();
    if (this.cached || this.scope.prefetch?.has(this.idHex)) {
      const self = this;
      return Readable.from(
        (async function* () {
          yield await self.buffer();
        })(),
      );
    }
    const scope = this.scope;
    const { io } = scope;
    const id = this.id;
    const chunkSize = Math.min(Math.max(1, Math.floor(opts.chunkSize ?? scope.chunkSize)), 65_535);
    // Take over a head() cursor: emit its bytes first, then continue.
    let preamble: Buffer | null = this.consumedBytes > 0 ? Buffer.concat(this.consumed, this.consumedBytes) : null;
    let handle: Fb.Blob | null = this.cursor;
    this.cursor = null;
    this.consumed = [];
    this.consumedBytes = 0;
    this.atEof = false;
    let finished = false;
    let pulling = false;
    const scratch = Buffer.allocUnsafe(chunkSize);

    const pull = (readable: Readable): void => {
      if (pulling || finished) return;
      pulling = true;
      void io
        .lock(async (): Promise<Buffer | null | undefined> => {
          if (finished) return undefined; // destroyed while queued
          if (!scope.isAlive()) throw new FirebirdBlobError('blob stream used after its transaction closed');
          if (handle === null) handle = await io.open(id);
          const n = await io.read(handle, scratch);
          if (n === null) {
            finished = true;
            const h = handle;
            handle = null;
            await io.close(h, true);
            return null;
          }
          return Buffer.from(scratch.subarray(0, n));
        })
        .then((seg) => {
          pulling = false;
          if (seg === undefined) return;
          if (seg === null) {
            readable.push(null);
            return;
          }
          if (finished) return; // destroy() owns the handle now
          if (seg.length === 0 || readable.push(seg)) pull(readable);
        })
        .catch((err) => {
          pulling = false;
          readable.destroy(err as Error);
        });
    };

    return new Readable({
      read(): void {
        if (preamble) {
          const p = preamble;
          preamble = null;
          if (!this.push(p)) return;
        }
        pull(this);
      },
      destroy(err, cb): void {
        const abandoned = !finished;
        finished = true;
        if (abandoned) {
          void io
            .lock(async () => {
              const h = handle;
              handle = null;
              if (h !== null) await io.close(h, scope.isAlive());
            })
            .catch(() => undefined);
        }
        cb(err);
      },
    });
  }
}

/** Functional alias for {@link Blob.prefetch}: bulk-materialize lazy handles. */
export function prefetchBlobs(blobs: ReadonlyArray<Blob | null | undefined>): Promise<void> {
  return Blob.prefetch(blobs);
}

/**
 * `blobReadAhead` for `queryStream`: while the consumer processes row N, the
 * blobs of rows up to N + depth are read in background lock slices (a few
 * segments each, so the consumer's own calls interleave). With the client
 * library the reads run on the libuv thread pool, so they overlap the
 * consumer's JS work. Same contract as core's prefetcher: `take()` hands
 * bytes over once, `null` means "read on demand", errors surface only on
 * `take()`, `maxBytes` bounds unconsumed bytes (may overshoot by one blob).
 * @internal
 */
export class NativeBlobPrefetcher {
  private readonly entries = new Map<string, Entry>();
  private readonly queue: Entry[] = [];
  private usedBytes = 0;
  private watermark = -1;
  private running = false;
  private closed = false;

  constructor(
    private readonly io: NativeBlobIo,
    private readonly chunkSize: number,
    private readonly cfg: ResolvedReadAhead,
    private readonly isAlive: () => boolean,
  ) {}

  addRow(rowIdx: number, ids: Uint8Array[]): void {
    if (this.closed) return;
    for (const id of ids) {
      const idHex = Buffer.from(id).toString('hex');
      if (this.entries.has(idHex)) continue;
      const e: Entry = { idHex, id, rowIdx, state: 'queued', chunks: [], bytes: 0, claimed: false };
      this.entries.set(idHex, e);
      this.queue.push(e);
    }
  }

  advance(rowIdx: number): void {
    this.watermark = rowIdx + this.cfg.depth;
    this.kick();
  }

  has(idHex: string): boolean {
    const e = this.entries.get(idHex);
    return e !== undefined && e.state !== 'aborted';
  }

  take(idHex: string): Promise<Buffer> | null {
    const e = this.entries.get(idHex);
    if (!e || e.state === 'aborted') return null;
    e.claimed = true;
    if (e.state === 'done') {
      const buf = Buffer.concat(e.chunks, e.bytes);
      this.release(e);
      return Promise.resolve(buf);
    }
    if (e.state === 'error') {
      this.entries.delete(e.idHex);
      return Promise.reject(e.error);
    }
    e.promise ??= new Promise<Buffer>((resolve, reject) => {
      e.resolve = resolve;
      e.reject = reject;
    });
    this.kick();
    return e.promise;
  }

  close(): void {
    this.closed = true;
    for (const e of [...this.entries.values()]) {
      if (e.state === 'queued' || (e.state === 'done' && !e.claimed)) {
        if (e.state === 'done') this.usedBytes -= e.bytes;
        e.state = 'aborted';
        e.chunks = [];
        this.entries.delete(e.idHex);
      }
    }
  }

  private release(e: Entry): void {
    this.usedBytes -= e.bytes;
    e.chunks = [];
    this.entries.delete(e.idHex);
    this.kick();
  }

  private eligible(e: Entry): boolean {
    if (e.state !== 'queued') return false;
    if (e.claimed) return true;
    if (this.closed) return false;
    if (e.rowIdx > this.watermark) return false;
    return this.usedBytes < this.cfg.maxBytes;
  }

  private kick(): void {
    if (this.running) return;
    const next = this.queue.find((e) => this.eligible(e));
    if (!next) return;
    this.running = true;
    void this.fetch(next)
      .catch(() => undefined)
      .finally(() => {
        this.running = false;
        this.kick();
      });
  }

  private async fetch(e: Entry): Promise<void> {
    e.state = 'fetching';
    const io = this.io;
    let handle: Fb.Blob | null = null;
    const scratch = Buffer.allocUnsafe(this.chunkSize);
    try {
      let eof = false;
      while (!eof) {
        if (this.closed && !e.claimed) {
          await io.lock(async () => {
            if (handle !== null) await io.close(handle, this.isAlive());
          });
          handle = null;
          this.usedBytes -= e.bytes;
          e.chunks = [];
          e.state = 'aborted';
          this.entries.delete(e.idHex);
          return;
        }
        // One slice: open on the first pass, then up to 8 segments.
        await io.lock(async () => {
          if (!this.isAlive()) throw new FirebirdBlobError(STALE);
          handle ??= await io.open(e.id);
          for (let k = 0; k < 8; k++) {
            const n = await io.read(handle, scratch);
            if (n === null) {
              eof = true;
              const h = handle;
              handle = null;
              await io.close(h, true);
              return;
            }
            e.chunks.push(Buffer.from(scratch.subarray(0, n)));
            e.bytes += n;
            this.usedBytes += n;
          }
        });
      }
      e.state = 'done';
      if (e.claimed && e.resolve) {
        const buf = Buffer.concat(e.chunks, e.bytes);
        this.release(e);
        e.resolve(buf);
      }
    } catch (err) {
      await io
        .lock(async () => {
          if (handle !== null) await io.close(handle, this.isAlive());
        })
        .catch(() => undefined);
      this.usedBytes -= e.bytes;
      e.chunks = [];
      e.state = 'error';
      e.error = err as Error;
      if (e.claimed && e.reject) {
        this.entries.delete(e.idHex);
        e.reject(err as Error);
      }
    }
  }
}

interface Entry {
  idHex: string;
  id: Uint8Array;
  rowIdx: number;
  state: 'queued' | 'fetching' | 'done' | 'error' | 'aborted';
  chunks: Buffer[];
  bytes: number;
  claimed: boolean;
  error?: Error;
  promise?: Promise<Buffer>;
  resolve?: (b: Buffer) => void;
  reject?: (e: Error) => void;
}
