import { defineConfig } from 'vitest/config';
/** #3324: the HostLedger long-history benchmark. Not part of `vitest run`; run with `bun run bench:ledger-history`. */
export default defineConfig({ test: {
  include: ['src/ledger-history-benchmark/**/*.measure.ts'],
  globalSetup: ['../../scripts/vitest/tmp-root.mjs'], maxWorkers: 1,
  testTimeout: 6 * 60 * 60_000, hookTimeout: 60_000,
} });
