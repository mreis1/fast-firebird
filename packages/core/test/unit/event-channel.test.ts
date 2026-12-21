import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Attachment } from '../../src/api/attachment.js';
import { EventChannel } from '../../src/events/events.js';
import { Op } from '../../src/protocol/constants.js';

const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));

/** op_event: database, EPB (event counts), ast, arg, rid. */
function eventPacket(name: string, count: number, rid: number): Buffer {
  const epb = Buffer.concat([Buffer.from([1, name.length]), Buffer.from(name), Buffer.alloc(4)]);
  epb.writeUInt32LE(count, epb.length - 4);
  const int = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    return b;
  };
  const pad = Buffer.alloc((4 - (epb.length % 4)) % 4);
  return Buffer.concat([int(Op.event), int(0), int(epb.length), epb, pad, int(0), int(0), int(rid)]);
}

describe('event channel failure handling', () => {
  let server: Server;
  let port: number;
  let peers: Socket[] = [];
  let detached: EventChannel[] = [];
  let auxPort: () => number;
  let att: Attachment;
  const unhandled = vi.fn();
  const warnings: Error[] = [];
  const onWarning = (w: Error) => warnings.push(w);

  beforeEach(async () => {
    peers = [];
    detached = [];
    warnings.length = 0;
    unhandled.mockReset();
    server = createServer((s) => {
      peers.push(s);
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
    auxPort = () => port;
    const writer = { int32: () => writer, opaque: () => writer };
    att = {
      dbHandle: 1,
      withLock: <T>(fn: () => Promise<T>) => fn(),
      detachEventChannel: (c: EventChannel) => detached.push(c),
      wire: {
        writer,
        flush: () => undefined,
        readResponse: async () => {
          const data = Buffer.alloc(8);
          data.writeUInt16BE(auxPort(), 2);
          return { data };
        },
      },
    } as unknown as Attachment;
    process.on('unhandledRejection', unhandled);
    process.on('warning', onWarning);
  });
  afterEach(async () => {
    process.off('unhandledRejection', unhandled);
    process.off('warning', onWarning);
    for (const p of peers) p.destroy();
    await new Promise((r) => server.close(r));
  });

  it('losing the connection without an error listener warns instead of crashing', async () => {
    const ch = new EventChannel(att, '127.0.0.1');
    await ch.subscribe(['EVT']);
    await tick();
    peers[0]!.destroy();
    await tick();
    expect(unhandled).not.toHaveBeenCalled();
    expect(warnings.map((w) => w.name)).toContain('FirebirdEventWarning');
    expect(detached).toEqual([ch]); // next events() call starts afresh
  });

  it('tells every listener that has an error handler', async () => {
    const ch = new EventChannel(att, '127.0.0.1');
    const errors: string[] = [];
    for (const n of ['A', 'B']) (await ch.subscribe([n])).on('error', () => errors.push(n));
    await tick();
    peers[0]!.destroy();
    await tick();
    expect(errors).toEqual(['A', 'B']);
    expect(warnings).toHaveLength(0);
  });

  it('a failed first subscribe is not cached', async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const dead = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));

    auxPort = () => dead;
    const ch = new EventChannel(att, '127.0.0.1');
    await expect(ch.subscribe(['EVT'])).rejects.toThrow(/ECONNREFUSED/);
    expect(detached).toEqual([ch]); // the attachment will build a new channel
  });

  it('a throwing callback does not kill the subscription', async () => {
    const ch = new EventChannel(att, '127.0.0.1');
    const listener = await ch.subscribe(['EVT']);
    const seen: number[] = [];
    const errors: string[] = [];
    listener.on('error', (e: Error) => errors.push(e.message));
    listener.on('EVT', (count: number) => {
      seen.push(count);
      if (count === 2) throw new Error('app bug');
    });
    await tick();
    for (const count of [1, 2, 3]) peers[0]!.write(eventPacket('EVT', count, listener.rid));
    await tick();
    expect(seen).toEqual([2, 3]); // 1 is the baseline
    expect(errors).toEqual(['app bug']);
    expect(detached).toHaveLength(0);
    await listener.close();
  });
});
