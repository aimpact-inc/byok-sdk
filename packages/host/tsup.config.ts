import path from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ["src/index.ts","src/extensions/index.ts","src/experimental/saas-host.ts","src/execution-core/model.ts","src/execution-core/submit.ts","src/task-assertion.ts","src/types.ts","src/steer-control.ts"],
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
    entry: ["src/node.ts","src/input-image-upload.ts"],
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
      name: 'lazy-input-image-upload',
      setup(build) {
        build.onResolve({ filter: /^\.\/input-image-upload\.js$/ }, args =>
          args.kind === 'dynamic-import' ? { path: args.path, external: true } : undefined);
      },
    }, {
      name: 'shared-neutral-modules',
      setup(build) {
        const shared = new Map<string, string>([["execution-core/model.ts", "./execution-core/model.js"], ["execution-core/submit.ts", "./execution-core/submit.js"], ["task-assertion.ts", "./task-assertion.js"], ["types.ts", "./types.js"], ["steer-control.ts", "./steer-control.js"]]);
        const marker = '/packages/host/src/';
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
