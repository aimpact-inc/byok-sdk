import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { requireCiSuccess } from './require-ci-success.mjs';
import { helperArtifactConsumers, helperArtifactJobs } from './select-impact.mjs';

const families = ['build-test', 'macos-client', 'agent-memory-export-linux', 'agent-memory-helper-non-darwin', 'agent-memory-helper',
  'execution-recovery-native', 'adapter-lifecycle-smoke', 'dataplane',
  'windows-client', 'packageability-smoke', 'packaging-consistency', 'npm-release-pack',
  'release-pack-migrate', 'service-upgrade-smoke', 'linux-systemd-smoke', 'windows-service-smoke', 'ipc-smoke', 'credential-isolation-audit', 'agy-real-windows', 'opencode-real-windows', 'runtime-contract', 'desktop'];
const successful = () => Object.fromEntries(families.map(id => [id, { result: 'success' }]));

test('aggregate accepts exactly the complete successful matrix', () => {
  assert.doesNotThrow(() => requireCiSuccess(successful(), families));
});
for (const result of ['failure', 'cancelled', 'skipped', undefined, 'unknown']) {
  test(`aggregate rejects ${String(result)} in any job family`, () => {
    for (const id of families) {
      const needs = successful(); needs[id] = { result };
      assert.throws(() => requireCiSuccess(needs, families), /did not succeed/);
    }
  });
}
test('aggregate rejects missing, unexpected and malformed inventories', () => {
  const missing = successful(); delete missing['build-test'];
  assert.throws(() => requireCiSuccess(missing, families), /inventory mismatch/);
  assert.throws(() => requireCiSuccess({ ...successful(), surprise: { result: 'success' } }, families), /inventory mismatch/);
  for (const expected of [[], null, ['x', 'x'], [0]]) assert.throws(() => requireCiSuccess({}, expected), /inventory/);
  for (const needs of [null, [], 'success']) assert.throws(() => requireCiSuccess(needs, families), /needs/);
});
test('CLI fails closed when result JSON is absent or malformed', () => {
  const script = fileURLToPath(new URL('./require-ci-success.mjs', import.meta.url));
  for (const value of ['', '{', '{}']) {
    const run = spawnSync(process.execPath, [script], { env: { ...process.env, CI_NEEDS: value, CI_REQUIRED_JOBS: JSON.stringify(families) }, encoding: 'utf8' });
    assert.equal(run.status, 1, run.stdout);
  }
});
test('release bookkeeping runs independently of affected workspace checks', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = id => workflow.split(`\n  ${id}:\n`)[1].split(/\n  [a-z][a-z0-9-]+:/)[0];
  const bookkeeping = job('release-bookkeeping'), targeted = job('targeted');
  for (const block of [bookkeeping, targeted]) {
    assert.match(block, /^    needs: select$/m);
    assert.match(block, /^    if: needs\.select\.outputs\.mode == 'targeted'$/m);
  }
  for (const check of ['check-upgrade-manifest', 'check-version-authority', 'check-retired-identities']) {
    assert.ok(bookkeeping.includes(`/${check}.mjs`));
    assert.ok(!targeted.includes(check));
  }
  assert.doesNotMatch(bookkeeping, /continue-on-error/);
  assert.match(targeted, /run-targeted\.mjs[\s\S]*outcome == 'success'[^\n]*\n        run: bun run check:api-surface[\s\S]*outcome == 'success'[^\n]*\n        run: bun run check:release-graph/);
});

function nativeRecoveryJob() {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  execution-recovery-native:\n')[1].split(/\n  [a-z][a-z0-9-]+:/)[0];
  const [settings, ...steps] = job.split('\n      - ');
  return {
    settings,
    build: steps.find(step => step.includes('bun run build')),
    recovery: steps.find(step => step.includes('execution-recovery-kill.test.ts')),
    upload: steps.find(step => step.includes('actions/upload-artifact@')),
  };
}

test('native recovery reserves time for the kill test and evidence after the build', () => {
  const { settings, build, recovery } = nativeRecoveryJob();
  const minutes = block => Number(block?.match(/^ +timeout-minutes: (\d+)$/m)?.[1]);
  assert.ok(minutes(build) > 0, 'install and build need their own timeout');
  assert.ok(minutes(recovery) >= 15, 'the native test needs its full 15 minutes');
  assert.ok(minutes(settings) > minutes(build) + minutes(recovery), 'leave time for setup and evidence upload');
});

test('native recovery uploads source and partial logs even if install or build times out', () => {
  const { build, upload } = nativeRecoveryJob();
  assert.match(build, /set -euo pipefail[\s\S]*git rev-parse HEAD[\s\S]*recovery-source\.txt[\s\S]*install-build\.log/);
  assert.match(build, /bun ci 2>&1 \| tee -a "\$build_log"[\s\S]*bun run build 2>&1 \| tee -a "\$build_log"/);
  assert.match(upload, /if: always\(\)/);
  for (const file of ['recovery-source.txt', 'install-build.log', 'execution-recovery.log']) {
    assert.ok(upload.includes(`artifacts/execution-recovery/${file}`));
  }
});

