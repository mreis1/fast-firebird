import { hostname, userInfo } from 'node:os';
import {
  ARCHITECTURE_GENERIC,
  AUTH_PLUGIN_LIST,
  Cnct,
  CONNECT_VERSION3,
  FB_PROTOCOL_FLAG,
  Op,
  PFLAG_COMPRESS,
  Ptype,
  SUPPORTED_PROTOCOLS,
  WireCryptLevel,
} from './constants.js';
import { ParamBuffer } from './buffers.js';
import { parseServerKeys, resolveAuthPlugins, resolveWireCryptPlugins, selectWireCryptPlugin } from './negotiate.js';
import { computeProof, generateEphemeral, parseServerAuthData } from './auth/srp.js';
import { legacyHash } from './auth/legacy.js';
import { Arc4Filter } from './crypt/arc4.js';
import { ChaChaFilter } from './crypt/chacha.js';
import { FirebirdAuthError, FirebirdProtocolError } from '../api/errors.js';
import type { WireConnection } from './wire.js';

export interface HandshakeOptions {
  database: string;
  user: string;
  password: string;
  wireCrypt: WireCryptLevel;
  /** Request zlib wire compression (server must have WireCompression on). */
  wireCompression?: boolean;
  /**
   * Wire-crypt preference: one plugin (then Arc4 as fallback) or an ordered
   * allow-list. Default: Arc4, ChaCha64, ChaCha — the first one the server
   * lists wins (see negotiate.ts).
   */
  wireCryptPlugin?: string | readonly string[];
  /** Legacy single choice: moves this plugin to the front of the list. */
  authPlugin?: string;
  /** Ordered auth-plugin allow-list. Default: Srp256, Srp, Legacy_Auth. */
  authPlugins?: readonly string[];
  /** @internal Deterministic SRP ephemeral seed — testing only. */
  srpSeed?: Buffer;
}

export interface PendingAuth {
  ephemeral: ReturnType<typeof generateEphemeral>;
  plugin: string;
  user: string;
  password: string;
  /** Legacy_Auth DES-crypt token, when the plugin is Legacy_Auth. */
  legacyToken?: string;
  /** Plugins the client allows (a server switch to anything else is refused). */
  allowed: readonly string[];
  /** CNCT_plugin_list / op_cont_auth plugin list as sent. */
  pluginList: string;
}

export interface HandshakeResult {
  /** Negotiated protocol version (13..16, or 19 on FB 5.0.2+). */
  protocolVersion: number;
  /** Negotiated packet type (ptype_lazy_send for all offers we make). */
  minType: number;
  /** SRP session key when authentication completed with one. */
  sessionKey: Buffer | null;
  /** Auth proof to embed in the attach DPB (op_accept_data path), hex. */
  dpbAuthData: string | null;
  /**
   * Set when the server sent no auth data yet (FB3 with wire crypt
   * disabled): SRP continues in response to op_attach/op_create.
   */
  pendingAuth: PendingAuth | null;
  /** True when the wire is now encrypted. */
  encrypted: boolean;
  /** Negotiated wire-crypt plugin name (Arc4/ChaCha/ChaCha64), or null. */
  cryptPlugin: string | null;
  /** True when zlib wire compression was negotiated. */
  compressed: boolean;
  /**
   * Auth plugin in effect after the handshake. The attach step can still
   * switch it (see `pendingAuth.plugin`, updated in place), so read
   * `pendingAuth?.plugin ?? authPlugin` after attaching.
   */
  authPlugin: string;
  /** The auth-plugin list offered, in order (first = the one data was sent for). */
  authPlugins: readonly string[];
  /** Wire-crypt plugins the server listed for the Symmetric key ([] if none). */
  serverCryptPlugins: string[];
}

/** Split data into 254-byte chunks: [tag, len+1, step, ...chunk] each. */
function addMultiblock(pb: ParamBuffer, tag: number, data: Buffer): void {
  let step = 0;
  for (let off = 0; off < data.length || step === 0; off += 254) {
    pb.bytes(tag, Buffer.concat([Buffer.from([step++]), data.subarray(off, off + 254)]));
  }
}

