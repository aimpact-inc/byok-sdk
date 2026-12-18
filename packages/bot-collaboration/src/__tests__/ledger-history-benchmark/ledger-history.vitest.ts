import { defineConfig } from 'vitest/config';
/** #3324: the HostLedger long-history benchmark, not part of `vitest run`. Run it from packages/bot-collaboration: `npx vitest run --config src/__tests__/ledger-history-benchmark/ledger-history.vitest.ts`. */
export default defineConfig({ test: {
  include: ['src/__tests__/ledger-history-benchmark/**/*.measure.ts'],
  globalSetup: ['../../scripts/vitest/tmp-root.mjs'], maxWorkers: 1,
  testTimeout: 6 * 60 * 60_000, hookTimeout: 60_000,
} });
