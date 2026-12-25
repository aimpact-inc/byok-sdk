import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// One short per-run TMPDIR, removed in teardown; see scripts/vitest/tmp-root.mjs.
// Every other vitest default is left untouched on purpose.
export default defineConfig({
  // `src/__tests__/cloud` imports modules of `cloud` that its entry does not
  // export. The stores import the entry, and both have to be one instance, or
  // an `instanceof` and a mock see two classes.
  resolve: {
    alias: [{ find: /^@byok-sdk\/cloud$/, replacement: fileURLToPath(new URL('../cloud/src/index.ts', import.meta.url)) }],
  },
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
  },
});
