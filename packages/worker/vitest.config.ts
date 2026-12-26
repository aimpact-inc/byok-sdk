import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: unknown };
if (typeof manifest.version !== 'string') throw new Error('packages/worker/package.json must declare a string version');

export default defineConfig({
  define: {
    __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
  },
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    setupFiles: ["../device/src/__tests__/setup-device-credentials.ts","../device/src/__tests__/setup-runtime-environment.ts","../device/src/__tests__/setup-gate-root.ts"],
    maxWorkers: 4,
    testTimeout: 10000,
  },
});
