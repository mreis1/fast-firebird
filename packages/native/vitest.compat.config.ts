import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Core's integration tests, unchanged, against the native backend: their
 * `../../src/index.js` import is aliased to test/compat/shim.ts, so
 * `connect`/`createDatabase` return NativeAttachments. Only files that test
 * the public API (not wire internals) are listed. Docker runner:
 * NATIVE_TESTS=compat bash scripts/test-docker.sh
 */
const CORE_FILES = [
  'query',
  'numerics',
  'named-params',
  'date-modes',
  'savepoints',
  'param-coercion',
  'decfloat-write',
  'tz-zoned',
  'date-tz-params',
  'charset-none',
  'transliteration',
  'script',
  'streaming',
  'timestamp-dst',
];

export default defineConfig({
  resolve: {
    alias: [{ find: /^\.\.\/\.\.\/src\/index\.js$/, replacement: fileURLToPath(new URL('./test/compat/shim.ts', import.meta.url)) }],
  },
  test: {
    include: CORE_FILES.map((f) => `../core/test/integration/${f}.test.ts`),
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
  },
});
