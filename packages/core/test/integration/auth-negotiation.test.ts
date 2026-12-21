import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearAuthPluginMemory, connect, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT } from './env.js';

/**
 * DM-14: auth-plugin allow-list, wire-crypt plugin chosen from the list the
 * server sends, and the per host:port+user memory of the accepted plugin.
 */
describe.each(FB_SERVERS)('auth / wire-crypt negotiation ($name)', (server) => {
  const opts = { ...FB_BASE, port: server.port };
  const one = async (db: Attachment) => (await db.query<{ V: number }>('select 1 as v from rdb$database'))[0]!.V;

  it('default: Arc4 is still what gets negotiated; the server list is read, not assumed', async () => {
    const db = await connect(opts);
    try {
      expect(db.wireCryptPlugin).toBe('Arc4');
      expect(db.wireEncrypted).toBe(true);
      expect(db.handshake.serverCryptPlugins).toContain('Arc4');
      if (server.version >= 4) expect(db.handshake.serverCryptPlugins).toEqual(expect.arrayContaining(['ChaCha', 'ChaCha64']));
      expect(await one(db)).toBe(1);
    } finally {
      await db.disconnect();
    }
  });

  if (server.version >= 4) {
    it('a ChaCha-only allow-list picks ChaCha64 from the server list', async () => {
      const db = await connect({ ...opts, wireCryptPlugin: ['ChaCha64', 'ChaCha'] });
      try {
        expect(db.wireCryptPlugin).toBe('ChaCha64');
        expect(db.wireEncrypted).toBe(true);
        expect(await one(db)).toBe(1);
      } finally {
        await db.disconnect();
      }
    });
  } else {
    it('Firebird 3 offers only Arc4: a ChaCha-only allow-list connects unencrypted, or fails clearly when required', async () => {
      const db = await connect({ ...opts, wireCryptPlugin: ['ChaCha64', 'ChaCha'] });
      try {
        expect(db.wireEncrypted).toBe(false);
        expect(db.wireCryptPlugin).toBeNull();
        expect(await one(db)).toBe(1);
      } finally {
        await db.disconnect();
      }
      await expect(connect({ ...opts, wireCryptPlugin: ['ChaCha64', 'ChaCha'], wireCrypt: 'required' })).rejects.toThrow(
        /offers wire-crypt plugins \[Arc4\].*\[ChaCha64, ChaCha\]/,
      );
    });
  }

  it('authPlugins: [Srp] authenticates with Srp; a list the server cannot meet is refused', async () => {
    const db = await connect({ ...opts, authPlugins: ['Srp'] });
    try {
      expect(db.authPlugin).toBe('Srp');
      expect(db.handshake.authPlugins).toEqual(['Srp']);
      expect(await one(db)).toBe(1);
    } finally {
      await db.disconnect();
    }
    // AuthServer here is "Srp256, Srp": Legacy_Auth alone has no match.
    await expect(connect({ ...opts, authPlugins: ['Legacy_Auth'] })).rejects.toThrow();
  });
});

// The fblegacy container (port 30506): AuthServer = Srp256, Srp, Legacy_Auth;
// WireCrypt = Disabled. Not part of FB_SERVERS; used as-is, never reconfigured.
const LEGACY_PORT = 30506;
const SOLO = 'NEGSOLO';
const SOLO_PW = 'negsolo1';

