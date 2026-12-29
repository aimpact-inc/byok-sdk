import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePlan, encodePlan, planCi, changedPaths, isReleaseRef, needsBuild } from './plan-ci.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { requireCiPlan } from './require-ci-plan.mjs';
import { workspaceGraph, helperArtifactConsumers, helperArtifactJobs, knownFamilies, reviewedScripts } from './select-impact.mjs';
const sha = 'a'.repeat(40);
const ref = 'refs/heads/main';
const targetedJobs = ['release-bookkeeping', 'targeted'];
function results(plan) {
  const helperJobs = plan.families.some(id => helperArtifactConsumers.includes(id)) ? helperArtifactJobs : [];
  const required = ['select', ...(plan.mode === 'targeted' ? targetedJobs : []), ...plan.families, ...helperJobs];
  return Object.fromEntries(['select', ...targetedJobs, ...knownFamilies, ...helperArtifactJobs]
    .map(id => [id, { result: required.includes(id) ? 'success' : 'skipped' }]));
}
test('only exact approved dispatch selects the complete release matrix', () => {
  const plan = planCi({ event: 'workflow_dispatch', sha, approvedSha: sha, ref });
  assert.deepEqual(plan.families, knownFamilies);
  assert.doesNotThrow(() => requireCiPlan(results(plan), plan, 'workflow_dispatch', sha));
  assert.throws(() => planCi({ event: 'workflow_dispatch', sha, approvedSha: 'b'.repeat(40), ref }));
  assert.throws(() => planCi({ event: 'workflow_dispatch', sha, ref }));
});
test('nightly main selects every family without becoming release evidence', () => {
  const plan = planCi({ event: 'schedule', sha, ref });
  assert.equal(plan.mode, 'nightly');
  assert.deepEqual(plan.families, knownFamilies);
  assert.ok(plan.families.includes('macos-client'));
  assert.doesNotThrow(() => requireCiPlan(results(plan), plan, 'schedule', sha));
  assert.throws(() => requireCiPlan(results(plan), plan, 'workflow_dispatch', sha), /mode mismatch/);
  for (const badRef of [undefined, 'refs/heads/release/0.32', 'refs/heads/feature', 'refs/pull/1/merge']) {
    assert.throws(() => planCi({ event: 'schedule', sha, ref: badRef }), /only on main/);
  }
  assert.throws(() => requireCiPlan({ ...results(plan), 'release-bookkeeping': { result: 'success' } }, plan, 'schedule', sha), /Unselected CI job/);
  for (const id of knownFamilies) for (const result of ['skipped', 'failure', 'cancelled']) {
    assert.throws(() => requireCiPlan({ ...results(plan), [id]: { result } }, plan, 'schedule', sha));
  }
});
test('routine docs select no matrix, but mandatory scope checks must succeed', () => {
  for (const event of ['push', 'pull_request']) {
    const plan = planCi({ event, sha, paths: ['README.md'] });
    assert.deepEqual(plan.families, []);
    assert.doesNotThrow(() => requireCiPlan(results(plan), plan, event, sha));
    for (const id of ['select', ...targetedJobs]) for (const result of ['skipped', 'cancelled', 'failure']) {
      assert.throws(() => requireCiPlan({ ...results(plan), [id]: { result } }, plan, event, sha));
    }
    const missing = results(plan); delete missing['release-bookkeeping'];
    assert.throws(() => requireCiPlan(missing, plan, event, sha), /inventory mismatch/);
    assert.throws(() => requireCiPlan(results(plan), { ...plan, families: ['build-test'] }, event, sha));
    assert.throws(() => requireCiPlan({ ...results(plan), 'build-test': { result: 'success' } }, plan, event, sha));
  }
});
test('release gate rejects every incomplete family and never accepts routine evidence', () => {
  const plan = planCi({ event: 'workflow_dispatch', sha, approvedSha: sha, ref });
  for (const id of knownFamilies) for (const result of ['failure', 'skipped', 'cancelled', undefined]) {
    assert.throws(() => requireCiPlan({ ...results(plan), [id]: { result } }, plan, 'workflow_dispatch', sha));
  }
  assert.throws(() => requireCiPlan(results(plan), plan, 'push', sha));
  assert.throws(() => requireCiPlan(results(plan), plan, 'workflow_dispatch', 'b'.repeat(40)));
  const missing = results(plan); delete missing.targeted;
  assert.throws(() => requireCiPlan(missing, plan, 'workflow_dispatch', sha));
});

