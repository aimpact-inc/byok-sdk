import { defineConfig } from 'vitest/config';
export default defineConfig({ test: {
  // tests/rule-cases/ holds a test file that byok-rust's recorder runs, not this suite.
  dir: 'src',
  globalSetup: ['../../scripts/vitest/tmp-root.mjs'], maxWorkers: 1,
  testTimeout: 30_000, hookTimeout: 10_000,
} });
