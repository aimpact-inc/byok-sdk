import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ["src/index.ts","src/testing/device-credentials.ts","src/internal.ts"],
  format: ['esm'],
  target: 'es2022',
  platform: 'node',
  removeNodeProtocol: false,
  dts: false,
  sourcemap: true,
  clean: true,
  splitting: true,
  treeshake: true,
  minifyWhitespace: true,
  external: ["koffi"],
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
