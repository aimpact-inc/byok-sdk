import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    dir: "src",
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    maxWorkers: 1,
    testTimeout: 30000,
    hookTimeout: 10000,
  },
});