test('renames include both deleted source and destination workspace paths', () => {
  for (const target of ['docs/moved.md', 'packages/host/src/moved.ts']) {
    const cwd = mkdtempSync(path.join(tmpdir(), 'ci-impact-rename-'));
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      git('init');
      mkdirSync(path.join(cwd, 'packages/device/src'), { recursive: true });
      writeFileSync(path.join(cwd, 'packages/device/src/source.ts'), 'export const value = 1;\n');
      git('add', '.'); git('-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'before');
      const base = git('rev-parse', 'HEAD').trim();
      mkdirSync(path.dirname(path.join(cwd, target)), { recursive: true });
      renameSync(path.join(cwd, 'packages/device/src/source.ts'), path.join(cwd, target));
      git('add', '-A'); git('-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'rename');
      const paths = changedPaths(base, cwd);
      assert.deepEqual([...paths].sort(), ['packages/device/src/source.ts', target].sort());
      assert.ok(planCi({ event: 'pull_request', sha, paths }).dirs.includes('packages/device'));
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }
});
test('the packed examples family is required for the packages, the two examples and their driver, and in every full run', () => {
  const id = 'packed-examples';
  for (const file of ['packages/host/src/relay.ts', 'examples/basic/server.ts', 'examples/basic/packed-cases.ts',
    'examples/hosted-bot-collaboration-worker/src/worker.ts', 'examples/hosted-bot-collaboration-worker/src/packed-cases.ts',
    'scripts/release/packed-examples.mjs', 'scripts/release/pack-and-smoke.mjs', 'docker-compose.test.yml', '.github/workflows/ci.yml']) {
    const plan = planCi({ event: 'pull_request', sha, paths: [file] });
    assert.equal('packedExamples' in plan, false, file);
    assert.ok(plan.families.includes(id), file);
    assert.doesNotThrow(() => requireCiPlan(results(plan), plan, 'pull_request', sha), file);
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      assert.throws(() => requireCiPlan({ ...results(plan), [id]: { result } }, plan, 'pull_request', sha), /did not succeed/, `${file}:${String(result)}`);
    }
  }
  for (const file of ['README.md', 'examples/codex-interaction-host/fixtures/fake-codex.mjs', 'examples/desktop-bot-app/nsh-app/App.tsx']) {
    const plan = planCi({ event: 'pull_request', sha, paths: [file] });
    assert.equal('packedExamples' in plan, false, file);
    assert.ok(!plan.families.includes(id), file);
    assert.equal(results(plan)[id].result, 'skipped', file);
    assert.throws(() => requireCiPlan({ ...results(plan), [id]: { result: 'success' } }, plan, 'pull_request', sha), /Unselected CI job/, file);
  }
  assert.ok(planCi({ event: 'schedule', sha, ref }).families.includes(id));
  assert.ok(planCi({ event: 'workflow_dispatch', sha, approvedSha: sha, ref }).families.includes(id));
});
test('CI policy and runbook changes take the contract-only lane', () => {
  const plan = planCi({ event: 'pull_request', sha, paths: ['deploy/runbooks/release-responsibility.md', 'scripts/ci/plan-ci.mjs'] });
  assert.deepEqual(plan.dirs, []); assert.deepEqual(plan.families, []);
  assert.equal(plan.reason, 'root-ci-scripts');
});
test('a migration PR plans the targeted cloud-dataplane suite, the dataplane job and the packed migrate job (#654)', () => {
  const plan = planCi({ event: 'pull_request', sha, paths: ['deploy/sql/0027_e2ee_member.sql', 'tests/sql/control_plane_invariants.sql'] });
  assert.equal(plan.mode, 'targeted');
  // The hosted example (#793 D2b-1) and its Worker composition (#794 D3) depend on cloud-dataplane, so the graph also selects them.
  assert.deepEqual(plan.dirs, Object.keys(workspaceGraph).filter(dir => dir !== 'packages/market-data').sort());
  assert.deepEqual(plan.families, ['dataplane', 'packed-examples', 'release-pack-migrate']);
  assert.ok(needsBuild(plan));
  assert.ok(!plan.families.includes('build-test'));
});
test('a ci.yml change runs every routine family and the client suite, never the complete suite (W7)', () => {
  const plan = planCi({ event: 'pull_request', sha, paths: ['.github/workflows/ci.yml'] });
  assert.ok(plan.dirs.includes('packages/device'));
  assert.deepEqual(plan.families, knownFamilies.filter(id => id !== 'build-test' && id !== 'macos-client').sort());
  assert.equal(plan.reason, 'impacted');
});


test('native memory export is required for its owned paths and skipped for other routine changes', () => {
  const id = 'agent-memory-export-linux';
  for (const event of ['pull_request', 'push']) {
    for (const file of ['packages/wire/src/constants.ts', 'packages/device/src/daemon/task-runner.ts']) {
      assert.ok(!planCi({ event, sha, paths: [file] }).families.includes(id), file);
    }
    for (const file of ['packages/device/src/daemon/agent-memory-export.ts', 'packages/device/src/__tests__/agent-memory-export.test.ts']) {
      const plan = planCi({ event, sha, paths: [file] });
      assert.ok(plan.families.includes(id));
      assert.doesNotThrow(() => requireCiPlan(results(plan), plan, event, sha));
      for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
        assert.throws(() => requireCiPlan({ ...results(plan), [id]: { result } }, plan, event, sha), /did not succeed/);
      }
      const missing = results(plan); delete missing[id];
      assert.throws(() => requireCiPlan(missing, plan, event, sha), /inventory mismatch/);
    }
    const docs = planCi({ event, sha, paths: ['README.md'] });
    assert.equal(results(docs)[id].result, 'skipped');
    assert.throws(() => requireCiPlan({ ...results(docs), [id]: { result: 'success' } }, docs, event, sha), /Unselected CI job/);
  }
  assert.ok(planCi({ event: 'workflow_dispatch', sha, approvedSha: sha, ref }).families.includes(id));
});

