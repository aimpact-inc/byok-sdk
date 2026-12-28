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
  treeshake: true,
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
