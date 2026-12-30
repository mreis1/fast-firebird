import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FirebirdError,
  connect,
  createDatabase,
  createPool,
  type Attachment,
} from "../../src/index.js";
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, nextDatabasePath } from "./env.js";

/**
 * `noDBTriggers` (isc_dpb_no_db_triggers) against real servers:
 * - with the option, database-level triggers (connect / disconnect /
 *   transaction start / commit / DDL) do not fire; without it they do;
 * - a user without the right is REJECTED (never silently connected with the
 *   triggers on); SYSDBA, the owner and the right role are accepted.
 *
 * Every trigger appends a row to EV_LOG. Counts are read through a
 * noDBTriggers connection so the reading itself adds nothing.
 */

const SUFFIX = `${process.pid % 100000}`;
const U_PLAIN = `NDT_PLAIN_${SUFFIX}`;
const U_OWNER = `NDT_OWNER_${SUFFIX}`;
const U_ADMIN = `NDT_ADMIN_${SUFFIX}`; // granted RDB$ADMIN in the database
const U_PRIV = `NDT_PRIV_${SUFFIX}`; // FB4+: role with IGNORE_DB_TRIGGERS
const R_PRIV = `NDT_ROLE_${SUFFIX}`;
const PW = "ndtpw123";

const TRIGGERS = [
  "NDT_ON_CONNECT",
  "NDT_ON_DISCONNECT",
  "NDT_ON_TX_START",
  "NDT_ON_TX_COMMIT",
  "NDT_ON_DDL",
];

async function install(db: Attachment, version: number): Promise<void> {
  await db.execute(
    "create table ev_log (ev varchar(20), who varchar(63), ts timestamp default current_timestamp)",
  );
  await db.execute("create table ndt_data (x integer)");
  await db.execute("grant all on ev_log to public");
  await db.execute("grant all on ndt_data to public");
  if (version >= 4) {
    await db.execute(
      `create role ${R_PRIV} set system privileges to IGNORE_DB_TRIGGERS`,
    );
    await db.execute(`grant ${R_PRIV} to ${U_PRIV}`);
  }
  await db.execute(`grant rdb$admin to ${U_ADMIN}`);
  // Plain inserts (no autonomous transaction: a transaction trigger that
  // started its own transaction would recurse).
  const body = (ev: string) =>
    `as begin insert into ev_log (ev, who) values ('${ev}', current_user); end`;
  await db.execute(
    `create trigger ndt_on_connect on connect ${body("CONNECT")}`,
  );
  await db.execute(
    `create trigger ndt_on_disconnect on disconnect ${body("DISCONNECT")}`,
  );
  await db.execute(
    `create trigger ndt_on_tx_start on transaction start ${body("TX_START")}`,
  );
  await db.execute(
    `create trigger ndt_on_tx_commit on transaction commit ${body("TX_COMMIT")}`,
  );
  await db.execute(
    `create trigger ndt_on_ddl after any ddl statement ${body("DDL")}`,
  );
}

/** Events logged since `since` rows (read without firing anything). */
async function eventsAfter(
  reader: Attachment,
  since: number,
): Promise<string[]> {
  const rows = await reader.query<{ EV: string }>("select ev from ev_log");
  return rows.slice(since).map((r) => r.EV.trim());
}

async function rowCount(reader: Attachment): Promise<number> {
  const r = await reader.queryOne<{ N: number }>(
    "select count(*) as n from ev_log",
  );
  return Number(r!.N);
}

/** A unit of work that would trip every kind of database trigger. */
async function workload(db: Attachment, tag: string): Promise<void> {
  await db.transaction((tx) =>
    tx.execute("insert into ndt_data (x) values (1)"),
  );
  await db.execute(`create table ndt_ddl_${tag} (x integer)`);
  await db.execute(`drop table ndt_ddl_${tag}`);
}

