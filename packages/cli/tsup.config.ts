import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';
import { workspaceSources } from './scripts/workspace-sources';

const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: unknown };
if (typeof manifest.version !== 'string') throw new Error('packages/cli/package.json must declare a string version');

export default defineConfig([
  {
    entry: ["src/index.ts","src/internal.ts","src/adapters/packaging.ts","src/bin/byok-agent.ts","src/bin/byok-pi-durable.ts","src/bin/byok-pi-prepared.ts","src/bin/byok-pi-rpc.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'node',
    removeNodeProtocol: false,
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: { moduleSideEffects: id => !id.startsWith('@byok-sdk/') },
    minifyWhitespace: true,
    esbuildPlugins: [{
      name: 'thin-pi-bin-helper-entry',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/lifecycle\/sdk-reserved-helper-command\.js$/ }, args => {
          if (/\/src\/bin\/byok-pi-(?:rpc|prepared|durable)\.ts$/.test(args.importer.replace(/\\/g, '/'))) {
            return { path: '../index.js', external: true };
          }
          return undefined;
        });
      },
    }],
    define: {
      __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
    },
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
  {
    entry: ["src/bin/byok-agent-message-mcp.ts","src/bin/byok-agent-result-mcp.ts","src/bin/byok-agent-memory-mcp.ts","src/bin/byok-agent-memory-describe.ts","src/bin/pi-provider-launcher.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'node',
    outDir: "dist/bin",
    removeNodeProtocol: false,
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: { moduleSideEffects: id => !id.startsWith('@byok-sdk/') },
    minifyWhitespace: true,
    noExternal: [/^@byok-sdk\//],
    esbuildPlugins: [workspaceSources()],
    external: ["koffi"],
    define: {
      __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),
    },
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
]);
