import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Transport } from '../../src/protocol/transport.js';
import { FirebirdConnectionError } from '../../src/api/errors.js';

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Transport socketTimeoutMs on a stalled peer', () => {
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

  it('a read that gets no byte within the window fails the transport', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port, socketTimeoutMs: 100 });
    const t0 = Date.now();
    const err = await t.read(4).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FirebirdConnectionError);
    expect((err as Error).message).toMatch(/Socket timeout.*100ms/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
    expect(t.isOpen).toBe(false);
    // Later reads and writes fail with the same cause instead of hanging.
    await expect(t.read(4)).rejects.toThrow(/Socket timeout/);
    expect(() => t.write(Buffer.from([1]))).toThrow(/Socket timeout/);
  });

  it('an idle connection (no read waiting) never times out', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port, socketTimeoutMs: 50 });
    await delay(200);
    expect(t.isOpen).toBe(true);
    const read = t.read(4);
    for (const p of peers) p.write(Buffer.from([0, 0, 0, 7]));
    expect((await read).readInt32BE(0)).toBe(7);
    t.close();
  });

  it('every arriving chunk restarts the window (a slow trickle is not a stall)', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port, socketTimeoutMs: 150 });
    const read = t.read(6);
    for (let i = 0; i < 6; i++) {
      await delay(80); // total 480ms > window, but never 150ms of silence
      for (const p of peers) p.write(Buffer.from([i]));
    }
    expect([...(await read)]).toEqual([0, 1, 2, 3, 4, 5]);
    expect(t.isOpen).toBe(true);
    t.close();
  });

  it('the window counts per wait, not per connection lifetime', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port, socketTimeoutMs: 100 });
    for (let i = 0; i < 3; i++) {
      const read = t.read(1);
      await delay(60);
      for (const p of peers) p.write(Buffer.from([i]));
      expect((await read)[0]).toBe(i);
      await delay(150); // idle between reads
    }
    expect(t.isOpen).toBe(true);
    t.close();
  });

  it('without the option a read waits indefinitely (default unchanged)', async () => {
    const t = await Transport.connect({ host: '127.0.0.1', port });
    const state = await Promise.race([t.read(4).then(() => 'resolved', () => 'rejected'), delay(300).then(() => 'pending')]);
    expect(state).toBe('pending');
    t.close();
  });
});
