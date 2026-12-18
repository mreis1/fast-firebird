import { Transport } from '../protocol/transport.js';
import { WireConnection } from '../protocol/wire.js';
import { performHandshake, readResponseWithAuth } from '../protocol/handshake.js';
import { Info, Op, SERVICE_MGR, Spb, SvcAction, SvcInfo, SvcNBackupFlag, SvcRestoreFlag } from '../protocol/constants.js';
import { ParamBuffer } from '../protocol/buffers.js';
import { resolveOptions, type FirebirdConnectionOptions, type LegacyOptionAliases } from '../api/options.js';

export interface ServiceConnectOptions
  extends Omit<FirebirdConnectionOptions, 'database'>,
    Omit<LegacyOptionAliases, never> {
  database?: string; // ignored for services; kept for option-shape reuse
}

export interface ServerInfo {
  /** Full server version string, e.g. "LI-V5.0.4.1812 Firebird 5.0". */
  serverVersion: string;
  /** Services-manager protocol version number. */
  serviceVersion: number;
  /** Server implementation string. */
  implementation: string;
  /** Path to the security database in use. */
  securityDatabase?: string;
}

export interface NBackupOptions {
  /**
   * Backup level: 0 = full physical copy, n = pages changed since the last
   * level n−1 backup. Default 0. Mutually exclusive with `guid`.
   */
  level?: number;
  /**
   * FB4+: back up pages changed since the backup with this GUID (see
   * `RDB$BACKUP_HISTORY`). Mutually exclusive with `level`.
   */
  guid?: string;
  /** Suppress database triggers during the run (nbackup -T). */
  noDBTriggers?: boolean;
  /** Force direct I/O on or off (nbackup -D ON|OFF). Server default if unset. */
  direct?: boolean;
}

export interface NRestoreOptions {
  /** Suppress database triggers during the restore (nbackup -T). */
  noDBTriggers?: boolean;
}

/**
 * A connection to the Firebird Service Manager (`service_mgr`). Supports
 * server metadata queries and streaming service actions (e.g. database
 * statistics). Uses the same SRP handshake + wire crypt as a normal
 * attachment. Call `disconnect()` when done.
 */
