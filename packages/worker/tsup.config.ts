import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';
import { workspaceExternals } from './scripts/workspace-externals';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: unknown };
if (typeof manifest.version !== 'string') throw new Error('packages/worker/package.json must declare a string version');

export default defineConfig([
  {
    entry: ["src/index.ts","src/internal.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'node',
    removeNodeProtocol: false,
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    treeshake: { moduleSideEffects: id => !(/(?:^|\/)chunk-[^/]+\.js$/.test(id) || id.startsWith('@byok-sdk/')) },
    minifyWhitespace: true,
    noExternal: [/^@byok-sdk\//, "@botiverse/oar/suggested-versions"],
    esbuildPlugins: [workspaceExternals()],
    external: ["#byok-npm-acp", "#byok-npm-child", "#byok-npm-claude", "#byok-npm-codex", "#byok-npm-dsh", "#byok-npm-opencode", "#byok-pi-runtime-host", "#byok-pi-todo-runtime", /^typebox(?:\/|$)/, "undici"],
    define: {
      __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
    },
    esbuildOptions(options) {
      options.legalComments = 'inline';
      options.preserveSymlinks = true;
    },
  },
  {
    entry: ["src/adapters/claude/claude-adapter.ts","src/adapters/claude/npm-driver.ts","src/adapters/codex/codex-adapter.ts","src/adapters/codex/npm-driver.ts","src/adapters/pi/pi-adapter.ts","src/adapters/antigravity/agy-adapter.ts","src/adapters/opencode/opencode-adapter.ts","src/adapters/opencode/npm-driver.ts","src/adapters/npm-reader-worker.ts","src/adapters/npm-child-roles.ts","src/adapters/opencode/relay-entry.mjs","src/adapters/dsh/dsh-adapter.ts","src/adapters/dsh/npm-driver.ts","src/adapters/grok/grok-adapter.ts","src/adapters/npm-acp/driver.ts","src/adapters/npm-acp/relay-entry.ts","src/adapters/pi/mcp-extension.ts","src/testing/index.ts","src/bin/pi-runtime-host.ts","src/runtime/acp-terminal.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'node',
    removeNodeProtocol: false,
    dts: false,
    sourcemap: true,
    clean: false,
    async onSuccess() {
      await writeFile(new URL('./dist/adapters/npm-acp/relay-entry.cmd', import.meta.url), '@node "%~dp0relay-entry.js" %*\r\n');
    },
    splitting: false,
    treeshake: true,
    minifyWhitespace: true,
    noExternal: [/^@byok-sdk\//, "@botiverse/oar/suggested-versions"],
    esbuildPlugins: [workspaceExternals()],
    external: ["#byok-npm-acp", "#byok-npm-child", "#byok-npm-claude", "#byok-npm-codex", "#byok-npm-dsh", "#byok-npm-opencode", "#byok-pi-runtime-host", "#byok-pi-todo-runtime", /^typebox(?:\/|$)/, "undici"],
    define: {
      __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
    },
    esbuildOptions(options) {
      options.legalComments = 'inline';
      options.preserveSymlinks = true;
    },
  },
  {
    entry: ["src/bin/pi-subagent-gate.ts","src/bin/pi-subagent-file-scope.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'node',
    outDir: "dist/bin",
    removeNodeProtocol: false,
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: true,
    minifyWhitespace: true,
    noExternal: [/^@byok-sdk\//],
    esbuildPlugins: [{
      name: 'inline-workspace-source',
      setup(build) {
        const packagesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        build.onResolve({ filter: /^@byok-sdk\/(kernel|platform|runtime)(\/internal)?$/ }, args => {
          const [pkg, entry = 'index'] = args.path.slice('@byok-sdk/'.length).split('/');
          return { path: path.join(packagesRoot, pkg, 'src', `${entry}.ts`) };
        });
      },
    }],
    external: [/^@earendil-works\//],
    define: {
      __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
    },
    esbuildOptions(options) {
      options.legalComments = 'inline';
      options.preserveSymlinks = true;
    },
  },
]);
