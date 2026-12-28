import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@byok-sdk\/host$/, replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/host\/node$/, replacement: fileURLToPath(new URL("./src/node.ts", import.meta.url)) },
      { find: /^@byok-sdk\/store$/, replacement: fileURLToPath(new URL("../store/src/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/store\/internal$/, replacement: fileURLToPath(new URL("../store/src/internal.ts", import.meta.url)) },
      { find: /^@byok-sdk\/store\/sqlite$/, replacement: fileURLToPath(new URL("../store/src/sqlite.ts", import.meta.url)) },
    ],
  },
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
  },
});