function buildUserIdentification(opts: HandshakeOptions, plugin: string, pluginList: string, specificData: Buffer): Buffer {
  const pb = new ParamBuffer();
  pb.string(Cnct.login, opts.user);
  pb.string(Cnct.plugin_name, plugin);
  pb.string(Cnct.plugin_list, pluginList);
  addMultiblock(pb, Cnct.specific_data, specificData);
  pb.bytes(Cnct.client_crypt, Buffer.from([opts.wireCrypt, 0, 0, 0])); // int32 LE
  let osUser = 'node';
  try {
    osUser = userInfo().username;
  } catch {
    /* keep default */
  }
  pb.string(Cnct.user, osUser);
  pb.string(Cnct.host, hostname());
  pb.bytes(Cnct.user_verification, Buffer.alloc(0));
  return pb.toBuffer();
}

interface AcceptPacket {
  op: number;
  version: number;
  architecture: number;
  type: number;
  data: Buffer;
  pluginName: string;
  isAuthenticated: boolean;
  /** Raw p_acpt_keys clumplet blob (crypt key types the server knows). */
  keys: Buffer;
}

async function readAccept(wire: WireConnection): Promise<AcceptPacket> {
  const op = await wire.readOp();
  if (op === Op.response) {
    await wire.parseResponseBody(); // throws with the server's error
    throw new FirebirdProtocolError('Server rejected connection');
  }
  if (op === Op.reject) throw new FirebirdProtocolError('Server rejected the connection (op_reject)');
  if (op !== Op.accept && op !== Op.accept_data && op !== Op.cond_accept) {
    throw new FirebirdProtocolError(`Unexpected handshake response op ${op}`);
  }
  let version = await wire.readInt32();
  if (version < 0) version = version & 0xffff;
  const architecture = await wire.readInt32();
  const type = await wire.readInt32();
  if (op === Op.accept) {
    return { op, version, architecture, type, data: Buffer.alloc(0), pluginName: '', isAuthenticated: true, keys: Buffer.alloc(0) };
  }
  const data = Buffer.from(await wire.readOpaque());
  const pluginName = await wire.readString();
  const isAuthenticated = (await wire.readInt32()) === 1;
  const keys = Buffer.from(await wire.readOpaque()); // binary clumplets (may carry IVs)
  return { op, version, architecture, type, data, pluginName, isAuthenticated, keys };
}

export function sendContAuth(wire: WireConnection, authData: string, plugin: string, pluginList = AUTH_PLUGIN_LIST): void {
  wire.writer
    .int32(Op.cont_auth)
    .string(authData, 'latin1')
    .string(plugin)
    .string(pluginList)
    .uint32(0); // empty keys
  wire.flush();
}

const LOGIN_ERROR = () =>
  new FirebirdAuthError(
    'Your user name and password are not defined. Ask your database administrator to set up a Firebird login.',
    335544472,
    '28000',
  );

/**
 * Await the outcome of a Legacy_Auth token. Legacy_Auth is one-shot: the
 * server answers op_response on success; a re-offer (op_cont_auth) means the
 * legacy credentials were rejected.
 */
async function drainLegacyResponse(wire: WireConnection): Promise<void> {
  for (;;) {
    const op = await wire.readOp();
    if (op === Op.response) {
      await wire.parseResponseBody();
      return;
    }
    if (op === Op.cont_auth) {
      await wire.readOpaque();
      await wire.readString();
      await wire.readString();
      await wire.readString();
      throw LOGIN_ERROR();
    }
    throw new FirebirdProtocolError(`Unexpected op ${op} during Legacy_Auth continuation`);
  }
}

