import { afterEach, describe, expect, it, vi } from "vitest";

// Every attach goes through a fake transport/handshake; the attach op records
// the DPB it WOULD send (built by the real `buildDpb`).
const sentDpbs: Buffer[] = [];

vi.mock("../../src/protocol/transport.js", () => ({
  Transport: {
    connect: vi.fn(async () => ({ isOpen: true, close: () => undefined })),
  },
}));

vi.mock("../../src/protocol/wire.js", () => ({
  WireConnection: class {
    broken = false;
    flushCount = 0;
    inlineBlobSize = 0;
    text: unknown = null;
    constructor(readonly transport: { isOpen: boolean; close(): void }) {}
    close(): void {
      this.transport.isOpen = false;
    }
  },
}));

vi.mock("../../src/protocol/handshake.js", () => ({
  performHandshake: vi.fn(async () => ({
    protocolVersion: 16,
    minType: 5,
    sessionKey: null,
    dpbAuthData: "abcd",
    pendingAuth: null,
    encrypted: false,
    compressed: false,
    cryptPlugin: null,
    authPlugin: "Srp256",
  })),
}));

vi.mock("../../src/protocol/attach.js", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../src/protocol/attach.js")>();
  return {
    ...real,
    attachDatabase: vi.fn(
      async (
        _wire: unknown,
        opts: Parameters<typeof real.buildDpb>[0],
        authData: string | null,
      ) => {
        sentDpbs.push(real.buildDpb(opts, authData, false));
        return 1;
      },
    ),
    detachDatabase: vi.fn(async () => undefined),
  };
});

const { buildDpb } = await import("../../src/protocol/attach.js");
const { resolveOptions } = await import("../../src/api/options.js");
const { connect, Pool } = await import("../../src/index.js");

const TAG = 72; // isc_dpb_no_db_triggers (ibase.h)

/** Walk a version-1 DPB into [tag, value] items (all items here use a 1-byte length). */
function items(dpb: Buffer): Array<[number, Buffer]> {
  expect(dpb[0]).toBe(1);
  const out: Array<[number, Buffer]> = [];
  for (let i = 1; i < dpb.length;) {
    const tag = dpb[i]!;
    const len = dpb[i + 1]!;
    out.push([tag, dpb.subarray(i + 2, i + 2 + len)]);
    i += 2 + len;
  }
  return out;
}

const noDbTriggersItem = (dpb: Buffer) => items(dpb).find(([t]) => t === TAG);

const base = {
  database: "/db/test.fdb",
  user: "SYSDBA",
  password: "masterkey",
};

afterEach(() => {
  sentDpbs.length = 0;
});

describe("noDBTriggers — DPB bytes", () => {
  it("resolves to false unless exactly true", () => {
    expect(resolveOptions(base).noDBTriggers).toBe(false);
    expect(resolveOptions({ ...base, noDBTriggers: false }).noDBTriggers).toBe(
      false,
    );
    expect(resolveOptions({ ...base, noDBTriggers: true }).noDBTriggers).toBe(
      true,
    );
  });

  it("absent or false: DPB is byte-for-byte the one built without the option", () => {
    const without = buildDpb(resolveOptions(base), "ab", false);
    const withFalse = buildDpb(
      resolveOptions({ ...base, noDBTriggers: false }),
      "ab",
      false,
    );
    expect(withFalse.equals(without)).toBe(true);
    expect(noDbTriggersItem(without)).toBeUndefined();
    // create-database DPB is unchanged too
    expect(
      buildDpb(
        resolveOptions({ ...base, noDBTriggers: false }),
        null,
        true,
      ).equals(buildDpb(resolveOptions(base), null, true)),
    ).toBe(true);
  });

  it("true: exactly one extra item 72, len 1, value 1 — nothing else changes", () => {
    const without = buildDpb(resolveOptions(base), "ab", false);
    const withIt = buildDpb(
      resolveOptions({ ...base, noDBTriggers: true }),
      "ab",
      false,
    );
    expect(withIt.length).toBe(without.length + 3);
    const item = noDbTriggersItem(withIt);
    expect(item).toBeDefined();
    expect([...item![1]]).toEqual([1]);
    expect(items(withIt).filter(([t]) => t !== TAG)).toEqual(items(without));
  });
});

describe("noDBTriggers — reaches every attach", () => {
  it("direct connect", async () => {
    const db = await connect({ ...base, noDBTriggers: true });
    expect(sentDpbs).toHaveLength(1);
    expect(noDbTriggersItem(sentDpbs[0]!)).toBeDefined();
    await db.disconnect();
  });

  it("direct connect without the option sends no item", async () => {
    const db = await connect(base);
    expect(noDbTriggersItem(sentDpbs[0]!)).toBeUndefined();
    await db.disconnect();
  });

  it("after reconnect()", async () => {
    const db = await connect({ ...base, noDBTriggers: true });
    await db.reconnect();
    await db.reconnect();
    expect(sentDpbs).toHaveLength(3);
    for (const dpb of sentDpbs) expect(noDbTriggersItem(dpb)).toBeDefined();
    await db.disconnect();
  });

  it("every connection a pool opens", async () => {
    const pool = new Pool({
      ...base,
      noDBTriggers: true,
      max: 3,
      validateOnAcquire: false,
    });
    const conns = await Promise.all([
      pool.acquire(),
      pool.acquire(),
      pool.acquire(),
    ]);
    expect(sentDpbs).toHaveLength(3);
    for (const dpb of sentDpbs) expect(noDbTriggersItem(dpb)).toBeDefined();
    for (const c of conns) pool.release(c);
    await pool.close();
  });
});