test('main pushes cannot cancel the scheduled full matrix', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^  group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name \}\}-/m);
});
test('workflow separates targeted, nightly and approved release validation', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(workflow, /push:\n    branches: \[main\]/);
  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /schedule:\n    - cron: '[^']+'/);
  assert.ok(workflow.includes("if: needs.select.outputs.mode == 'targeted'"));
  assert.match(workflow, /workflow_dispatch:[\s\S]*release_sha:/);
  assert.doesNotMatch(workflow, /pull_request_target:/);
  const jobs = workflow.split('\njobs:\n')[1];
  const ids = [...jobs.matchAll(/^  ([a-z][a-z0-9-]+):$/gm)].map(match => match[1]);
  const firstHelper = families.indexOf('agent-memory-helper-non-darwin');
  const inventory = ['select', 'release-bookkeeping', 'targeted',
    ...families.slice(0, firstHelper), ...helperArtifactJobs, ...families.slice(firstHelper)];
  assert.deepEqual(ids, [...inventory, 'ci-required']);
  const build = jobs.split('\n  agent-memory-helper-artifacts:\n')[1].split('\n  agent-memory-helper-pin:\n')[0];
  const consumers = [...build.matchAll(/contains\(fromJSON\(needs\.select\.outputs\.families\), '([^']+)'\)/g)].map(match => match[1]);
  assert.deepEqual(consumers.sort(), [...helperArtifactConsumers].sort());
  assert.match(jobs.split('\n  agent-memory-helper-pin:\n')[1], /^    needs: \[select, agent-memory-helper-artifacts\]$/m);
  for (const family of families) {
    const block = jobs.slice(jobs.indexOf(`  ${family}:`)).split(/\n  [a-z][a-z0-9-]+:/)[0];
    const dependency = helperArtifactConsumers.includes(family) ? '[select, agent-memory-helper-pin]' : 'select';
    assert.ok(block.split('\n').includes(`    needs: ${dependency}`), family);
    assert.ok(block.includes(`contains(fromJSON(needs.select.outputs.families), '${family}')`));
  }
  const aggregate = jobs.slice(jobs.indexOf('  ci-required:'));
  assert.match(aggregate, /^    name: CI required$/m);
  assert.match(aggregate, /^    if: \$\{\{ always\(\) \}\}$/m);
  assert.deepEqual(JSON.parse(aggregate.match(/^    needs: (\[[^\]]*\])$/m)[1]), inventory);
  const macos = jobs.slice(jobs.indexOf('  macos-client:')).split(/\n  [a-z][a-z0-9-]+:/)[0];
  assert.match(macos, /runs-on: macos-latest/);
  assert.match(macos, /run: bun run --filter @byok-sdk\/client test\n/);
  assert.match(macos, /BYOK_REQUIRE_BUN: '1'/);
  assert.match(macos, /BYOK_REQUIRE_SQLITE: '1'/);
  assert.match(macos, /BYOK_TEST_BUN_BIN=/);
  const artifact = workflow.slice(workflow.indexOf('      - name: Retain the accepted release tarballs'));
  assert.match(artifact, /if: matrix.os == 'ubuntu-latest' && needs.select.outputs.release == 'true'/);
  assert.match(aggregate, /^          CI_NEEDS: \$\{\{ toJSON\(needs\) \}\}$/m);
  assert.match(aggregate, /^        run: node scripts\/ci\/require-ci-plan.mjs$/m);
  assert.match(workflow, /if: matrix.os == 'ubuntu-latest' && needs.select.outputs.release == 'true'\n        uses: actions\/upload-artifact/);
  const verifier = readFileSync(new URL('./release-artifact.mjs', import.meta.url), 'utf8');
  assert.match(verifier, /run.event !== 'workflow_dispatch'/);
  assert.match(verifier, /run.head_sha !== request.sourceSha/);
});

