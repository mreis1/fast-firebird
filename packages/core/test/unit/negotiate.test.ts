import { afterEach, describe, expect, it } from 'vitest';
import {
  authMemoryKey,
  clearAuthPluginMemory,
  forgetAuthPlugin,
  parseServerKeys,
  preferPlugin,
  recallAuthPlugin,
  rememberAuthPlugin,
  resolveAuthPlugins,
  resolveWireCryptPlugins,
  selectWireCryptPlugin,
} from '../../src/protocol/negotiate.js';
import { resolveOptions } from '../../src/api/options.js';

/** Build an untagged clumplet blob: [tag][len][data]… */
function clumplets(...items: Array<[number, string | Buffer]>): Buffer {
  return Buffer.concat(
    items.map(([tag, data]) => {
      const b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
      return Buffer.concat([Buffer.from([tag, b.length]), b]);
    }),
  );
}
const IV = Buffer.from('0123456789abcdef', 'latin1');
const specific = (plugin: string, data: Buffer) => Buffer.concat([Buffer.from(plugin + '\0', 'latin1'), data]);

/** What FB4/5/6 send with WireCryptPlugin = ChaCha, ChaCha64, Arc4 (protocol >= 16). */
const FB4_KEYS = clumplets(
  [0, 'Symmetric'],
  [1, 'ChaCha ChaCha64 Arc4'],
  [3, specific('ChaCha', IV)],
  [3, specific('ChaCha64', IV.subarray(0, 8))],
  [2, 'Srp256, Srp'], // TAG_KNOWN_PLUGINS: auth list, ignored
);
/** FB3 (protocol 15): Arc4 only, no plugin-specific data. */
const FB3_KEYS = clumplets([0, 'Symmetric'], [1, 'Arc4']);
/** A ChaCha-only server on protocol 15 would list ChaCha but send no IV. */
const CHACHA_NO_IV = clumplets([0, 'Symmetric'], [1, 'ChaCha']);

describe('resolveAuthPlugins', () => {
  it('defaults to fbclient\u2019s AuthClient order, Legacy_Auth included (unchanged default)', () => {
    expect(resolveAuthPlugins()).toEqual(['Srp256', 'Srp', 'Legacy_Auth']);
    expect(resolveAuthPlugins('auto')).toEqual(['Srp256', 'Srp', 'Legacy_Auth']);
  });

  it('an allow-list excludes plugins and keeps its order; names are case-insensitive and deduped', () => {
    expect(resolveAuthPlugins(undefined, ['srp256', 'SRP', 'Srp'])).toEqual(['Srp256', 'Srp']);
  });

  it('authPlugin moves its plugin first; alone, Legacy_Auth stays Legacy_Auth-only', () => {
    expect(resolveAuthPlugins('Srp')).toEqual(['Srp', 'Srp256', 'Legacy_Auth']);
    expect(resolveAuthPlugins('Legacy_Auth')).toEqual(['Legacy_Auth']);
    expect(resolveAuthPlugins('Srp', ['Srp256', 'Srp'])).toEqual(['Srp', 'Srp256']);
  });

  it('rejects unknown names, empty lists and an authPlugin outside authPlugins', () => {
    expect(() => resolveAuthPlugins(undefined, ['Win_Sspi'])).toThrow(/Unknown auth plugin 'Win_Sspi'/);
    expect(() => resolveAuthPlugins(undefined, [])).toThrow(/non-empty/);
    expect(() => resolveAuthPlugins('Legacy_Auth', ['Srp256', 'Srp'])).toThrow(/not in authPlugins/);
  });

  it('resolveOptions fails fast on a bad plugin name and keeps legacy pluginName working', () => {
    expect(() => resolveOptions({ database: 'x', authPlugins: ['Nope' as never] })).toThrow(/Unknown auth plugin/);
    expect(resolveOptions({ database: 'x', pluginName: 'Srp' }).authPlugin).toBe('Srp');
    expect(resolveOptions({ database: 'x' }).rememberAuthPlugin).toBe(true);
  });
});

describe('preferPlugin (remembered plugin first)', () => {
  it('moves the remembered plugin to the front', () => {
    expect(preferPlugin(['Srp256', 'Srp', 'Legacy_Auth'], 'Legacy_Auth')).toEqual(['Legacy_Auth', 'Srp256', 'Srp']);
  });
  it('never adds a plugin the allow-list excludes', () => {
    expect(preferPlugin(['Srp256', 'Srp'], 'Legacy_Auth')).toEqual(['Srp256', 'Srp']);
    expect(preferPlugin(['Srp256', 'Srp'], undefined)).toEqual(['Srp256', 'Srp']);
  });
});

