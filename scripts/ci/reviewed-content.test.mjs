import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { documentationTestsForPaths } from './documentation-checks.mjs';
import { workspaceGraph, helperArtifactJobs, selectImpact, knownFamilies, reviewedScripts } from './select-impact.mjs';
import { planCi } from './plan-ci.mjs';
import { requireCiPlan } from './require-ci-plan.mjs';
import { publicManifests } from './reviewed-content.mjs';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-reviewed-content-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (path, value) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), typeof value === 'string' ? value : JSON.stringify(value)); };
  const manifest = { name: '@byok-sdk/device', version: '0.28.0', dependencies: { x: '1.0.0' } };
  const rootManifest = { scripts: { 'test:scripts': 'node --test --test-concurrency=1 scripts/old.test.mjs' } };
  const lock = { lockfileVersion: 1, workspaces: { '': { name: 'workspace' }, 'packages/device': { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies } }, packages: { x: ['x@1.0.0'] } };
  write('packages/device/package.json', manifest); write('package.json', rootManifest); write('bun.lock', lock);
  write('api-surface/entries.json', { '@byok-sdk/device': { policy: { budgetBytes: 1 } }, '@byok-sdk/wire': { policy: { budgetBytes: 1 } } });
  write('scripts/ci/new.test.mjs', '');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init'); git('add', '.'); git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'baseline');
  return { cwd, base: git('rev-parse', 'HEAD').trim(), write, manifest, rootManifest, lock };
}
test('version-only changes select packaging; ordinary dependency upgrades qualify consumers', t => {
  const f = fixture(t);
  f.write('packages/device/package.json', { ...f.manifest, version: '0.28.1' });
  f.lock.workspaces['packages/device'].version = '0.28.1'; f.write('bun.lock', f.lock);
  const plan = selectImpact(['packages/device/package.json', 'bun.lock'], f);
  assert.deepEqual(plan.dirs, []); assert.deepEqual(plan.families, ['npm-release-pack', 'packed-examples']);
  f.write('packages/device/package.json', { ...f.manifest, version: '0.28.1', dependencies: { x: '2.0.0' } });
  assert.ok(selectImpact(['packages/device/package.json'], f).dirs.includes('packages/device'));
  f.lock.workspaces['packages/device'].dependencies = { x: '2.0.0' };
  f.lock.packages.x = ['x@2.0.0']; f.write('bun.lock', f.lock);
  assert.ok(selectImpact(['bun.lock'], f).dirs.includes('packages/device'));
});
test('the initial OpenCode runtime pin qualifies client and package installation', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const dependencies = { ...f.manifest.dependencies, '@botiverse/oar': '0.155.4' };
  f.write(path, { ...f.manifest, dependencies });
  const impact = selectImpact([path], f);
  assert.ok(impact.dirs.includes('packages/device'));
  assert.ok(impact.families.includes('npm-release-pack'));
  for (const changed of [{ '@botiverse/oar': '^0.155.4' }, { unrelated: '1.0.0' }]) {
    f.write(path, { ...f.manifest, dependencies: { ...dependencies, ...changed } });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
});
test('#2347: the Bun pin admits one exact bun@X.Y.Z alone and selects every routine family', t => {
  const f = fixture(t), routine = knownFamilies.filter(id => id !== 'build-test' && id !== 'macos-client').sort();
  const manifest = { ...f.rootManifest, packageManager: 'bun@1.4.2' };
  f.write('package.json', manifest); commit(f, 'bun pin');
  f.write('package.json', { ...manifest, packageManager: 'bun@1.4.4' });
  assert.deepEqual(selectImpact(['package.json'], f), { dirs: [], files: ['package.json'], families: routine, reason: 'impacted' });
  const scripts = { 'test:scripts': manifest.scripts['test:scripts'] + ' scripts/ci/new.test.mjs' };
  for (const changed of [
    { ...manifest, packageManager: 'bun@1.4.4', scripts },
    { ...manifest, packageManager: 'bun@^1.4.4' },
    { ...manifest, packageManager: 'bun@1.4.4+sha512.abc' },
    { ...manifest, packageManager: 'npm@11.0.0' },
    { ...manifest, packageManager: ['bun@1.4.4'] },
    { ...manifest, packageManager: [['bun@1.4.4']] },
    { scripts: manifest.scripts },
  ]) {
    f.write('package.json', changed);
    assert.throws(() => selectImpact(['package.json'], f), /changes? (?:only packageManager|more than the reviewed fields)/, JSON.stringify(changed));
  }
});
test('root test command permits only existing additive CI tests, retaining command and old tests', t => {
  const f = fixture(t), old = f.rootManifest.scripts['test:scripts'];
  f.write('package.json', { scripts: { 'test:scripts': old + ' scripts/ci/new.test.mjs' } });
  assert.equal(selectImpact(['package.json'], f).reason, 'root-ci-scripts');
  for (const command of ['echo pass', 'node --test --test-concurrency=1 scripts/ci/new.test.mjs', old + ' scripts/ci/missing.test.mjs', old + ' ; echo pass']) {
    f.write('package.json', { scripts: { 'test:scripts': command } });
    assert.throws(() => selectImpact(['package.json'], f));
  }
});
test('root admits only the removal of the retired provisioning check, together with its file', t => {
  const f = fixture(t), old = f.rootManifest.scripts['test:scripts'];
  const retired = 'scripts/api-surface/check-provisioning-code-alignment.test.mjs';
  f.write(retired, ''); f.write('package.json', { scripts: { 'test:scripts': `${old} ${retired}` } }); commit(f, 'provisioning check');
  f.write('package.json', { scripts: { 'test:scripts': old } });
  assert.throws(() => selectImpact(['package.json'], f), 'the file still exists');
  rmSync(join(f.cwd, retired));
  assert.equal(selectImpact(['package.json'], f).reason, 'root-ci-scripts');
  f.write('package.json', { scripts: { 'test:scripts': 'node --test --test-concurrency=1 scripts/ci/new.test.mjs' } });
  assert.throws(() => selectImpact(['package.json'], f), 'another test left the command too');
});
test('root admits only rh script changes', t => {
  const f = fixture(t), old = f.rootManifest.scripts['test:scripts'];
  const scripts = extra => ({ ...f.rootManifest, scripts: { ...f.rootManifest.scripts, ...extra } });
  const base = scripts({ 'check:old': 'rh run old', 'build:x': 'tsc' });
  f.write('package.json', base);
  execFileSync('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-qam', 'harness scripts'], { cwd: f.cwd });
  f.base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.cwd, encoding: 'utf8' }).trim();
  const admitted = { 'build:x': 'tsc', 'check:new': 'rh brain check', 'check:old': 'rh run changed' };
  f.write('package.json', { ...f.rootManifest, scripts: { 'test:scripts': old, ...admitted } });
  assert.deepEqual(selectImpact(['package.json'], f), { dirs: [], files: ['package.json'], families: [], reason: 'root-ci-scripts' });
  f.write('package.json', { ...f.rootManifest, scripts: { 'test:scripts': old + ' scripts/ci/new.test.mjs', 'build:x': 'tsc' } });
  assert.equal(selectImpact(['package.json'], f).reason, 'root-ci-scripts');
  for (const changed of [
    { ...base, scripts: { ...base.scripts, 'build:x': 'tsc -b' } },
    { ...base, scripts: { ...base.scripts, 'check:old': 'echo pass' } },
    { ...base, scripts: { ...base.scripts, 'build:x': 'rh run x' } },
    { ...base, scripts: { ...base.scripts, 'check:add': 'echo pass' } },
    { ...base, scripts: { ...base.scripts, 'check:old': 'xrh run old' } },
    { ...base, scripts: { ...base.scripts, 'check:old': 'repo-harness run old' } },
    { ...base, name: 'renamed' },
  ]) {
    f.write('package.json', changed);
    assert.throws(() => selectImpact(['package.json'], f), /more than the reviewed fields|Unreviewed|Only existing/);
  }
});
test('API entry changes select only owner and dependents; unmapped entry is refused', t => {
  const f = fixture(t);
  f.write('api-surface/entries.json', { '@byok-sdk/device': { policy: { budgetBytes: 2 } }, '@byok-sdk/wire': { policy: { budgetBytes: 1 } } });
  const plan = selectImpact(['api-surface/entries.json'], f);
  assert.ok(plan.dirs.includes('packages/device')); assert.ok(plan.dirs.includes('packages/wire')); assert.ok(!plan.dirs.includes('packages/market-data'));
  f.write('api-surface/entries.json', { unknown: {} });
  assert.throws(() => selectImpact(['api-surface/entries.json'], f), /unmapped API/);
});
test('a bin API entry selects the package that declares the bin; an undeclared bin is refused', t => {
  const f = fixture(t);
  f.write('packages/device/package.json', { ...f.manifest, bin: { 'byok-agent-memory-mcp': './dist/bin/byok-agent-memory-mcp.js' } });
  f.write('api-surface/entries.json', { '@byok-sdk/device': { policy: { budgetBytes: 1 } }, '@byok-sdk/wire': { policy: { budgetBytes: 1 } }, 'bin:byok-agent-memory-mcp': { policy: { budgetBytes: 2 } } });
  // The split workspaces share testing dependencies. Market data has no edge back to this bin.
  assert.deepEqual(selectImpact(['api-surface/entries.json'], f).dirs.filter(dir => dir.startsWith('packages/')),
    Object.keys(workspaceGraph).filter(dir => dir.startsWith('packages/') && dir !== 'packages/market-data').sort());
  f.write('api-surface/entries.json', { '@byok-sdk/device': { policy: { budgetBytes: 1 } }, '@byok-sdk/wire': { policy: { budgetBytes: 1 } }, 'bin:byok-unknown': {} });
  assert.throws(() => selectImpact(['api-surface/entries.json'], f), /unmapped API entry bin:byok-unknown/);
});
test('reviewed vendor and registry paths map explicitly, siblings still refuse', t => {
  for (const file of ['index.ts', 'tool/normalize-params.ts', 'locales/zh.json', 'LICENSE', 'PROVENANCE.md', 'source-manifest.json']) {
    const plan = selectImpact([`packages/worker/vendor/rpiv-todo/2.15.0/${file}`]);
    assert.ok(plan.dirs.includes('packages/device'), file);
    assert.ok(plan.families.includes('npm-release-pack'), file);
  }
  assert.deepEqual(selectImpact(['scripts/release/registry-contract.test.mjs', 'scripts/release/registry-expectations.json']).dirs, []);
  for (const bad of ['packages/worker/vendor/rpiv-todo/2.15.0/unreviewed.ts', 'packages/worker/vendor/rpiv-todo/9.9.9/index.ts',
    'packages/worker/vendor/rpiv-todo/latest/index.ts', 'scripts/release/registry-unreviewed.mjs']) {
    assert.throws(() => selectImpact([bad]), /reviewed CI mapping required/i, bad);
  }
  // A deleted vendor snapshot listed in CI_BASE's source-manifest.json selects packages/client; unreviewed siblings refuse.
  const f = fixture(t);
  f.write('packages/worker/vendor/retired/source-manifest.json', {
    format: 'byok.vendor-source', package: '@example/retired', files: [{ path: 'kept.ts' }],
  });
  f.write('packages/worker/vendor/retired/kept.ts', '');
  commit(f, 'add retired vendor snapshot');
  rmSync(join(f.cwd, 'packages/worker/vendor/retired'), { recursive: true, force: true });
  assert.ok(selectImpact(['packages/worker/vendor/retired/kept.ts', 'packages/worker/vendor/retired/source-manifest.json'], f).dirs.includes('packages/device'));
  assert.throws(() => selectImpact(['packages/worker/vendor/retired/unlisted.ts'], f), /reviewed CI mapping required/i);
});

