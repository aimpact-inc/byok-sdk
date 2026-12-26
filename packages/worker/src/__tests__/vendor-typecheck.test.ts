import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const clientRoot = path.resolve(import.meta.dirname, '../..');
const vendorRoot = path.join(clientRoot, 'vendor');
const typescriptRoot = path.dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const tsc = path.join(typescriptRoot, 'lib', 'tsc.js');

describe('vendor typecheck boundary', () => {
  it('covers every vendored TypeScript source and every runtime JS module in the vendor project', () => {
    const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.vendor.json', '--noEmit', '--listFilesOnly'], {
      cwd: clientRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    expect(result.status, result.stderr).toBe(0);
    const listed = new Set(result.stdout.split('\n').filter(Boolean).map(file => path.resolve(file)));

    // Vendor trees are dehydrated snapshots: every vendored .ts source must be typechecked.
    const vendorSources = readdirSync(vendorRoot, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.ts$/.test(entry.name))
      .map(entry => path.resolve(entry.parentPath, entry.name));
    expect(vendorSources.length).toBeGreaterThan(0);
    expect(vendorSources.filter(file => !listed.has(file)).map(file => path.relative(vendorRoot, file))).toEqual([]);

    const runtimeDir = path.join(clientRoot, 'src', 'runtime');
    const runtimeJs = readdirSync(runtimeDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
      .map(entry => path.resolve(runtimeDir, entry.name));
    expect(runtimeJs.length).toBeGreaterThan(0);
    expect(runtimeJs.filter(file => !listed.has(file)).map(file => path.relative(clientRoot, file))).toEqual([]);
  });
});