export class Service {
  private detached = false;
  private opChain: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly wire: WireConnection,
    private readonly handle: number,
  ) {}

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn);
    this.opChain = next.catch(() => undefined);
    return next;
  }

  static async connect(raw: ServiceConnectOptions): Promise<Service> {
    const opts = resolveOptions({ ...raw, database: SERVICE_MGR });
    const transport = await Transport.connect({
      host: opts.host,
      port: opts.port,
      connectTimeoutMs: opts.connectTimeoutMs,
    });
    const wire = new WireConnection(transport);
    try {
      const hs = await performHandshake(wire, {
        database: SERVICE_MGR,
        user: opts.user,
        password: opts.password,
        wireCrypt: opts.wireCrypt,
        wireCompression: opts.wireCompression,
        wireCryptPlugin: opts.wireCryptPlugin,
        authPlugin: opts.authPlugin,
        authPlugins: opts.authPlugins,
      });
      const spb = buildAttachSpb(opts.user, hs.dpbAuthData);
      wire.writer.int32(Op.service_attach).int32(0).string(SERVICE_MGR).opaque(spb);
      wire.flush();
      // Service attach may still require SRP continuation (FB3 crypt-off path).
      const resp = await readResponseWithAuth(wire, hs.pendingAuth);
      return new Service(wire, resp.handle);
    } catch (err) {
      wire.close();
      throw err;
    }
  }

  /** Query the server for version, implementation and security-db path. */
  async getServerInfo(): Promise<ServerInfo> {
    const items = Buffer.from([
      SvcInfo.version,
      SvcInfo.server_version,
      SvcInfo.implementation,
      SvcInfo.user_dbpath,
    ]);
    const data = await this.serviceInfo(items);
    const info: ServerInfo = { serverVersion: '', serviceVersion: 0, implementation: '' };
    parseServiceInfo(data, (item, reader) => {
      switch (item) {
        case SvcInfo.version:
          info.serviceVersion = reader.int();
          break;
        case SvcInfo.server_version:
          info.serverVersion = reader.string();
          break;
        case SvcInfo.implementation:
          info.implementation = reader.string();
          break;
        case SvcInfo.user_dbpath:
          info.securityDatabase = reader.string();
          break;
        default:
          reader.skip();
      }
    });
    return info;
  }

  /** Retrieve database statistics (gstat) as text, streamed to completion. */
  async getStatistics(database: string): Promise<string> {
    // SpbStart structure: first byte is the action, string params use a
    // 2-byte length (StringSpb). See ClumpletReader.cpp SpbStart/StringSpb.
    const spb = new ParamBuffer();
    spb.tag(SvcAction.db_stats);
    spb.string2(Spb.dbname, database);
    await this.serviceStart(spb.toBuffer());
    return this.collectOutput();
  }

  /**
   * Back up a database with server-side gbak. BOTH paths are SERVER paths —
   * the .fbk is written on the server machine, not transferred to the
   * client. Runs verbose and drains the gbak log to completion (the log is
   * returned) — that is also what signals the service is done.
   */
  async backup(database: string, backupFile: string): Promise<string> {
    const spb = new ParamBuffer();
    spb.tag(SvcAction.backup);
    spb.string2(Spb.dbname, database);
    spb.string2(Spb.bkp_file, backupFile);
    spb.tag(Spb.verbose);
    await this.serviceStart(spb.toBuffer());
    return this.collectOutput();
  }

  /**
   * Restore a server-side .fbk into a database (both paths on the server).
   * Creates the target by default (fails if it exists); `replace: true`
   * overwrites an existing database. Returns the verbose gbak log.
   */
  async restore(
    backupFile: string,
    database: string,
    options: { replace?: boolean; pageSize?: number } = {},
  ): Promise<string> {
    const spb = new ParamBuffer();
    spb.tag(SvcAction.restore);
    spb.string2(Spb.bkp_file, backupFile);
    spb.string2(Spb.dbname, database);
    spb.rawInt32(Spb.options, options.replace ? SvcRestoreFlag.replace : SvcRestoreFlag.create);
    if (options.pageSize) spb.rawInt32(Spb.res_page_size, options.pageSize);
    spb.tag(Spb.verbose);
    await this.serviceStart(spb.toBuffer());
    return this.collectOutput();
  }

  /**
   * Physical incremental backup via server-side nbackup — the fast path for
   * multi-GB maintenance windows (page-level copy, database stays online),
   * where gbak is a logical dump. BOTH paths are SERVER paths. Level 0 is a
   * full physical copy; level n captures pages changed since the last
   * level n−1 backup. FB4+ can address the base backup by GUID (from
   * `RDB$BACKUP_HISTORY`) instead of a level. Returns the (usually empty)
   * service output; completion is signaled by output EOF.
   *
   * ```ts
   * await svc.nbackup('/data/app.fdb', '/backups/app.nbk0', { level: 0 });
   * await svc.nbackup('/data/app.fdb', '/backups/app.nbk1', { level: 1 });
   * ```
   */
  async nbackup(database: string, backupFile: string, options: NBackupOptions = {}): Promise<string> {
    const spb = new ParamBuffer();
    spb.tag(SvcAction.nbackup);
    spb.string2(Spb.dbname, database);
    spb.string2(Spb.nbk_file, backupFile);
    if (options.guid !== undefined) {
      if (options.level !== undefined) throw new Error('nbackup: level and guid are mutually exclusive');
      spb.string2(Spb.nbk_guid, options.guid);
    } else {
      spb.rawInt32(Spb.nbk_level, options.level ?? 0);
    }
    if (options.noDBTriggers) spb.rawInt32(Spb.options, SvcNBackupFlag.no_triggers);
    if (options.direct !== undefined) spb.string2(Spb.nbk_direct, options.direct ? 'ON' : 'OFF');
    await this.serviceStart(spb.toBuffer());
    return this.collectOutput();
  }

  /**
   * Restore an nbackup chain (level 0 file first, then each delta in order)
   * into a NEW database — the target must not exist; nbackup never
   * overwrites. All paths are SERVER paths.
   *
   * ```ts
   * await svc.nrestore(['/backups/app.nbk0', '/backups/app.nbk1'], '/data/restored.fdb');
   * ```
   */
  async nrestore(backupFiles: string[], database: string, options: NRestoreOptions = {}): Promise<string> {
    if (backupFiles.length === 0) throw new Error('nrestore: at least one backup file is required');
    const spb = new ParamBuffer();
    spb.tag(SvcAction.nrestore);
    spb.string2(Spb.dbname, database);
    for (const f of backupFiles) spb.string2(Spb.nbk_file, f);
    if (options.noDBTriggers) spb.rawInt32(Spb.options, SvcNBackupFlag.no_triggers);
    await this.serviceStart(spb.toBuffer());
    return this.collectOutput();
  }

  /** Low-level: start an arbitrary service action from a raw SPB. */
  async serviceStart(spb: Buffer): Promise<void> {
    await this.withLock(async () => {
      this.wire.writer.int32(Op.service_start).int32(this.handle).int32(0).opaque(spb);
      this.wire.flush();
      await this.wire.readResponse();
    });
  }

  /**
   * Low-level: one op_service_info round trip; returns the info buffer.
   * Wire order (protocol.cpp): p_info_items (a send-SPB, usually empty),
   * then p_info_recv_items (the isc_info_svc_* codes we want back).
   */
  serviceInfo(resultItems: Buffer, sendSpb: Buffer = Buffer.alloc(0), bufferLength = 65535): Promise<Buffer> {
    return this.withLock(async () => {
      this.wire.writer
        .int32(Op.service_info)
        .int32(this.handle)
        .int32(0)
        .opaque(sendSpb) // p_info_items
        .opaque(resultItems) // p_info_recv_items
        .int32(bufferLength);
      this.wire.flush();
      return Buffer.from((await this.wire.readResponse()).data);
    });
  }

  /** Drain line-oriented service output (isc_info_svc_to_eof) to a string. */
  private async collectOutput(): Promise<string> {
    let out = '';
    for (;;) {
      const data = await this.serviceInfo(Buffer.from([SvcInfo.to_eof]));
      let done = true;
      let chunk = '';
      parseServiceInfo(data, (item, reader) => {
        if (item === SvcInfo.to_eof) {
          chunk += reader.string();
          done = chunk.length === 0;
        } else if (item === Info.truncated) {
          done = false;
          reader.skip();
        } else {
          reader.skip();
        }
      });
      out += chunk;
      if (done) break;
    }
    return out;
  }

  async disconnect(): Promise<void> {
    if (this.detached) return;
    this.detached = true;
    try {
      await this.withLock(async () => {
        this.wire.writer.int32(Op.service_detach).int32(this.handle);
        this.wire.flush();
        await this.wire.readResponse();
      });
    } catch {
      /* already gone */
    } finally {
      this.wire.close();
    }
  }
}

