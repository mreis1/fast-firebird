import { describe, expect, it } from 'vitest';
import { WireConnection } from '../../src/protocol/wire.js';
import { XdrWriter } from '../../src/protocol/xdr.js';
import type { Transport } from '../../src/protocol/transport.js';

/** A transport that serves pre-recorded server bytes. */
function scripted(bytes: Buffer): Transport {
  let pos = 0;
  return {
    isOpen: true,
    write: () => undefined,
    read: async (n: number) => {
      if (pos + n > bytes.length) throw new Error('read past the scripted stream');
      const out = bytes.subarray(pos, pos + n);
      pos += n;
      return out;
    },
  } as unknown as Transport;
}

/** op_response(handle, ok) or with one gds error code. */
function response(w: XdrWriter, handle: number, gds?: number): void {
  w.int32(9).int32(handle).raw(Buffer.alloc(8)).int32(0); // op, handle, oid, empty data
  if (gds !== undefined) w.int32(1).int32(gds); // isc_arg_gds
  w.int32(0); // isc_arg_end
}

describe('deferred-op responses', () => {
  it('an error from a deferred op is dropped, and the caller gets its OWN response', async () => {
    const w = new XdrWriter(256);
    response(w, 0, 335544794); // deferred op_free_statement, failed (isc_cancelled)
    response(w, 0); // op_rollback: ok
    response(w, 7); // the NEXT op (op_transaction): handle 7
    const wire = new WireConnection(scripted(w.finish()));
    wire.markDeferred();
    // Before the fix the deferred error was thrown here and the rollback's
    // response stayed unread, so the next op read handle 0 instead of 7.
    await expect(wire.readResponse()).resolves.toMatchObject({ handle: 0 });
    await expect(wire.readResponse()).resolves.toMatchObject({ handle: 7 });
  });

  it('a connection-lost error on a deferred op still marks the wire broken', async () => {
    const w = new XdrWriter(256);
    response(w, 0, 335544856); // isc_att_shutdown
    response(w, 3);
    const wire = new WireConnection(scripted(w.finish()));
    wire.markDeferred();
    await expect(wire.readResponse()).resolves.toMatchObject({ handle: 3 });
    expect(wire.broken).toBe(true);
  });

  it("the caller's own error is still thrown", async () => {
    const w = new XdrWriter(256);
    response(w, 0, 335544569);
    const wire = new WireConnection(scripted(w.finish()));
    await expect(wire.readResponse()).rejects.toMatchObject({ gdsCode: 335544569 });
  });
});