describe('auth negotiation on the mixed-auth server (fblegacy)', () => {
  let admin: Attachment;
  const base = { ...FB_BASE, port: LEGACY_PORT };

  beforeAll(async () => {
    admin = await connect({ ...base, wireCrypt: 'disabled' });
    await admin.execute(`create or alter user ${SOLO} password '${SOLO_PW}' using plugin Legacy_UserManager`);
  }, HOOK_TIMEOUT);

  afterAll(async () => {
    await admin?.execute(`drop user ${SOLO} using plugin Legacy_UserManager`).catch(() => undefined);
    await admin?.execute(`drop user ${SOLO} using plugin Srp`).catch(() => undefined);
    await admin?.disconnect();
  });

  beforeEach(() => clearAuthPluginMemory());

  it("default wireCrypt 'enabled' against WireCrypt=Disabled connects unencrypted (like fbclient) instead of failing", async () => {
    const db = await connect(base);
    try {
      expect(db.wireEncrypted).toBe(false);
      expect(db.handshake.serverCryptPlugins).toEqual([]);
      expect(await (await db.query<{ V: number }>('select 2 as v from rdb$database'))[0]!.V).toBe(2);
    } finally {
      await db.disconnect();
    }
    await expect(connect({ ...base, wireCrypt: 'required' })).rejects.toThrow(/wireCrypt=required|wirecrypt|encryption/i);
  });

  it('excluding Legacy_Auth refuses the server\u2019s switch to it (the server appends its last AuthServer plugin anyway)', async () => {
    await expect(connect({ ...base, user: SOLO, password: SOLO_PW, authPlugins: ['Srp256', 'Srp'] })).rejects.toThrow(
      /Legacy_Auth.*not in the allowed list \[Srp256, Srp\]/,
    );
    // The default list (Legacy_Auth included) still works — compatibility kept.
    const db = await connect({ ...base, user: SOLO, password: SOLO_PW });
    try {
      expect(db.authPlugin).toBe('Legacy_Auth');
    } finally {
      await db.disconnect();
    }
  });

  it('remembers the accepted plugin per host:port+user: the next connection skips the declined SRP round', async () => {
    const first = await connect({ ...base, user: SOLO, password: SOLO_PW });
    const firstTrips = first.roundTrips;
    expect(first.handshake.authPlugins[0]).toBe('Srp256');
    expect(first.authPlugin).toBe('Legacy_Auth');
    await first.disconnect();

    const second = await connect({ ...base, user: SOLO, password: SOLO_PW });
    const secondTrips = second.roundTrips;
    expect(second.handshake.authPlugins[0]).toBe('Legacy_Auth');
    expect(second.authPlugin).toBe('Legacy_Auth');
    await second.disconnect();
    expect(secondTrips).toBeLessThan(firstTrips);

    // Opting out keeps the configured order every time.
    clearAuthPluginMemory();
    for (let i = 0; i < 2; i++) {
      const db = await connect({ ...base, user: SOLO, password: SOLO_PW, rememberAuthPlugin: false });
      expect(db.handshake.authPlugins[0]).toBe('Srp256');
      expect(db.roundTrips).toBe(firstTrips);
      await db.disconnect();
    }

    // Another user on the same server is unaffected (SYSDBA stays on SRP).
    const sys = await connect(base);
    try {
      expect(sys.authPlugin).toMatch(/^Srp/);
    } finally {
      await sys.disconnect();
    }
  });

  it('a remembered plugin that stops working is forgotten and the default order retried once', async () => {
    // Remember Legacy_Auth for the account…
    await (await connect({ ...base, user: SOLO, password: SOLO_PW })).disconnect();
    // …then migrate it: legacy account gone, SRP account with the same password.
    await admin.execute(`drop user ${SOLO} using plugin Legacy_UserManager`);
    await admin.execute(`create or alter user ${SOLO} password '${SOLO_PW}' using plugin Srp`);
    try {
      const db = await connect({ ...base, user: SOLO, password: SOLO_PW });
      try {
        expect(db.authPlugin).toMatch(/^Srp/);
      } finally {
        await db.disconnect();
      }
      // The memory now holds the SRP plugin: the next connect offers it first.
      const again = await connect({ ...base, user: SOLO, password: SOLO_PW });
      expect(again.handshake.authPlugins[0]).toMatch(/^Srp/);
      await again.disconnect();
    } finally {
      await admin.execute(`drop user ${SOLO} using plugin Srp`).catch(() => undefined);
      await admin.execute(`create or alter user ${SOLO} password '${SOLO_PW}' using plugin Legacy_UserManager`);
    }
  });
});
