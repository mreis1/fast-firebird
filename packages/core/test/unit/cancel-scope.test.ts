import { describe, expect, it, vi } from 'vitest';
import { CancelScope } from '../../src/api/cancel.js';
import { FirebirdCancelledError, FirebirdError, FirebirdStatementTimeoutError, ISC_CANCELLED } from '../../src/api/errors.js';
import { WireConnection } from '../../src/protocol/wire.js';
import type { Transport } from '../../src/protocol/transport.js';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fakeWire() {
  const writes: Buffer[] = [];
  const transport = { isOpen: true, write: (b: Buffer) => writes.push(Buffer.from(b)) } as unknown as Transport;
  const wire = new WireConnection(transport);
  return { wire, writes };
}

const serverCancelled = () => new FirebirdCancelledError('operation was cancelled', ISC_CANCELLED, 'HY008');

describe('op_cancel packets', () => {
  it('sendCancel writes one 8-byte op_cancel(fb_cancel_raise) straight to the transport', () => {
    const { wire, writes } = fakeWire();
    wire.sendCancel();
    expect(writes).toEqual([Buffer.from([0, 0, 0, 91, 0, 0, 0, 3])]);
    expect(wire.flushCount).toBe(0); // no response expected: not a round trip
    expect(wire.writer.length).toBe(0); // the packet writer is untouched
  });

  it('queueCancelReset leads the next packet, ahead of deferred ops already queued', () => {
    const { wire, writes } = fakeWire();
    // A deferred op written during the cancelled section (e.g. the cursor's
    // DSQL_close): a stale cancel flag would hit it if the reset came after.
    wire.writer.int32(67).int32(4).int32(1);
    wire.queueCancelReset();
    expect(writes).toEqual([]); // no packet of its own: no round trip
    wire.writer.int32(31).int32(1); // the next op (op_rollback)
    wire.flush();
    expect(writes).toEqual([
      Buffer.from([0, 0, 0, 91, 0, 0, 0, 1, 0, 0, 0, 91, 0, 0, 0, 2, 0, 0, 0, 67, 0, 0, 0, 4, 0, 0, 0, 1, 0, 0, 0, 31, 0, 0, 0, 1]),
    ]);
    // Only once.
    wire.writer.int32(29);
    wire.flush();
    expect(writes[1]).toEqual(Buffer.from([0, 0, 0, 29]));
  });

  it('sendCancel on a closed transport does nothing', () => {
    const writes: Buffer[] = [];
    const wire = new WireConnection({ isOpen: false, write: (b: Buffer) => writes.push(b) } as unknown as Transport);
    wire.sendCancel();
    expect(writes).toEqual([]);
  });
});

describe('CancelScope', () => {
  it('an abort while the section runs sends op_cancel once, then queues the reset', async () => {
    const { wire, writes } = fakeWire();
    const ac = new AbortController();
    const scope = new CancelScope(wire, ac.signal);
    const p = scope.run(async () => {
      ac.abort(new Error('stop'));
      ac.abort(); // no second packet
      throw serverCancelled();
    });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FirebirdCancelledError);
    expect((err as Error).cause).toEqual(new Error('stop'));
    expect(writes).toHaveLength(1);
    wire.writer.int32(31);
    wire.flush(); // the reset rides the next packet, at its head
    expect(writes[1]!.subarray(0, 16)).toEqual(Buffer.from([0, 0, 0, 91, 0, 0, 0, 1, 0, 0, 0, 91, 0, 0, 0, 2]));
    scope.dispose();
  });

  it('an abort between sections sends nothing; the next section refuses to start', async () => {
    const { wire, writes } = fakeWire();
    const ac = new AbortController();
    const scope = new CancelScope(wire, ac.signal);
    expect(await scope.run(async () => 1)).toBe(1);
    ac.abort();
    const fn = vi.fn(async () => 2);
    await expect(scope.run(fn)).rejects.toBeInstanceOf(FirebirdCancelledError);
    expect(fn).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
    wire.writer.int32(31);
    wire.flush(); // no reset queued
    expect(writes).toEqual([Buffer.from([0, 0, 0, 31])]);
    scope.dispose();
  });

  it('the Firebird 3 timeout emulation cancels and reports a statement timeout', async () => {
    const { wire, writes } = fakeWire();
    const scope = new CancelScope(wire, undefined, 30);
    const err = await scope
      .run(async () => {
        await delay(80);
        throw serverCancelled();
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FirebirdStatementTimeoutError);
    expect((err as FirebirdError).gdsCode).toBe(ISC_CANCELLED);
    expect(writes).toHaveLength(1);
    scope.dispose();
  });

  it('other errors pass through untouched; dispose detaches the listener', async () => {
    const { wire, writes } = fakeWire();
    const ac = new AbortController();
    const scope = new CancelScope(wire, ac.signal);
    const boom = new FirebirdError('boom', 1);
    await expect(scope.run(async () => Promise.reject(boom))).rejects.toBe(boom);
    scope.dispose();
    ac.abort();
    expect(writes).toHaveLength(0);
  });
});
