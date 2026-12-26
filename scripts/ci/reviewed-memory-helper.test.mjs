import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { selectImpact } from './select-impact.mjs';

test('existing bundler versions may upgrade while new dependency edges fail closed', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-helper-edge-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'packages/platform'), { recursive: true });
  const write = (path, value) => writeFileSync(join(cwd, path), JSON.stringify(value));
  const manifest = { name: '@byok-sdk/client', version: '0.28.1', devDependencies: { x: '1.0.0', esbuild: '0.28.1' } };
  const lock = { lockfileVersion: 1, workspaces: { '': { name: 'workspace' }, 'packages/platform': structuredClone(manifest) }, packages: { esbuild: ['esbuild@0.28.1'] } };
  write('package.json', { name: 'workspace' });
  write('packages/platform/package.json', manifest); write('bun.lock', lock);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init'); git('add', '.'); git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'baseline');
  const context = { cwd, base: git('rev-parse', 'HEAD').trim() };
  manifest.devDependencies.esbuild = '0.28.1';
  lock.workspaces['packages/platform'].devDependencies.esbuild = '0.28.1';
  write('packages/platform/package.json', manifest); write('bun.lock', lock);
  assert.ok(selectImpact(['packages/platform/package.json', 'bun.lock'], context).families.includes('npm-release-pack'));
  manifest.devDependencies.esbuild = '0.28.2'; write('packages/platform/package.json', manifest);
  assert.ok(selectImpact(['packages/platform/package.json'], context).dirs.includes('packages/platform'));
  assert.throws(() => selectImpact(['bun.lock'], context), /differs from manifest/);
  manifest.devDependencies.esbuild = '0.28.1'; manifest.devDependencies.x = '2.0.0'; write('packages/platform/package.json', manifest);
  assert.ok(selectImpact(['packages/platform/package.json'], context).dirs.includes('packages/platform'));
  manifest.devDependencies.newBundler = '1.0.0'; write('packages/platform/package.json', manifest);
  assert.throws(() => selectImpact(['packages/platform/package.json'], context), /more than/);
  delete manifest.devDependencies.newBundler; write('packages/platform/package.json', manifest);
  lock.packages.esbuild = ['esbuild@0.28.2']; write('bun.lock', lock);
  assert.throws(() => selectImpact(['bun.lock'], context), /differs from manifest/);
});

test('helper smoke, Rust sources and source contract select their consumers', () => {
  for (const path of ['packages/platform/scripts/packed-agent-memory-helper-smoke.mjs', 'scripts/release/agent-memory-helper-source.test.mjs']) {
    const plan = selectImpact([path]);
    assert.ok(plan.dirs.includes('packages/platform'));
    for (const family of ['agent-memory-helper', 'agent-memory-helper-non-darwin', 'npm-release-pack']) assert.ok(plan.families.includes(family));
  }
  for (const path of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'src/platform/windows.rs', 'tests/wire.rs']) {
    const selected = selectImpact([`packages/platform/native/agent-memory-fs/${path}`]);
    for (const family of ['agent-memory-helper', 'agent-memory-helper-non-darwin', 'packageability-smoke', 'packaging-consistency', 'npm-release-pack', 'dataplane', 'release-pack-migrate', 'desktop']) {
      assert.ok(selected.families.includes(family), `${path} -> ${family}`);
    }
  }
  assert.throws(() => selectImpact(['packages/platform/native/agent-memory-fs/unreviewed.txt']));
  assert.throws(() => selectImpact(['packages/platform/scripts/packed-other-smoke.mjs']));
  assert.throws(() => selectImpact(['scripts/release/unreviewed.test.mjs']));
});


test('the client build retains its consumers and packed checks', () => {
  for (const path of ['packages/platform/tsup.config.ts']) {
    const impact = selectImpact([path]);
    assert.ok(impact.dirs.includes('packages/platform'));
    assert.ok(impact.families.includes('npm-release-pack'));
    assert.ok(!impact.families.includes('build-test'));
  }
  assert.throws(() => selectImpact(['packages/platform/scripts/check-other-entry.mjs']));
});

test('the client entry check selects client packaging without broad fallback', () => {
  const impact = selectImpact(['packages/worker/scripts/check-adapters-entry.mjs']);
  assert.ok(impact.dirs.includes('packages/platform'));
  assert.ok(impact.families.includes('npm-release-pack'));
  assert.throws(() => selectImpact(['packages/platform/scripts/check-unreviewed-entry.mjs']));
});