test('PR CLI pairs the tested merge with its actual main parent and rejects inconsistent evidence', () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'ci-merge-base-'));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = message => { git('add', '.'); git('-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', 'commit', '-m', message); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-b', 'main');
    writeFileSync(path.join(cwd, 'package.json'), '{}');
    writeFileSync(path.join(cwd, 'CONTRIBUTING.md'), 'base\n');
    const eventBase = commit('event base');
    git('checkout', '-b', 'topic');
    writeFileSync(path.join(cwd, 'CONTRIBUTING.md'), 'PR documentation\n');
    mkdirSync(path.join(cwd, 'docs'), { recursive: true });
    writeFileSync(path.join(cwd, 'docs/notes.md'), 'PR notes\n');
    const prHead = commit('PR');
    git('checkout', 'main');
    mkdirSync(path.join(cwd, 'packages/device/src'), { recursive: true });
    writeFileSync(path.join(cwd, 'packages/device/src/intervening.ts'), 'export const unrelated = 1;\n');
    const actualBase = commit('intervening main production change');
    git('-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', 'merge', '--no-ff', 'topic', '-m', 'tested merge');
    const merge = git('rev-parse', 'HEAD');
    const invoke = (script, overrides = {}) => execFileSync(process.execPath, [new URL(script, import.meta.url).pathname], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI_EVENT: 'pull_request', CI_BASE: eventBase, CI_PR_HEAD: prHead, GITHUB_SHA: merge, GITHUB_OUTPUT: path.join(cwd, 'output'), ...overrides },
    });
    const plan = JSON.parse(invoke('./plan-ci.mjs'));
    assert.deepEqual(plan.files, ['CONTRIBUTING.md', 'docs/notes.md']);
    assert.equal(plan.base, actualBase);
    assert.deepEqual(plan.families, []);
    const evidence = { CI_PLAN: encodePlan(plan), CI_NEEDS: JSON.stringify(results(plan)) };
    assert.doesNotThrow(() => invoke('./run-targeted.mjs', evidence));
    assert.doesNotThrow(() => invoke('./require-ci-plan.mjs', evidence));
    for (const script of ['./plan-ci.mjs', './run-targeted.mjs', './require-ci-plan.mjs']) {
      assert.throws(() => invoke(script, { ...evidence, GITHUB_SHA: prHead }));
      assert.throws(() => invoke(script, { ...evidence, CI_PR_HEAD: eventBase }));
      assert.throws(() => invoke(script, { ...evidence, CI_BASE: prHead }));
    }
    const omitted = { ...plan, files: [] };
    for (const script of ['./run-targeted.mjs', './require-ci-plan.mjs']) assert.throws(() => invoke(script, { ...evidence, CI_PLAN: encodePlan(omitted) }));
    git('checkout', 'topic');
    assert.throws(() => invoke('./plan-ci.mjs', { GITHUB_SHA: prHead }));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('the complete matrix runs only from an exact dispatch on main or release/*', () => {
  for (const good of ['refs/heads/main', 'refs/heads/release/0.28.2', 'refs/heads/release/0.28.2-rc.1']) {
    assert.ok(isReleaseRef(good), good);
    assert.deepEqual(planCi({ event: 'workflow_dispatch', sha, approvedSha: sha, ref: good }).families, knownFamilies);
  }
  for (const bad of ['refs/heads/fix/612-unknown-wake-audit', 'refs/heads/diagnose/640-writer-handoff', 'refs/heads/codex/release-0.28.1-frozen',
    'refs/heads/integration/byok-batch-20261021', 'refs/heads/release/', 'refs/heads/release/a/b', 'refs/tags/v0.28.1', 'refs/heads/mainline', '', undefined]) {
    assert.ok(!isReleaseRef(bad), String(bad));
    assert.throws(() => planCi({ event: 'workflow_dispatch', sha, approvedSha: sha, ref: bad }), /only on main or release/, String(bad));
  }
});

