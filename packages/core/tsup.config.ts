import path from 'node:path';
import { defineConfig, type Options } from 'tsup';

const shared: Options = {
  format: ['esm'],
  target: 'es2022',
  platform: 'neutral',
  dts: false,
  sourcemap: true,
  splitting: false,
  treeshake: true,
  minifyWhitespace: true,
  esbuildOptions(options) {
    options.legalComments = 'inline';
  },
};

const ERRORS_MODULE = path.resolve('src/errors.ts');

/**
 * The root and portable crypto subpaths share `ByokCoreError` through the
 * private `#byok-core-errors` entry so `isCoreError` works across every
 * subpath without pulling root's `zod` dependency into `@byok-sdk/core/crypto`.
 */
type EsbuildPlugin = NonNullable<Options['esbuildPlugins']>[number];

const errorsFromShared: EsbuildPlugin = {
  name: 'core-errors-from-shared',
  setup(build) {
    build.onResolve({ filter: /(^|\/)errors\.js$/ }, (args) =>
      path.resolve(args.resolveDir, args.path.replace(/\.js$/, '.ts')) === ERRORS_MODULE ? { path: '#byok-core-errors', external: true } : undefined);
  },
};

export default defineConfig([
  // The configs build in parallel, so the root clean keeps the subpath output.
  { ...shared, entry: ['src/index.ts'], clean: ['!crypto.*', '!direct-channel/**', '!errors.*', '!sealed-payload/**', '!provider-model.*', '!sqlite-node.*', '!system-tool.*'], esbuildPlugins: [errorsFromShared] },
  { ...shared, entry: ['src/errors.ts'], clean: false },
  { ...shared, entry: ['src/crypto.ts'], clean: false, esbuildPlugins: [errorsFromShared] },
  { ...shared, entry: { 'direct-channel/index': 'src/direct-channel/index.ts' }, clean: false, esbuildPlugins: [errorsFromShared] },
  { ...shared, entry: { 'sealed-payload/index': 'src/sealed-payload/index.ts' }, clean: false, esbuildPlugins: [errorsFromShared] },
  { ...shared, entry: ['src/provider-model.ts'], clean: false },
  { ...shared, entry: ['src/sqlite-node.ts'], platform: 'node', clean: false },
  { ...shared, entry: ['src/system-tool.ts'], platform: 'node', clean: false },
]);