test('PR helper cache lookup, ubuntu reuse path and main-only save stay wired cleanly', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = id => workflow.split(`\n  ${id}:\n`)[1].split(/\n  [a-z][a-z0-9-]+:/)[0];
  const select = job('select');
  const build = job('agent-memory-helper-artifacts');
  const pin = job('agent-memory-helper-pin');

  assert.match(select, /helper_cache_key: \$\{\{ steps\.helper-key\.outputs\.key \}\}/);
  assert.match(select, /helper_reuse: \$\{\{ steps\.helper-cache\.outputs\.cache-hit == 'true' \}\}/);
  assert.match(select, /agentMemoryHelperInputDigest/);
  assert.match(select, /if: steps\.helper-jobs\.outputs\.unchanged == 'true'\n        uses: actions\/cache\/restore@[0-9a-f]{40}[^\n]*\n        with:\n          path: &helper-cache-path \$\{\{ runner\.temp \}\}\/byok-memory-helper-input\n          key: \$\{\{ steps\.helper-key\.outputs\.key \}\}\n          lookup-only: true/);

  assert.match(build, /^    runs-on: \$\{\{ needs\.select\.outputs\.helper_reuse == 'true' && 'ubuntu-latest' \|\| matrix\.os \}\}$/m);
  for (const stepName of [
    'Install the pinned Rust toolchain for the native target',
    'Restore Cargo source cache',
    'Reproduce the release executable and verify its content digest',
  ]) {
    assert.match(build, new RegExp(`- name: ${stepName}\\n        if: needs\\.select\\.outputs\\.helper_reuse != 'true'`));
  }
  assert.match(build, /- name: Restore verified native Agent memory helper outputs\n        if: needs\.select\.outputs\.helper_reuse == 'true'\n        uses: actions\/cache\/restore@[0-9a-f]{40}[^\n]*\n        with:\n          path: \*helper-cache-path\n          key: \$\{\{ needs\.select\.outputs\.helper_cache_key \}\}\n          fail-on-cache-miss: true/);

  assert.match(pin, /BYOK_AGENT_MEMORY_HELPER_REUSED: \$\{\{ needs\.select\.outputs\.helper_reuse \}\}/);
  const mainOnly = `if: \\$\\{\\{ github\\.ref == 'refs/heads/main' && github\\.event_name != 'pull_request' \\}\\}`;
  assert.match(pin, new RegExp(`${mainOnly}\\n        env: \\*helper-input\\n        run: node packages/client/scripts/check-agent-memory-helper-build\\.mjs --check-pin\\n      - name: Save verified Agent memory helper outputs for pull requests\\n        ${mainOnly}\\n        uses: actions/cache/save@[0-9a-f]{40}[^\\n]*\\n        with:\\n          path: \\*helper-cache-path\\n          key: \\$\\{\\{ needs\\.select\\.outputs\\.helper_cache_key \\}\\}\\s*$`));
});

test('a PR reuses the helpers only while the jobs that build and verify them match the base', { skip: process.platform === 'win32' }, () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const step = workflow.split('      - name: Compare the Agent memory helper jobs with the base\n')[1].split(/\n      (?:#|- )/)[0];
  assert.match(step, /^        if: github\.event_name == 'pull_request'$/m);
  const script = step.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const dir = mkdtempSync(join(tmpdir(), 'helper-jobs-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir });
  const reuse = edited => {
    writeFileSync(join(dir, '.github/workflows/ci.yml'), edited);
    git('commit', '--quiet', '--allow-empty', '-am', 'edit');
    const output = join(dir, 'output');
    writeFileSync(output, '');
    execFileSync('bash', ['-e', '-c', script], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: output } });
    git('reset', '--quiet', '--hard', 'HEAD^');
    return readFileSync(output, 'utf8');
  };
  try {
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(join(dir, '.github/workflows/ci.yml'), workflow);
    git('init', '--quiet');
    git('add', '.github');
    git('commit', '--quiet', '-m', 'base');
    assert.equal(reuse(workflow), 'unchanged=true\n');
    assert.equal(reuse(workflow.replace('  execution-recovery-native:\n', '  execution-recovery-native:\n    # edited\n')), 'unchanged=true\n');
    for (const id of ['agent-memory-helper-artifacts', 'agent-memory-helper-pin']) {
      assert.equal(reuse(workflow.replace(`\n  ${id}:\n`, `\n  ${id}:\n    # edited\n`)), '', id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only a PR that reuses the helpers main verified leaves out the arm64 macOS helper lane', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = workflow.split('\n  agent-memory-helper:\n')[1].split(/\n  [a-z][a-z0-9-]+:/)[0];
  const include = /include: >-\n\s+\$\{\{ (fromJSON\([\s\S]*?\)) \}\}/.exec(job)[1];
  // The expression uses only operators that mean the same in JavaScript.
  const targets = (event_name, helper_reuse) => new Function('github', 'needs', 'fromJSON', `return ${include}`)(
    { event_name }, { select: { outputs: { helper_reuse } } }, JSON.parse).map(({ os, target }) => `${os} ${target}`);
  const intelAndWindows = ['macos-15-intel darwin-x64', 'windows-latest win32-x64'];
  const all = ['macos-latest darwin-arm64', ...intelAndWindows];
  assert.deepEqual(targets('pull_request', 'true'), intelAndWindows);
  assert.deepEqual(targets('pull_request', 'false'), all);
  assert.deepEqual(targets('push', 'false'), all);
});
