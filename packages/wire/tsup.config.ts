import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ["src/index.ts","src/constants.ts","src/agent-memory.ts","src/crypto.ts","src/direct-channel/index.ts","src/sealed-payload/index.ts"],
  format: ['esm'],
  target: 'es2022',
  platform: 'neutral',
  dts: false,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: { moduleSideEffects: id => !id.startsWith('@byok-sdk/') },
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
