import { defineConfig } from 'tsup';

// One build, so that an error class is the same class in every entry. What needs Node is only in the last two entries;
// a chunk that the others share with them must have no builtin of Node (see `runtime-entry.test.ts`).
export default defineConfig({
  entry: ['src/index.ts', 'src/internal.ts', 'src/runtime.ts', 'src/sqlite.ts', 'src/postgres-migrate.ts'],
  format: ['esm'],
  target: 'es2022',
  platform: 'neutral',
  external: [/^node:/],
  removeNodeProtocol: false,
  dts: false,
  sourcemap: true,
  clean: false,
  splitting: true,
  treeshake: { moduleSideEffects: id => !(/(?:^|\/)chunk-[^/]+\.js$/.test(id) || id.startsWith('@byok-sdk/')) },
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