test('CLI and aggregate revalidate content against the same trusted comparison base', t => {
  const f = fixture(t); f.write('packages/device/package.json', { ...f.manifest, version: '0.28.1' });
  const script = fileURLToPath(new URL('./select-impact.mjs', import.meta.url));
  const run = base => spawnSync(process.execPath, [script], { cwd: f.cwd, input: '["packages/device/package.json"]', encoding: 'utf8', env: { ...process.env, CI_BASE: base } });
  assert.equal(run(f.base).status, 0); assert.notEqual(run('').status, 0);
  const plan = planCi({ event: 'push', sha: f.base, paths: ['packages/device/package.json'], ...f });
  const required = ['select', 'release-bookkeeping', 'targeted', ...helperArtifactJobs, ...plan.families];
  const needs = Object.fromEntries(['select', 'release-bookkeeping', 'targeted', ...helperArtifactJobs, ...knownFamilies]
    .map(id => [id, { result: required.includes(id) ? 'success' : 'skipped' }]));
  assert.doesNotThrow(() => requireCiPlan(needs, plan, 'push', f.base, f.base, f.cwd));
  for (const id of helperArtifactJobs) {
    assert.throws(() => requireCiPlan({ ...needs, [id]: { result: 'skipped' } }, plan, 'push', f.base, f.base, f.cwd), /did not succeed/);
  }
  assert.throws(() => requireCiPlan(needs, plan, 'push', f.base, 'f'.repeat(40), f.cwd), /base mismatch/);
  f.write('packages/device/package.json', { ...f.manifest, scripts: { evil: 'true' } });
  assert.throws(() => requireCiPlan(needs, plan, 'push', f.base, f.base, f.cwd), /more than/);
});

test('published release registration fixture tests protocol without propagating production dependents', () => {
  const plan = selectImpact(['packages/wire/src/__tests__/golden/v3.releases.json']);
  assert.deepEqual(plan.dirs, ['packages/wire']);
  assert.deepEqual(plan.families, []);
  assert.ok(selectImpact(['packages/wire/src/task.ts']).dirs.includes('packages/device'));
});



test('reviewed root-level basic fixtures select their workspace while unknown root files fail closed', () => {
  for (const path of ['examples/basic/clarification.test.ts', 'examples/basic/goal-btw.test.ts']) {
    assert.ok(selectImpact([path]).dirs.includes('examples/basic'));
  }
  assert.throws(() => selectImpact(['examples/basic/unknown.ts']));
});

test('shared goal fixture selects its consumers without broadening unknown root support files', () => {
  const plan = selectImpact(['examples/basic/goal-btw.test-support.ts']);
  assert.deepEqual(plan.dirs, ['examples/basic', 'examples/byok-mcp-server', 'examples/desktop-bot-app', 'examples/host-execution-core',
    'examples/hosted-bot-collaboration', 'examples/hosted-bot-collaboration-worker', 'packages/bot-collaboration']);
  assert.deepEqual(plan.families, ['adapter-lifecycle-smoke', 'dataplane', 'packed-examples']);
  assert.throws(() => selectImpact(['examples/basic/other.test-support.ts']));
});

test('result-helper close regression selects only its exact basic workspace path', () => {
  assert.deepEqual(selectImpact(['examples/basic/goal-btw-close.test.ts']).dirs, ['examples/basic']);
  assert.throws(() => selectImpact(['examples/basic/goal-btw-close-other.test.ts']));
});

test('core and keys build entries and catalog generation retain their consumers and packed checks', () => {
  for (const dir of ['wire', 'device']) {
    const entry = selectImpact([`packages/${dir}/tsup.config.ts`]);
    assert.ok(entry.dirs.includes(`packages/${dir}`));
    assert.ok(entry.families.includes('npm-release-pack'));
  }
  const generator = selectImpact(['scripts/keys/generate-pi-model-catalog.ts']);
  assert.ok(generator.dirs.includes('packages/device') && generator.dirs.includes('packages/device'));
  assert.throws(() => selectImpact(['scripts/keys/other.ts']));
});

