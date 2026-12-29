import { defineConfig } from 'tsup';

/**
 * One build of all entries, so that a class like `ApprovalRefusedError` is the same one in each of them. Code that
 * needs Node gets a chunk of its own, and `index` and `extensions` never load it.
 */
export default defineConfig({
  entry: ['src/index.ts', 'src/extensions/index.ts', 'src/node.ts'],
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
