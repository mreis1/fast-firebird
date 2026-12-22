import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    pool: 'forks',
    // --expose-gc: test/gc-safety.test.ts forces collections (binding use-after-free guards).
    poolOptions: { forks: { singleFork: true, execArgv: ['--expose-gc'] } },
  },
});
