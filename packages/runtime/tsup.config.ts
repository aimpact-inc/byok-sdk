import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ["src/index.ts","src/testing/stub-runtime-descriptor.ts"],
  format: ['esm'],
  target: 'es2022',
  platform: 'node',
  removeNodeProtocol: false,
  dts: false,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