/** Refuse a server-chosen auth plugin outside the client's allow-list. */
function assertAllowed(allowed: readonly string[], plugin: string): void {
  if (!allowed.includes(plugin)) {
    throw new FirebirdAuthError(
      `Server requested auth plugin '${plugin}', which is not in the allowed list [${allowed.join(', ')}] (authPlugins option)`,
    );
  }
}

export async function performHandshake(wire: WireConnection, opts: HandshakeOptions): Promise<HandshakeResult> {
  const allowed = resolveAuthPlugins(opts.authPlugin, opts.authPlugins);
  const cryptPrefs = resolveWireCryptPlugins(opts.wireCryptPlugin);
  const plugin = allowed[0]!;
  // Legacy_Auth first = Legacy_Auth only: it is one-shot and yields no
  // session key, so it is offered alone, exactly as `authPlugin:'Legacy_Auth'`
  // always did.
  const isLegacy = plugin === 'Legacy_Auth';
  const pluginList = isLegacy ? 'Legacy_Auth' : allowed.join(',');
  const ephemeral = generateEphemeral(opts.srpSeed);
  // Legacy_Auth: the DES crypt hash IS the auth token (no SRP salt/key rounds).
  const legacyToken = isLegacy ? legacyHash(opts.password) : null;
  const specificData = Buffer.from(isLegacy ? legacyToken! : ephemeral.publicHex, 'latin1');

  const w = wire.writer;
  w.int32(Op.connect)
    .int32(Op.attach)
    .int32(CONNECT_VERSION3)
    .int32(ARCHITECTURE_GENERIC)
    .string(opts.database)
    .int32(SUPPORTED_PROTOCOLS.length)
    .opaque(buildUserIdentification(opts, plugin, pluginList, specificData));
  for (const [version, arch, minT, maxT, weight] of SUPPORTED_PROTOCOLS) {
    const max = opts.wireCompression ? maxT | PFLAG_COMPRESS : maxT;
    w.uint32(version).int32(arch).int32(minT).int32(max).int32(weight);
  }
  wire.flush();

  const accept = await readAccept(wire);
  const protocolVersion = accept.version & ~FB_PROTOCOL_FLAG & 0xffff;
  wire.protocolVersion = protocolVersion;
  if (protocolVersion < 13) {
    throw new FirebirdProtocolError(
      `Server negotiated protocol ${protocolVersion}; fast-firebird requires Firebird 3+ (protocol 13)`,
    );
  }

  // Compression covers every byte after the accept packet, both directions.
  const compressed = (accept.type & PFLAG_COMPRESS) !== 0;
  if (compressed) wire.transport.enableCompression();

  let sessionKey: Buffer | null = null;
  let dpbAuthData: string | null = null;
  let pendingAuth: PendingAuth | null = null;
  let activePlugin = accept.pluginName || plugin;
  let serverData = accept.data;
  /** Every server key blob seen (accept, op_cont_auth, auth-completing op_response). */
  const keyBlobs: Buffer[] = [accept.keys];
  /**
   * True once the server's crypt-key list is final: after the auth-completing
   * op_response (which carries it), or right away when the server did NOT
   * answer op_cond_accept — it only sends op_cond_accept when it intends to
   * encrypt (remote/server/server.cpp accept_connection: wireEncryption() →
   * ConnectAuth AUTH_COND_ACCEPT); op_accept / op_accept_data mean its
   * WireCrypt is Disabled for this client, so there is nothing to negotiate.
   */
  let keysComplete = accept.op !== Op.cond_accept;
  if (!isLegacy && activePlugin !== 'Legacy_Auth') assertAllowed(allowed, activePlugin);

  if (isLegacy && (!accept.isAuthenticated || accept.op === Op.cond_accept)) {
    // Legacy_Auth is single-round: the DES hash was sent in CNCT_specific_data.
    if (accept.op === Op.cond_accept) {
      // Server wants the token via continuation.
      sendContAuth(wire, legacyToken!, 'Legacy_Auth', 'Legacy_Auth');
      await drainLegacyResponse(wire);
    } else {
      // op_accept_data: the token rides in the attach DPB.
      dpbAuthData = legacyToken;
    }
    pendingAuth = {
      ephemeral,
      plugin: 'Legacy_Auth',
      user: opts.user,
      password: opts.password,
      legacyToken: legacyToken!,
      allowed,
      pluginList,
    };
  } else if (!accept.isAuthenticated || accept.op === Op.cond_accept) {
    // op_cond_accept with no data: server wants continuation rounds now.
    let rounds = 0;
    while (serverData.length === 0 && accept.op === Op.cond_accept && activePlugin !== 'Legacy_Auth') {
      if (++rounds > 4) throw new FirebirdAuthError('SRP negotiation did not converge');
      sendContAuth(wire, ephemeral.publicHex, activePlugin, pluginList);
      const op = await wire.readOp();
      if (op === Op.response) {
        await wire.parseResponseBody();
        throw new FirebirdProtocolError('Server ended auth negotiation without credentials exchange');
      }
      if (op !== Op.cont_auth) throw new FirebirdProtocolError(`Expected op_cont_auth, got ${op}`);
      serverData = Buffer.from(await wire.readOpaque());
      const nextPlugin = await wire.readString();
      await wire.readString(); // plugin list
      keyBlobs.push(Buffer.from(await wire.readOpaque()));
      if (nextPlugin) {
        assertAllowed(allowed, nextPlugin);
        activePlugin = nextPlugin;
      }
    }

    /** Set once the fallback token is sent; also rides into pendingAuth. */
    let fallbackToken: string | undefined;

    if (activePlugin === 'Legacy_Auth') {
      // The server can name Legacy_Auth even when the client left it out
      // (its last AuthServer plugin is always appended): refuse that here.
      assertAllowed(allowed, 'Legacy_Auth');
      // Server steered straight to Legacy_Auth (picked it at accept, or
      // switched during the restart rounds) — e.g. the account only exists in
      // the legacy security database. One-shot: send the DES token.
      fallbackToken = legacyHash(opts.password);
      if (accept.op === Op.cond_accept) {
        sendContAuth(wire, fallbackToken, 'Legacy_Auth', 'Legacy_Auth');
        await drainLegacyResponse(wire);
      } else {
        dpbAuthData = fallbackToken; // op_accept_data path: token rides in the DPB
      }
    } else if (serverData.length > 0) {
      if (!activePlugin.startsWith('Srp')) {
        throw new FirebirdAuthError(`Server requested unsupported auth plugin '${activePlugin}'`);
      }
      const sd = parseServerAuthData(serverData);
      const proof = computeProof(activePlugin, opts.user, opts.password, sd.salt, ephemeral, sd.serverKeyHex);
      sessionKey = proof.sessionKey;
      if (accept.op === Op.cond_accept) {
        // Each plugin gets exactly ONE proof attempt. The server re-sends a
        // fresh salt+key when a proof fails (wrong password) rather than an
        // error op_response, so a re-offer of an already-attempted plugin
        // means authentication failed — stop, don't proof again forever.
        const attempted = new Set<string>([activePlugin]);
        sendContAuth(wire, proof.proofHex, activePlugin, activePlugin);
        for (;;) {
          const op = await wire.readOp();
          if (op === Op.response) {
            const resp = await wire.parseResponseBody();
            if (resp.data.length > 0) keyBlobs.push(resp.data); // crypt key types + IVs
            keysComplete = true;
            break;
          }
          if (op === Op.cont_auth) {
            const data = Buffer.from(await wire.readOpaque());
            const nextPlugin = (await wire.readString()) || activePlugin;
            await wire.readString(); // plugin list
            const nextKeys = Buffer.from(await wire.readOpaque());
            if (nextKeys.length > 0) keyBlobs.push(nextKeys);
            // Legacy_Auth is one-shot: any re-offer after the token = rejected.
            if (fallbackToken !== undefined) throw LOGIN_ERROR();
            if (data.length === 0 && nextPlugin === activePlugin) continue; // server proof (M2) — ignore
            if (attempted.has(nextPlugin)) throw LOGIN_ERROR();
            assertAllowed(allowed, nextPlugin);
            attempted.add(nextPlugin);
            if (nextPlugin === 'Legacy_Auth') {
              // The SRP proof was rejected but the server offers Legacy_Auth —
              // typically the SRP verifier holds a stale password (gsec only
              // updates the legacy security db) while the legacy one matches.
              // Follow the switch like fbclient does. No SRP key was ever
              // confirmed, so wire encryption is off the table.
              activePlugin = 'Legacy_Auth';
              sessionKey = null;
              fallbackToken = legacyHash(opts.password);
              sendContAuth(wire, fallbackToken, 'Legacy_Auth', 'Legacy_Auth');
              continue;
            }
            if (!nextPlugin.startsWith('Srp')) {
              throw new FirebirdAuthError(`Server switched to unsupported auth plugin '${nextPlugin}'`);
            }
            activePlugin = nextPlugin;
            if (data.length === 0) {
              // Plugin switch without server data: re-offer our public key,
              // the salt+key for the new plugin follow in the next round.
              sendContAuth(wire, ephemeral.publicHex, activePlugin, pluginList);
              continue;
            }
            const next = parseServerAuthData(data);
            const p2 = computeProof(activePlugin, opts.user, opts.password, next.salt, ephemeral, next.serverKeyHex);
            sessionKey = p2.sessionKey;
            sendContAuth(wire, p2.proofHex, activePlugin, activePlugin);
            continue;
          }
          throw new FirebirdProtocolError(`Unexpected op ${op} during auth continuation`);
        }
      } else {
        dpbAuthData = proof.proofHex; // op_accept_data path: proof rides in the DPB
      }
    }
    // Attach-time continuation stays available in every path: the server can
    // still answer op_attach with op_cont_auth (FB3 crypt-off, or a plugin
    // switch after a DPB-carried proof).
    pendingAuth = {
      ephemeral,
      plugin: activePlugin,
      user: opts.user,
      password: opts.password,
      legacyToken: fallbackToken,
      allowed,
      pluginList,
    };
  }

  // Wire encryption.
  let encrypted = false;
  let cryptPlugin: string | null = null;
  let cryptRefusal: string | null = null;
  const serverKeys = parseServerKeys(keyBlobs);
  const serverCryptPlugins = [
    ...new Set(serverKeys.filter((k) => k.type === 'Symmetric').flatMap((k) => k.plugins)),
  ];
  const wantCrypt = opts.wireCrypt !== WireCryptLevel.disabled;
  if (wantCrypt && sessionKey) {
    const choice = selectWireCryptPlugin(cryptPrefs, serverKeys, keysComplete);
    if (choice.plugin === null) {
      cryptRefusal =
        choice.offered.length === 0
          ? 'the server offers no wire encryption (its WireCrypt setting is probably Disabled)'
          : `the server offers wire-crypt plugins [${choice.offered.join(', ')}] ` +
            `and none of the client's [${cryptPrefs.join(', ')}] is usable (wireCryptPlugin option)`;
    }
    const plugin = choice.plugin;
    if (plugin) {
      cryptPlugin = plugin;
      wire.writer.int32(Op.crypt).string(plugin).string('Symmetric');
      wire.flush();
      try {
        if (plugin === 'Arc4') {
          // RC4 engages the instant op_crypt is sent — the response comes back
          // encrypted. (With compression active, installCrypt waits for the
          // compressor to drain op_crypt before engaging tx-encryption.)
          await wire.transport.installCrypt(new Arc4Filter(sessionKey));
          await wire.readResponse();
        } else {
          // ChaCha (FB4+, protocol ≥16): the server pre-shares its IV in the
          // clumplet blob it sent with the auth-completing op_response
          // (TAG_PLUGIN_SPECIFIC), NOT in the op_crypt response. Engage crypt
          // BEFORE reading the op_crypt response, which arrives encrypted.
          const iv = choice.plugin !== null ? choice.iv : null;
          if (!iv) {
            throw new FirebirdAuthError(
              `Server did not advertise a ${plugin} IV; this server build only supports Arc4 wire encryption. ` +
                `Use wireCryptPlugin:'Arc4' (default) or wireCrypt:'disabled'.`,
            );
          }
          await wire.transport.installCrypt(new ChaChaFilter(sessionKey, iv));
          await wire.readResponse();
        }
        encrypted = true;
      } catch (err) {
        // A server with WireCrypt=Disabled rejects op_crypt by dropping the
        // connection. Give an actionable error instead of "connection closed".
        if (err instanceof FirebirdAuthError) throw err;
        throw new FirebirdAuthError(
          `Wire encryption (${plugin}) was refused by the server — it likely has WireCrypt=Disabled. ` +
            `Set wireCrypt:'disabled' on the client to connect unencrypted.`,
        );
      }
    }
  }
  if (!encrypted && opts.wireCrypt === WireCryptLevel.required) {
    throw new FirebirdAuthError(
      pendingAuth?.plugin === 'Legacy_Auth'
        ? 'wireCrypt=required but the server authenticated via Legacy_Auth, which yields no session key for wire encryption'
        : `wireCrypt=required but wire encryption could not be established${cryptRefusal ? `: ${cryptRefusal}` : ''}`,
    );
  }

  return {
    protocolVersion,
    minType: accept.type & Ptype.mask,
    sessionKey,
    dpbAuthData,
    pendingAuth,
    encrypted,
    cryptPlugin,
    compressed,
    authPlugin: pendingAuth?.plugin ?? (isLegacy ? 'Legacy_Auth' : activePlugin),
    authPlugins: allowed,
    serverCryptPlugins,
  };
}

