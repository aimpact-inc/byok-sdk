import { defineConfig } from 'tsup';
import { journalWorkerSource } from './scripts/journal-worker-source';

const sharedPlugins = [{
  name: 'mcp-http-core-entry',
  setup(build) {
    build.onResolve({ filter: /^\.\/index\.js$/ }, args => {
      if (args.importer.replace(/\\/g, '/').endsWith('/src/mcp-server/http.ts')) {
        return { path: './index.js', external: true };
      }
      return undefined;
    });
    build.onResolve({ filter: /^\.\.?\/mcp-server\/(?:http|index)\.js$/ }, args => {
      const importer = args.importer.replace(/\\/g, '/');
      if (importer.endsWith('/src/mcp/loopback-gateway.ts') || importer.endsWith('/src/gateway.ts')) {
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
  name: 'device-cli-control-entry',
  setup(build) {
    build.onResolve({ filter: /\/util\/daemon-owner\.js$/ }, args => {
      if (!args.importer.replace(/\\/g, '/').endsWith('/src/internal/cli-control.ts')) {
        return { path: '#byok-device-cli-control', external: true, sideEffects: false };
      }
      return undefined;
    });
  },
}];

export default defineConfig([
  {
    entry: ["src/index.ts","src/internal.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'node',
    removeNodeProtocol: false,
    dts: false,
    sourcemap: true,
    clean: true,
    splitting: true,
    treeshake: { moduleSideEffects: id => !(/(?:^|\/)chunk-[^/]+\.js$/.test(id) || id.startsWith('@byok-sdk/')) },
    minifyWhitespace: true,
    esbuildPlugins: sharedPlugins,
    external: ["#byok-mcp-server", "#byok-mcp-server-http", "#byok-device-cli-control", "@earendil-works/pi-coding-agent"],
    define: {
      __BYOK_JOURNAL_WORKER_SOURCE__: JSON.stringify(journalWorkerSource()),
    },
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
  {
    entry: ["src/host-layout.ts","src/agent-memory/index.ts","src/assertion-client/index.ts","src/mcp-server/index.ts","src/mcp-server/http.ts","src/internal/cli-control.ts"],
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
    esbuildPlugins: sharedPlugins,
    external: ["#byok-mcp-server", "#byok-mcp-server-http", "#byok-device-cli-control", "@earendil-works/pi-coding-agent"],
    define: {
      __BYOK_JOURNAL_WORKER_SOURCE__: JSON.stringify(journalWorkerSource()),
    },
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
]);
