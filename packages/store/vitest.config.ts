import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    setupFiles: ["./src/__tests__/support/disable-fetch-keepalive.ts"],
  },
});
