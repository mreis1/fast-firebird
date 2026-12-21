import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Transport } from '../../src/protocol/transport.js';

/** Settle state of a promise after `ms`, so a hang fails fast and readably. */
async function outcome(p: Promise<unknown>, ms = 1000): Promise<string> {
  return Promise.race([
    p.then(
      () => 'resolved',
      (e: Error) => `rejected: ${e.message}`,
    ),
    new Promise<string>((r) => setTimeout(() => r('still pending'), ms)),
  ]);
}

describe('Transport close with a read in flight', () => {
  let server: Server;
  let port: number;
  const peers = new Set<Socket>();

  beforeEach(async () => {
    server = createServer((s) => {
      peers.add(s);
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    for (const p of peers) p.destroy();
    peers.clear();
    await new Promise((r) => server.close(r));
  });

  it('close() rejects the pending read', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port });
    const read = outcome(t.read(4));
    t.close();
    expect(await read).toBe('rejected: Connection closed');
    expect(t.isOpen).toBe(false);
  });

  it('endGracefully() rejects the pending read', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port });
    const read = outcome(t.read(4));
    await t.endGracefully(50);
    expect(await read).toBe('rejected: Connection closed');
  });

  it('reads and writes issued after close() reject instead of hanging', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port });
    t.close();
    expect(await outcome(t.read(4))).toBe('rejected: Connection closed');
    expect(() => t.write(Buffer.from([1]))).toThrow('Connection closed');
  });

  it('keeps the original cause when the peer dropped first', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port });
    const read = outcome(t.read(4));
    await new Promise((r) => setTimeout(r, 20));
    for (const p of peers) p.end();
    for (const p of peers) p.destroy();
    expect(await read).toMatch(/closed by remote end|ECONNRESET/);
    t.close();
    expect(await outcome(t.read(4))).toMatch(/closed by remote end|ECONNRESET/);
  });
});