function buildAttachSpb(user: string, authData: string | null): Buffer {
  // SpbAttach requires a DOUBLED version header:
  // [isc_spb_version(2)][isc_spb_current_version(2)] then TraditionalDpb params.
  const pb = new ParamBuffer();
  pb.tag(Spb.current_version).tag(Spb.current_version);
  pb.bytes(Spb.utf8_filename, Buffer.alloc(0));
  pb.string(Spb.user_name, user);
  if (authData) pb.string(Spb.specific_auth_data, authData, (s) => Buffer.from(s, 'latin1'));
  return pb.toBuffer();
}

/** Reader over one service-info cluster (UInt16LE length-prefixed values). */
interface ClusterReader {
  int(): number;
  string(): string;
  skip(): void;
}

/** Walk a service-info response, invoking `visit(item, reader)` per cluster. */
function parseServiceInfo(buf: Buffer, visit: (item: number, reader: ClusterReader) => void): void {
  let pos = 0;
  while (pos < buf.length) {
    const item = buf[pos++]!;
    if (item === Info.end) break;
    const reader: ClusterReader = {
      int() {
        const len = buf.readUInt16LE(pos);
        pos += 2;
        let v = 0;
        for (let k = 0; k < len; k++) v |= buf[pos + k]! << (8 * k);
        pos += len;
        return v;
      },
      string() {
        const len = buf.readUInt16LE(pos);
        pos += 2;
        const s = buf.toString('latin1', pos, pos + len);
        pos += len;
        return s;
      },
      skip() {
        const len = buf.readUInt16LE(pos);
        pos += 2 + len;
      },
    };
    // isc_info_end / truncated carry no length; guard.
    if (item === Info.truncated) {
      visit(item, reader);
      continue;
    }
    visit(item, reader);
  }
}

export function connectService(options: ServiceConnectOptions): Promise<Service> {
  return Service.connect(options);
}
