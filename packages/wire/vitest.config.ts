import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    exclude: [...configDefaults.exclude, 'tests/nsh-quickjs/**', 'tests/rust-hpke-interop/**'],
  },
});
