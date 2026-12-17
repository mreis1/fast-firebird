import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect, type Attachment } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, HOOK_TIMEOUT, nextDatabasePath } from './env.js';
import { createDatabase } from '../../src/index.js';

/**
 * Reading blobs that reach us through PSQL. The server lets a transaction
 * open a blob id it sent in a message field declared as a blob. Firebird 6
 * builds since the Dec 2026 security fix no longer count a bare quad, so
 * describing the column that way fails with "invalid BLOB ID" (temporary
 * blobs) or "no permission" (stored blobs of a table the user cannot read).
 *
 * Small blobs can hide this: on protocol 19+ they arrive inline and nothing
 * is opened by id — hence the inline-off run and the large blob.
 *
 * Servers older than that fix accept both descriptions. To run against newer
 * snapshots, list their ports: FB_SNAPSHOT_PORT=30508,30509.
 */
const snapshotPorts = (process.env.FB_SNAPSHOT_PORT ?? '').split(',').filter(Boolean).map(Number);
const SERVERS = [
  ...FB_SERVERS.map(({ port, version }) => ({ port, label: String(version) })),
  ...snapshotPorts.map((port) => ({ port, label: `snapshot :${port}` })),
];
const CASES = SERVERS.flatMap((s) => [
  { ...s, mode: 'inline blobs on', opts: {} },
  { ...s, mode: 'inline blobs off', opts: { maxInlineBlobSize: 0 } },
]);

describe.each(CASES)('blobs returned by PSQL on Firebird $label ($mode)', ({ port, opts }) => {
  let db: Attachment;
  let database: string;

  beforeAll(async () => {
    database = nextDatabasePath(port);
    db = await createDatabase({ ...FB_BASE, port, database, ...opts });
    await db.execute(`create procedure p_blobs (n integer) returns (id integer, t blob sub_type text, b blob sub_type binary) as
begin
  id = 0;
  while (id < n) do
  begin
    id = id + 1;
    t = 'text € ' || id;
    b = x'00FF10';
    suspend;
  end
end`);
    await db.execute(`create procedure p_big returns (t blob sub_type text) as
  declare i integer = 0;
begin
  t = '';
  while (i < 20) do
  begin
    t = t || rpad('', 8000, 'x');
    i = i + 1;
  end
  suspend;
end`);
    await db.execute('create table t_blobs (id integer, t blob sub_type text)');
    await db.execute('insert into t_blobs values (1, ?)', ['stored €']);
  }, HOOK_TIMEOUT);
  afterAll(async () => {
    await db?.dropDatabase();
  });

  it('reads text and binary blobs from a selectable procedure', async () => {
    const rows = await db.query('select id, t, b from p_blobs(3)');
    expect(rows).toEqual([1, 2, 3].map((id) => ({ ID: id, T: `text € ${id}`, B: Buffer.from([0x00, 0xff, 0x10]) })));
  });

  it('reads a blob too large to be inlined', async () => {
    const [row] = await db.query<{ T: string }>('select t from p_big');
    expect(row!.T).toBe('x'.repeat(160_000));
  });

  it('reads a blob from EXECUTE PROCEDURE and EXECUTE BLOCK', async () => {
    expect((await db.query('execute procedure p_blobs(1)'))[0]).toMatchObject({ T: 'text € 1' });
    const rows = await db.query(`execute block returns (t blob sub_type text) as begin t = 'block'; suspend; end`);
    expect(rows).toEqual([{ T: 'block' }]);
  });

  it('reads them lazily and while streaming', async () => {
    const seen: string[] = [];
    for await (const row of db.queryStream<{ T: { text(): Promise<string> } }>('select t from p_blobs(3)', [], { blobs: 'lazy' })) {
      seen.push(await row.T.text());
    }
    expect(seen).toEqual(['text € 1', 'text € 2', 'text € 3']);
  });

  it('still reads stored blobs, and computed ones', async () => {
    expect(await db.query(`select t, t || '!' as c from t_blobs`)).toEqual([{ T: 'stored €', C: 'stored €!' }]);
  });

  // The server skips the blob-id check for SYSDBA, so the everyday setup —
  // an application user granted the procedure but not its table — needs its
  // own test.
  it('a user with rights on the procedure only can read its stored blobs', async () => {
    const user = `BLOB_USER_${port}`;
    await db.execute(`create procedure p_stored returns (t blob sub_type text) as
begin
  for select t from t_blobs into :t do suspend;
end`);
    await db.execute(`create or alter user ${user} password 'secret'`);
    try {
      await db.execute('grant select on table t_blobs to procedure p_stored');
      await db.execute(`grant execute on procedure p_stored to user ${user}`);
      const app = await connect({ ...FB_BASE, port, database, user, password: 'secret', ...opts });
      try {
        await expect(app.query('select t from t_blobs')).rejects.toThrow(/no permission/i);
        expect(await app.query('select t from p_stored')).toEqual([{ T: 'stored €' }]);
      } finally {
        await app.disconnect();
      }
    } finally {
      await db.execute(`drop user ${user}`);
    }
  });
});
