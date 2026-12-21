import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import { connect, createDatabase } from '../../src/index.js';
import { FB_BASE, FB_SERVERS, nextDatabasePath } from './env.js';

/**
 * Text written straight into the SQL — literals, aliases, identifiers — must
 * travel in the connection charset, exactly like bound parameters. Our charset
 * tests used to bind everything, which hid that SQL text always went as UTF-8:
 * `'10€'` over WIN1252 was stored as five bytes and read back as `10â‚¬`.
 */
const VALUE = 'Preço: 10€ — “ok”';
const win1252 = (s: string) => iconv.encode(s, 'win1252');

const CONNECTIONS = [
  { name: 'WIN1252', opts: { charset: 'WIN1252' }, stored: win1252(VALUE), errorsReadable: true },
  { name: 'NONE + charsetNoneEncoding', opts: { charset: 'NONE', charsetNoneEncoding: 'win1252' }, stored: win1252(VALUE), errorsReadable: false },
  {
    name: 'NONE + transcodeAdapter',
    opts: {
      charset: 'NONE',
      transcodeAdapter: { text: { fromDb: (b: Buffer) => iconv.decode(b, 'win1252'), toDb: (v: string) => win1252(v) } },
    },
    stored: win1252(VALUE),
    errorsReadable: false,
  },
  { name: 'UTF8', opts: { charset: 'UTF8' }, stored: Buffer.from(VALUE), errorsReadable: true },
];

describe.each(FB_SERVERS)('SQL text in the connection charset on Firebird $version', ({ port }) => {
  describe.each(CONNECTIONS)('$name', ({ opts, stored, errorsReadable }) => {
    it('stores literals the same bytes as parameters, and finds them both ways', async () => {
      const database = nextDatabasePath(port);
      const db = await createDatabase({ ...FB_BASE, port, database, ...opts });
      try {
        await db.execute('create table t (id integer, m varchar(40))');
        await db.execute(`insert into t values (1, '${VALUE}')`);
        await db.execute('insert into t values (2, ?)', [VALUE]);

        // Bytes through a plain connection: a transcodeAdapter decodes even OCTETS.
        const raw = await connect({ ...FB_BASE, port, database, charset: 'NONE' });
        const bytes = await raw.query<{ B: Buffer }>('select cast(m as varchar(40) character set octets) as b from t order by id');
        await raw.disconnect();
        expect(bytes.map((r) => r.B.toString('hex'))).toEqual([stored.toString('hex'), stored.toString('hex')]);
        expect(await db.query('select m from t order by id')).toEqual([{ M: VALUE }, { M: VALUE }]);
        expect(await db.query(`select id from t where m = '${VALUE}' order by id`)).toEqual([{ ID: 1 }, { ID: 2 }]);
      } finally {
        await db.dropDatabase();
      }
    });

    it('reads accented aliases and identifiers back as written', async () => {
      const db = await createDatabase({ ...FB_BASE, port, database: nextDatabasePath(port), ...opts });
      try {
        await db.execute('create table "Ações" ("Preço" integer)');
        await db.execute('insert into "Ações" values (1)');
        expect(await db.query('select "Preço", "Preço" + 1 as "Mais€" from "Ações"')).toEqual([{ 'Preço': 1, 'Mais€': 2 }]);
        const [{ columns }] = [await db.run('select "Preço" from "Ações"')];
        expect(columns?.[0]).toMatchObject({ name: 'Preço', relation: 'Ações' });
      } finally {
        await db.dropDatabase();
      }
    });

    // Firebird 4+ escapes non-ASCII in this message (a#xe7#xe3o); Firebird 3
    // sends it in the connection charset, which must decode cleanly.
    it.runIf(errorsReadable)('decodes error messages that quote user text', async () => {
      const db = await createDatabase({ ...FB_BASE, port, database: nextDatabasePath(port), ...opts });
      try {
        const err = await db.query("select cast('ação' as integer) from rdb$database").catch((e: Error) => e);
        expect((err as Error).message).toMatch(/"(ação|a#xe7#xe3o|a#xc3#xa7#xc3#xa3o)"/);
      } finally {
        await db.dropDatabase();
      }
    });
  });
});

describe.each(FB_SERVERS)('NONE connections on Firebird $version', ({ port }) => {
  it('PSQL bodies keep literals in the configured encoding', async () => {
    const database = nextDatabasePath(port);
    const db = await createDatabase({ ...FB_BASE, port, database, charset: 'NONE', charsetNoneEncoding: 'win1252' });
    try {
      await db.execute(`create procedure p returns (m varchar(20)) as begin m = 'Preço 10€'; suspend; end`);
      await db.execute('create table t (id integer, m varchar(20))');
      await db.execute(`create trigger tr for t before insert as begin new.m = coalesce(new.m, 'padrão €'); end`);
      await db.execute('insert into t (id) values (1)');
      expect(await db.query('select m from p')).toEqual([{ M: 'Preço 10€' }]);
      expect(await db.query('select m from t')).toEqual([{ M: 'padrão €' }]);
      expect(await db.query(`execute block returns (m varchar(20)) as begin m = 'bloco €'; suspend; end`)).toEqual([{ M: 'bloco €' }]);
    } finally {
      await db.dropDatabase();
    }
  });

  it('without a configured encoding, SQL text still goes out as UTF-8', async () => {
    const database = nextDatabasePath(port);
    const db = await createDatabase({ ...FB_BASE, port, database, charset: 'NONE' });
    try {
      await db.execute('create table t (m varchar(40))');
      await db.execute(`insert into t values ('${VALUE}')`);
      const [row] = await db.query<{ B: Buffer }>('select cast(m as varchar(40) character set octets) as b from t');
      const B = row!.B;
      expect(B.toString('hex')).toBe(Buffer.from(VALUE).toString('hex'));
    } finally {
      await db.dropDatabase();
    }
  });
});