describe('resolveWireCryptPlugins', () => {
  it('defaults to Arc4 first, ChaCha64 and ChaCha as fallbacks', () => {
    expect(resolveWireCryptPlugins()).toEqual(['Arc4', 'ChaCha64', 'ChaCha']);
  });
  it('one name keeps the historical Arc4 fallback; an array is exact', () => {
    expect(resolveWireCryptPlugins('ChaCha')).toEqual(['ChaCha', 'Arc4']);
    expect(resolveWireCryptPlugins('arc4')).toEqual(['Arc4']);
    expect(resolveWireCryptPlugins(['ChaCha64', 'chacha'])).toEqual(['ChaCha64', 'ChaCha']);
  });
  it('rejects unknown names', () => {
    expect(() => resolveWireCryptPlugins('ChaCha20')).toThrow(/Unknown wire-crypt plugin/);
    expect(() => resolveWireCryptPlugins([])).toThrow(/non-empty/);
  });
});

describe('parseServerKeys', () => {
  it('reads key type, plugin list and per-plugin IVs; ignores the known-auth-plugins tag', () => {
    const [k, ...rest] = parseServerKeys([FB4_KEYS]);
    expect(rest).toEqual([]);
    expect(k!.type).toBe('Symmetric');
    expect(k!.plugins).toEqual(['ChaCha', 'ChaCha64', 'Arc4']);
    expect(k!.specific.get('ChaCha')).toEqual(IV);
    expect(k!.specific.get('ChaCha64')).toEqual(IV.subarray(0, 8));
  });
  it('merges several blobs and tolerates empty / truncated input', () => {
    const keys = parseServerKeys([Buffer.alloc(0), FB3_KEYS, Buffer.from([1, 200, 65])]);
    expect(keys.map((k) => k.plugins)).toEqual([['Arc4'], ['A']]);
  });
});

describe('selectWireCryptPlugin', () => {
  const keys = (b: Buffer) => parseServerKeys([b]);

  it('default prefs on a server offering everything: Arc4, as earlier releases', () => {
    expect(selectWireCryptPlugin(['Arc4', 'ChaCha64', 'ChaCha'], keys(FB4_KEYS))).toEqual({ plugin: 'Arc4', iv: null });
  });

  it('a ChaCha-first preference gets ChaCha64 with its IV', () => {
    expect(selectWireCryptPlugin(['ChaCha64', 'ChaCha', 'Arc4'], keys(FB4_KEYS))).toEqual({
      plugin: 'ChaCha64',
      iv: IV.subarray(0, 8),
    });
  });

  it('a server that does not offer Arc4 is served from the list it sends (no more blind Arc4)', () => {
    const chachaOnly = clumplets([0, 'Symmetric'], [1, 'ChaCha64 ChaCha'], [3, specific('ChaCha', IV)], [3, specific('ChaCha64', IV)]);
    expect(selectWireCryptPlugin(['Arc4', 'ChaCha64', 'ChaCha'], keys(chachaOnly))).toEqual({ plugin: 'ChaCha64', iv: IV });
  });

  it('skips ChaCha when the server listed it without an IV (protocol < 16)', () => {
    expect(selectWireCryptPlugin(['ChaCha', 'Arc4'], keys(CHACHA_NO_IV))).toEqual({ plugin: null, offered: ['ChaCha'] });
  });

  it('an exact allow-list the server cannot meet yields no plugin and reports the offer', () => {
    expect(selectWireCryptPlugin(['ChaCha64', 'ChaCha'], keys(FB3_KEYS))).toEqual({ plugin: null, offered: ['Arc4'] });
  });

  it('no key list: complete → nothing to negotiate; incomplete → request the first preference', () => {
    expect(selectWireCryptPlugin(['Arc4'], [], true)).toEqual({ plugin: null, offered: [] });
    expect(selectWireCryptPlugin(['Arc4'], [], false)).toEqual({ plugin: 'Arc4', iv: null });
  });
});

describe('accepted auth-plugin memory', () => {
  afterEach(() => clearAuthPluginMemory());

  it('remembers per host:port + user, ignores unknown names, forgets on demand', () => {
    const a = authMemoryKey('DB.example', 3050, 'BOB');
    const b = authMemoryKey('db.example', 3050, 'ALICE');
    rememberAuthPlugin(a, 'Legacy_Auth');
    rememberAuthPlugin(b, 'Whatever');
    expect(recallAuthPlugin(authMemoryKey('db.example', 3050, 'BOB'))).toBe('Legacy_Auth');
    expect(recallAuthPlugin(b)).toBeUndefined();
    forgetAuthPlugin(a);
    expect(recallAuthPlugin(a)).toBeUndefined();
  });

  it('is bounded (oldest entries are evicted)', () => {
    for (let i = 0; i < 300; i++) rememberAuthPlugin(authMemoryKey('h', i, 'U'), 'Srp');
    expect(recallAuthPlugin(authMemoryKey('h', 0, 'U'))).toBeUndefined();
    expect(recallAuthPlugin(authMemoryKey('h', 299, 'U'))).toBe('Srp');
  });
});
