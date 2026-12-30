import path from 'node:path';
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ["src/provider-profile-entry.ts","src/provider-profile-error.ts"],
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
    esbuildPlugins: [{
      name: 'shared-neutral-modules',
      setup(build) {
        const shared = new Map<string, string>([["provider-profile-error.ts", "./provider-profile-error.js"]]);
        const marker = '/packages/runtime/src/';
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
    },
  },
  {
    entry: ["src/testing/stub-runtime-descriptor.ts"],
    outDir: "dist/testing",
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
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
]);
