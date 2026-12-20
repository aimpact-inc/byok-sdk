// Build a standalone adapter in the disposable npm workspace. Only one driver
// is present in that tree. No package imports map or vendor directory is copied.
import assert from 'node:assert/strict';
import { isBuiltin } from 'node:module';
import { chmod, copyFile, cp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const src = path.resolve(import.meta.dirname, '../../..');
const root = process.argv[2];
const staged = path.join(root, 'adapter-src');
const driver = 'adapters/opencode/opencode-driver.ts';
const out = path.join(root, 'adapter');
await mkdir(out, { recursive: true });
await cp(src, staged, { recursive: true, filter: file =>
  !['__tests__', driver].includes(path.relative(src, file).split(path.sep).join('/')) });
await copyFile(path.join(src, 'adapters/opencode/npm-driver.mjs'), path.join(staged, driver.replace(/ts$/, 'js')));
await writeFile(path.join(staged, 'adapter-entry.ts'), `
  export { OpenCodeAdapter } from './adapters/opencode/opencode-adapter.ts';
  export { sealRuntimeOperationManifest } from './types.ts';
`);
const result = await build({
  absWorkingDir: root,
  entryPoints: {
    adapter: path.join(staged, 'adapter-entry.ts'),
    'npm-models': path.join(staged, 'adapters/opencode/npm-models.mjs'),
    'opencode-qualification-entry': path.join(import.meta.dirname, 'opencode-qualification-entry.mjs'),
  },
  nodePaths: [path.resolve(src, '../node_modules')],
  bundle: true, platform: 'node', format: 'esm', target: 'node24', metafile: true,
  outdir: out, outExtension: { '.js': '.mjs' }, external: ['@botiverse/oar', '@agentclientprotocol/sdk'],
});
const inputs = Object.keys(result.metafile.inputs).map(file => file.split(path.sep).join('/'));
const imports = Object.values(result.metafile.outputs).flatMap(file => file.imports.map(row => row.path));
assert.ok(inputs.every(file => !file.includes('vendor/oar') && !file.includes('opencode-driver.ts')));
assert.ok(imports.every(name => isBuiltin(name) || name === '@agentclientprotocol/sdk'
  || name === '@botiverse/oar' || name === '@botiverse/oar/runtimes/opencode'), imports.join(', '));
await chmod(path.join(out, 'opencode-qualification-entry.mjs'), 0o700);
console.log('PASS standalone OpenCode adapter with no vendored OAR inputs', { inputs: inputs.length });