test('a routine plan never contains the complete test suite', () => {
  for (const event of ['pull_request', 'push']) {
    const plan = planCi({ event, sha, paths: ['packages/wire/src/task.ts', 'packages/device/src/daemon/task-runner.ts', 'packages/worker/src/adapters/codex/codex-adapter.ts'] });
    assert.equal(plan.mode, 'targeted');
    assert.ok(!plan.families.includes('build-test'));
    assert.throws(() => requireCiPlan(results(plan), { ...plan, families: [...knownFamilies] }, event, sha));
  }
});

// #649: the targeted job installs for a reviewed script whose tests need
// installed packages; the other reviewed scripts run their tests without one.
test('reviewed release scripts install only when their tests need packages', () => {
  const install = ['scripts/build-workspaces.mjs', 'scripts/build-workspaces.test.mjs', 'scripts/public-packages.mjs', 'scripts/release/install-graph.mjs', 'scripts/api-surface/byok-rust-api.tsv', 'scripts/api-surface/check-api-surface.mjs', 'scripts/api-surface/check-api-surface.test.mjs', 'scripts/api-surface/entry-closure.mjs', 'scripts/api-surface/entry-closure.test.mjs', 'scripts/api-surface/module-scan.mjs', 'scripts/api-surface/public-name-map.mjs', 'scripts/api-surface/public-name-map.tsv', 'scripts/architecture/dependency-graph.mjs', 'scripts/architecture/dependency-graph.test.mjs', 'scripts/architecture/dependency-baseline.json', 'scripts/architecture/byok-rust-architecture.toml', 'scripts/architecture/package-directions-baseline.json', 'scripts/architecture/package-directions.mjs', 'scripts/architecture/package-homes.mjs', 'scripts/release/check-package-graph.mjs', 'scripts/release/check-retired-identities.mjs', 'scripts/release/pack-and-smoke.mjs', 'scripts/release/pack-and-smoke.test.mjs', 'scripts/release/packed-examples.mjs',
    'scripts/release/publish.mjs', 'scripts/release/publish.test.mjs', 'scripts/release/publish-recovery.test.mjs',
    'scripts/release/beta-release.test.mjs', 'scripts/release/registry-contract.mjs', 'scripts/release/registry-npm.test.mjs', 'scripts/release/registry-readback.mjs',
    'scripts/release/execution-submit-smoke.mjs', 'scripts/release/packaging-plugin-smoke.mjs', 'scripts/release/node-next-consumer-probe.mjs',
    'scripts/release/pi-launcher-smoke.mjs', 'scripts/release/pi-runtime-identity.mjs', 'scripts/release/pg-migrate-smoke.mjs', 'scripts/release/published-store-paths.mjs', 'scripts/release/check-upgrade-manifest.mjs',
    'scripts/release/check-upgrade-manifest.test.mjs', 'scripts/release/upgrade-manifest/dts-surface.mjs', 'scripts/docs/device-setup.mjs', 'scripts/docs/device-setup.test.mjs'];
  for (const path of Object.keys(reviewedScripts)) {
    assert.equal(needsBuild(planCi({ event: 'push', sha, paths: [path] })), install.includes(path), path);
  }
  assert.equal(needsBuild(planCi({ event: 'push', sha, paths: ['README.md'] })), false);
  // The documentation tests run for this path and import SDK source, which imports built packages.
  assert.equal(needsBuild(planCi({ event: 'pull_request', sha, paths: ['docs/product-direction.zh-CN.md'] })), true);
  assert.equal(needsBuild(planCi({ event: 'push', sha, paths: ['packages/wire/src/index.ts'] })), true);
});


