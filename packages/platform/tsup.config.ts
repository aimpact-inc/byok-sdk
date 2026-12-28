import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ["src/index.ts","src/testing/device-credentials.ts","src/internal.ts","src/util/path-mutation-gate.ts","src/util/secure-dir.ts","src/platform/win32-job-object.ts"],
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
  external: ["koffi"],
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
