import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/host-kit.ts', 'src/personal-host.ts', 'src/rules/index.ts', 'src/testing.ts', 'src/testing-host.ts'],
  format: ['esm'],
  target: 'es2022',
  platform: 'node',
  dts: false,
  sourcemap: true,
  clean: true,
  // Shared chunks keep one copy of each module across the entries, so an error class
  // thrown by the Host is the class a vector from `./testing` checks with instanceof.
  splitting: true,
  // Drop esbuild-hoisted bare imports of side-effect-free split chunks so downstream
  // bundlers (e.g. desktop build:host) do not emit `ignored-bare-import` warnings.
  treeshake: { moduleSideEffects: id => !/^\.\/chunk-[^/]+\.js$/.test(id) },
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
});
