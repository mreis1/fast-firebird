import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveOptions } from "@fast-firebird/core/internal";
import { buildDpb } from "../src/attachment.js";
import {
  FirebirdError,
  connect,
  createDatabase,
  createPool,
  type NativeAttachment,
} from "../src/index.js";
import { AUTH, SERVERS, SKIP, remoteDbPath } from "./env.js";

/** isc_dpb_no_db_triggers (ibase.h). */
const TAG = 72;

function items(dpb: Buffer): Array<[number, number[]]> {
  const out: Array<[number, number[]]> = [];
  for (let i = 1; i < dpb.length;) {
    const len = dpb[i + 1]!;
    out.push([dpb[i]!, [...dpb.subarray(i + 2, i + 2 + len)]]);
    i += 2 + len;
  }
  return out;
}

describe("native noDBTriggers — DPB", () => {
  const raw = { host: "h", database: "/x.fdb", ...AUTH };
  const dpb = (extra: object) =>
    buildDpb({ ...raw, ...extra }, resolveOptions({ ...raw, ...extra }), false);

  it("absent or false: unchanged DPB, no item", () => {
    expect(dpb({ noDBTriggers: false }).equals(dpb({}))).toBe(true);
    expect(items(dpb({})).some(([t]) => t === TAG)).toBe(false);
  });

  it("true: one extra item 72 = 1", () => {
    const withIt = items(dpb({ noDBTriggers: true }));
    expect(withIt.find(([t]) => t === TAG)).toEqual([TAG, [1]]);
    expect(withIt.filter(([t]) => t !== TAG)).toEqual(items(dpb({})));
  });
});

describe.skipIf(SKIP).each(SERVERS)(
  "native noDBTriggers: remote $name",
  (s) => {
    const user = `NDT_NATIVE_${process.pid % 100000}`;
    const pw = "ndtpw123";
    let database: string;
    let reader: NativeAttachment;
    const target = () => ({ ...AUTH, host: s.host, port: s.port, database });
    const count = async () =>
      Number(
        (await reader.queryOne<{ N: number }>(
          "select count(*) as n from ev_log",
        ))!.N,
      );

    beforeAll(async () => {
      database = remoteDbPath(s.port);
      const db = await createDatabase(target());
      try {
        await db.execute(`create or alter user ${user} password '${pw}'`);
        await db.execute("create table ev_log (ev varchar(20))");
        await db.execute("grant all on ev_log to public");
        await db.execute(
          `create trigger ndt_on_connect on connect as begin insert into ev_log values ('CONNECT'); end`,
        );
        await db.execute(
          `create trigger ndt_on_tx_start on transaction start as begin insert into ev_log values ('TX_START'); end`,
        );
      } finally {
        await db.disconnect();
      }
      reader = await connect({ ...target(), noDBTriggers: true });
    });

    afterAll(async () => {
      await reader
        ?.execute("drop trigger ndt_on_connect")
        .catch(() => undefined);
      await reader
        ?.execute("drop trigger ndt_on_tx_start")
        .catch(() => undefined);
      await reader?.execute(`drop user ${user}`).catch(() => undefined);
      await reader?.dropDatabase().catch(() => undefined);
    });

    it("without the option the triggers fire; with it they do not (connect, pool, reconnect)", async () => {
      const n0 = await count();
      const plain = await connect(target());
      await plain.transaction((tx) => tx.query("select 1 from rdb$database"));
      await plain.disconnect();
      const n1 = await count();
      expect(n1).toBeGreaterThan(n0);

      const db = await connect({ ...target(), noDBTriggers: true });
      await db.transaction((tx) => tx.query("select 1 from rdb$database"));
      await db.reconnect();
      await db.transaction((tx) => tx.query("select 1 from rdb$database"));
      await db.disconnect();
      const pool = await createPool({
        ...target(),
        noDBTriggers: true,
        max: 2,
      });
      await Promise.all([
        pool.use((c) => c.query("select 1 from rdb$database")),
        pool.use((c) => c.query("select 1 from rdb$database")),
      ]);
      await pool.close();
      expect(await count()).toBe(n1);
    });

    it("a user without the right is rejected (isc_adm_task_denied)", async () => {
      const err = await connect({
        ...target(),
        user,
        password: pw,
        noDBTriggers: true,
      }).then(
        async (db) => {
          await db.disconnect();
          return null;
        },
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(FirebirdError);
      expect((err as FirebirdError).message).toMatch(
        /Unable to perform operation/,
      );
      if (s.version >= 4)
        expect((err as FirebirdError).message).toMatch(/IGNORE_DB_TRIGGERS/);
    });
  },
);
