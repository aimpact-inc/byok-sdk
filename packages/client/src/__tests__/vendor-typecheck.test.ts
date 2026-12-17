import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const clientRoot = path.resolve(import.meta.dirname, '../..');
const vendorRoot = path.join(clientRoot, 'vendor');
const oarRoot = path.join(vendorRoot, 'oar');
const typescriptRoot = path.dirname(createRequire(import.meta.url).resolve('typescript/package.json'));
const tsc = path.join(typescriptRoot, 'lib', 'tsc.js');

describe('vendor typecheck boundary', () => {
  it('covers every non-OAR vendored TypeScript source, every OAR bridge, and every maintained OAR delta in the vendor project', () => {
    const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.vendor.json', '--noEmit', '--listFilesOnly'], {
      cwd: clientRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    });
    expect(result.status, result.stderr).toBe(0);
    const listed = new Set(result.stdout.split('\n').filter(Boolean).map(file => path.resolve(file)));

    // Non-OAR vendor trees remain dehydrated snapshots: every vendored .ts source must be typechecked.
    const nonOarSources = readdirSync(vendorRoot, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.ts$/.test(entry.name))
      .map(entry => path.resolve(entry.parentPath, entry.name))
      .filter(file => !file.startsWith(`${oarRoot}${path.sep}`));
    expect(nonOarSources.length).toBeGreaterThan(0);
    expect(nonOarSources.filter(file => !listed.has(file)).map(file => path.relative(vendorRoot, file))).toEqual([]);

    // OAR is a full-source projection (ADR-051): every maintained BYOK delta .ts file and every runtime bridge must be typechecked.
    const manifest = JSON.parse(readFileSync(path.join(oarRoot, 'source-manifest.json'), 'utf8')) as {
      files: Array<{ path: string; delta?: string }>;
    };
    const oarDeltas = manifest.files
      .filter(row => row.delta !== undefined && row.path.endsWith('.ts'))
      .map(row => path.resolve(oarRoot, row.path));
    expect(oarDeltas.length).toBeGreaterThan(0);
    expect(oarDeltas.filter(file => !listed.has(file)).map(file => path.relative(oarRoot, file))).toEqual([]);

    const runtimeDir = path.join(clientRoot, 'src', 'runtime');
    const oarBridges = readdirSync(runtimeDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
      .map(entry => path.resolve(runtimeDir, entry.name));
    expect(oarBridges.length).toBeGreaterThan(0);
    expect(oarBridges.filter(file => !listed.has(file)).map(file => path.relative(clientRoot, file))).toEqual([]);
  });
});