function commit(f, message) {
  const git = (...args) => execFileSync('git', args, { cwd: f.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('add', '.'); git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', message);
  f.base = git('rev-parse', 'HEAD').trim();
}

test('the Node pin admits one exact X.Y.Z and selects every routine family, never the complete suite', t => {
  const f = fixture(t);
  f.write('.node-version', '24.21.0\n'); commit(f, 'node pin');
  const routine = knownFamilies.filter(id => id !== 'build-test' && id !== 'macos-client').sort();
  for (const value of ['24.22.3\n', '24.22.3', '26.0.0\n']) {
    f.write('.node-version', value);
    assert.deepEqual(selectImpact(['.node-version'], f), { dirs: [], files: ['.node-version'], families: routine, reason: 'impacted' });
  }
  f.write('.node-version', '24.22.3\n');
  const plan = planCi({ event: 'push', sha: f.base, paths: ['.node-version'], ...f });
  assert.deepEqual(plan.families, routine);
  const needs = Object.fromEntries(['select', 'release-bookkeeping', 'targeted', ...helperArtifactJobs, ...knownFamilies]
    .map(id => [id, { result: ['build-test', 'macos-client'].includes(id) ? 'skipped' : 'success' }]));
  assert.doesNotThrow(() => requireCiPlan(needs, plan, 'push', f.base, f.base, f.cwd));
  needs['build-test'] = { result: 'success' };
  assert.throws(() => requireCiPlan(needs, plan, 'push', f.base, f.base, f.cwd), /unexpectedly ran: build-test/);
  for (const value of ['', '24.22\n', 'v24.22.3\n', '24.22.3-rc.1\n', '>=24.22.3\n', '24.x\n', 'lts/*\n', '24.022.3\n',
    ' 24.22.3\n', '24.22.3 \n', '24.22.3\r\n', '﻿24.22.3\n', '24.22.3\n\n', '24.22.3\n24.22.0\n']) {
    f.write('.node-version', value);
    assert.throws(() => selectImpact(['.node-version'], f), /one exact X\.Y\.Z/, JSON.stringify(value));
  }
  assert.throws(() => selectImpact(['.node-version']), /requires exact CI_BASE/);
  rmSync(join(f.cwd, '.node-version'));
  assert.throws(() => selectImpact(['.node-version'], f));
});

test('the Node floor alignment admits only exact engines.node matching .node-version across workspace manifests', t => {
  const f = fixture(t);
  const publicPath = 'packages/device/package.json';
  const privatePath = 'packages/testkit/package.json';
  const examplePath = 'examples/desktop-bot-app/package.json';
  const rootBefore = { ...f.rootManifest, engines: { node: '>=24.15.0' } };
  const before = { ...f.manifest, engines: { node: '>=24.22.1' } };
  const privateManifest = { ...before, name: '@byok-sdk/testkit', private: true, engines: { node: '>=24.15.0' } };
  const exampleManifest = { name: '@byok-sdk/example-desktop-bot-app', version: '0.0.1', private: true, type: 'module' };
  f.write('.node-version', '24.22.3\n');
  f.write('package.json', rootBefore);
  f.write(publicPath, before);
  f.write(privatePath, privateManifest);
  f.write(examplePath, exampleManifest);
  commit(f, 'previous Node floor');
  const engines = { node: '>=24.22.3' };
  f.write('package.json', { ...rootBefore, engines });
  assert.deepEqual(selectImpact(['package.json'], f), { dirs: [], files: ['package.json'], families: [], reason: 'root-ci-scripts' });
  f.write(publicPath, { ...before, engines });
  assert.deepEqual(selectImpact([publicPath], f).families, ['npm-release-pack', 'packed-examples']);
  f.write(privatePath, { ...privateManifest, engines });
  assert.deepEqual(selectImpact([privatePath], f).families, ['npm-release-pack', 'packed-examples']);
  f.write(examplePath, { ...exampleManifest, engines });
  assert.ok(selectImpact([examplePath], f).dirs.includes('examples/desktop-bot-app'));
  for (const manifest of [
    { ...before, engines: { node: '>=24.22.4' } },
    { ...before, engines: { ...engines, npm: '>=11.0.0' } },
    { ...before, engines, description: 'unreviewed change' },
  ]) {
    f.write(publicPath, manifest);
    assert.throws(() => selectImpact([publicPath], f), /more than the reviewed fields/);
  }
  f.write(examplePath, { ...exampleManifest, engines: { ...engines, npm: '>=11.0.0' } });
  assert.throws(() => selectImpact([examplePath], f), /more than the reviewed fields/);
  rmSync(join(f.cwd, '.node-version'));
  f.write(publicPath, { ...before, engines });
  assert.throws(() => selectImpact([publicPath], f), /more than the reviewed fields/);
});

test('the GitHub org move selects packaging and admits only the exact public metadata transition', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const metadata = owner => {
    const url = `https://github.com/${owner}/byok-sdk`;
    return { repository: { type: 'git', url: `git+${url}.git`, directory: 'packages/device' },
      bugs: { url: `${url}/issues` }, homepage: `${url}#readme` };
  };
  const before = { ...f.manifest, ...metadata('Ancienttwo') };
  const after = { ...f.manifest, ...metadata('aimpact-inc') };
  f.write(path, before);
  commit(f, 'previous GitHub owner');
  f.write(path, after);
  assert.deepEqual(selectImpact([path], f), { dirs: [], files: [path], families: ['npm-release-pack', 'packed-examples'], reason: 'impacted' });
  for (const changes of [
    { bugs: before.bugs },
    { homepage: [after.homepage] },
    { repository: { ...after.repository, directory: 'packages/wire' } },
    { description: 'unreviewed change' },
  ]) {
    f.write(path, { ...after, ...changes });
    assert.throws(() => selectImpact([path], f), /more than the reviewed fields/);
  }
});

test('the Apache-2.0 relicense admits only the exact MIT -> Apache-2.0 transition', t => {
  const f = fixture(t);
  const rootBefore = { ...f.rootManifest, license: 'MIT' };
  const pkgBefore = { ...f.manifest, license: 'MIT' };
  const examplePath = 'examples/basic/package.json';
  const exampleBefore = { name: '@byok-sdk/example-basic', version: '0.0.1', private: true, type: 'module', license: 'MIT' };
  const absentPath = 'packages/testkit/package.json';
  const absentBefore = { name: '@byok-sdk/testkit', version: '0.28.0', private: true };
  f.write('package.json', rootBefore);
  f.write('packages/device/package.json', pkgBefore);
  f.write(examplePath, exampleBefore);
  f.write(absentPath, absentBefore);
  commit(f, 'MIT manifests');
  f.write('package.json', { ...rootBefore, license: 'Apache-2.0' });
  assert.deepEqual(selectImpact(['package.json'], f), { dirs: [], files: ['package.json'], families: [], reason: 'root-ci-scripts' });
  f.write('packages/device/package.json', { ...pkgBefore, license: 'Apache-2.0' });
  assert.deepEqual(selectImpact(['packages/device/package.json'], f), {
    dirs: [], files: ['packages/device/package.json'], families: ['npm-release-pack', 'packed-examples'], reason: 'impacted',
  });
  f.write(examplePath, { ...exampleBefore, license: 'Apache-2.0' });
  assert.deepEqual(selectImpact([examplePath], f), {
    dirs: ['examples/basic'], files: [examplePath], families: ['npm-release-pack', 'packed-examples'], reason: 'impacted',
  });
  for (const [path, candidate] of [
    ['packages/device/package.json', { ...pkgBefore, license: 'GPL-3.0-only' }],
    ['packages/device/package.json', { ...pkgBefore, license: 'Apache-2.0', description: 'unreviewed change' }],
    ['package.json', { ...rootBefore, license: 'Apache-2.0', description: 'unreviewed change' }],
    [absentPath, { ...absentBefore, license: 'Apache-2.0' }],
  ]) {
    f.write(path, candidate);
    assert.throws(() => selectImpact([path], f), /more than the reviewed fields/, path);
  }
});

test('the public manifest list equals the non-private packages in the repository', () => {
  const root = new URL('../../', import.meta.url);
  const actual = [];
  for (const entry of readdirSync(new URL('packages/', root), { withFileTypes: true })) {
    const path = `packages/${entry.name}/package.json`;
    if (!entry.isDirectory() || !existsSync(new URL(path, root))) continue;
    if (JSON.parse(readFileSync(new URL(path, root), 'utf8')).private !== true) actual.push(path);
  }
  assert.deepEqual([...publicManifests].sort(), actual.sort());
});

test('the package graph check maps to the npm release pack job that runs it; siblings still refuse', () => {
  const root = new URL('../../', import.meta.url);
  const path = 'scripts/release/check-package-graph.mjs';
  assert.deepEqual(selectImpact([path]), { dirs: [], files: [path], families: ['npm-release-pack'], reason: 'impacted' });
  const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  const start = workflow.indexOf('\n  npm-release-pack:\n');
  const next = workflow.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
  assert.ok(start >= 0 && next > 0);
  assert.match(workflow.slice(start, start + 1 + next), /node scripts\/release\/pack-and-smoke\.mjs/);
  assert.match(readFileSync(new URL('scripts/release/pack-and-smoke.mjs', root), 'utf8'), /\['scripts\/release\/check-package-graph\.mjs'\]/);
  for (const [script, { tests, families = [] }] of Object.entries(reviewedScripts)) {
    assert.ok(existsSync(new URL(script, root)), script);
    assert.ok((families.length > 0 || tests.length > 0) && families.every(id => knownFamilies.includes(id) && id !== 'build-test'), script);
  }
  for (const sibling of ['scripts/release/check-package-graph.test.mjs', 'scripts/release/nested/check-package-graph.mjs',
    'scripts/release/check-package-graph.mjs.orig', 'scripts/release/registry-unreviewed.mjs']) {
    assert.throws(() => selectImpact([sibling]), /reviewed CI mapping required/i, sibling);
  }
});

test('the client vendor notice inventory selects the client and the release pack', () => {
  const plan = selectImpact(['packages/worker/vendor/third-party-manifest.json']);
  assert.ok(plan.dirs.includes('packages/device') && plan.families.includes('npm-release-pack'));
});

test('#793: the hosted example manifest and lock rows are admitted only with the reviewed shape and reused specs', t => {
  const f = fixture(t);
  const dir = 'examples/hosted-bot-collaboration', path = `${dir}/package.json`;
  const manifest = { name: '@byok-sdk/example-hosted-bot-collaboration', version: '0.0.1', private: true, type: 'module',
    scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' }, dependencies: { '@byok-sdk/device': 'workspace:*', x: '1.0.0' } };
  f.write(path, manifest);
  f.lock.workspaces[dir] = { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies };
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:${dir}`];
  f.write('bun.lock', f.lock);
  assert.ok(selectImpact([path, 'bun.lock'], f).dirs.includes(dir));
  for (const [candidate, reason] of [
    [{ ...manifest, dependencies: { x: '2.0.0' } }, 'a spec that no other workspace declares'],
    [{ ...manifest, dependencies: { y: '1.0.0' } }, 'a new package'],
    [{ ...manifest, dependencies: { '@byok-sdk/absent': 'workspace:*' } }, 'an unknown workspace'],
    [{ ...manifest, dependencies: { '@byok-sdk/device': '^0.28.0' } }, 'a registry spec for a workspace'],
    [{ ...manifest, private: false }, 'a public manifest'],
    [{ ...manifest, bin: { x: 'x.js' } }, 'an unreviewed field'],
    [{ ...manifest, scripts: { ...manifest.scripts, postinstall: 'x' } }, 'an unreviewed script'],
    [{ ...manifest, description: { text: 'x' } }, 'a description that is not a string'],
  ]) {
    f.write(path, candidate);
    assert.throws(() => selectImpact([path], f), /Reviewed CI mapping required/, reason);
  }
  f.write(path, manifest);
  f.lock.workspaces[dir].dependencies = { x: '1.0.0' }; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /lock rows differ/, 'a lock entry that differs from the manifest');
  f.lock.workspaces[dir].dependencies = manifest.dependencies;
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:examples/other`]; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /lock rows differ/, 'a package row for another path');
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:${dir}`];
  f.lock.packages.y = ['y@1.0.0']; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /no declaring workspace/, 'a new resolved package');
});

test('#794 D3: the Worker example manifest and lock rows are admitted by the same reviewed shape, under their own name', t => {
  const f = fixture(t);
  const dir = 'examples/hosted-bot-collaboration-worker', path = `${dir}/package.json`;
  const manifest = { name: '@byok-sdk/example-hosted-bot-collaboration-worker', version: '0.0.1', private: true, type: 'module',
    scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' }, dependencies: { '@byok-sdk/device': 'workspace:*', x: '1.0.0' } };
  f.write(path, manifest);
  f.lock.workspaces[dir] = { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies };
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:${dir}`];
  f.write('bun.lock', f.lock);
  assert.ok(selectImpact([path, 'bun.lock'], f).dirs.includes(dir));
  for (const [candidate, reason] of [
    [{ ...manifest, name: '@byok-sdk/example-hosted-bot-collaboration' }, 'the H example name'],
    [{ ...manifest, dependencies: { x: '2.0.0' } }, 'a spec that no other workspace declares'],
    [{ ...manifest, private: false }, 'a public manifest'],
  ]) {
    f.write(path, candidate);
    assert.throws(() => selectImpact([path], f), /Reviewed CI mapping required/, reason);
  }
  // The H example cannot vouch for a spec that no other workspace declares, nor the Worker example for H.
  f.write('examples/hosted-bot-collaboration/package.json', { name: '@byok-sdk/example-hosted-bot-collaboration', version: '0.0.1', private: true,
    type: 'module', scripts: manifest.scripts, dependencies: { x: '9.9.9' } });
  f.write(path, { ...manifest, dependencies: { x: '9.9.9' } });
  assert.throws(() => selectImpact([path], f), /may only reuse a declared dependency spec \(x\)/, 'a spec that only the H example declares');
  assert.throws(() => selectImpact(['examples/hosted-bot-collaboration/package.json'], f), /may only reuse a declared dependency spec \(x\)/,
    'a spec that only the Worker example declares');
  f.write(path, manifest);
  f.lock.workspaces[dir].dependencies = { x: '1.0.0' }; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /lock rows differ/, 'a lock entry that differs from the manifest');
});

function k8Fixture(t) {
  const f = fixture(t);
  for (const id of ['wire', 'host', 'store', 'kernel', 'platform', 'worker', 'runtime']) {
    const manifest = { name: `@byok-sdk/${id}`, version: '0.28.0' };
    f.write(`packages/${id}/package.json`, manifest); f.lock.workspaces[`packages/${id}`] = manifest;
  }
  const k4 = { name: '@byok-sdk/example-host-execution-core', version: '0.0.1', private: true, devDependencies: { '@hono/node-server': '^2.1.3', vitest: '^5.1.0' } };
  f.write('examples/host-execution-core/package.json', k4); f.lock.workspaces['examples/host-execution-core'] = k4;
  const dir = 'packages/bot-collaboration', path = `${dir}/package.json`, name = '@byok-sdk/bot-collaboration';
  f.write(path, { name, version: '0.0.0', private: true }); f.write('bun.lock', f.lock); rebase(f, 'private K8');

  const peers = { '@hono/node-server': '^2.1.3' };
  const manifest = { name, version: '0.28.0', type: 'module', description: 'K8', license: 'Apache-2.0',
    repository: { type: 'git', url: 'git+https://github.com/aimpact-inc/byok-sdk.git', directory: dir },
    bugs: { url: 'https://github.com/aimpact-inc/byok-sdk/issues' }, homepage: 'https://github.com/aimpact-inc/byok-sdk#readme',
    engines: { node: '>=24.22.3' }, sideEffects: false, main: './dist/index.js', module: './dist/index.js', types: './dist/index.d.ts',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './host-kit': { types: './dist/host-kit.d.ts', import: './dist/host-kit.js' },
      './node': { types: './dist/node.d.ts', import: './dist/node.js' },
      './rules': { types: './dist/rules/index.d.ts', import: './dist/rules/index.js' },
      './testing': { types: './dist/testing.d.ts', import: './dist/testing.js' },
      './testing/host': { types: './dist/testing-host.d.ts', import: './dist/testing-host.js' }, './package.json': './package.json' },
    files: ['dist', 'README.md', 'LICENSE'], publishConfig: { access: 'public' },
    scripts: { build: 'tsup && tsc -p tsconfig.build.json', typecheck: 'tsc --noEmit', test: 'vitest run', clean: 'rm -rf dist' },
    dependencies: { '@byok-sdk/store': 'workspace:*', '@byok-sdk/kernel': 'workspace:*', '@byok-sdk/wire': 'workspace:*', '@byok-sdk/host': 'workspace:*' },
    peerDependencies: peers, peerDependenciesMeta: { '@hono/node-server': { optional: true } },
    devDependencies: { '@byok-sdk/device': 'workspace:*', '@byok-sdk/platform': 'workspace:*', '@byok-sdk/runtime': 'workspace:*', '@byok-sdk/worker': 'workspace:*', '@byok-sdk/example-host-execution-core': 'workspace:*',
      ...peers, vitest: '^5.1.0' } };
  return { f, dir, path, manifest };
}

