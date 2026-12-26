import { defineConfig } from 'vitest/config';
import { journalWorkerSource } from './scripts/journal-worker-source';

export default defineConfig({
  define: {
    __BYOK_JOURNAL_WORKER_SOURCE__: JSON.stringify(journalWorkerSource()),
  },
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    setupFiles: ["./src/__tests__/setup-device-credentials.ts","./src/__tests__/setup-runtime-environment.ts","./src/__tests__/setup-gate-root.ts"],
    maxWorkers: 4,
    testTimeout: 10000,
  },
});