test('M build inputs require build and packed checks without turning unknown configs into a release fallback', () => {
  const paths = [...['store', 'host', 'wire', 'kernel', 'testkit', 'watch-worker'].map(owner => `packages/${owner}/tsup.config.ts`)];
  const plan = planCi({ event: 'pull_request', sha, paths });
  assert.equal(plan.mode, 'targeted');
  assert.equal(needsBuild(plan), true);
  assert.ok(plan.families.includes('npm-release-pack'));
  assert.ok(plan.families.includes('dataplane'));
  assert.ok(!plan.families.includes('build-test'));
  for (const owner of ['store', 'host', 'wire', 'kernel', 'testkit', 'watch-worker']) assert.ok(plan.dirs.includes(`packages/${owner}`));
  assert.doesNotThrow(() => requireCiPlan(results(plan), plan, 'pull_request', sha));
  assert.throws(() => requireCiPlan({ ...results(plan), 'npm-release-pack': { result: 'skipped' } }, plan, 'pull_request', sha));
  assert.throws(() => planCi({ event: 'pull_request', sha, paths: [...paths, 'packages/device/tsup.unreviewed.config.ts'] }), /reviewed CI mapping required/i);
});

test('a large package move preserves every path through the CI environment', () => {
  const files = Array.from({ length: 5000 }, (_, i) => 'packages/device/src/__tests__/fixtures/case-' + i + '.ts');
  const plan = planCi({ event: 'push', sha, base: 'b'.repeat(40), paths: files });
  const encoded = encodePlan(plan);
  assert.ok(Buffer.byteLength(encoded) < 128 * 1024);
  assert.deepEqual(decodePlan(encoded), plan);
});