test('#1845: the published K8 manifest has one reviewed shape; the K4 example stays a devDependency', t => {
  const { f, dir, path, manifest } = k8Fixture(t);
  f.write(path, manifest);
  assert.ok(selectImpact([path], f).dirs.includes(dir));

  const { '@byok-sdk/example-host-execution-core': k4Edge, ...devDependencies } = manifest.devDependencies;
  for (const [candidate, reason] of [
    [{ ...manifest, dependencies: { ...manifest.dependencies, '@byok-sdk/example-host-execution-core': k4Edge }, devDependencies }, /runtime dependencies/],
    [{ ...manifest, peerDependenciesMeta: { vitest: { optional: true } } }, /optional testing peers/],
    [{ ...manifest, exports: { ...manifest.exports, './internal': './dist/internal.js' } }, /unreviewed shape/],
    [{ ...manifest, files: [...manifest.files, 'src'] }, /unreviewed shape/],
    [{ ...manifest, private: true }, /unreviewed field/],
    [{ ...manifest, devDependencies: { ...manifest.devDependencies, 'left-pad': '1.0.0' } }, /reuse a base dependency spec \(left-pad\)/],
    [{ ...manifest, devDependencies: { ...manifest.devDependencies, '@hono/node-server': '^2.1.6' },
      peerDependencies: { ...manifest.peerDependencies, '@hono/node-server': '^2.1.6' } }, /reuse a base dependency spec \(@hono\/node-server\)/],
    [{ ...manifest, devDependencies: (({ '@byok-sdk/worker': _worker, ...rest }) => rest)(manifest.devDependencies) }, /edges differ from the reviewed graph/],
  ]) {
    f.write(path, candidate);
    assert.throws(() => selectImpact([path], f), reason);
  }
});

test('#2420: K8 may move only the existing core workspace dependency to runtime', t => {
  const { f, dir, path, manifest } = k8Fixture(t);
  const { '@byok-sdk/kernel': core, ...dependencies } = manifest.dependencies;
  const prior = { ...manifest, dependencies, devDependencies: { ...manifest.devDependencies, '@byok-sdk/kernel': core } };
  f.write(path, prior); rebase(f, 'published K8 with core in devDependencies');
  f.write(path, manifest);
  assert.ok(selectImpact([path], f).dirs.includes(dir));
  f.write(path, { ...manifest, devDependencies: prior.devDependencies });
  assert.throws(() => selectImpact([path], f), /dependency names/);
  f.write(path, { ...manifest, dependencies: { ...manifest.dependencies, '@byok-sdk/wire': '^0.28.0' } });
  assert.throws(() => selectImpact([path], f), /runtime dependencies/);
});

test('#2411: the published K8 may remove only its Vitest peer', t => {
  const { f, dir, path, manifest } = k8Fixture(t);
  const legacy = { ...manifest, peerDependencies: { ...manifest.peerDependencies, vitest: '^5.1.0' },
    peerDependenciesMeta: { ...manifest.peerDependenciesMeta, vitest: { optional: true } } };
  f.write(path, legacy); rebase(f, 'published K8 with Vitest peer');
  f.write(path, manifest);
  assert.ok(selectImpact([path], f).dirs.includes(dir));
  for (const candidate of [
    { ...manifest, peerDependencies: {}, peerDependenciesMeta: {} },
    { ...manifest, peerDependencies: { ...manifest.peerDependencies, extra: '^1.0.0' },
      peerDependenciesMeta: { ...manifest.peerDependenciesMeta, extra: { optional: true } } },
  ]) {
    f.write(path, candidate);
    assert.throws(() => selectImpact([path], f), /optional testing peers|dependency names/);
  }
});

test('#2118: published K8 dependency updates keep package identity and a nondecreasing stable registry floor', async t => {
  const { f, dir, path, manifest } = k8Fixture(t);
  manifest.devDependencies['@types/node'] = '^24';
  manifest.devDependencies.typescript = '^7.0.2';
  f.write(path, manifest); rebase(f, 'published K8');
  const candidate = spec => ({ ...manifest,
    devDependencies: { ...manifest.devDependencies, '@hono/node-server': spec },
    peerDependencies: { ...manifest.peerDependencies, '@hono/node-server': spec },
  });
  for (const spec of ['^2.1.3', '~2.1.3', '2.1.3', '^2.1.6', '~2.1.6', '2.1.6', '^2.1.10', '^2.2.0', '^3.0.0']) {
    await t.test(`admits ${spec} from ^2.1.3`, () => {
      f.write(path, candidate(spec));
      const plan = selectImpact([path], f);
      assert.ok(plan.dirs.includes(dir));
      assert.ok(plan.families.includes('npm-release-pack'));
    });
  }
  for (const spec of [
    '^2.1.2', '~2.0.99', '1.99.99', '^2.1.6 || ^1', '>=2.1.6', '<3.0.0', '2.1.3 - 2.1.6',
    '^2.1.6 ', ' ^2.1.6', '^ 2.1.6', '2.1.6\n', '2.1.6\t', '2.1.6-rc.1', '^2.1.6-alpha.1', '~2.1.6-rc.1',
    '2.1.6+build.1', '^2.1', '2.1.x', '*', 'latest', 'v2.1.6', '2.01.6',
    'git+https://github.com/honojs/node-server.git#v2.1.6', 'https://registry.npmjs.org/@hono/node-server/-/node-server-2.1.6.tgz',
    'file:../node-server', 'link:../node-server', 'workspace:*', 'npm:another-package@2.1.6', 'github:honojs/node-server',
    'honojs/node-server', 216, null,
  ]) {
    await t.test(`refuses ${JSON.stringify(spec)}`, () => {
      f.write(path, candidate(spec));
      assert.throws(() => selectImpact([path], f), /stable registry range with a nondecreasing floor/);
    });
  }
  for (const [name, change, reason] of [
    ['new devDependency, even when declared elsewhere in the base', m => { m.devDependencies.x = '1.0.0'; }, /dependency names/],
    ['deleted devDependency', m => { delete m.devDependencies.typescript; }, /dependency names/],
    ['renamed devDependency', m => { delete m.devDependencies.typescript; m.devDependencies.x = '1.0.0'; }, /dependency names/],
    ['changed workspace edge', m => { m.devDependencies['@byok-sdk/worker'] = '1.0.0'; }, /workspace dependency/],
    ['old abbreviated range', m => { m.devDependencies['@types/node'] = '^24.1.0'; }, /stable registry range/],
    ['unequal optional peer and devDependency', m => { m.peerDependencies['@hono/node-server'] = '^2.1.3'; }, /optional testing peers/],
    ['non-optional peer', m => { m.peerDependenciesMeta = { ...m.peerDependenciesMeta, '@hono/node-server': { optional: false } }; }, /optional testing peers/],
    ['unreviewed manifest shape', m => { m.scripts = { ...m.scripts, test: 'echo pass' }; }, /unreviewed shape/],
  ]) {
    await t.test(`refuses ${name}`, () => {
      const m = candidate('^2.1.6'); change(m); f.write(path, m);
      assert.throws(() => selectImpact([path], f), reason);
    });
  }
  for (const previous of ['~2.1.3', '2.1.3', 'git+https://github.com/honojs/node-server.git#v2.1.3', '^2.1.3 || ^1', '2.1.3-rc.1']) {
    await t.test(`checks the original range ${previous}`, () => {
      f.write(path, candidate(previous)); rebase(f, `base range ${previous}`);
      f.write(path, candidate('^2.1.6'));
      if (previous === '~2.1.3' || previous === '2.1.3') assert.ok(selectImpact([path], f).dirs.includes(dir));
      else assert.throws(() => selectImpact([path], f), /stable registry range with a nondecreasing floor/);
    });
  }
});

test('the MCP server example stays private', t => {
  const f = fixture(t), path = 'examples/byok-mcp-server/package.json';
  const manifest = { name: '@byok-sdk/example-byok-mcp-server', private: true, version: '0.0.1',
    dependencies: { '@byok-sdk/wire': 'workspace:*' } };
  f.write(path, manifest); rebase(f, 'MCP server without core');
  f.write(path, { ...manifest, dependencies: { ...manifest.dependencies, '@byok-sdk/device': 'workspace:*' } });
  assert.throws(() => selectImpact([path], f), /more than/, 'another dependency edit');
  f.write(path, { ...manifest, private: false });
  assert.throws(() => selectImpact([path], f), /must stay private/);
});

function rebase(f, message) {
  const git = (...args) => execFileSync('git', args, { cwd: f.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('add', '.'); git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', message);
  f.base = git('rev-parse', 'HEAD').trim();
}

test('reviewed package manifests admit adding or removing #byok- imports into dist', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const manifest = { ...f.manifest, imports: { '#existing': './dist/existing.js' } };
  f.write(path, manifest); rebase(f, 'client before oar-readers');
  const entry = { types: './dist/runtime/oar-readers.d.ts', default: './dist/runtime/oar-readers.js' };
  const write = (value, extra = {}) => f.write(path, { ...manifest, ...extra, imports: { ...manifest.imports, '#byok-oar-readers': value } });
  write(entry);
  assert.doesNotThrow(() => selectImpact([path], f));
  write({ ...entry, extra: './dist/extra.js' });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  write(entry, { description: 'unreviewed' });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  write({ ...entry, default: './dist/old.js' }); rebase(f, 'client with a different oar-readers import');
  write(entry);
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  // Removing an existing #byok-* dist import is admitted, but not removing a non-#byok-* import or changing other fields.
  f.write(path, manifest);
  assert.ok(selectImpact([path], f).dirs.includes('packages/device'));
  f.write(path, { ...manifest, description: 'unreviewed' });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  f.write(path, { ...f.manifest, imports: {} });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('#3502: only removing the exact MCP hub bin and its private import qualifies the client', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const kept = { bin: { existing: './dist/bin/existing.js' }, imports: { '#existing': './dist/existing.js' } };
  const hub = target => ({
    bin: { ...kept.bin, 'byok-mcp-hub': target },
    imports: { ...kept.imports, '#byok-mcp-hub-runtime': { types: './dist/bin/mcp-hub-runtime.d.ts', default: './dist/bin/mcp-hub-runtime.js' } },
  });
  const write = changes => f.write(path, { ...f.manifest, ...changes });
  write(hub('./dist/bin/byok-mcp-hub.js')); rebase(f, 'published MCP hub bin');
  write(kept);
  const plan = selectImpact([path], f);
  assert.ok(plan.dirs.includes('packages/device'));
  assert.ok(plan.families.includes('npm-release-pack'));
  for (const changes of [{ bin: {} }, { bin: { ...kept.bin, 'byok-mcp-hub': './dist/bin/other.js' } }, { description: 'unreviewed' }]) {
    write({ ...kept, ...changes });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
  write(hub('./dist/bin/old.js')); rebase(f, 'client with a different MCP hub bin');
  write(kept);
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('a different package can add its first private import with local dist targets', t => {
  const f = fixture(t), path = 'packages/wire/package.json';
  const manifest = { name: '@byok-sdk/wire', version: '0.43.0' };
  f.write(path, manifest); rebase(f, 'core with no imports');
  const write = imports => f.write(path, { ...manifest, imports });
  const name = '#byok-local';
  write({ [name]: './dist/local.js', '#byok-local/tool': { types: './dist/tool.d.ts', node: { import: './dist/tool.js' } } });
  assert.ok(selectImpact([path], f).dirs.includes('packages/wire'));
  for (const target of ['../dist/local.js', './dist/../local.js', './dist/sub/../local.js',
    './dist/%2e%2e/local.js', './dist/..\\local.js', './dist/Node_Modules/local.js', './dist/',
    '/dist/local.js', 'C:/dist/local.js', '@byok-sdk/device', './src/local.js', './dist/../../client/dist/local.js',
    { types: './dist/local.d.ts', node: { import: '../client/dist/local.js' }, default: './dist/local.js' },
    {}, ['./dist/local.js'], null]) {
    write({ [name]: target });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/, JSON.stringify(target));
  }
  for (const key of ['#other-local', '#byok-', '#byok-foo/*']) {
    write({ [key]: './dist/local.js' });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/, key);
  }
});

test('published K8 applies the same private import rule while keeping its fixed exports', t => {
  const { f, dir, path, manifest } = k8Fixture(t);
  f.write(path, manifest); rebase(f, 'published K8');
  const imports = { '#byok-local': './dist/local.js' };
  f.write(path, { ...manifest, imports });
  assert.ok(selectImpact([path], f).dirs.includes(dir));
  f.write(path, { ...manifest, imports: { '#byok-local': '../client/dist/local.js' } });
  assert.throws(() => selectImpact([path], f), /unreviewed imports/);
  f.write(path, { ...manifest, imports, exports: { ...manifest.exports, './local': './dist/local.js' } });
  assert.throws(() => selectImpact([path], f), /unreviewed shape/);
});

test('#2286: core admits exactly its sqlite-node entry', t => {
  const f = fixture(t), path = 'packages/wire/package.json';
  const manifest = { name: '@byok-sdk/wire', version: '0.43.0', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } } };
  f.write(path, manifest); rebase(f, 'core before sqlite-node');
  const entry = { types: './dist/sqlite-node.d.ts', default: './dist/sqlite-node.js' };
  const write = value => f.write(path, { ...manifest, exports: { ...manifest.exports, './sqlite-node': value } });
  write(entry);
  assert.doesNotThrow(() => selectImpact([path], f));
  // Part A shipped a node-only shape first; exactly that shape may move to this one.
  const partA = { types: entry.types, node: { import: './dist/sqlite-node.js' } };
  write(partA); rebase(f, 'core with the part A entry');
  write(entry);
  assert.doesNotThrow(() => selectImpact([path], f));
  for (const invalid of [{ ...entry, types: './dist/other.d.ts' }, { ...entry, default: './dist/other.js' }, { ...partA, default: entry.default }]) {
    write(invalid);
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
});

for (const [key, target] of [
  ['./provider-model', './dist/provider-model'],
  ['./crypto', './dist/crypto'],
  ['./direct-channel', './dist/direct-channel/index'],
]) {
  test(`core admits only the exact new ${key} entry`, t => {
    const f = fixture(t), path = 'packages/wire/package.json';
    const manifest = { name: '@byok-sdk/wire', version: '0.52.0', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } } };
    f.write(path, manifest); rebase(f, 'core before subpath addition');
    const entry = { types: `${target}.d.ts`, import: `${target}.js` };
    const write = (value, extra = {}) => f.write(path, { ...manifest, exports: { ...manifest.exports, [key]: value, ...extra } });
    write(entry);
    assert.ok(selectImpact([path], f).dirs.includes('packages/wire'));
    for (const invalid of [{ ...entry, types: './dist/other.d.ts' }, { ...entry, import: './dist/other.js' }, { ...entry, default: entry.import }]) {
      write(invalid);
      assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
    }
    write(entry, { './other': './dist/other.js' });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
    write({ ...entry, import: './dist/other.js' }); rebase(f, 'core with a different subpath target');
    write(entry);
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  });
}

