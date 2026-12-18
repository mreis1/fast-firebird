import { describe, expect, it } from 'vitest';
import {
  buildTpb,
  parseSnapshotNumberInfo,
  startTransaction,
  transactionSnapshotNumber,
} from '../../src/protocol/transaction.js';
import { Tpb } from '../../src/protocol/constants.js';
import type { WireConnection } from '../../src/protocol/wire.js';

const WAIT_10 = [Tpb.wait, Tpb.lock_timeout, 4, 10, 0, 0, 0];

describe('FB4+ TPB options', () => {
  it('readCommittedReadConsistency emits read_committed + read_consistency (22)', () => {
    expect([...buildTpb({ isolation: 'readCommittedReadConsistency' })]).toEqual([
      Tpb.version3,
      Tpb.read_committed,
      22,
      Tpb.write,
      ...WAIT_10,
    ]);
  });

  it('atSnapshotNumber emits tag 23 + an 8-byte little-endian number after the isolation', () => {
    expect([...buildTpb({ atSnapshotNumber: 0x0102030405n, readOnly: true })]).toEqual([
      Tpb.version3,
      Tpb.concurrency,
      23,
      8,
      0x05,
      0x04,
      0x03,
      0x02,
      0x01,
      0,
      0,
      0,
      Tpb.read,
      ...WAIT_10,
    ]);
  });

  it('accepts a safe-integer number as well as a bigint', () => {
    expect(buildTpb({ atSnapshotNumber: 77 })).toEqual(buildTpb({ atSnapshotNumber: 77n }));
  });

  it('rejects atSnapshotNumber with a non-snapshot isolation before any round trip', () => {
    expect(() => buildTpb({ atSnapshotNumber: 5n, isolation: 'readCommitted' })).toThrow(/requires isolation 'snapshot'/);
    expect(() => buildTpb({ atSnapshotNumber: 5n, isolation: 'serializable' })).toThrow(/requires isolation 'snapshot'/);
  });

  it('rejects zero, negative and unsafe snapshot numbers', () => {
    expect(() => buildTpb({ atSnapshotNumber: 0n })).toThrow(/positive/);
    expect(() => buildTpb({ atSnapshotNumber: -1 })).toThrow(/positive/);
    expect(() => buildTpb({ atSnapshotNumber: 2 ** 60 })).toThrow(/positive integer/);
  });
});

/** A wire stand-in that records whether anything was sent. */
function fakeWire(protocolVersion: number): WireConnection & { flushed: number } {
  const w = {
    protocolVersion,
    flushed: 0,
    writer: { int32: () => w.writer, opaque: () => w.writer },
    flush: () => {
      w.flushed++;
    },
    readResponse: async () => ({ handle: 1, data: Buffer.alloc(0) }),
  };
  return w as unknown as WireConnection & { flushed: number };
}

describe('Firebird 3 gets a clear error, nothing on the wire', () => {
  it('startTransaction with atSnapshotNumber', async () => {
    const wire = fakeWire(15);
    await expect(startTransaction(wire, 0, { atSnapshotNumber: 9n })).rejects.toThrow(/requires Firebird 4\+.*protocol 15/);
    expect(wire.flushed).toBe(0);
  });

  it('startTransaction with readCommittedReadConsistency', async () => {
    const wire = fakeWire(15);
    await expect(startTransaction(wire, 0, { isolation: 'readCommittedReadConsistency' })).rejects.toThrow(
      /readCommittedReadConsistency.*Firebird 4\+/,
    );
    expect(wire.flushed).toBe(0);
  });

  it('transactionSnapshotNumber', async () => {
    const wire = fakeWire(15);
    await expect(transactionSnapshotNumber(wire, 1)).rejects.toThrow(/Firebird 4\+/);
    expect(wire.flushed).toBe(0);
  });

  it('an invalid TPB writes nothing to the outgoing packet', async () => {
    const wire = fakeWire(16);
    let writes = 0;
    (wire as unknown as { writer: unknown }).writer = new Proxy(
      {},
      {
        get: (_t, _k, recv) => () => {
          writes++;
          return recv;
        },
      },
    );
    await expect(startTransaction(wire, 0, { isolation: 'readCommitted', atSnapshotNumber: 3n })).rejects.toThrow();
    expect(writes).toBe(0);
  });

  it('plain options still work on protocol 15', async () => {
    const wire = fakeWire(15);
    await expect(startTransaction(wire, 0, { isolation: 'readCommitted' })).resolves.toBe(1);
  });
});

describe('parseSnapshotNumberInfo', () => {
  it('reads a 4-byte value (INF_convert, fits in SLONG)', () => {
    expect(parseSnapshotNumberInfo(Buffer.from([12, 4, 0, 0x39, 0x30, 0, 0, 1]))).toBe(12345n);
  });

  it('reads an 8-byte value', () => {
    const b = Buffer.alloc(12);
    b[0] = 12;
    b.writeUInt16LE(8, 1);
    b.writeBigUInt64LE(0x1_0000_0001n, 3);
    b[11] = 1;
    expect(parseSnapshotNumberInfo(b)).toBe(0x1_0000_0001n);
  });

  it('throws when the server answered isc_info_error', () => {
    expect(() => parseSnapshotNumberInfo(Buffer.from([3, 5, 0, 12, 0, 0, 0, 0, 1]))).toThrow(/did not return/);
  });
});
