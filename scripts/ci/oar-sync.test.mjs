import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncOar } from './oar-sync.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'oar-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'oar');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const put = (file, text) => { mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); writeFileSync(path.join(repo, file), text); };
  const commit = message => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  mkdirSync(repo);
  git('init', '-q');
  put('LICENSE', 'Apache-2.0\n');
  put('.github/runtime-versions.json', '{"runtimes":{}}\n');
  put('packages/oar/package.json', '{"version":"1.0.0"}');
  put('packages/oar/src/kept.ts', 'export const kept = 1;\n');
  put('packages/oar/src/changed.ts', 'export const changed = 1;\n');
  const base = commit('base');
  put('packages/oar/src/changed.ts', 'export const changed = 2;\n');
  put('packages/oar/src/shared/byok-host.ts', 'export const seam = true;\n');
  const fork = commit('fork delta');
  const vendorRoot = path.join(root, 'vendor', 'oar');
  mkdirSync(vendorRoot, { recursive: true });
  const manifest = {
    format: 'byok.vendor-source', version: 1, package: '@botiverse/oar', commit: base, release: { version: '1.0.0', gitCommit: base },
    files: [
      { path: 'changed.ts', sourcePath: 'packages/oar/src/changed.ts', delta: 'fixture delta' },
      { path: 'shared/byok-host.ts', sourcePath: 'packages/oar/src/shared/byok-host.ts', added: true, delta: 'fixture seam' },
    ],
  };
  writeFileSync(path.join(vendorRoot, 'source-manifest.json'), JSON.stringify(manifest));
  const snapshot = () => Object.fromEntries(
    readdirSync(vendorRoot, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => {
        const rel = path.relative(vendorRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
        return [rel, readFileSync(path.join(vendorRoot, rel), 'utf8')];
      })
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return { repo, base, fork, vendorRoot, put, commit, snapshot };
}

test('full-source sync writes to fixed vendor root, discovers upstream files, and is idempotent', t => {
  const f = fixture(t);
  writeFileSync(path.join(f.vendorRoot, 'stale.ts'), 'export const stale = true;\n');
  const result = syncOar({ repo: f.repo, fork: f.fork, base: f.base, vendorRoot: f.vendorRoot });
  assert.equal(result.files, 5);
  assert.equal(result.deltas, 2);
  const first = f.snapshot();
  assert.equal(first['stale.ts'], undefined);
  assert.equal(first['kept.ts'], 'export const kept = 1;\n');
  assert.equal(first['changed.ts'], 'export const changed = 2;\n');
  assert.equal(first['shared/byok-host.ts'], 'export const seam = true;\n');
  assert.equal(first['LICENSE'], 'Apache-2.0\n');
  assert.equal(first['.github/runtime-versions.json'], '{"runtimes":{}}\n');
  const parsed = JSON.parse(first['source-manifest.json']);
  assert.deepEqual(parsed.fork, { repository: 'https://github.com/Ancienttwo/oar', branch: 'byok/1.0.0', commit: f.fork });
  assert.equal(parsed.files.find(row => row.path === 'shared/byok-host.ts').added, true);
  syncOar({ repo: f.repo, fork: f.fork, base: f.base, vendorRoot: f.vendorRoot });
  assert.deepEqual(f.snapshot(), first);
});

test('a changed fork byte updates its vendored file and hash while keeping upstream hash', t => {
  const f = fixture(t);
  syncOar({ repo: f.repo, fork: f.fork, base: f.base, vendorRoot: f.vendorRoot });
  const before = JSON.parse(f.snapshot()['source-manifest.json']).files.find(row => row.path === 'changed.ts');
  f.put('packages/oar/src/changed.ts', 'export const changed = 3;\n');
  const next = f.commit('one byte');
  syncOar({ repo: f.repo, fork: next, base: f.base, vendorRoot: f.vendorRoot });
  const after = f.snapshot();
  assert.equal(after['changed.ts'], 'export const changed = 3;\n');
  const row = JSON.parse(after['source-manifest.json']).files.find(r => r.path === 'changed.ts');
  assert.equal(row.upstreamSha256, before.upstreamSha256);
  assert.notEqual(row.vendoredSha256, before.vendoredSha256);
});

test('an unlisted fork modification or addition fails closed without writing', t => {
  const f = fixture(t);
  syncOar({ repo: f.repo, fork: f.fork, base: f.base, vendorRoot: f.vendorRoot });
  const before = f.snapshot();
  f.put('packages/oar/src/kept.ts', 'export const kept = 999;\n');
  const modified = f.commit('unlisted delta');
  assert.throws(() => syncOar({ repo: f.repo, fork: modified, base: f.base, vendorRoot: f.vendorRoot }), /kept\.ts differs from upstream without a listed delta/);
  assert.deepEqual(f.snapshot(), before);
  f.put('packages/oar/src/kept.ts', 'export const kept = 1;\n');
  f.put('packages/oar/src/unlisted.ts', 'export const x = 1;\n');
  const added = f.commit('unlisted addition');
  assert.throws(() => syncOar({ repo: f.repo, fork: added, base: f.base, vendorRoot: f.vendorRoot }), /unlisted\.ts was added in fork without a listed delta/);
  assert.deepEqual(f.snapshot(), before);
});

test('a manifest delta path the fork lacks fails with that path and writes nothing', t => {
  const f = fixture(t);
  const manifestPath = path.join(f.vendorRoot, 'source-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.files.push({ path: 'absent.ts', sourcePath: 'packages/oar/src/absent.ts', delta: 'missing delta' });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const before = f.snapshot();
  assert.throws(() => syncOar({ repo: f.repo, fork: f.fork, base: f.base, vendorRoot: f.vendorRoot }), /packages\/oar\/src\/absent\.ts \(fork /);
  assert.deepEqual(f.snapshot(), before);
});
