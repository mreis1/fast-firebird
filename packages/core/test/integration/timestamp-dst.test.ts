import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT } from './env.js';

describe.each(FB_SERVERS)('TIMESTAMP on DST-change days, Firebird $version', ({ port }) => {
  const originalTz = process.env.TZ;
  let db: Attachment;
  beforeAll(async () => {
    process.env.TZ = 'Europe/Lisbon';
    db = await connect({ ...FB_BASE, port });
  }, HOOK_TIMEOUT);
  afterAll(async () => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    await db?.disconnect();
  });

  it.each(['2026-03-29 12:00:00', '2026-10-25 12:00:00', '2026-06-15 12:00:00'])('%s reads, and survives read-then-write', async (ts) => {
    const [row] = await db.query<{ T: Date }>(`select timestamp '${ts}' as t from rdb$database`);
    expect(row!.T.getHours()).toBe(12);
    // Feed the value back and let the server render what it received.
    const [back] = await db.query<{ S: string }>('select cast(cast(? as timestamp) as varchar(24)) as s from rdb$database', [row!.T]);
    expect(back!.S).toBe(`${ts}.0000`);
  });
});
