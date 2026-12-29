import path from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ["src/index.ts","src/next/index.ts","src/next/rules/index.ts","src/host-kit.ts","src/rules/index.ts","src/testing.ts","src/adapter-steps.ts","src/commit.ts","src/compaction.ts","src/migration.ts","src/retention.ts","src/routines.ts","src/topology.ts","src/rules/cancel.ts","src/rules/commands.ts","src/rules/team.ts","src/rules/threads.ts"],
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
    entry: ["src/node.ts","src/testing-host.ts"],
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
        const shared = new Map<string, string>([["adapter-steps.ts", "./adapter-steps.js"], ["commit.ts", "./commit.js"], ["compaction.ts", "./compaction.js"], ["migration.ts", "./migration.js"], ["retention.ts", "./retention.js"], ["routines.ts", "./routines.js"], ["topology.ts", "./topology.js"], ["rules/cancel.ts", "./rules/cancel.js"], ["rules/commands.ts", "./rules/commands.js"], ["rules/team.ts", "./rules/team.js"], ["rules/threads.ts", "./rules/threads.js"]]);
        const marker = '/packages/bot-collaboration/src/';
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
    external: ["@byok-sdk/device", "@byok-sdk/platform", "@byok-sdk/runtime", "@byok-sdk/worker", "@hono/node-server"],
    esbuildOptions(options) {
      options.legalComments = 'inline';
      options.chunkNames = "chunk-node-[hash]";
    },
  },
]);
