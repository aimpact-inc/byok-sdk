import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ["src/index.ts","src/host-kit.ts","src/rules/index.ts","src/testing.ts"],
    format: ['esm'],
    target: 'es2022',
    platform: 'neutral',
    dts: false,
    sourcemap: true,
    clean: false,
    splitting: true,
    treeshake: { moduleSideEffects: id => !/^\.\/chunk-[^/]+\.js$/.test(id) },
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
    treeshake: true,
    minifyWhitespace: true,
    external: ["@byok-sdk/device", "@byok-sdk/platform", "@byok-sdk/runtime", "@byok-sdk/worker", "@hono/node-server"],
    esbuildOptions(options) {
      options.legalComments = 'inline';
      options.chunkNames = "chunk-node-[hash]";
    },
  },
]);
