import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ["src/index.ts","src/experimental/saas-host.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'neutral',
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: false,
    treeshake: true,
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
    splitting: false,
    treeshake: true,
    minifyWhitespace: true,
    esbuildPlugins: [{
      name: 'lazy-input-image-upload',
      setup(build) {
        build.onResolve({ filter: /^\.\/input-image-upload\.js$/ }, args =>
          args.kind === 'dynamic-import' ? { path: args.path, external: true } : undefined);
      },
    }],
    esbuildOptions(options) {
      options.legalComments = 'inline';
    },
  },
]);
