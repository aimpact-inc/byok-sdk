import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // One short per-run TMPDIR, removed in teardown; see scripts/vitest/tmp-root.mjs.
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    setupFiles: ['./src/test/setup-runtime-environment.mjs'],
    // The SDK checkout also exercises the real OAuth client against its private loopback and custody fixtures.
    include: [...configDefaults.include, '../../scripts/testing/desktop/notion.test.ts'],
    exclude: [...configDefaults.exclude, 'native/**', 'nsh-app/**', 'scripts/nsh.test.mjs', 'src/pages/shell.browser.test.mjs'],
  },
});
