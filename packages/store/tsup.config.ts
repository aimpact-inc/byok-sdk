import path from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ["src/index.ts","src/internal.ts","src/runtime.ts","src/errors.ts","src/head-approval.ts","src/mailbox.ts","src/run-store.ts","src/wakes/types.ts","src/truth/errors.ts","src/maintenance-errors.ts","src/stores/process-local/presence.ts","src/stores/process-local/pairing-codes.ts","src/stores/process-local/agent-message-draft.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'neutral',
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    treeshake: { moduleSideEffects: id => !(/(?:^|\/)chunk-[^/]+\.js$/.test(id) || id.startsWith('@byok-sdk/')) },
    minifyWhitespace: true,
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
  {
    entry: ["src/sqlite.ts","src/postgres-migrate.ts"],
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
    esbuildPlugins: [{
      name: 'shared-neutral-modules',
      setup(build) {
        const shared = new Map<string, string>([["errors.ts", "./errors.js"], ["head-approval.ts", "./head-approval.js"], ["mailbox.ts", "./mailbox.js"], ["run-store.ts", "./run-store.js"], ["wakes/types.ts", "./wakes/types.js"], ["truth/errors.ts", "./truth/errors.js"], ["maintenance-errors.ts", "./maintenance-errors.js"], ["stores/process-local/presence.ts", "./stores/process-local/presence.js"], ["stores/process-local/pairing-codes.ts", "./stores/process-local/pairing-codes.js"], ["stores/process-local/agent-message-draft.ts", "./stores/process-local/agent-message-draft.js"]]);
        const marker = '/packages/store/src/';
        build.onResolve({ filter: /^\./ }, args => {
          if (!args.importer) return undefined;
          const resolved = path.posix.normalize(
            path.posix.join(path.posix.dirname(args.importer.replace(/\\/g, '/')), args.path.replace(/\.js$/, '.ts')),
          );
          const idx = resolved.lastIndexOf(marker);
          if (idx < 0) return undefined;
          const target = shared.get(resolved.slice(idx + marker.length));
          return target ? { path: target, external: true } : undefined;
        });
      },
    }],
    esbuildOptions(options) {
      options.legalComments = 'inline';
      options.chunkNames = "chunk-node-[hash]";
    },
  },
]);
