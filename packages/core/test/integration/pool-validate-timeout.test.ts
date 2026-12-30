import { connect as netConnect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Pool } from '../../src/index.js';
import { FB_BASE, FB_SERVERS } from './env.js';

/**
 * A local TCP proxy whose existing connections can be frozen: their server
 * replies are swallowed while the sockets stay open — a half-open
 * connection as seen from the client (no FIN, no RST). Connections opened
 * after `freeze()` forward normally.
 */
async function freezableProxy(targetPort: number): Promise<{ port: number; freeze(): void; close(): Promise<void> }> {
  const sockets = new Set<Socket>();
  const frozen = new WeakSet<Socket>();
  const server: Server = createServer((client) => {
    const upstream = netConnect({ host: FB_BASE.host, port: targetPort });
    sockets.add(client).add(upstream);
    client.on('data', (d) => upstream.write(d));
    upstream.on('data', (d) => {
      if (!frozen.has(client)) client.write(d);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', end).on('close', end);
    upstream.on('error', end).on('close', end);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    freeze: () => {
      for (const s of sockets) frozen.add(s);
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

describe.each(FB_SERVERS)('pool validateTimeoutMs on Firebird $version', ({ port, version }) => {
  it('an idle connection that went half-open is dropped and replaced instead of hanging acquire', async () => {
    const proxy = await freezableProxy(port);
    const pool = new Pool({
      ...FB_BASE,
      port: proxy.port,
      max: 1,
      idleTimeoutMs: 0,
      validateAfterIdleMs: 0,
      validateTimeoutMs: 300,
      acquireTimeoutMs: 10_000,
    });
    try {
      const first = await pool.acquire();
      pool.release(first);
      proxy.freeze(); // the server's answers to `first` no longer arrive

      const t0 = Date.now();
      const second = await pool.acquire();
      const ms = Date.now() - t0;

      expect(second).not.toBe(first);
      expect(first.isAlive).toBe(false); // socket destroyed, not left hanging
      expect(ms).toBeGreaterThanOrEqual(290);
      expect(ms).toBeLessThan(5_000);
      expect(await second.query('select 1 as v from rdb$database')).toEqual([{ V: 1 }]);
      expect(pool.stats()).toMatchObject({ total: 1, inUse: 1 });
      pool.release(second);
    } finally {
      await pool.close({ timeoutMs: 1000 });
      await proxy.close();
    }
  });

  it.skipIf(version < 4)('resetOnRelease: a reset that never answers frees the slot for the next borrower', async () => {
    const proxy = await freezableProxy(port);
    const pool = new Pool({
      ...FB_BASE,
      port: proxy.port,
      max: 1,
      idleTimeoutMs: 0,
      resetOnRelease: true,
      validateTimeoutMs: 300,
      acquireTimeoutMs: 10_000,
    });
    try {
      const first = await pool.acquire();
      proxy.freeze();
      pool.release(first); // ALTER SESSION RESET goes out, no answer comes back

      const t0 = Date.now();
      const second = await pool.acquire(); // waits at max, served once the reset times out
      const ms = Date.now() - t0;

      expect(second).not.toBe(first);
      expect(first.isAlive).toBe(false);
      expect(ms).toBeGreaterThanOrEqual(250);
      expect(ms).toBeLessThan(5_000);
      expect(await second.query('select 1 as v from rdb$database')).toEqual([{ V: 1 }]);
      pool.release(second);
    } finally {
      await pool.close({ timeoutMs: 1000 });
      await proxy.close();
    }
  });
});
