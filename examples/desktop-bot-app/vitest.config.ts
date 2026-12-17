import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // One short per-run TMPDIR, removed in teardown; see scripts/vitest/tmp-root.mjs.
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    setupFiles: ['./src/test/setup-runtime-environment.mjs'],
    // This suite drives real child processes, loopback sockets, and SQLite/filesystem I/O teardown.
    // Bound file-level workers and give tests/hooks headroom so shared-runner contention does not trip default deadlines.
    maxWorkers: 4,
    testTimeout: 15_000,
    hookTimeout: 30_000,
    // The SDK checkout also exercises the real OAuth client against its private loopback and custody fixtures.
    include: [...configDefaults.include, '../../scripts/testing/desktop/notion.test.ts'],
    exclude: [...configDefaults.exclude, 'native/**', 'nsh-app/**', 'scripts/nsh.test.mjs', 'src/pages/shell.browser.test.mjs'],
  },
});
