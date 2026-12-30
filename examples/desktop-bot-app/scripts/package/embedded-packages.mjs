// Third-party code inside published files that no source map names, reviewed by hand from the source of each
// embedding package at the version below. The package build fails when that version changes: read what the new
// version embeds, then update its entry and embedded-license-texts.mjs. An empty list records a review that found
// no third-party package.

/** `specs` are `name@version`, or a bare name when no source states the embedded version. */
const under = (license, texts, ...specs) => specs.map(spec => {
  const at = spec.lastIndexOf('@');
  return at > 0 ? { name: spec.slice(0, at), version: spec.slice(at + 1), license, texts } : { name: spec, license, texts };
});

/** License files that the embedding package itself ships, relative to its folder. */
const shipped = (license, spec, ...licenseFiles) => under(license, [], spec).map(entry => ({ ...entry, licenseFiles }));

/** By name of the embedding package. `texts` are keys of EMBEDDED_LICENSE_TEXTS. */
export const REVIEWED_EMBEDDED_PACKAGES = new Map([
  // dist/pdfjs.mjs is pdf.mjs and pdf.worker.mjs of pdfjs-dist, which states its version there. The worker holds the
  // JavaScript of external/ in mozilla/pdf.js at v6.4.299. unpdf ships none of the WebAssembly files these load.
  ['unpdf', { version: '1.9.1', packages: [
    ...under('Apache-2.0', ['pdfjs-dist-header', 'apache-2.0'], 'pdfjs-dist@6.4.299'),
    ...under('MIT', ['pdfjs-brotli'], 'brotli'),
    ...under('MIT', ['pdfjs-qcms'], 'pdf.js.qcms'),
    ...under('BSD-2-Clause', ['pdfjs-openjpeg'], 'pdf.js.openjpeg'),
    ...under('Apache-2.0', ['pdfjs-jbig2', 'apache-2.0'], 'pdf.js.jbig2'),
  ] }],
  // The sources with mappings in a source-map build of the v2.7.0 tag, whose files equal the published ones apart from
  // a version string, and the origins that comments in its src/plugins name. Its @babel/core holds import-meta-resolve,
  // whose version is in the yarn.lock of babel/babel at v7.29.0.
  ['jiti', { version: '2.7.0', packages: [
    ...under('MIT', ['babel'], '@babel/core@7.29.0', '@babel/generator@7.29.1', '@babel/helper-annotate-as-pure@7.27.3',
      '@babel/helper-create-class-features-plugin@7.29.3', '@babel/helper-globals@7.28.0', '@babel/helper-member-expression-to-functions@7.28.5',
      '@babel/helper-module-imports@7.28.6', '@babel/helper-module-transforms@7.28.6', '@babel/helper-optimise-call-expression@7.27.1',
      '@babel/helper-plugin-utils@7.28.6', '@babel/helper-replace-supers@7.28.6', '@babel/helper-simple-access@7.27.1',
      '@babel/helper-skip-transparent-expression-wrappers@7.27.1', '@babel/helper-string-parser@7.27.1', '@babel/helper-validator-identifier@7.28.5',
      '@babel/helper-validator-option@7.27.1', '@babel/plugin-proposal-decorators@7.29.0', '@babel/plugin-syntax-class-properties@7.12.13',
      '@babel/plugin-syntax-decorators@7.28.6', '@babel/plugin-syntax-import-assertions@7.28.6', '@babel/plugin-syntax-jsx@7.28.6',
      '@babel/plugin-syntax-typescript@7.28.6', '@babel/plugin-transform-destructuring@7.28.5',
      '@babel/plugin-transform-explicit-resource-management@7.28.6', '@babel/plugin-transform-export-namespace-from@7.27.1',
      '@babel/plugin-transform-modules-commonjs@7.24.7', '@babel/plugin-transform-modules-commonjs@7.28.6',
      '@babel/plugin-transform-react-jsx@7.28.6', '@babel/plugin-transform-typescript@7.28.6', '@babel/preset-typescript@7.28.5',
      '@babel/template@7.28.6', '@babel/traverse@7.29.0', '@babel/types@7.29.0'),
    ...under('MIT', ['babel-helpers'], '@babel/helpers@7.29.2'),
    ...under('MIT', ['babel-parser'], '@babel/parser@7.29.3'),
    ...under('MIT', ['import-meta-env'], '@import-meta-env/babel@0.4.2'),
    ...under('MIT', ['jridgewell'], '@jridgewell/gen-mapping@0.3.13', '@jridgewell/remapping@2.3.5', '@jridgewell/sourcemap-codec@1.5.5',
      '@jridgewell/trace-mapping@0.3.31'),
    ...under('MIT', ['jridgewell-resolve-uri'], '@jridgewell/resolve-uri@3.1.2'),
    ...under('MIT', ['acorn'], 'acorn@8.16.0'),
    ...under('MIT', ['babel-plugin-parameter-decorator'], 'babel-plugin-parameter-decorator@1.0.16'),
    // Its package.json says "BSD"; its LICENSE is the three-clause text.
    ...under('BSD-3-Clause', ['babel-plugin-transform-import-meta'], 'babel-plugin-transform-import-meta@2.1.1'),
    ...under('MIT', ['babel-plugin-transform-typescript-metadata'], 'babel-plugin-transform-typescript-metadata'),
    ...under('MIT', ['convert-source-map'], 'convert-source-map@2.0.0'),
    ...under('MIT', ['debug'], 'debug@4.4.3'),
    ...under('MIT', ['gensync'], 'gensync@1.0.0-beta.2'),
    ...under('MIT', ['import-meta-resolve'], 'import-meta-resolve@4.1.0'),
    ...under('MIT', ['jsesc'], 'jsesc@3.1.0'),
    ...under('MIT', ['json5'], 'json5@2.2.3'),
    ...under('MIT', ['ms'], 'ms@2.1.3'),
    ...under('MIT', ['pathe'], 'pathe@2.0.3'),
    ...under('MIT', ['privatenumber'], 'get-tsconfig@4.14.0', 'resolve-pkg-maps@1.0.0'),
    ...under('ISC', ['semver'], 'semver@6.3.1'),
    ...under('MIT', ['sindresorhus'], 'has-flag@4.0.0', 'supports-color@7.2.0'),
    ...under('MIT', ['sindresorhus-https'], 'escape-string-regexp@5.0.0', 'yoctocolors@2.1.2'),
    ...under('Apache-2.0', ['typescript'], 'typescript'),
    ...under('MIT', ['unjs'], 'mlly@1.8.2', 'std-env@4.1.0', 'ufo@1.6.4'),
  ] }],
  // lib/llhttp and lib/milo are built from deps/ of the v8.12.4 tag. Its llhttp.h states 9.3.1, and lib/milo/simd.js
  // states 0.9.0. No lockfile there states the version of memchr, a dependency of milo. Comments in lib/web name
  // formdata-polyfill and ws as origins, without a version.
  ['undici', { version: '8.12.4', packages: [
    ...under('MIT', ['llhttp'], 'llhttp@9.3.1'),
    ...shipped('ISC', 'milo@0.9.0', 'lib/milo/LICENSE.md'),
    ...under('Unlicense OR MIT', ['memchr-mit', 'memchr-unlicense'], 'memchr'),
    ...shipped('MIT', 'undici-fetch', 'lib/web/fetch/LICENSE'),
    ...under('MIT', ['formdata-polyfill'], 'formdata-polyfill'),
    ...under('MIT', ['ws'], 'ws'),
  ] }],
  // dist/core/export-html/vendor/, which the Pi asset root holds. Each file states its package and version.
  ['@earendil-works/pi-coding-agent', { version: '1.9.1', packages: [
    ...under('BSD-3-Clause', ['highlight.js'], 'highlight.js@11.9.0'),
    ...under('MIT', ['marked'], 'marked@18.0.11'),
    ...under('MIT', ['marked-cjk-friendly'], 'marked-cjk-friendly@0.1.2'),
  ] }],
  // The source copies in dist/bin/pi-todo-runtime.js. The license paths hold their versions, so a changed copy fails
  // the build without a review of each SDK release.
  ['@byok-sdk/worker', { packages: [
    ...shipped('MIT', '@juicesharp/rpiv-todo@2.15.0', 'dist/assets/extensions/rpiv-todo/2.15.0/LICENSE'),
    ...shipped('MIT', '@earendil-works/pi-tui@0.85.1', 'dist/assets/provenance/pi-tui/0.85.1/LICENSE'),
    ...shipped('MIT', 'get-east-asian-width@1.6.0', 'dist/assets/provenance/get-east-asian-width/1.6.0/LICENSE'),
  ] }],
  // Its tsup build adds only @stock-sdk/core, the private package of the same repository.
  ['stock-sdk', { version: '2.5.0', packages: [] }],
  // Its esbuild build keeps every package external, so the chunks hold only its own sources.
  ['pi-subagents', { version: '0.88.1', packages: [] }],
]);
