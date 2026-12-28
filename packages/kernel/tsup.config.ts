import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ["src/index.ts","src/approval.ts","src/attempt.ts","src/run.ts","src/internal.ts"],
  format: ['esm'],
  target: 'es2022',
  platform: 'neutral',
  dts: false,
  sourcemap: true,
  clean: true,
  splitting: true,
  treeshake: { moduleSideEffects: id => !(/(?:^|\/)chunk-[^/]+\.js$/.test(id) || id.startsWith('@byok-sdk/')) },
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
