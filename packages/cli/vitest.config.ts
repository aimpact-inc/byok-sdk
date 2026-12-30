import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { journalWorkerSource } from '../device/scripts/journal-worker-source';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: unknown };
if (typeof manifest.version !== 'string') throw new Error('packages/cli/package.json must declare a string version');

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@byok-sdk\/platform$/, replacement: fileURLToPath(new URL("../platform/src/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/platform\/internal$/, replacement: fileURLToPath(new URL("../platform/src/internal.ts", import.meta.url)) },
      { find: /^@byok-sdk\/runtime$/, replacement: fileURLToPath(new URL("../runtime/src/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/runtime\/internal$/, replacement: fileURLToPath(new URL("../runtime/src/internal.ts", import.meta.url)) },
      { find: /^@byok-sdk\/device$/, replacement: fileURLToPath(new URL("../device/src/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/device\/internal$/, replacement: fileURLToPath(new URL("../device/src/internal.ts", import.meta.url)) },
      { find: /^@byok-sdk\/device\/internal\/cli-control$/, replacement: fileURLToPath(new URL("../device/src/internal/cli-control.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker$/, replacement: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/internal$/, replacement: fileURLToPath(new URL("../worker/src/internal.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/pi$/, replacement: fileURLToPath(new URL("../worker/src/adapters/pi/pi-adapter.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/claude$/, replacement: fileURLToPath(new URL("../worker/src/adapters/claude/claude-adapter.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/codex$/, replacement: fileURLToPath(new URL("../worker/src/adapters/codex/codex-adapter.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/agy$/, replacement: fileURLToPath(new URL("../worker/src/adapters/antigravity/agy-adapter.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/opencode$/, replacement: fileURLToPath(new URL("../worker/src/adapters/opencode/opencode-adapter.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/dsh$/, replacement: fileURLToPath(new URL("../worker/src/adapters/dsh/dsh-adapter.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/grok$/, replacement: fileURLToPath(new URL("../worker/src/adapters/grok/grok-adapter.ts", import.meta.url)) },
      { find: /^@byok-sdk\/worker\/testing$/, replacement: fileURLToPath(new URL("../worker/src/testing/index.ts", import.meta.url)) },
      { find: /^@byok-sdk\/cli$/, replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
    ],
  },
  define: {
    __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
    __BYOK_JOURNAL_WORKER_SOURCE__: JSON.stringify(journalWorkerSource()),
  },
  test: {
    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],
    setupFiles: ["../device/src/__tests__/setup-device-credentials.ts","../device/src/__tests__/setup-runtime-environment.ts","../device/src/__tests__/setup-gate-root.ts"],
    maxWorkers: 4,
    testTimeout: 10000,
  },
});