test('#2704: protocol admits only the exact report-layout and report-layout/testing entries', t => {
  const f = fixture(t), path = 'packages/wire/package.json';
  const manifest = { name: '@byok-sdk/wire', version: '0.48.0', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } } };
  f.write(path, manifest); rebase(f, 'protocol before report-layout');
  const layout = { types: './dist/report-layout.d.ts', import: './dist/report-layout.js' };
  const testing = { types: './dist/report-layout-testing.d.ts', import: './dist/report-layout-testing.js' };
  const write = (extra) => f.write(path, { ...manifest, exports: { ...manifest.exports, ...extra } });
  write({ './report-layout': layout, './report-layout/testing': testing });
  assert.ok(selectImpact([path], f).dirs.includes('packages/wire'));
  write({ './report-layout': layout });
  assert.ok(selectImpact([path], f).dirs.includes('packages/wire'));
  for (const invalid of [
    { './report-layout': { ...layout, import: './dist/other.js' } },
    { './report-layout': layout, './report-layout/testing': { ...testing, types: './dist/other.d.ts' } },
    { './report-layout/testing': { ...testing, default: testing.import } },
    { './report-layout': layout, './other': './dist/other.js' },
  ]) {
    write(invalid);
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
  write({ './report-layout': { ...layout, import: './dist/other.js' } }); rebase(f, 'protocol with a different report-layout entry');
  write({ './report-layout': layout });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('#3525: protocol admits retiring ./watch and refuses re-adding it', t => {
  const f = fixture(t), path = 'packages/wire/package.json';
  const watch = { types: './dist/watch.d.ts', import: './dist/watch.js' };
  const manifest = { name: '@byok-sdk/wire', version: '0.57.0', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './watch': watch } };
  f.write(path, manifest); rebase(f, 'protocol with watch');
  f.write(path, { ...manifest, exports: { '.': manifest.exports['.'] } });
  assert.ok(selectImpact([path], f).dirs.includes('packages/wire'));
  // Once ./watch is gone from the base, re-adding it fails closed.
  rebase(f, 'protocol without watch');
  f.write(path, manifest);
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('#3612: the Worker example may only drop the three workspaces that it no longer uses, together', t => {
  const f = fixture(t);
  const path = 'examples/hosted-bot-collaboration-worker/package.json';
  const kept = { '@byok-sdk/device': 'workspace:*' };
  const dropped = { '@byok-sdk/cli': 'workspace:*', '@byok-sdk/example-host-execution-core': 'workspace:*',
    '@byok-sdk/example-hosted-bot-collaboration': 'workspace:*' };
  const base = { name: '@byok-sdk/example-hosted-bot-collaboration-worker', version: '0.0.1', private: true, type: 'module' };
  f.write(path, { ...base, dependencies: { ...kept, ...dropped } });
  rebase(f, 'before the Worker example stands alone');
  f.write(path, { ...base, dependencies: kept });
  assert.ok(selectImpact([path], f).dirs.includes('examples/hosted-bot-collaboration-worker'));
  for (const dependencies of [{}, { ...kept, '@byok-sdk/cli': 'workspace:*' }, { ...kept, x: '1.0.0' }]) {
    f.write(path, { ...base, dependencies });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
});

test('#3166: protocol extension-preview, client @types/node, and hosted protocol dependency admit only exact shapes', t => {
  const f = fixture(t);
  const protocolPath = 'packages/wire/package.json';
  const protocolBase = { name: '@byok-sdk/wire', version: '0.53.0', exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } } };
  const hostedPath = 'examples/hosted-bot-collaboration/package.json';
  const hostedBase = {
    name: '@byok-sdk/example-hosted-bot-collaboration', version: '0.0.1', private: true, type: 'module',
    dependencies: { '@byok-sdk/host': 'workspace:*' },
  };
  f.write(protocolPath, protocolBase);
  f.write(hostedPath, hostedBase);
  rebase(f, 'before 3166 extension public surface');

  const preview = { types: './dist/extension-preview.d.ts', import: './dist/extension-preview.js' };
  f.write(protocolPath, { ...protocolBase, exports: { ...protocolBase.exports, './extension-preview': preview } });
  assert.ok(selectImpact([protocolPath], f).dirs.includes('packages/wire'));
  f.write(protocolPath, { ...protocolBase, exports: { ...protocolBase.exports, './extension-preview': { ...preview, import: './dist/other.js' } } });
  assert.throws(() => selectImpact([protocolPath], f), /changes more than the reviewed fields/);

  const clientPath = 'packages/device/package.json';
  f.write(clientPath, { ...f.manifest, dependencies: { ...f.manifest.dependencies, '@types/node': '^24' } });
  assert.ok(selectImpact([clientPath], f).dirs.includes('packages/device'));
  f.write(clientPath, { ...f.manifest, dependencies: { ...f.manifest.dependencies, '@types/node': '^22' } });
  assert.throws(() => selectImpact([clientPath], f), /changes more than the reviewed fields/);

  f.write(hostedPath, { ...hostedBase, dependencies: { ...hostedBase.dependencies, '@byok-sdk/wire': 'workspace:*' } });
  assert.ok(selectImpact([hostedPath], f).dirs.includes('examples/hosted-bot-collaboration'));
  f.write(hostedPath, { ...hostedBase, dependencies: { ...hostedBase.dependencies, '@byok-sdk/wire': '0.53.0' } });
  assert.throws(() => selectImpact([hostedPath], f), /changes more than the reviewed fields/);
});

test('the Host may add exactly the ./extensions entry, and an entry that exists cannot change', t => {
  const f = fixture(t);
  const path = 'packages/host/package.json';
  const base = {
    name: '@byok-sdk/host',
    version: '0.57.1',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './package.json': './package.json' },
  };
  const withEntry = value => ({ ...base, exports: { ...base.exports, './extensions': value } });
  f.write(path, base);
  rebase(f, 'before the extensions entry');

  const entry = { types: './dist/extensions/index.d.ts', import: './dist/extensions/index.js' };
  f.write(path, withEntry(entry));
  assert.ok(selectImpact([path], f).dirs.includes('packages/host'));
  const refused = [{ ...entry, import: './dist/extensions/other.js' }, { ...entry, types: './dist/other.d.ts' }, './dist/extensions/index.js'];
  for (const bad of refused) {
    f.write(path, withEntry(bad));
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }

  f.write(path, withEntry(entry));
  rebase(f, 'with the extensions entry');
  f.write(path, withEntry(refused[0]));
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('the Bot package may add exactly the ./next and ./next/rules entries, and an entry that exists cannot change', t => {
  const { f, dir, path, manifest: base } = k8Fixture(t);
  const withEntries = entries => ({ ...base, exports: { ...base.exports, ...entries } });
  f.write(path, base);
  rebase(f, 'before the next entries');

  const next = { types: './dist/next/index.d.ts', import: './dist/next/index.js' };
  const rules = { types: './dist/next/rules/index.d.ts', import: './dist/next/rules/index.js' };
  const entries = { './next': next, './next/rules': rules };
  f.write(path, withEntries(entries));
  assert.ok(selectImpact([path], f).dirs.includes(dir));
  const refused = [
    { ...entries, './next': { ...next, import: './dist/next/other.js' } }, { ...entries, './next/rules': { ...rules, types: './dist/other.d.ts' } },
    { ...entries, './next': './dist/next/index.js' }, { ...entries, './next/turns': next },
  ];
  for (const bad of refused) {
    f.write(path, withEntries(bad));
    assert.throws(() => selectImpact([path], f), /unreviewed shape/);
  }
  // No other change comes with them.
  f.write(path, { ...withEntries(entries), files: [...base.files, 'src'] });
  assert.throws(() => selectImpact([path], f), /unreviewed shape/);

  f.write(path, withEntries(entries));
  rebase(f, 'with the next entries');
  f.write(path, withEntries(refused[0]));
  assert.throws(() => selectImpact([path], f), /unreviewed shape/);
});

test('an SDK package may add exactly one ./internal entry, and no other manifest change comes with it', t => {
  const f = fixture(t);
  const path = 'packages/store/package.json';
  const root = { types: './dist/index.d.ts', import: './dist/index.js' };
  const base = { name: '@byok-sdk/store', version: '0.57.1', exports: { '.': root, './package.json': './package.json' } };
  f.write(path, base);
  rebase(f, 'before the internal entry');

  const internal = { types: './dist/internal.d.ts', import: './dist/internal.js' };
  const withExports = (exports, rest = {}) => ({ ...base, ...rest, exports: { ...base.exports, ...exports } });
  f.write(path, withExports({ './internal': internal }));
  assert.ok(selectImpact([path], f).dirs.includes('packages/store'));

  for (const refused of [
    withExports({ './internal': { ...internal, import: './dist/index.js' } }),
    withExports({ './internal': { ...internal, node: './dist/internal.js' } }),
    withExports({ './internal': './dist/internal.js' }),
    withExports({ './internal/rows': internal }),
    withExports({ './internal': internal, './other': internal }),
    withExports({ './internal': internal, '.': { ...root, import: './dist/internal.js' } }),
    withExports({ './internal': internal }, { dependencies: { leftpad: '1.0.0' } }),
    withExports({ './internal': internal }, { scripts: { postinstall: 'node x.js' } }),
  ]) {
    f.write(path, refused);
    assert.throws(() => selectImpact([path], f), /Reviewed CI mapping required/);
  }

  f.write(path, withExports({ './internal': internal }));
  rebase(f, 'with the internal entry');
  f.write(path, withExports({ './internal': { ...internal, import: './dist/other.js' } }));
  assert.throws(() => selectImpact([path], f), /Reviewed CI mapping required/);
});

test('client admits only the exact per-runtime adapter subpath export shapes', t => {
  const f = fixture(t);
  const clientPath = 'packages/device/package.json';
  const clientBase = {
    ...f.manifest,
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './adapters': { types: './dist/adapters/index.d.ts', import: './dist/adapters/index.js' }, './package.json': './package.json' },
  };
  f.write(clientPath, clientBase);
  rebase(f, 'before client per-runtime adapter subpaths');

  const adapterExports = {
    './adapters/claude': { types: './dist/adapters/claude/claude-adapter.d.ts', import: './dist/adapters/claude/claude-adapter.js' },
    './adapters/codex': { types: './dist/adapters/codex/codex-adapter.d.ts', import: './dist/adapters/codex/codex-adapter.js' },
    './adapters/pi': { types: './dist/adapters/pi/pi-adapter.d.ts', import: './dist/adapters/pi/pi-adapter.js' },
    './adapters/agy': { types: './dist/adapters/antigravity/agy-adapter.d.ts', import: './dist/adapters/antigravity/agy-adapter.js' },
    './adapters/opencode': { types: './dist/adapters/opencode/opencode-adapter.d.ts', import: './dist/adapters/opencode/opencode-adapter.js' },
    './adapters/dsh': { types: './dist/adapters/dsh/dsh-adapter.d.ts', import: './dist/adapters/dsh/dsh-adapter.js' },
    './adapters/grok': { types: './dist/adapters/grok/grok-adapter.d.ts', import: './dist/adapters/grok/grok-adapter.js' },
  };
  f.write(clientPath, { ...clientBase, exports: { ...clientBase.exports, ...adapterExports } });
  assert.ok(selectImpact([clientPath], f).dirs.includes('packages/device'));

  for (const badExports of [
    { ...clientBase.exports, './adapters/claude': { ...adapterExports['./adapters/claude'], import: './dist/adapters/claude/other.js' } },
    { ...clientBase.exports, './adapters/unknown': { types: './dist/adapters/unknown.d.ts', import: './dist/adapters/unknown.js' } },
  ]) {
    f.write(clientPath, { ...clientBase, exports: badExports });
    assert.throws(() => selectImpact([clientPath], f), /changes more than the reviewed fields/);
  }
});

test('#3438: only removing the published Cursor entry qualifies the client', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const kept = { '.': './dist/index.js', './adapters/grok': './dist/adapters/grok/grok-adapter.js' };
  const cursor = { types: './dist/adapters/cursor/cursor-adapter.d.ts', import: './dist/adapters/cursor/cursor-adapter.js' };
  const write = entries => f.write(path, { ...f.manifest, exports: entries });
  write({ ...kept, './adapters/cursor': cursor });
  rebase(f, 'published Cursor entry');
  write(kept);
  const plan = selectImpact([path], f);
  assert.ok(plan.dirs.includes('packages/device'));
  assert.ok(plan.families.includes('npm-release-pack'));
  write({ '.': kept['.'] });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  write({ ...kept, './adapters/cursor': { ...cursor, import: kept['./adapters/grok'] } });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  rebase(f, 'a different Cursor entry');
  write(kept);
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('#3081: watch-worker admits only adding the workspace core dependency', t => {
  const f = fixture(t), path = 'packages/watch-worker/package.json';
  const manifest = { name: '@byok-sdk/watch-worker', version: '0.52.0', dependencies: { '@byok-sdk/wire': 'workspace:*' } };
  f.write(path, manifest); rebase(f, 'watch-worker before core');
  f.write(path, { ...manifest, dependencies: { '@byok-sdk/store': 'workspace:*', '@byok-sdk/wire': 'workspace:*' } });
  assert.ok(selectImpact([path], f).dirs.includes('packages/watch-worker'));
  for (const deps of [
    { '@byok-sdk/store': '0.52.0', '@byok-sdk/wire': 'workspace:*' },
    { '@byok-sdk/store': 'workspace:*', '@byok-sdk/wire': 'workspace:*', zod: '^4.6.6' },
  ]) {
    f.write(path, { ...manifest, dependencies: deps });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
});

function watchWorkerManifest() {
  const dir = 'packages/watch-worker';
  return { name: '@byok-sdk/watch-worker', version: '0.48.0', description: 'watch Worker template', type: 'module', license: 'Apache-2.0',
    repository: { type: 'git', url: 'git+https://github.com/aimpact-inc/byok-sdk.git', directory: dir },
    bugs: { url: 'https://github.com/aimpact-inc/byok-sdk/issues' }, homepage: 'https://github.com/aimpact-inc/byok-sdk#readme',
    engines: { node: '>=24.22.3' }, sideEffects: false, main: './dist/index.js', module: './dist/index.js', types: './dist/index.d.ts',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './inbox': { types: './dist/inbox.d.ts', import: './dist/inbox.js' },
      './custody': { types: './dist/custody.d.ts', import: './dist/custody.js' }, './package.json': './package.json' },
    files: ['dist', 'README.md', 'LICENSE'], publishConfig: { access: 'public' },
    scripts: { build: 'rm -rf dist && tsup && tsc -p tsconfig.build.json', dev: 'rm -rf dist && tsup --watch',
      test: 'vitest run', 'test:watch': 'vitest', typecheck: 'tsc --noEmit', clean: 'rm -rf dist' },
    dependencies: { '@byok-sdk/store': 'workspace:*', '@byok-sdk/wire': 'workspace:*' }, devDependencies: { miniflare: '5.20261104.0-beta', wrangler: '4.158.0' } };
}

test('ADR-059 D12: the new public watch-worker manifest and lock rows are admitted only with the reviewed shape', t => {
  const f = fixture(t);
  const core = { name: '@byok-sdk/wire', version: '0.48.0' };
  const protocol = { name: '@byok-sdk/wire', version: '0.48.0' };
  f.write('packages/wire/package.json', core); f.lock.workspaces['packages/wire'] = core;
  f.write('packages/wire/package.json', protocol); f.lock.workspaces['packages/wire'] = protocol;
  f.write('bun.lock', f.lock); rebase(f, 'base before watch-worker');
  const dir = 'packages/watch-worker', path = `${dir}/package.json`, manifest = watchWorkerManifest();
  f.write(path, manifest);
  f.lock.workspaces[dir] = { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies, devDependencies: manifest.devDependencies };
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:${dir}`];
  f.write('bun.lock', f.lock);
  assert.ok(selectImpact([path], f).dirs.includes(dir));
  assert.ok(selectImpact(['bun.lock'], f).dirs.includes(dir));
  for (const [candidate, reason] of [
    [{ ...manifest, private: true }, 'a private manifest'],
    [{ ...manifest, dependencies: { ...manifest.dependencies, zod: '^4.6.6' } }, 'an unreviewed runtime dependency'],
    [{ ...manifest, dependencies: { '@byok-sdk/wire': 'workspace:*', '@byok-sdk/wire': '0.48.0' } }, 'a registry spec for the workspace edge'],
    [{ ...manifest, devDependencies: { ...manifest.devDependencies, wrangler: '4.159.0' } }, 'a different wrangler'],
    [{ ...manifest, exports: { ...manifest.exports, './testing': './dist/testing.js' } }, 'an unreviewed entry'],
    [{ ...manifest, scripts: { ...manifest.scripts, postinstall: 'x' } }, 'an install script'],
    [{ ...manifest, files: [...manifest.files, 'src'] }, 'unreviewed published files'],
    [{ ...manifest, bin: { x: 'x.js' } }, 'an unreviewed field'],
    [{ ...manifest, version: 'next' }, 'an invalid version'],
  ]) {
    f.write(path, candidate);
    assert.throws(() => selectImpact([path], f), /Reviewed CI mapping required: the new watch-worker manifest/, reason);
  }
  f.write(path, manifest);
  f.lock.workspaces[dir].devDependencies = { wrangler: '4.158.0' }; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /watch-worker lock rows differ/, 'a lock record that differs from the manifest');
  f.lock.workspaces[dir].devDependencies = manifest.devDependencies;
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:packages/other`]; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /watch-worker lock rows differ/, 'a package row for another path');
  // Once the manifest is in the base, the generic comparison owns every later change.
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:${dir}`]; f.write('bun.lock', f.lock); rebase(f, 'watch-worker in the base');
  f.write(path, { ...manifest, exports: { ...manifest.exports, './testing': './dist/testing.js' } });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('the K4 example stays private', t => {
  const f = fixture(t), path = 'examples/host-execution-core/package.json';
  const manifest = { name: '@byok-sdk/example-host-execution-core', private: true, version: '0.0.1',
    exports: { './test-support': './src/test-support.ts' } };
  f.write(path, manifest); rebase(f, 'K4 demo');
  f.write(path, { ...manifest, private: false });
  assert.throws(() => selectImpact([path], f), /must stay private/);
});

test('the server lock ranges must match its manifest', t => {
  const f = fixture(t), path = 'packages/host/package.json';
  const manifest = { name: '@byok-sdk/host', version: '0.31.0', devDependencies: { tsx: '^4.19.2' } };
  f.write(path, manifest);
  f.lock.workspaces['packages/host'] = { ...manifest };
  f.write('bun.lock', f.lock); rebase(f, 'server manifest and lock');
  f.lock.workspaces['packages/host'].devDependencies = { tsx: '^4.20.0' }; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /differs from manifest/, 'a lock range the manifest does not declare');
});

test('keys generated defaults and split modules retain their consumers and Windows custody checks', () => {
  const defaults = selectImpact(['examples/desktop-bot-app/src/keys/pi-runtime-defaults.generated.ts']);
  assert.ok(defaults.dirs.includes('packages/device') && defaults.dirs.includes('packages/device'));
  // The modules split from provider-profile.ts and secret-store.ts keep their Windows custody family.
  for (const path of ['packages/runtime/src/provider-profile-binding.ts', 'packages/platform/src/secret-value.ts']) {
    assert.ok(selectImpact([path]).families.includes('adapter-lifecycle-smoke'), path);
  }
});

test('setup documentation admits only exact additive generator commands and its test', t => {
  const f = fixture(t);
  f.write('scripts/docs/device-setup.test.mjs', '');
  f.write('scripts/docs/device-setup.mjs', '');
  const scripts = {
    ...f.rootManifest.scripts,
    'docs:device-setup': 'node scripts/docs/device-setup.mjs --write',
    'check:device-setup': 'node scripts/docs/device-setup.mjs',
    'test:scripts': f.rootManifest.scripts['test:scripts'] + ' scripts/docs/device-setup.test.mjs',
  };
  f.write('package.json', { ...f.rootManifest, scripts });
  assert.equal(selectImpact(['package.json'], f).reason, 'root-ci-scripts');
  for (const name of ['docs:device-setup', 'check:device-setup']) {
    f.write('package.json', { ...f.rootManifest, scripts: { ...scripts, [name]: scripts[name] + ' ; echo bypass' } });
    assert.throws(() => selectImpact(['package.json'], f));
  }
});

test('the client host-layout retains consumer and packed checks', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const entry = { types: './dist/host-layout.d.ts', import: './dist/host-layout.js' };
  f.write(path, { ...f.manifest, exports: { './host-layout': entry } }); rebase(f, 'client with host-layout');
  const source = 'packages/device/src/host-layout.ts';
  const plan = selectImpact([path, source], f);
  assert.deepEqual(plan.dirs, selectImpact([source], f).dirs);
  assert.deepEqual(plan.families, ['dataplane', 'npm-release-pack', 'packed-examples']);
  for (const invalid of [{ ...entry, types: './dist/other.d.ts' }, { ...entry, import: './dist/other.js' },
    { ...entry, require: './dist/host-layout.cjs' }]) {
    f.write(path, { ...f.manifest, exports: { './host-layout': invalid } });
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
});

test('the packaging example stays private and its lock ranges match its manifest', t => {
  const f = fixture(t), dir = 'examples/packaging';
  const manifest = { name: '@byok-sdk/example-packaging', private: true, version: '0.0.1',
    scripts: { typecheck: 'tsc --noEmit', test: 'vitest run' }, devDependencies: { esbuild: '^0.27.7', vitest: '^4.1.10' } };
  f.write(`${dir}/package.json`, manifest);
  f.lock.workspaces[dir] = { name: manifest.name, version: manifest.version, devDependencies: manifest.devDependencies };
  f.write('bun.lock', f.lock); rebase(f, 'packaging example with its bundle test');
  for (const [candidate, reason] of [
    [{ ...manifest, scripts: { ...manifest.scripts, test: 'vitest run --passWithNoTests' } }, 'another test command'],
    [{ ...manifest, dependencies: { x: '1.0.0' } }, 'a dependency change'],
  ]) {
    f.write(`${dir}/package.json`, candidate);
    assert.throws(() => selectImpact([`${dir}/package.json`], f), /more than/, reason);
  }
  f.write(`${dir}/package.json`, { ...manifest, private: false });
  assert.throws(() => selectImpact([`${dir}/package.json`], f), /must stay private/);
  f.write(`${dir}/package.json`, manifest);
  f.lock.workspaces[dir].devDependencies = { ...manifest.devDependencies, vitest: '^5.0.0' }; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f));
});

for (const name of ['capability-matrix', 'another-projection']) test(`manifest-owned documentation check: ${name}`, t => {
  const f = fixture(t);
  const source = `scripts/docs/${name}.mjs`, drift = `scripts/docs/${name}.test.mjs`;
  f.write(source, ''); f.write(drift, '');
  const scripts = { ...f.rootManifest.scripts,
    [`docs:${name}`]: `node ${source} --write`, [`check:${name}`]: `node ${source}`,
    'test:scripts': `${f.rootManifest.scripts['test:scripts']} ${drift}` };
  f.write('package.json', { ...f.rootManifest, scripts });
  assert.equal(selectImpact(['package.json', source, drift], f).reason, 'root-ci-scripts');
  for (const input of ['packages/device/package.json', 'packages/worker/src/adapters/pi/pi-capabilities.ts',
    'packages/worker/src/adapters/claude/claude-version.ts', 'docs/adapter-capabilities.md', source, drift]) {
    assert.deepEqual(documentationTestsForPaths([input], f.cwd), [drift]);
  }
  for (const bad of [
    { ...scripts, [`docs:${name}`]: `node ${source} --write ; echo bypass` },
    { ...scripts, [`check:${name}`]: undefined },
    { ...scripts, 'test:scripts': f.rootManifest.scripts['test:scripts'] },
  ]) {
    f.write('package.json', { scripts: bad });
    assert.throws(() => selectImpact(['package.json', source], f), /Documentation check/);
  }
  f.write('package.json', { scripts });
  assert.throws(() => selectImpact(['scripts/docs/unregistered.mjs'], f), /unmapped/);
});

test('generic example manifest upgrades include the basic workspace', t => {
  const f = fixture(t), path = 'examples/basic/package.json';
  const manifest = { name: '@byok-sdk/example-basic', private: true, version: '0.0.1', devDependencies: { tooling: '1.0.0' } };
  f.write(path, manifest); rebase(f, 'existing basic dependency');
  f.write(path, { ...manifest, devDependencies: { tooling: '2.0.0' } });
  const plan = selectImpact([path], f);
  assert.ok(plan.dirs.includes('examples/basic'));
  assert.ok(plan.families.includes('npm-release-pack'));
  for (const bad of [{ ...manifest, private: false }, { ...manifest, scripts: { test: 'echo bypass' } }, { ...manifest, dependencies: { newEdge: '1.0.0' } }]) {
    f.write(path, bad); assert.throws(() => selectImpact([path], f));
  }
});


test('CI helper precedes rh normalization', t => {
  const f = fixture(t);
  const previous = f.rootManifest.scripts['test:scripts'];
  for (const helper of ['rh --help', 'rh run no-such-check || true']) {
    for (const command of [previous, 'bun run test:scripts:ci && ' + previous]) {
      f.write('package.json', { scripts: { 'test:scripts:ci': helper, 'test:scripts': command } });
      assert.throws(() => selectImpact(['package.json'], f), /Unreviewed CI test composition/);
    }
  }
  f.write('package.json', { scripts: {
    'test:scripts:ci': 'node --test scripts/ci/*.test.mjs', 'test:scripts': previous,
  } });
  assert.throws(() => selectImpact(['package.json'], f), /Unreviewed CI test composition/);
});

test('root CI composition admits only the exact helper and prefix, retaining the ordered list guard', t => {
  const f = fixture(t);
  const previous = f.rootManifest.scripts['test:scripts'];
  const helper = 'node --test scripts/ci/*.test.mjs';
  const prefix = 'bun run test:scripts:ci && ';
  const valid = { 'test:scripts:ci': helper, 'test:scripts': prefix + previous };
  f.write('package.json', { scripts: valid });
  assert.equal(selectImpact(['package.json'], f).reason, 'root-ci-scripts');
  for (const scripts of [
    { 'test:scripts': prefix + previous },
    ...['node --test scripts/**/*.test.mjs', helper + ' --test-only', helper + ' scripts/extra.test.mjs'].map(command => ({ ...valid, 'test:scripts:ci': command })),
    { ...valid, 'test:scripts': prefix + previous + ' && true' },
    { ...valid, 'test:scripts': prefix + 'echo bypass && ' + previous },
    { ...valid, 'test:scripts': previous + ' && bun run test:scripts:ci' },
    { ...valid, 'test:scripts': previous },
    { ...valid, 'test:scripts': prefix + previous.replace('scripts/old.test.mjs', 'scripts/ci/new.test.mjs') },
  ]) {
    f.write('package.json', { scripts });
    assert.throws(() => selectImpact(['package.json'], f), undefined, JSON.stringify(scripts));
  }
  f.write('package.json', { scripts: valid }); rebase(f, 'shared CI helper is required');
  f.write('package.json', { scripts: { ...valid, 'test:scripts': prefix + previous + ' scripts/ci/new.test.mjs' } });
  assert.equal(selectImpact(['package.json'], f).reason, 'root-ci-scripts');
  for (const scripts of [{ 'test:scripts': previous }, { ...valid, 'test:scripts': previous }, { 'test:scripts': prefix + previous }]) {
    f.write('package.json', { scripts });
    assert.throws(() => selectImpact(['package.json'], f), /Unreviewed CI test composition/);
  }
});

test('only the exact private desktop phone contract can be added', t => {
  const f = fixture(t), dir = 'examples/desktop-bot-app', path = dir + '/package.json';
  const { exports: entry, ...before } = JSON.parse(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'));
  f.write(path, before);
  rebase(f, 'desktop without phone entry');
  const write = value => f.write(path, { ...before, exports: value });
  write(entry);
  assert.ok(selectImpact([path], f).families.includes('desktop'));
  for (const value of [{ './phone-contract': './src/host/launch.ts' }, { ...entry, '.': './src/host/launch.ts' }]) {
    write(value);
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
  write(entry);
  rebase(f, 'desktop with phone entry');
  f.write(path, before);
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('the desktop package command is admitted exactly and an altered command is refused', t => {
  const f = fixture(t), dir = 'examples/desktop-bot-app', path = `${dir}/package.json`;
  const app = JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8'));
  const { package: command, ...scripts } = app.scripts;
  assert.equal(command, 'node scripts/nsh.mjs package');
  for (const name of Object.keys(app.dependencies).filter(name => name.startsWith('@byok-sdk/'))) {
    f.write(`packages/${name.slice('@byok-sdk/'.length)}/package.json`, { name, version: '0.41.0' });
  }
  f.write(path, { ...app, scripts }); rebase(f, 'desktop before package command');
  f.write(path, app);
  const plan = selectImpact([path], f);
  assert.ok(plan.dirs.includes(dir));
  assert.ok(plan.families.includes('desktop'));
  f.write(path, { ...app, description: `${app.description}, reworded` });
  assert.ok(selectImpact([path], f).dirs.includes(dir));
  f.write(path, { ...app, scripts: { ...app.scripts, package: 'node scripts/nsh.mjs package --sign' } });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  f.write(path, { ...app, homepage: 'https://example.com' });
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('new graph-registered private workspaces and matching lock rows are admitted; unregistered additions fail', t => {
  const f = fixture(t);
  // #2554: the desktop example's zod spec needs the one that core declares in the base.
  const { zod } = JSON.parse(readFileSync(new URL('../../packages/wire/package.json', import.meta.url), 'utf8')).dependencies;
  // #2715: the desktop example's watch-worker edge needs watch-worker declared in the base.
  for (const id of ['wire', 'kernel', 'cli', 'runtime', 'platform', 'store', 'worker', 'market-data', 'host', 'watch-worker']) {
    const manifest = { name: `@byok-sdk/${id}`, version: '0.28.0', ...(id === 'wire' ? { dependencies: { zod } } : {}) };
    f.write(`packages/${id}/package.json`, manifest); f.lock.workspaces[`packages/${id}`] = manifest;
  }
  // #1806: the desktop example's K8 edge needs K8 declared in the base.
  const k8 = { name: '@byok-sdk/bot-collaboration', version: '0.0.1', private: true };
  f.write('packages/bot-collaboration/package.json', k8); f.lock.workspaces['packages/bot-collaboration'] = k8;
  f.write('bun.lock', f.lock); rebase(f, 'base dependency declarations');
  const dir = 'examples/basic';
  const manifest = { name: '@byok-sdk/example-basic', version: '0.0.1', private: true, type: 'module',
    scripts: { dev: 'tsx server.ts', typecheck: 'tsc --noEmit', test: 'vitest run' },
    dependencies: { '@byok-sdk/cli': 'workspace:*', '@byok-sdk/store': 'workspace:*', '@byok-sdk/device': 'workspace:*', '@byok-sdk/wire': 'workspace:*', '@byok-sdk/host': 'workspace:*', '@byok-sdk/kernel': 'workspace:*',
      '@byok-sdk/platform': 'workspace:*', '@byok-sdk/runtime': 'workspace:*', '@byok-sdk/worker': 'workspace:*' } };
  f.write(`${dir}/package.json`, manifest);
  f.lock.workspaces[dir] = { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies };
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:${dir}`];
  f.write('bun.lock', f.lock);
  assert.ok(selectImpact([`${dir}/package.json`, 'bun.lock'], f).dirs.includes(dir));
  for (const change of [{ private: false }, { name: 'unregistered-name' }, { scripts: { typecheck: 'tsc --noEmit' } }, { dependencies: { '@byok-sdk/device': 'workspace:*' } }, { devDependencies: { unapproved: '1.0.0' } }]) {
    f.write(`${dir}/package.json`, { ...manifest, ...change });
    assert.throws(() => selectImpact([`${dir}/package.json`], f));
  }
  f.write(`${dir}/package.json`, manifest);
  f.lock.workspaces[dir].version = '0.0.2'; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /lock rows differ/);
  const unknown = 'examples/unregistered';
  f.write(`${unknown}/package.json`, manifest);
  assert.throws(() => selectImpact([`${unknown}/package.json`], f), /graph-registered/);
  delete f.lock.workspaces[dir]; delete f.lock.packages[manifest.name];
  f.lock.workspaces[unknown] = { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies };
  f.lock.packages[manifest.name] = [`${manifest.name}@workspace:${unknown}`]; f.write('bun.lock', f.lock);
  assert.throws(() => selectImpact(['bun.lock'], f), /graph-registered/);
  // #1804: the desktop example's exact additions, and the new lock rows they declare.
  delete f.lock.workspaces[unknown]; delete f.lock.packages[manifest.name];
  const desktop = 'examples/desktop-bot-app';
  // The fixture base declares none of the shared tool specs, so only the registered dependency addition stays.
  const { devDependencies: _tools, ...shape } = JSON.parse(readFileSync(new URL(`../../${desktop}/package.json`, import.meta.url), 'utf8'));
  const app = shape;
  f.write(`${desktop}/package.json`, app);
  f.lock.workspaces[desktop] = { name: app.name, version: app.version, dependencies: app.dependencies };
  f.lock.packages[app.name] = [`${app.name}@workspace:${desktop}`];
  f.lock.packages['jpeg-js'] = ['jpeg-js@0.4.4', '', {}, 'sha512-x'];
  f.write('bun.lock', f.lock);
  assert.ok(selectImpact([`${desktop}/package.json`, 'bun.lock'], f).dirs.includes(desktop));
  const { 'jpeg-js': _jpeg, ...edges } = app.dependencies;
  f.write(`${desktop}/package.json`, { ...app, dependencies: { ...edges, 'jpeg-js': '0.4.5' } });
  assert.throws(() => selectImpact([`${desktop}/package.json`], f), /reuse a base dependency spec \(jpeg-js\)/);
  // #1805: the existing desktop example gains its reviewed edges and an exact registered addition, and nothing else.
  const { dependencies: _dependencies, ...bare } = app;
  f.write(`${desktop}/package.json`, bare); rebase(f, 'desktop example without edges and its addition');
  f.write(`${desktop}/package.json`, app);
  assert.ok(selectImpact([`${desktop}/package.json`], f).dirs.includes(desktop));
  f.write(`${desktop}/package.json`, { ...app, dependencies: { ...edges, 'jpeg-js': '0.4.5' } });
  assert.throws(() => selectImpact([`${desktop}/package.json`], f), /reuse a base dependency spec \(jpeg-js\)/);
  f.write(`${desktop}/package.json`, { ...app, dependencies: { ...edges, '@byok-sdk/conformance': 'workspace:*' } });
  assert.throws(() => selectImpact([`${desktop}/package.json`], f), /edges differ from reviewed graph/);
});

