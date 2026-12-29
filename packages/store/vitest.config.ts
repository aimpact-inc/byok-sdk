import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@byok-sdk\/store$/, replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/store\/internal$/, replacement: fileURLToPath(new URL("./src/internal.ts", import.meta.url)) },
      { find: /^@byok-sdk\/store\/sqlite$/, replacement: fileURLToPath(new URL("./src/sqlite.ts", import.meta.url)) },
    ],
  },
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    setupFiles: ["./src/__tests__/support/disable-fetch-keepalive.ts"],
  },
});
