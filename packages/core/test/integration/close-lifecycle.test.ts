import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, createPool, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT } from './env.js';

const SLOW = `execute block returns (n integer) as
  declare i integer = 0;
begin
  while (i < 3000000) do i = i + 1;
  n = i;
  suspend;
end`;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every promise must settle; a stranded one reports 'pending'. */
async function settle(ps: Promise<unknown>[], ms = 15_000): Promise<string[]> {
  return Promise.all(
    ps.map((p) =>
      Promise.race([
        p.then(
          () => 'resolved',
          () => 'rejected',
        ),
        delay(ms).then(() => 'pending'),
      ]),
    ),
  );
}

describe.each(FB_SERVERS)('closing while busy on Firebird $version', ({ port, version }) => {
  it('disconnect() lets the running statement finish, then rejects later work', async () => {
    const db = await connect({ ...FB_BASE, port });
    const tx = await db.startTransaction();
    const running = tx.query(SLOW);
    await delay(20);
    const closing = db.disconnect();
    const late = tx.query('select 1 from rdb$database');
    expect(await settle([running, closing, late])).toEqual(['resolved', 'resolved', 'rejected']);
    expect(await running).toEqual([{ N: 3_000_000 }]);
  });

  it('pool.close() strands neither running nor queued queries', async () => {
    const pool = await createPool({ ...FB_BASE, port, max: 2 });
    const jobs = Array.from({ length: 5 }, () => pool.query(SLOW));
    await delay(100);
    const states = await settle([...jobs, pool.close()]);
    expect(states).not.toContain('pending');
    expect(states.at(-1)).toBe('resolved');
  });

  describe('event connection loss', () => {
    let db: Attachment;
    let poster: Attachment;
    beforeAll(async () => {
      db = await connect({ ...FB_BASE, port });
      poster = await connect({ ...FB_BASE, port });
    }, HOOK_TIMEOUT);
    afterAll(async () => {
      await poster?.disconnect();
      await db?.disconnect();
    });

    it('reports the loss, and events() works again on the same attachment', async () => {
      const name = `evt_loss_${version}`;
      const first = await db.events([name]);
      const lost = new Promise<Error>((r) => first.once('error', r));
      // Cut the aux socket underneath the driver, as a network drop would.
      const channel = (db as unknown as { eventChannel: { transport: { socket: { destroy(): void } } } }).eventChannel;
      channel.transport.socket.destroy();
      expect((await lost).message).toMatch(/closed/i);
      expect(await db.query('select 1 as one from rdb$database')).toEqual([{ ONE: 1 }]);

      const second = await db.events([name]);
      const posted = new Promise<string>((r) => second.once(name, () => r('delivered')));
      await delay(300);
      await poster.execute(`execute block as begin post_event '${name}'; end`);
      expect(await Promise.race([posted, delay(3000).then(() => 'nothing')])).toBe('delivered');
      await second.close();
    });
  });
});
