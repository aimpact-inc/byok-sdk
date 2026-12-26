import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';
import { journalWorkerSource } from './scripts/journal-worker-source';
import { workspaceExternals } from './scripts/workspace-externals';

// Extensionless keys match both `.js` specifiers and extensionless ones.
const sharedRuntimeEntries = new Map([
  [fileURLToPath(new URL('./src/runtime-detection', import.meta.url)), '#byok-runtime-detection'],
  [fileURLToPath(new URL('./src/login-shell-environment', import.meta.url)), '#byok-runtime-environment'],
]);

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: unknown };
if (typeof manifest.version !== 'string') throw new Error('packages/client/package.json must declare a string version');

export default defineConfig({
  entry: [
    'src/index.ts',
    'src/host-layout.ts',
    'src/adapters/index.ts',
    'src/adapters/claude/claude-adapter.ts',
    'src/adapters/claude/npm-driver.ts',
    'src/adapters/codex/codex-adapter.ts',
    'src/adapters/codex/npm-driver.ts',
    'src/adapters/pi/pi-adapter.ts',
    'src/adapters/antigravity/agy-adapter.ts',
    'src/adapters/opencode/opencode-adapter.ts',
    'src/adapters/opencode/npm-driver.ts',
    'src/adapters/npm-reader-worker.ts',
    'src/adapters/npm-child-roles.ts',
    'src/adapters/opencode/relay-entry.mjs',
    'src/adapters/dsh/dsh-adapter.ts',
    'src/adapters/dsh/npm-driver.ts',
    'src/adapters/grok/grok-adapter.ts',
    'src/adapters/npm-acp/driver.ts',
    'src/adapters/npm-acp/relay-entry.ts',
    'src/agent-memory/index.ts',
    'src/assertion-client/index.ts',
    'src/mcp-server/index.ts',
    'src/mcp-server/http.ts',
    'src/testing/index.ts',
    'src/adapters/packaging.ts',
    'src/adapters/pi/mcp-extension.ts',
    'src/bin/byok-agent.ts',
    'src/bin/byok-pi-prepared.ts',
    'src/bin/byok-pi-durable.ts',
    'src/bin/byok-pi-rpc.ts',
    'src/bin/pi-runtime-host.ts',
    'src/bin/pi-subagent-gate.ts',
    'src/bin/pi-subagent-file-scope.ts',
    'src/runtime/acp-terminal.ts',
    'src/bin/byok-agent-message-mcp.ts',
    'src/bin/byok-agent-result-mcp.ts',
    'src/bin/byok-agent-memory-mcp.ts',
    'src/bin/byok-agent-memory-describe.ts',
    'src/runtime-detection.ts',
    'src/login-shell-environment.ts',
  ],
  format: ['esm'],
  target: 'es2022',
  platform: 'node',
  // Keep `node:` on builtins: a bundler that packs this output (a byok-agent payload, #1097) resolves
  // `node:readline/promises`, while esbuild does not list the bare `readline/promises` as a builtin.
  removeNodeProtocol: false,
  dts: false,
  sourcemap: true,
  clean: true,
  // OAR resolves npm-style Windows shims to Node. Plain spawn cannot execute a .js shebang on Windows.
  async onSuccess() {
    await writeFile(new URL('./dist/adapters/npm-acp/relay-entry.cmd', import.meta.url), '@node "%~dp0relay-entry.js" %*\r\n');
  },
  splitting: false,
  treeshake: true,
  // Strip source comments and formatting without renaming symbols or rewriting syntax.
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
    // Keep npm source maps relative to the workspace package link, independent of Bun's peer-specific store path.
    options.preserveSymlinks = true;
  },
  // Let our plugin annotate these external edges before tsup short-circuits them.
  noExternal: [/^@byok-sdk\//, '@botiverse/oar/suggested-versions'],
  esbuildPlugins: [workspaceExternals(), {
    name: 'mcp-http-core-entry',
    setup(build) {
      // Both public entries must use the same error class and method core.
      // Inlining this import would create a private McpServerToolError copy.
      build.onResolve({ filter: /^\.\/index\.js$/ }, args => {
        if (args.importer.replace(/\\/g, '/').endsWith('/src/mcp-server/http.ts')) {
          return { path: './index.js', external: true };
        }
        return undefined;
      });
      // Non-mcp-server bundles (e.g. root index, byok-agent) reach mcp-server/http
      // through package subpath imports so dist/index.js and dist/bin/* share the
      // same McpServerToolError identity and never inherit http.ts's relative ./index.js.
      build.onResolve({ filter: /^\.\.\/mcp-server\/(?:http|index)\.js$/ }, args => {
        if (args.importer.replace(/\\/g, '/').endsWith('/src/mcp/loopback-gateway.ts')) {
          return {
            path: args.path.endsWith('/http.js') ? '#byok-mcp-server-http' : '#byok-mcp-server',
            external: true,
            sideEffects: false,
          };
        }
        return undefined;
      });
    },
  }, {
    name: 'shared-runtime-entries',
    setup(build) {
      // Entries share verified detections and admission delegations (#2505),
      // plus the runtime environment caches and error identity (#2631).
      build.onResolve({ filter: /(?:^|\/)(?:runtime-detection|login-shell-environment)(?:\.js)?$/ }, args => {
        if (args.kind === 'entry-point') return undefined;
        const entry = sharedRuntimeEntries.get(path.resolve(args.resolveDir, args.path.replace(/\.js$/, '')));
        if (entry !== undefined) return { path: entry, external: true, sideEffects: false };
      });
    },
  }, {
    name: 'thin-pi-bin-helper-entry',
    setup(build) {
      // Keep the thin Pi bin shims free of the CLI helper dispatcher graph by
      // routing their lazy helper re-entry through dist/index.js while preserving
      // direct cli -> cli source imports under package-directions and bun tests.
      build.onResolve({ filter: /^\.\.\/lifecycle\/sdk-reserved-helper-command\.js$/ }, args => {
        if (/\/src\/bin\/byok-pi-(?:rpc|prepared|durable)\.ts$/.test(args.importer.replace(/\\/g, '/'))) {
          return { path: '../index.js', external: true };
        }
        return undefined;
      });
    },
  }],
  // koffi is the win32 job-object backstop's native binding layer and an
  // `optionalDependencies` entry: it must stay a runtime resolution so a
  // non-win32 install (where the addon may be absent) never has it inlined,
  // and so the win32 branch loads the host's own prebuilt addon.
  external: [
    'koffi', '#byok-npm-acp', '#byok-npm-child', '#byok-npm-claude', '#byok-npm-codex', '#byok-npm-dsh', '#byok-npm-opencode', '#byok-pi-runtime-host', '#byok-pi-todo-runtime',
    /^typebox(?:\/|$)/,
    'undici',
  ],
  define: {
    __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
    __BYOK_JOURNAL_WORKER_SOURCE__: JSON.stringify(journalWorkerSource()),
  },
});