/**
 * Read a response that may first require SRP continuation rounds
 * (server answers op_attach/op_create with op_cont_auth — FB3 with
 * wire crypt disabled).
 */
export async function readResponseWithAuth(
  wire: WireConnection,
  pending: PendingAuth | null,
): Promise<import('./wire.js').GenericResponse> {
  let legacySent = false;
  for (;;) {
    const op = await wire.readOp();
    if (op === Op.response) return wire.parseResponseBody();
    if (op === Op.cont_auth && pending) {
      const data = Buffer.from(await wire.readOpaque());
      const nextPlugin = await wire.readString();
      await wire.readString(); // plugin list
      await wire.readOpaque(); // keys
      const usePlugin = nextPlugin || pending.plugin;
      assertAllowed(pending.allowed, usePlugin === 'Legacy_Auth' || pending.legacyToken ? 'Legacy_Auth' : usePlugin);
      if (usePlugin === 'Legacy_Auth' || pending.legacyToken) {
        // Legacy_Auth (chosen up front, or a server switch after a
        // DPB-carried SRP proof). One-shot: a re-offer after the token
        // means the legacy credentials were rejected.
        if (legacySent) throw LOGIN_ERROR();
        legacySent = true;
        pending.plugin = 'Legacy_Auth';
        pending.legacyToken ??= legacyHash(pending.password);
        sendContAuth(wire, pending.legacyToken, 'Legacy_Auth', 'Legacy_Auth');
        continue;
      }
      pending.plugin = usePlugin;
      if (data.length === 0) {
        sendContAuth(wire, pending.ephemeral.publicHex, usePlugin, pending.pluginList);
        continue;
      }
      const { salt, serverKeyHex } = parseServerAuthData(data);
      const proof = computeProof(usePlugin, pending.user, pending.password, salt, pending.ephemeral, serverKeyHex);
      sendContAuth(wire, proof.proofHex, usePlugin, pending.pluginList);
      continue;
    }
    throw new FirebirdProtocolError(`Unexpected op ${op} while awaiting response`);
  }
}