test('client admits moving bundled rpiv-i18n and rpiv-config together to devDependencies and qualifies client', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const manifest = {
    name: '@byok-sdk/device', version: '0.52.0',
    dependencies: { '@juicesharp/rpiv-i18n': '2.15.0', '@juicesharp/rpiv-config': '2.15.0', typebox: '1.3.27' },
    devDependencies: { esbuild: '0.28.1' },
  };
  f.write(path, manifest);
  f.lock.workspaces['packages/device'] = structuredClone(manifest);
  f.write('bun.lock', f.lock);
  rebase(f, 'client before moving bundled todo inputs');
  const moved = {
    ...manifest,
    dependencies: { typebox: '1.3.27' },
    devDependencies: { '@juicesharp/rpiv-config': '2.15.0', '@juicesharp/rpiv-i18n': '2.15.0', esbuild: '0.28.1' },
  };
  f.write(path, moved);
  f.lock.workspaces['packages/device'] = structuredClone(moved);
  f.write('bun.lock', f.lock);
  const manifestImpact = selectImpact([path], f);
  assert.ok(manifestImpact.dirs.includes('packages/device'));
  assert.ok(manifestImpact.families.includes('npm-release-pack'));
  assert.ok(selectImpact(['bun.lock'], f).dirs.includes('packages/device'));
  for (const invalid of [
    { ...manifest, dependencies: { '@juicesharp/rpiv-config': '2.15.0', typebox: '1.3.27' }, devDependencies: { '@juicesharp/rpiv-i18n': '2.15.0', esbuild: '0.28.1' } },
    { ...moved, devDependencies: { '@juicesharp/rpiv-config': '2.15.0', '@juicesharp/rpiv-i18n': '2.16.0', esbuild: '0.28.1' } },
    { ...moved, dependencies: {}, devDependencies: { ...moved.devDependencies, typebox: '1.3.27' } },
  ]) {
    f.write(path, invalid);
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }
});