describe.each(FB_SERVERS)(
  "noDBTriggers on Firebird $version",
  ({ port, version }) => {
    const database = nextDatabasePath(port);
    const ownerDatabase = nextDatabasePath(port);
    let ownerDbCreated = false;
    let reader: Attachment; // SYSDBA + noDBTriggers
    let seq = 0;
    const opts = { ...FB_BASE, port, database };

    beforeAll(async () => {
      const admin = await connect({ ...FB_BASE, port });
      try {
        for (const u of [U_PLAIN, U_OWNER, U_ADMIN, U_PRIV]) {
          await admin.execute(`create or alter user ${u} password '${PW}'`);
        }
        await admin.execute(`grant create database to user ${U_OWNER}`);
      } finally {
        await admin.disconnect();
      }
      const db = await createDatabase(opts);
      try {
        await install(db, version);
      } finally {
        // This detach already fires the new ON DISCONNECT trigger.
        await db.disconnect();
      }
      reader = await connect({ ...opts, noDBTriggers: true });
    }, HOOK_TIMEOUT);

    afterAll(async () => {
      // Drop through a noDBTriggers attach: the escape hatch also guarantees a
      // buggy trigger can never block cleanup.
      try {
        for (const t of TRIGGERS)
          await reader.execute(`drop trigger ${t}`).catch(() => undefined);
        await reader.dropDatabase();
      } catch {
        await reader?.disconnect().catch(() => undefined);
      }
      if (ownerDbCreated) {
        const o = await connect({
          ...FB_BASE,
          port,
          database: ownerDatabase,
          noDBTriggers: true,
        }).catch(() => null);
        await o?.dropDatabase().catch(() => undefined);
      }
      const admin = await connect({ ...FB_BASE, port });
      try {
        for (const u of [U_PLAIN, U_OWNER, U_ADMIN, U_PRIV])
          await admin.execute(`drop user ${u}`).catch(() => undefined);
      } finally {
        await admin.disconnect();
      }
    }, HOOK_TIMEOUT);

    it("control: WITHOUT the option every database trigger fires (incl. DDL)", async () => {
      const before = await rowCount(reader);
      const db = await connect(opts);
      await workload(db, `c${seq++}`);
      await db.disconnect();
      const ev = await eventsAfter(reader, before);
      expect(ev).toContain("CONNECT");
      expect(ev).toContain("TX_START");
      expect(ev).toContain("TX_COMMIT");
      expect(ev).toContain("DDL");
      expect(ev).toContain("DISCONNECT");
    });

    it("SYSDBA WITH the option: no database trigger fires (connect, tx, DDL, disconnect)", async () => {
      const before = await rowCount(reader);
      const db = await connect({ ...opts, noDBTriggers: true });
      await workload(db, `s${seq++}`);
      await db.disconnect();
      expect(await eventsAfter(reader, before)).toEqual([]);
    });

    it("table (DML) triggers still fire with the option", async () => {
      const db = await connect({ ...opts, noDBTriggers: true });
      try {
        await db.execute("create table ndt_dml (x integer, y integer)");
        await db.execute(
          "create trigger ndt_dml_bi for ndt_dml before insert as begin new.y = new.x * 10; end",
        );
        await db.execute("insert into ndt_dml (x) values (4)");
        expect(await db.queryOne("select y from ndt_dml")).toEqual({ Y: 40 });
        await db.execute("drop table ndt_dml");
      } finally {
        await db.disconnect();
      }
    });

    it("applies to every pool connection and survives reconnect()", async () => {
      const before = await rowCount(reader);
      const pool = await createPool({ ...opts, noDBTriggers: true, max: 3 });
      const conns = await Promise.all([
        pool.acquire(),
        pool.acquire(),
        pool.acquire(),
      ]);
      for (const c of conns)
        await c.transaction((tx) =>
          tx.execute("insert into ndt_data (x) values (2)"),
        );
      await conns[0]!.reconnect();
      await conns[0]!.transaction((tx) =>
        tx.execute("insert into ndt_data (x) values (3)"),
      );
      for (const c of conns) pool.release(c);
      await pool.close();
      expect(await eventsAfter(reader, before)).toEqual([]);
    });

    it("a user WITHOUT the right is rejected — never connected with triggers on", async () => {
      const before = await rowCount(reader);
      const err = await connect({
        ...opts,
        user: U_PLAIN,
        password: PW,
        noDBTriggers: true,
      }).then(
        async (db) => {
          await db.disconnect();
          return null;
        },
        (e: Error) => e,
      );
      expect(
        err,
        "plain user with noDBTriggers must not connect",
      ).toBeInstanceOf(Error);
      // isc_adm_task_denied, SQLSTATE 28000. FB3: "Unable to perform operation";
      // FB4+ adds "System privilege IGNORE_DB_TRIGGERS is missing".
      expect(err).toBeInstanceOf(FirebirdError);
      expect((err as FirebirdError).gdsCode).toBe(335544788);
      expect((err as FirebirdError).sqlState).toBe("28000");
      expect(err!.message).toMatch(/Unable to perform operation/);
      if (version >= 4)
        expect(err!.message).toMatch(
          /System privilege IGNORE_DB_TRIGGERS is missing/,
        );
      // The ON CONNECT trigger did not run for the rejected attach either.
      expect(await eventsAfter(reader, before)).toEqual([]);
      // Same user without the option connects (and the triggers fire).
      const db = await connect({ ...opts, user: U_PLAIN, password: PW });
      await db.disconnect();
      expect(await eventsAfter(reader, before)).toEqual(
        expect.arrayContaining(["CONNECT", "DISCONNECT"]),
      );
    });

    it("a user connected with the RDB$ADMIN role is accepted", async () => {
      const before = await rowCount(reader);
      const db = await connect({
        ...opts,
        user: U_ADMIN,
        password: PW,
        role: "RDB$ADMIN",
        noDBTriggers: true,
      });
      await db.transaction((tx) =>
        tx.execute("insert into ndt_data (x) values (5)"),
      );
      await db.disconnect();
      expect(await eventsAfter(reader, before)).toEqual([]);
    });

    it("the RDB$ADMIN grant alone (no role on connect) is not enough", async () => {
      const err = await connect({
        ...opts,
        user: U_ADMIN,
        password: PW,
        noDBTriggers: true,
      }).then(
        async (db) => {
          await db.disconnect();
          return null;
        },
        (e: Error) => e,
      );
      expect(err).toBeInstanceOf(Error);
    });

    it.runIf(version >= 4)(
      "FB4+: a role holding the IGNORE_DB_TRIGGERS system privilege is accepted",
      async () => {
        const before = await rowCount(reader);
        const db = await connect({
          ...opts,
          user: U_PRIV,
          password: PW,
          role: R_PRIV,
          noDBTriggers: true,
        });
        await db.transaction((tx) =>
          tx.execute("insert into ndt_data (x) values (6)"),
        );
        await db.disconnect();
        expect(await eventsAfter(reader, before)).toEqual([]);
        // Same user without the role: rejected.
        await expect(
          connect({ ...opts, user: U_PRIV, password: PW, noDBTriggers: true }),
        ).rejects.toThrow(/IGNORE_DB_TRIGGERS|unable to perform/i);
      },
    );

    it("the database owner is accepted", async () => {
      // A database created by U_OWNER is owned by it.
      const owned = await createDatabase({
        ...FB_BASE,
        port,
        database: ownerDatabase,
        user: U_OWNER,
        password: PW,
      });
      ownerDbCreated = true;
      try {
        await owned.execute("create table ev_log (ev varchar(20))");
        await owned.execute(
          `create trigger ndt_on_connect on connect as begin insert into ev_log values ('CONNECT'); end`,
        );
      } finally {
        await owned.disconnect();
      }
      const db = await connect({
        ...FB_BASE,
        port,
        database: ownerDatabase,
        user: U_OWNER,
        password: PW,
        noDBTriggers: true,
      });
      try {
        const r = await db.queryOne<{ N: number }>(
          "select count(*) as n from ev_log",
        );
        expect(Number(r!.N)).toBe(0);
        await db.execute("drop trigger ndt_on_connect");
      } finally {
        await db.disconnect();
      }
      // A different non-privileged user (not owner) on the same database is rejected.
      await expect(
        connect({
          ...FB_BASE,
          port,
          database: ownerDatabase,
          user: U_PLAIN,
          password: PW,
          noDBTriggers: true,
        }),
      ).rejects.toThrow();
    });
  },
);