test('.gitattributes admits pinning /docs/api-surface.md to LF and rejects other edits', t => {
  const f = fixture(t);
  const baseAttrs = '# Entry contracts\napi-surface/*.d.ts text eol=lf\n/README.md text eol=lf\npackages/*/package.json text eol=lf\n';
  writeFileSync(join(f.cwd, '.gitattributes'), baseAttrs);
  rebase(f, 'base gitattributes');
  writeFileSync(join(f.cwd, '.gitattributes'), baseAttrs.replace('/README.md text eol=lf\n', '/README.md text eol=lf\n/docs/api-surface.md text eol=lf\n'));
  assert.deepEqual(selectImpact(['.gitattributes'], f).dirs, []);
  writeFileSync(join(f.cwd, '.gitattributes'), `${baseAttrs}*.md text eol=lf\n`);
  assert.throws(() => selectImpact(['.gitattributes'], f), /\.gitattributes changes need a new reviewed mapping/);
});

test('#3524: client admits adding @byok-sdk/conformance as a workspace devDependency and rejects other edges', t => {
  const f = fixture(t), path = 'packages/device/package.json';
  const conformance = { name: '@byok-sdk/conformance', version: '0.0.1', private: true };
  f.write('packages/conformance/package.json', conformance);
  f.lock.workspaces['packages/conformance'] = { name: conformance.name, version: conformance.version };
  f.lock.packages[conformance.name] = [`${conformance.name}@workspace:packages/conformance`];
  f.write('bun.lock', f.lock);
  rebase(f, 'base before client conformance devDependency');

  const withConformance = { ...f.manifest, devDependencies: { '@byok-sdk/conformance': 'workspace:*' } };
  f.write(path, withConformance);
  f.lock.workspaces['packages/device'] = { ...f.lock.workspaces['packages/device'], devDependencies: withConformance.devDependencies };
  f.write('bun.lock', f.lock);
  const impact = selectImpact([path, 'bun.lock'], f);
  assert.ok(impact.dirs.includes('packages/device'));
  assert.ok(impact.families.includes('npm-release-pack'));
  assert.ok(impact.families.includes('packed-examples'));

  for (const invalid of [
    { ...f.manifest, dependencies: { ...f.manifest.dependencies, '@byok-sdk/conformance': 'workspace:*' } },
    { ...f.manifest, devDependencies: { '@byok-sdk/conformance': '^0.0.1' } },
    { ...f.manifest, devDependencies: { '@byok-sdk/conformance': 'workspace:*', extra: '1.0.0' } },
  ]) {
    f.write(path, invalid);
    assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
  }

  f.write(path, withConformance);
  rebase(f, 'client already declares conformance devDependency');
  f.write(path, f.manifest);
  assert.throws(() => selectImpact([path], f), /changes more than the reviewed fields/);
});

test('#3525: admits moving ./watch out of protocol and adding ./contract + ./host to watch-worker', t => {
  const f = fixture(t);
  const protocolPath = 'packages/wire/package.json';
  const watchWorkerPath = 'packages/watch-worker/package.json';
  const protocolBase = {
    name: '@byok-sdk/wire',
    version: '0.57.0',
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './watch': { types: './dist/watch.d.ts', import: './dist/watch.js' },
    },
  };
  const watchWorkerBase = {
    name: '@byok-sdk/watch-worker',
    version: '0.57.0',
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './inbox': { types: './dist/inbox.d.ts', import: './dist/inbox.js' },
      './custody': { types: './dist/custody.d.ts', import: './dist/custody.js' },
    },
  };
  f.write(protocolPath, protocolBase);
  f.write(watchWorkerPath, watchWorkerBase);
  rebase(f, 'before watch plugin split');

  f.write(protocolPath, { ...protocolBase, exports: { '.': protocolBase.exports['.'] } });
  assert.ok(selectImpact([protocolPath], f).dirs.includes('packages/wire'));

  f.write(watchWorkerPath, {
    ...watchWorkerBase,
    exports: {
      ...watchWorkerBase.exports,
      './contract': { types: './dist/contract.d.ts', import: './dist/contract.js' },
      './host': { types: './dist/host.d.ts', import: './dist/host.js' },
    },
  });
  assert.ok(selectImpact([watchWorkerPath], f).dirs.includes('packages/watch-worker'));

  f.write(watchWorkerPath, {
    ...watchWorkerBase,
    exports: {
      ...watchWorkerBase.exports,
      './extra': { types: './dist/extra.d.ts', import: './dist/extra.js' },
    },
  });
  assert.throws(() => selectImpact([watchWorkerPath], f), /changes more than the reviewed fields/);
});
