import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import test from 'node:test';
import { familyOwners, knownFamilies, reviewedScripts, scriptChecksForPaths, selectImpact, vitestTmpRootConsumers, workspaceGraph } from './select-impact.mjs';
import { needsBuild } from './plan-ci.mjs';
import { isCwdRefusal } from '../qualification/opencode-native-canary.ts';
const root = new URL('../../', import.meta.url);
const sorted = values => [...values].sort();

test('reviewed graph covers every workspace and all local dependency edges', () => {
  const actual = {};
  for (const prefix of ['packages', 'examples']) {
    for (const entry of readdirSync(new URL(`${prefix}/`, root), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let manifest;
      try { manifest = JSON.parse(readFileSync(new URL(`${prefix}/${entry.name}/package.json`, root), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      actual[`${prefix}/${entry.name}`] = { name: manifest.name, dependencies: [...new Set(
        ['dependencies', 'devDependencies', 'peerDependencies'].flatMap(field => Object.keys(manifest[field] ?? {}).filter(name => name.startsWith('@byok-sdk/'))),
      )].sort() };
    }
  }
  assert.deepEqual(workspaceGraph, actual);
});

test('only the exact published rejection oracle cutover is admitted for wire v9', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-v9-oracle-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'packages/wire'), { recursive: true });
  const path = 'packages/wire/package.json';
  const oracle = 'byok-protocol-previous';
  const baseline = 'byok-protocol-v8-baseline';
  const tarball = version => `https://registry.npmjs.org/@byok-sdk/protocol/-/protocol-${version}.tgz`;
  const manifest = {
    name: '@byok-sdk/protocol', version: '0.48.0',
    devDependencies: { [oracle]: tarball('0.44.1'), [baseline]: tarball('0.45.0') },
  };
  const write = value => writeFileSync(join(cwd, path), JSON.stringify(value));
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(git('init').status, 0);
  const commit = value => {
    write(value);
    assert.equal(git('add', path).status, 0);
    assert.equal(git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'base').status, 0);
    return git('rev-parse', 'HEAD').stdout.trim();
  };
  const base = commit(manifest);
  const withOracle = spec => ({ ...manifest, devDependencies: { [oracle]: spec } });
  const cutover = withOracle(tarball('0.48.0'));
  write(cutover);
  assert.ok(selectImpact([path], { cwd, base }).dirs.includes('packages/wire'));
  for (const invalid of [
    withOracle(tarball('0.44.1')),
    withOracle(tarball('0.47.1')),
    withOracle(`${tarball('0.48.0')}#sha512-other`),
    withOracle('npm:@byok-sdk/protocol@0.48.0'),
    { ...cutover, private: true },
    { ...manifest, devDependencies: { ...manifest.devDependencies, [oracle]: tarball('0.48.0') } },
    { ...cutover, devDependencies: { ...cutover.devDependencies, other: tarball('0.48.0') } },
    { ...manifest, dependencies: cutover.devDependencies, devDependencies: {} },
  ]) {
    write(invalid);
    assert.throws(() => selectImpact([path], { cwd, base }), /Reviewed CI mapping required/);
  }

  const pinnedBase = commit(cutover);
  write(withOracle(tarball('0.47.1')));
  assert.throws(() => selectImpact([path], { cwd, base: pinnedBase }), /Reviewed CI mapping required/);
  write(manifest);
  assert.throws(() => selectImpact([path], { cwd, base: pinnedBase }), /Reviewed CI mapping required/);

  const v6Base = commit({ ...manifest, devDependencies: {
    ...manifest.devDependencies,
    'byok-protocol-v6-baseline': tarball('0.41.0'),
  } });
  write(cutover);
  assert.throws(() => selectImpact([path], { cwd, base: v6Base }), /Reviewed CI mapping required/);
});

test('the Worker browser sources retain their workspace checks', () => {
  const dir = 'examples/hosted-bot-collaboration-worker';
  for (const relative of ['src/browser/vitest.config.ts', 'src/browser/vectors.browser.ts']) {
    assert.deepEqual(selectImpact([`${dir}/${relative}`]).dirs, [dir]);
  }
});

test('docs and known CI contracts select light checks, not release families', () => {
  assert.deepEqual(selectImpact(['README.md', 'docs/releases/v0.28.1.md']), {
    dirs: [], files: ['README.md', 'docs/releases/v0.28.1.md'], families: [], reason: 'root-ci-scripts',
  });
  assert.deepEqual(selectImpact(['README.zh-CN.md']), {
    dirs: [], files: ['README.zh-CN.md'], families: [], reason: 'docs-only',
  });
  for (const path of ['scripts/ci/select-impact.mjs']) {
    assert.equal(selectImpact([path]).reason, 'root-ci-scripts');
    assert.deepEqual(selectImpact([path]).families, []);
  }
});

test('the retained DSH wake evidence selects only docs checks and unknown siblings fail closed', () => {
  const dir = 'docs/researches/2026-11-12-1619-dsh-wake-probe';
  for (const name of ['background-job.jsonl', 'background-subagent.jsonl', 'job-kill.jsonl',
    'job-output-wait.jsonl', 'two-background-jobs.jsonl', 'summary.json', 'probe.ts']) {
    const path = `${dir}/${name}`;
    assert.deepEqual(selectImpact([path]), { dirs: [], files: [path], families: [], reason: 'docs-only' });
  }
  assert.throws(() => selectImpact([`${dir}/unknown.jsonl`]), /Reviewed CI mapping required/);
});

test('the main chat design mockups select only docs checks and unknown siblings fail closed', () => {
  const dir = 'docs/researches/2026-12-12-main-chat-claude-style';
  for (const name of ['index.html', 'now-receipt-light.png', 'desktop-main-light.png', 'desktop-main-dark.png', 'desktop-thread-light.png',
    'desktop-thread-dark.png', 'phone-main-light.png', 'phone-main-dark.png', 'phone-thread-light.png', 'phone-thread-dark.png']) {
    const path = `${dir}/${name}`;
    assert.deepEqual(selectImpact([path]), { dirs: [], files: [path], families: [], reason: 'docs-only' });
  }
  assert.throws(() => selectImpact([`${dir}/unknown.png`]), /Reviewed CI mapping required/);
});

test('a published package LICENSE selects the release pack; a LICENSE outside the published set does not map', () => {
  assert.deepEqual(selectImpact(['packages/store/LICENSE']).families, ['npm-release-pack']);
  assert.throws(() => selectImpact(['packages/unknown/LICENSE']), /Reviewed CI mapping required/);
});
test('shared device credential fixtures select client consumers and native smoke owners', () => {
  const impact = selectImpact(['packages/platform/src/testing/device-credentials.ts',
    'scripts/testing/device-credentials.mjs', 'scripts/testing/device-credentials.d.mts']);
  for (const dir of ['packages/device', 'examples/basic', 'examples/host-execution-core',
    'packages/bot-collaboration', 'examples/byok-mcp-server', 'examples/hosted-bot-collaboration',
    'examples/hosted-bot-collaboration-worker', 'examples/packaging']) {
    assert.ok(impact.dirs.includes(dir), dir);
  }
  assert.deepEqual(impact.families, ['adapter-lifecycle-smoke', 'dataplane', 'packageability-smoke', 'packed-examples']);
  for (const path of ['scripts/testing/sdk-koffi-asset-root.mjs', 'scripts/testing/sdk-koffi-asset-root.d.mts']) {
    const families = ['execution-recovery-native', 'service-upgrade-smoke', 'windows-client'];
    assert.deepEqual(families.filter(id => selectImpact([path]).families.includes(id)), families);
  }
  const hostTurn = selectImpact(['scripts/testing/host-turn.ts']).dirs;
  for (const dir of ['packages/bot-collaboration', 'examples/desktop-bot-app']) assert.ok(hostTurn.includes(dir), dir);
  const desktopHostTurn = selectImpact(['examples/desktop-bot-app/src/test/host-turn.test-support.ts']);
  assert.deepEqual(desktopHostTurn.dirs, ['examples/desktop-bot-app']);
  assert.deepEqual(desktopHostTurn.families, ['desktop']);
  const marketFixtures = selectImpact([
    'examples/desktop-bot-app/src/test/market-data/market-fetch.ts',
    'examples/desktop-bot-app/src/test/market-data/tencent-eastmoney-2026-12-11.json',
  ]);
  assert.deepEqual(marketFixtures.dirs, ['examples/desktop-bot-app']);
  assert.deepEqual(marketFixtures.families, ['desktop']);
  assert.deepEqual(selectImpact(['scripts/testing/desktop/notion.test.ts']), {
    dirs: ['examples/desktop-bot-app'], files: ['scripts/testing/desktop/notion.test.ts'], families: ['desktop'], reason: 'impacted',
  });
  assert.throws(() => selectImpact(['scripts/testing/desktop/other.test.ts']), /Reviewed CI mapping required/);
  assert.throws(() => selectImpact(['scripts/testing/unreviewed-backend.mjs']), /Reviewed CI mapping required/);
});

test('standalone probe workflows select only the CI script checks', () => {
  for (const path of ['.github/workflows/w5-runner-probe.yml', '.github/workflows/host-toolset-qualification.yml']) {
    assert.deepEqual(selectImpact([path]), { dirs: [], files: [path], families: [], reason: 'root-ci-scripts' });
  }
  const workflow = readFileSync(new URL('.github/workflows/w5-runner-probe.yml', root), 'utf8');
  assert.match(workflow, /^on:\n  workflow_dispatch:\n\n/m);
  assert.doesNotMatch(workflow, /actions\/checkout|pull_request|push:/);
});

test('the removed A7 harness paths select only the CI script checks', () => {
  for (const name of ['bridge.mjs', 'evidence.mjs', 'run.mjs', 'verify.mjs', 'verifier.test.mjs', 'result.schema.json']) {
    const path = `scripts/agent-memory-a7/${name}`;
    assert.deepEqual(selectImpact([path]), { dirs: [], files: [path], families: [], reason: 'root-ci-scripts' });
  }
  assert.throws(() => selectImpact(['scripts/agent-memory-a7/unreviewed.mjs']), /Reviewed CI mapping required/);
  const runner = readFileSync(new URL('scripts/ci/run-targeted.mjs', root), 'utf8');
  assert.match(runner, /spawnSync\(process\.execPath, \['--test', '--test-concurrency=1',/);
  const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  const targeted = workflow.slice(workflow.indexOf('\n  targeted:'), workflow.indexOf('\n  build-test:'));
  assert.match(targeted, /fetch-depth: 0/); // the planner compares with the base
  assert.match(targeted, /oven-sh\/setup-bun@/); // the owning workspaces run through Bun
  assert.match(targeted, /node scripts\/ci\/run-targeted\.mjs/);
});

test('the retention soak workflow, harness and smoke select only CI script checks (#1105)', () => {
  assert.deepEqual(selectImpact(['.github/workflows/client-retention-soak.yml']), {
    dirs: [], files: ['.github/workflows/client-retention-soak.yml'], families: [], reason: 'root-ci-scripts',
  });
  assert.deepEqual(selectImpact(['scripts/soak/client-retention-soak.mjs']), {
    dirs: [], files: ['scripts/soak/client-retention-soak.mjs'], families: [], reason: 'root-ci-scripts',
  });
  const smoke = 'scripts/soak/client-retention-soak.test.mjs';
  assert.deepEqual(selectImpact([smoke]), {
    dirs: [], files: [smoke], families: [], reason: 'root-ci-scripts',
  });
  const workflow = readFileSync(new URL('.github/workflows/client-retention-soak.yml', root), 'utf8');
  assert.ok(workflow.includes(`run: bun test ${smoke}`));
});

test('the Pi closure definition selects the release pack jobs and its importer\'s jobs; its collector selects only script checks', () => {
  const importer = selectImpact(['packages/worker/src/adapters/pi/input-preparation.ts']).families;
  const releasePack = selectImpact(['scripts/release/pack-and-smoke.mjs']).families;
  assert.deepEqual(selectImpact(['scripts/release/pi-runtime-identity.mjs']), {
    dirs: [], files: ['scripts/release/pi-runtime-identity.mjs'], families: sorted(new Set([...importer, ...releasePack])), reason: 'impacted',
  });
  assert.deepEqual(selectImpact(['scripts/release/collect-official-pi-closure.mjs']), {
    dirs: [], files: ['scripts/release/collect-official-pi-closure.mjs'], families: [], reason: 'root-ci-scripts',
  });
});

test('packages/AGENTS.md and packages/CLAUDE.md are docs-only like the root agent files', () => {
  assert.deepEqual(selectImpact(['packages/AGENTS.md', 'packages/CLAUDE.md']), {
    dirs: [], files: ['packages/AGENTS.md', 'packages/CLAUDE.md'], families: [], reason: 'docs-only',
  });
  assert.deepEqual(selectImpact(['GEMINI.md']), {
    dirs: [], files: ['GEMINI.md'], families: [], reason: 'docs-only',
  });
});

test('#1322: the reviewed ArchContext model, policy, projection config and archimap select no workspace', () => {
  const paths = ['.archcontext/manifest.yaml', '.archcontext/product.yaml', '.archcontext/policies/review.yaml',
    '.archcontext/projections/targets.json', '.archcontext/model/nodes/capability.sdk.sdk-root.yaml',
    '.archcontext/model/nodes/component.sdk.client-session.yaml', '.archcontext/model/nodes/module.sdk.client.yaml',
    '.archcontext/model/relations/relation.sdk.client-to-core.yaml', '.archcontext/model/flows/flow.sdk.offer-home-admission.yaml',
    '.archcontext/model/nodes/capability.desktop.desktop-bot-app.yaml', '.archcontext/model/flows/flow.desktop.host-bridge-session.yaml',
    'docs/architecture/.projection-manifest.json', 'docs/architecture/archimap.html', 'docs/architecture/requests/.gitkeep'];
  assert.deepEqual(selectImpact(paths), { dirs: [], files: sorted(paths), families: [], reason: 'docs-only' });
  for (const path of ['.archcontext/generated/index.md', '.archcontext/policies/other.yaml', '.archcontext/model/nodes/service.sdk.client.yaml',
    '.archcontext/model/nodes/capability.other.app.yaml',
    '.archcontext/model/nodes/module.sdk.client.json', '.archcontext/model/relations/module.sdk.client.yaml',
    'docs/architecture/other.html', 'docs/architecture/other.json']) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required/i, path);
  }
});

test('.gitignore alone selects nothing', () => {
  assert.deepEqual(selectImpact(['.gitignore']), { dirs: [], files: ['.gitignore'], families: [], reason: 'docs-only' });
});

test('#2596: the exact harness policy file selects nothing and adjacent .ai paths fail closed', () => {
  // reason 'docs-only' is only reachable with the script checks unselected, so this
  // asserts the empty dirs, the empty families and no CI script run in one record.
  assert.deepEqual(selectImpact(['.ai/harness/policy.json']), {
    dirs: [], files: ['.ai/harness/policy.json'], families: [], reason: 'docs-only',
  });
  assert.throws(() => selectImpact(['.ai/harness/other.json']), /Reviewed CI mapping required/i);
});

test('agent skill markdown, environment.json and skills-lock.json select nothing; other .agents paths fail closed', () => {
  const paths = ['.agents/skills/hono/SKILL.md', '.agents/environment.json', 'skills-lock.json'];
  assert.deepEqual(selectImpact(paths), { dirs: [], files: sorted(paths), families: [], reason: 'docs-only' });
  assert.throws(() => selectImpact(['.agents/skills/hono/run.sh']), /Reviewed CI mapping required/i);
  assert.throws(() => selectImpact(['.agents/other.json']), /Reviewed CI mapping required/i);
});

test('ci.yml selects every routine family and the client suites that read it (W7)', () => {
  for (const reader of [
    'packages/store/src/__tests__/postgres-constraints.test.ts',
    'packages/platform/src/__tests__/agent-memory-helper-ci-p1-regression.test.ts',
    'packages/platform/src/__tests__/support/test-bun-bin.pin.test.ts',
  ]) assert.match(readFileSync(new URL(reader, root), 'utf8'), /\.github\/workflows\/ci\.yml/, reader);
  const impact = selectImpact(['.github/workflows/ci.yml']);
  assert.deepEqual(impact.families, knownFamilies.filter(id => id !== 'build-test' && id !== 'macos-client').sort());
  assert.ok(impact.dirs.includes('packages/device'));
  assert.equal(impact.reason, 'impacted');
  assert.deepEqual(selectImpact(['scripts/ci/select-impact.mjs']).families, []);
});

test('docs/security.md selects the dataplane job that checks its plaintext inventory (#654)', () => {
  const inventory = 'packages/store/src/__tests__/hosted-plaintext-inventory.test.ts';
  assert.match(readFileSync(new URL(inventory, root), 'utf8'), /docs\/security\.md/);
  assert.deepEqual(selectImpact(['docs/security.md']), {
    dirs: [], files: ['docs/security.md'], families: ['dataplane'], reason: 'impacted',
  });
  assert.deepEqual(selectImpact(['docs/hosted-host-contract.md']).families, []);
});

test('docker-compose.test.yml selects the dataplane and packed-examples jobs that start the file', () => {
  const jobs = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8').split(/^  (?=[a-z][a-z0-9-]*:$)/m);
  assert.deepEqual(jobs.filter(job => job.includes('docker compose -f docker-compose.test.yml up')).map(job => job.split(':')[0]),
    ['dataplane', 'packed-examples']);
  assert.deepEqual(selectImpact(['docker-compose.test.yml']), {
    dirs: [], files: ['docker-compose.test.yml'], families: ['dataplane', 'packed-examples'], reason: 'impacted',
  });
});

test('only verified harness deletions are admitted and the SQL manifest check stays selected', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-harness-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid',
    '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const files = ['deploy/README.md', 'deploy/env/.gitkeep', 'deploy/release-checklists/.gitkeep',
    'deploy/runbooks/.gitkeep', 'deploy/scripts/.gitkeep', 'deploy/sql/.gitkeep', 'deploy/submissions/.gitkeep',
    'docs/architecture/diagrams/.gitkeep', 'docs/architecture/modules/.gitkeep'];
  const unknown = 'deploy/other/.gitkeep';
  const readme = "# Deployment Operations\n\n`deploy/` is the tracked deployment and operations surface for runbooks, submission material, release checklists, helper scripts, ordered SQL files, and env examples. Keep private keys, real env values, provider state, artifacts, logs, and scratch files in ignored `_ops/` only.\n";
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'empty');
  const empty = git('rev-parse', 'HEAD');
  for (const path of [...files, unknown]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), path === files[0] ? readme : '');
  }
  const released = commit();
  const reject = (path, base) => assert.throws(() => selectImpact([path], { cwd, base }), /reviewed CI mapping required/i);
  reject(files[0], empty);
  writeFileSync(join(cwd, files[0]), 'Project instructions');
  writeFileSync(join(cwd, files[1]), 'Project data');
  const edited = commit();
  reject(files[0], released);
  for (const path of [...files, unknown]) rmSync(join(cwd, path));
  commit();
  assert.deepEqual(selectImpact(files, { cwd, base: released }), {
    dirs: [], files: sorted(files), families: [], reason: 'root-ci-scripts',
  });
  assert.deepEqual(scriptChecksForPaths(files).tests, ['scripts/release/check-upgrade-manifest.test.mjs']);
  reject(files[0], edited);
  reject(files[1], edited);
  reject(unknown, released);
  reject(files[0], undefined);
});

test('the hosted environment, migration command and SQL select Store, real Postgres and packed migration', () => {
  for (const reader of ['packages/store/scripts/copy-migrations.mjs', 'scripts/release/pg-migrate-smoke.mjs']) {
    assert.match(readFileSync(new URL(reader, root), 'utf8'), /deploy\/sql/, reader);
  }
  for (const path of ['deploy/env/hosted.env.example', 'deploy/scripts/migrate', 'deploy/sql/0026_agent_message_draft.sql', 'deploy/sql/0027_e2ee_member.sql']) {
    // The hosted example (#793 D2b-1) and its Worker composition (#794 D3) depend on cloud-dataplane, so the graph also selects them.
    assert.deepEqual(selectImpact([path]), {
      dirs: Object.keys(workspaceGraph).filter(dir => dir !== 'packages/market-data').sort(), files: [path], families: ['dataplane', 'packed-examples', 'release-pack-migrate'], reason: 'impacted',
    });
  }
  for (const path of ['deploy/env/hosted.env', 'deploy/scripts/migrate-other', 'deploy/sql/README.md', 'deploy/sql/0027.sql', 'deploy/sql/0027_e2ee.sh', 'deploy/sql/sub/0027_e2ee.sql']) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required/i, path);
  }
});

test('the control-plane SQL invariants select the cloud-dataplane suites that run them (#654)', () => {
  const path = 'tests/sql/control_plane_invariants.sql';
  assert.match(readFileSync(new URL('packages/store/src/__tests__/invariants.test.ts', root), 'utf8'), /tests\/sql\/control_plane_invariants\.sql/);
  // The hosted example (#793 D2b-1) and its Worker composition (#794 D3) depend on cloud-dataplane, so the graph also selects them.
  assert.deepEqual(selectImpact([path]), {
    dirs: Object.keys(workspaceGraph).filter(dir => dir !== 'packages/market-data').sort(), files: [path], families: ['dataplane', 'packed-examples'], reason: 'impacted',
  });
  assert.throws(() => selectImpact(['tests/sql/other.sql']), /reviewed CI mapping required/i);
});

test('the worker-smoke fixture selects cloud-dataplane and the dataplane job that runs the workerd E2E', () => {
  for (const path of ['packages/store/worker-smoke/src.ts', 'packages/store/worker-smoke/wrangler.jsonc']) {
    const impact = selectImpact([path]);
    assert.ok(impact.dirs.includes('packages/store'), path);
    assert.deepEqual(impact.families, ['dataplane', 'packed-examples'], path);
  }
  assert.throws(() => selectImpact(['packages/store/worker-smoke/other.ts']), /reviewed CI mapping required/i);
});

test('client source/deleted tests select reverse dependents and only the dataplane and packed-examples families', () => {
  for (const path of [
    'packages/device/src/daemon/task-runner.ts', 'packages/device/src/__tests__/deleted.test.ts', 'api-surface/device.d.ts',
    'packages/device/src/__tests__/native-sessions.test.ts',
    'packages/worker/src/__tests__/fixtures/native-sessions/pi-1.5.0.jsonl',
    'packages/worker/src/__tests__/fixtures/native-sessions/generate.mjs',
  ]) {
    const impact = selectImpact([path]);
    assert.ok(impact.dirs.includes('packages/device'));
    assert.ok(impact.dirs.includes('examples/host-execution-core'));
    assert.deepEqual(impact.families, ['dataplane', 'packed-examples'], path);
  }
});

test('#1106: the moved K4 source selects the K4 example and its Windows qualification', () => {
  const ledger = selectImpact(['packages/host/src/execution-core/ledger.ts']);
  assert.ok(ledger.dirs.includes('examples/host-execution-core'));
  assert.ok(ledger.families.includes('adapter-lifecycle-smoke'));
  assert.ok(!ledger.families.includes('agent-memory-export-linux'));
});

test('the desktop keys browser script selects its owner and unknown siblings remain unmapped', () => {
  const plan = selectImpact(['examples/desktop-bot-app/scripts/keys-submit.browser.mjs']);
  assert.deepEqual(plan.dirs, ['examples/desktop-bot-app']);
  assert.deepEqual(plan.families, ['desktop']);
  assert.throws(() => selectImpact(['examples/desktop-bot-app/scripts/other.browser.mjs']), /Reviewed CI mapping required/);
});

test('the desktop report-check harness selects its owner and unknown files there remain unmapped (#2704)', () => {
  for (const file of ['cli.ts', 'fixture-data.ts', 'fixture-mcp.ts', 'harness.ts', 'report-checks.test.ts', 'run.mjs', 'scenarios.json', 'tools-list.ts']) {
    const plan = selectImpact([`examples/desktop-bot-app/scripts/report-checks/${file}`]);
    assert.deepEqual(plan.dirs, ['examples/desktop-bot-app']);
    assert.deepEqual(plan.families, ['desktop']);
  }
  assert.throws(() => selectImpact(['examples/desktop-bot-app/scripts/report-checks/results.csv']), /Reviewed CI mapping required/);
  assert.throws(() => selectImpact(['examples/desktop-bot-app/scripts/report-checks/nested/run.mjs']), /Reviewed CI mapping required/);
});

test('the two-user install-root test selects its macOS/Linux service matrix (#2153)', () => {
  const impact = selectImpact(['packages/cli/src/__tests__/lifecycle-installation.test.ts']);
  assert.deepEqual(impact.families, ['dataplane', 'packed-examples', 'service-upgrade-smoke']);
});

test('the two-user CI evidence gate refuses missing, skipped or failed cases (#2153)', t => {
  const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  const start = workflow.indexOf('      - name: Real two-user install-root ancestor check');
  const step = workflow.slice(start, workflow.indexOf('\n  linux-systemd-smoke:', start));
  const verifier = step.match(/node <<'JS'\n([\s\S]*?)\n\s+JS/)[1];
  const cwd = mkdtempSync(join(tmpdir(), 'ci-two-user-evidence-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [label, statuses, tag, expected] of [
    ['both executed', ['passed', 'passed'], '#2153', 0],
    ['both skipped', ['skipped', 'skipped'], '#2153', 1],
    ['no match', [], '#2153', 1],
    ['one skipped', ['passed', 'skipped'], '#2153', 1],
    ['one failed', ['passed', 'failed'], '#2153', 1],
    ['wrong tests passed', ['passed', 'passed'], '#unrelated', 1],
  ]) {
    const assertionResults = statuses.map((status, i) => ({ fullName: `${tag} mode ${i}`, status }));
    // Vitest also reports unrelated tests excluded by -t as skipped.
    assertionResults.push({ fullName: 'unrelated excluded test', status: 'skipped' });
    writeFileSync(join(cwd, 'two-user.json'), JSON.stringify({
      numPassedTests: statuses.filter(s => s === 'passed').length,
      numFailedTests: statuses.filter(s => s === 'failed').length,
      numPendingTests: assertionResults.filter(r => r.status === 'skipped').length,
      testResults: [{ assertionResults }],
    }));
    const result = spawnSync(process.execPath, ['-e', verifier], {
      env: { ...process.env, RUNNER_TEMP: cwd }, encoding: 'utf8',
    });
    assert.equal(result.status, expected, `${label}: ${result.stderr}`);
  }
});

test('a platform family is selected only by a path it owns', () => {
  const owned = {
    'agent-memory-export-linux': 'packages/device/src/daemon/agent-memory-export.ts',
    'agent-memory-helper-non-darwin': 'packages/platform/native/agent-memory-fs/src/main.rs',
    'agent-memory-helper': 'packages/device/src/daemon/agent-memory-commit.ts',
    'execution-recovery-native': 'packages/device/src/daemon/journal/sqlite-journal.ts',
    'adapter-lifecycle-smoke': 'packages/worker/src/adapters/codex/codex-adapter.ts',
    'windows-client': 'packages/device/src/daemon/auth-manager.ts',
    'packageability-smoke': 'packages/worker/src/sdk-native-assets.ts',
    'packaging-consistency': 'packages/cli/src/adapters/packaging.ts',
    'windows-service-smoke': 'packages/platform/src/lifecycle/winsw.ts',
    'linux-systemd-smoke': 'templates/service/systemd/smoke-test.mjs',
    'desktop-way-back': 'examples/desktop-bot-app/src/host/upgrade/from-057.ts',
    'service-upgrade-smoke': 'examples/service-upgrade/upgrade-smoke.mjs',
    desktop: 'examples/desktop-bot-app/nsh-app/App.tsx',
    'ipc-smoke': 'packages/device/src/daemon/control-server.ts',
    'credential-isolation-audit': 'packages/device/src/index.ts',
    'agy-real-windows': 'packages/worker/src/__tests__/runtime-contract/agy.contract.ts',
    'opencode-real-windows': 'packages/worker/src/__tests__/runtime-contract/opencode-contract.ts',
    'runtime-contract': 'packages/worker/src/__tests__/runtime-contract/contract.ts',
    'npm-release-pack': 'packages/cli/src/pi-projection-windows.test.ts',
  };
  assert.deepEqual(Object.keys(owned).sort(), Object.keys(familyOwners).sort());
  const tracked = new Set(spawnSync('git', ['ls-files'], { cwd: fileURLToPath(root), encoding: 'utf8' }).stdout.split('\n').filter(Boolean));
  for (const path of Object.values(owned)) assert.ok(tracked.has(path), `example path is not tracked: ${path}`);
  for (const [family, owners] of Object.entries(familyOwners)) {
    for (const owner of owners) assert.ok([...tracked].some(path => owner.test(path)), `${family} owner ${owner} matches no tracked file`);
  }
  for (const [family, path] of Object.entries(owned)) assert.ok(selectImpact([path]).families.includes(family), `${family}: ${path}`);
  // #2354: the fixture entries the kill test compiles with `bun build --compile`
  // and the test-side modules they or the test import select the compiled job.
  for (const path of [
    'packages/cli/src/__tests__/fixtures/execution-recovery-daemon.ts',
    'packages/device/src/__tests__/fixtures/execution-recovery-cloud.ts',
    'packages/device/src/__tests__/fixtures/lifecycle-barrier.ts',
    'packages/device/src/__tests__/fixtures/runtime-env-setup.ts',
    'packages/platform/src/__tests__/fixtures/execution-scratch.ts',
    'packages/device/src/__tests__/support/cleanup-retry.ts',
  ]) assert.ok(selectImpact([path]).families.includes('execution-recovery-native'), path);
  // #1812: the desktop fork guide is a doc like the example's README.
  assert.deepEqual(selectImpact(['examples/desktop-bot-app/FORKING.md']).dirs, []);
  // #1805: renderer stylesheets select the desktop example; other renderer assets stay unmapped.
  assert.ok(selectImpact(['examples/desktop-bot-app/src/renderer/styles/theme.css']).families.includes('desktop'));
  assert.throws(() => selectImpact(['examples/desktop-bot-app/src/renderer/theme.scss']), /mapping/i);
  // The tray icons select the desktop example; other images stay unmapped.
  assert.ok(selectImpact(['examples/desktop-bot-app/assets/tray/trayTemplate@2x.png']).families.includes('desktop'));
  assert.ok(selectImpact(['examples/desktop-bot-app/assets/tray/trayTemplate.svg']).families.includes('desktop'));
  assert.throws(() => selectImpact(['examples/desktop-bot-app/assets/tray/other.svg']), /mapping/i);
  assert.throws(() => selectImpact(['examples/desktop-bot-app/assets/logo.png']), /mapping/i);
  // #1811: the packaging scripts and configuration select the desktop example.
  for (const path of ['extensions/host.ts', 'extensions/packaging.mjs', 'scripts/package/bundle-host.mjs', 'scripts/package/smoke-host.ts', 'scripts/package/entitlements-mac.plist', 'scripts/package/license-gate.test.mjs', 'electron-builder.config.mjs']) {
    assert.ok(selectImpact([`examples/desktop-bot-app/${path}`]).families.includes('desktop'), path);
  }
  for (const file of ['inspect.ts', 'preview.ts', 'preview.test.ts', 'starter.ts', 'starter.test.ts']) {
    assert.ok(selectImpact([`examples/desktop-bot-app/extensions/${file}`]).families.includes('desktop'), file);
  }
  for (const file of ['preview.ts', 'starter.ts']) {
    assert.ok(selectImpact([`examples/desktop-bot-app/extensions/${file}`]).dirs.includes('examples/hosted-bot-collaboration'), file);
  }
  assert.throws(() => selectImpact(['examples/desktop-bot-app/extensions/other.ts']), /mapping/i);
  assert.throws(() => selectImpact(['examples/desktop-bot-app/extensions/other.mjs']), /mapping/i);
  // #2457 / #2460 Slice 0: the reviewed Rust shell crate files select the desktop example; unmapped native paths still throw.
  for (const path of ['native/byok-shell/Cargo.toml', 'native/byok-shell/Cargo.lock', 'native/byok-shell/rust-toolchain.toml', 'native/byok-shell/build.rs', 'native/byok-shell/src/lib.rs', 'native/byok-shell/src/contract.rs', 'native/byok-shell/tests/contract.rs']) {
    const impact = selectImpact([`examples/desktop-bot-app/${path}`]);
    assert.ok(impact.families.includes('desktop') && impact.dirs.includes('examples/desktop-bot-app'), path);
  }
  for (const path of ['examples/desktop-bot-app/native/other/x.rs', 'examples/desktop-bot-app/native/byok-shell/other.rs']) {
    assert.throws(() => selectImpact([path]), /mapping/i, path);
  }
  // Shared cargo-nextest config and installer select the desktop Rust test family; sibling .config paths stay unmapped.
  assert.deepEqual(selectImpact(['.config/nextest.toml']).families, ['desktop']);
  assert.ok(selectImpact(['scripts/ci/install-nextest.mjs']).families.includes('desktop'));
  assert.throws(() => selectImpact(['.config/other.toml']), /mapping/i);
  // #2457 / #2461 Slice 1: NSH Mixed app, Rust adapter crate, and pinning scripts select desktop; docs and unmapped siblings fail closed cleanly.
  assert.deepEqual(selectImpact(['examples/desktop-bot-app/nsh-app/DESIGN.md']), {
    dirs: [], files: ['examples/desktop-bot-app/nsh-app/DESIGN.md'], families: [], reason: 'docs-only',
  });
  assert.deepEqual(selectImpact(['examples/desktop-bot-app/nsh-app/src/ui/README.md']), {
    dirs: [], files: ['examples/desktop-bot-app/nsh-app/src/ui/README.md'], families: [], reason: 'docs-only',
  });
  for (const path of [
    'nsh-app/nsh.json',
    'nsh-app/nsh.lock',
    'nsh-app/tsconfig.json',
    'nsh-app/capabilities.expected.json',
    'nsh-app/App.tsx',
    'nsh-app/App.test.tsx',
    'nsh-app/src/bridge.ts',
    'nsh-app/src/ui/Button.tsx',
    'nsh-app/locales/en.json',
    'nsh-app/locales/zh-Hans.json',
    'nsh-app/locales/zh-Hant.json',
    'nsh-app/brand/ui.ts',
    'nsh-app/brand/locales/en.json',
    'nsh-app/brand/locales/zh-Hans.json',
    'nsh-app/brand/locales/zh-Hant.json',
    'nsh-app/brand/assets/fonts/Geist-400.woff2',
    'nsh-app/brand/assets/fonts/OFL-Geist.txt',
    'nsh-app/brand/assets/mark-light.svg',
    'nsh-app/brand/assets/mark-dark@2x.png',
    'nsh-app/src/features/gallery/translations.json',
    'nsh-app/assets/tray/tray.png',
    'nsh-app/assets/brand/app-icon.png',
    'nsh-app/assets/tray/trayTemplate@2x.png',
    'nsh-app/assets/tray/trayTemplate.svg',
    'nsh-app/assets/icons/settings.svg',
    'nsh-app/assets/icons/LICENSE',
    'nsh-app/assets/connectors/google-drive.svg',
    'nsh-app/ext/byok-nsh-adapter/Cargo.toml',
    'nsh-app/ext/byok-nsh-adapter/Cargo.lock',
    'nsh-app/ext/byok-nsh-adapter/rust-toolchain.toml',
    'nsh-app/ext/byok-nsh-adapter/src/lib.rs',
    'nsh-app/ext/byok-nsh-adapter/build.rs',
    'scripts/nsh-pin.json',
    'scripts/nsh.mjs',
    'scripts/nsh.test.mjs',
    'scripts/sync-icons.mjs',
    'scripts/sync-icons.test.mjs',
  ]) {
    const impact = selectImpact([`examples/desktop-bot-app/${path}`]);
    assert.deepEqual(impact.families, ['desktop'], path);
    assert.deepEqual(impact.dirs, ['examples/desktop-bot-app'], path);
  }
  for (const path of [
    'examples/desktop-bot-app/nsh-app/ext/other/x.rs',
    'examples/desktop-bot-app/nsh-app/ext/byok-nsh-adapter/other.rs',
    'examples/desktop-bot-app/nsh-app/assets/tray/other.svg',
    'examples/desktop-bot-app/nsh-app/assets/icons/Other.png',
    'examples/desktop-bot-app/nsh-app/assets/fonts/Other.ttf',
    'examples/desktop-bot-app/nsh-app/brand/other.ts',
    'examples/desktop-bot-app/nsh-app/brand/locales/fr.json',
    'examples/desktop-bot-app/nsh-app/brand/assets/fonts/Other.ttf',
    'examples/desktop-bot-app/nsh-app/brand/assets/mark.jpg',
    'examples/desktop-bot-app/nsh-app/other.json',
    'examples/desktop-bot-app/scripts/other.json',
  ]) {
    assert.throws(() => selectImpact([path]), /mapping/i, path);
  }
  for (const path of ['packages/cli/src/bin/sdk-reserved-helper-runners.ts', 'packages/cli/src/bin/byok-agent-result-mcp.ts', 'packages/cli/src/lifecycle/sdk-reserved-helper-command.ts']) {
    for (const family of ['runtime-contract', 'credential-isolation-audit', 'npm-release-pack']) assert.ok(selectImpact([path]).families.includes(family), `${family}: ${path}`);
  }
  for (const path of ['packages/device/src/daemon/task-runner/mcp-contexts.ts', 'packages/device/src/sdk-reserved-helper-context.ts']) {
    for (const family of ['runtime-contract', 'credential-isolation-audit']) assert.ok(selectImpact([path]).families.includes(family), `${family}: ${path}`);
  }
  for (const path of ['packages/device/src/daemon/task-runner.ts', 'packages/wire/src/task.ts', 'packages/wire/src/index.ts', 'packages/host/src/server.ts']) {
    assert.deepEqual(selectImpact([path]).families.filter(id => id in familyOwners), [], path);
  }
  // #3082: test-only core HPKE interop fixtures (rust-hpke crate and hardened NSH QuickJS runner) select packages/core; unmapped Rust files fail closed.
  for (const path of [
    'packages/wire/tests/rust-hpke-interop/Cargo.toml',
    'packages/wire/tests/rust-hpke-interop/Cargo.lock',
    'packages/wire/tests/rust-hpke-interop/rust-toolchain.toml',
    'packages/wire/tests/rust-hpke-interop/src/main.rs',
    'packages/wire/tests/nsh-quickjs/nsh.json',
    'packages/wire/tests/nsh-quickjs/package.json',
    'packages/wire/tests/nsh-quickjs/App.tsx',
    'packages/wire/tests/nsh-quickjs/hpke-vectors.test.ts',
    'packages/wire/tests/nsh-quickjs/portable-subpaths.test.ts',
    'packages/wire/vitest.config.ts',
  ]) {
    const impact = selectImpact([path]);
    assert.ok(impact.dirs.includes('packages/wire'), path);
    assert.deepEqual(impact.families.filter(id => id in familyOwners), [], path);
  }
  for (const path of [
    'packages/wire/tests/rust-hpke-interop/build.rs',
    'packages/wire/tests/rust-hpke-interop/other.rs',
  ]) {
    assert.throws(() => selectImpact([path]), /mapping/i, path);
  }
});

test('versioned HostStore fixtures select the desktop suite and WAL sidecars fail closed', () => {
  const path = 'examples/desktop-bot-app/src/host/store/fixtures/store-v1.sqlite';
  assert.deepEqual(selectImpact([path]), {
    dirs: ['examples/desktop-bot-app'], files: [path], families: ['desktop'], reason: 'impacted',
  });
  assert.throws(() => selectImpact([`${path}-wal`]), /Reviewed CI mapping required/);
});

test('shared Windows filesystem helpers select their real Windows consumers', () => {
  assert.deepEqual(selectImpact(['packages/platform/src/util/secure-dir.ts']).families, ['dataplane', 'linux-systemd-smoke', 'packed-examples', 'windows-client', 'windows-service-smoke']);
  assert.deepEqual(selectImpact(['packages/platform/src/util/atomic-write.ts']).families, ['dataplane', 'ipc-smoke', 'packed-examples', 'windows-client']);
  assert.deepEqual(selectImpact(['packages/device/src/daemon/operational-health.ts']).families, ['dataplane', 'packed-examples', 'service-upgrade-smoke', 'windows-service-smoke']);
});

test('service enrollment handover paths select the WinSW control socket check and the Windows client suite (#1165)', () => {
  for (const path of [
    'packages/device/src/daemon/control-server.ts',
    'packages/device/src/daemon/create-daemon/control-methods.ts',
    'packages/device/src/daemon/create-daemon/lifecycle.ts',
    'packages/device/src/daemon/create-daemon/start-run.ts',
    'packages/device/src/daemon/create-daemon/start.ts',
  ]) {
    const { families } = selectImpact([path]);
    assert.ok(families.includes('windows-service-smoke') && families.includes('windows-client'), path);
  }
  for (const path of ['packages/device/src/daemon/control-client.ts', 'packages/cli/src/bin/commands/unpair.ts', 'packages/cli/scripts/control-socket-check.mjs']) {
    assert.ok(selectImpact([path]).families.includes('windows-service-smoke'), path);
  }
  assert.ok(selectImpact(['packages/cli/src/__tests__/service-enrollment-handover.test.ts']).families.includes('windows-client'));
});

test('runtime environment and MCP context paths select the Windows client suites', () => {
  for (const path of [
    'packages/worker/src/runtime/environment.ts',
    'packages/platform/src/windows-logon-registry.ts',
    'packages/platform/src/login-shell-environment.ts',
    'packages/worker/src/__tests__/environment.test.ts',
    'packages/device/src/daemon/task-runner/mcp-contexts.ts',
    'packages/platform/src/daemon/retention/scratch.ts',
    'packages/cli/src/__tests__/task-assertion-broker.test.ts',
  ]) assert.ok(selectImpact([path]).families.includes('windows-client'), path);
  // The job does not run these, so a change to them does not select it.
  for (const path of ['packages/worker/src/adapters/codex/codex-adapter.ts', 'packages/device/src/pi-provider-launcher.ts']) {
    assert.ok(!selectImpact([path]).families.includes('windows-client'), path);
  }
});

test('OpenCode adapter, its contract and the shared spawn code select the OpenCode Windows job (#1593)', () => {
  for (const path of [
    'packages/worker/src/adapters/opencode/opencode-adapter.ts',
    'packages/worker/src/__tests__/runtime-contract/opencode-contract.ts',
    'packages/worker/src/__tests__/runtime-contract/opencode1.contract.ts',
    'packages/platform/src/runtime/owned-terminal-process.ts',
    'packages/platform/src/runtime/owned-line-process.ts',
    'packages/platform/src/platform/owned-terminal-process.ts',
    'packages/platform/src/platform/owned-line-process.ts',
    'packages/worker/src/runtime/environment.ts',
    'packages/platform/src/windows-logon-registry.ts',
    'packages/platform/src/runtime/process-table.ts',
    'packages/platform/src/platform/process-table.ts',
    'packages/worker/src/adapters/runtime-invocation.ts',
    'packages/worker/src/adapters/detect-outcome.ts',
    'packages/worker/src/util/async-queue.ts',
  ]) assert.ok(selectImpact([path]).families.includes('opencode-real-windows'), path);
});

test('the shared runtime helpers select every runtime and platform family that depends on them', () => {
  const expected = ['adapter-lifecycle-smoke', 'agy-real-windows', 'credential-isolation-audit', 'execution-recovery-native', 'opencode-real-windows', 'runtime-contract'];
  for (const path of [
    'packages/worker/src/runtime/acp-terminal-host.ts',
    'packages/worker/src/runtime/credential-redactor.ts',
    'packages/worker/src/runtime/json-record.ts',
    'packages/worker/src/runtime/query-deadline.ts',
    'packages/worker/src/runtime/redact-text.ts',
    'packages/platform/src/platform/json-record.ts',
    'packages/platform/src/platform/pipe-close.ts',
    'packages/platform/src/platform/process-table.ts',
  ]) {
    assert.equal(existsSync(new URL(path, root)), true, path);
    const { families } = selectImpact([path]);
    assert.deepEqual(expected.filter(family => !families.includes(family)), [], path);
  }
  const platformOwners = [
    ['packages/platform/src/platform/win32-job-object.ts', ['windows-client']],
    ['packages/platform/src/platform/scratch.ts', ['windows-client']],
    ['packages/platform/src/platform/sdk-reserved-helper-host.ts', ['packageability-smoke', 'packaging-consistency']],
    ['packages/platform/src/platform/os-credential-entry.ts', ['credential-isolation-audit']],
    ['packages/platform/src/platform/win32-credential-api.ts', ['credential-isolation-audit']],
    ['packages/platform/src/platform/scratch-held-login.ts', ['credential-isolation-audit']],
  ];
  for (const [path, required] of platformOwners) {
    assert.equal(existsSync(new URL(path, root)), true, path);
    const { families } = selectImpact([path]);
    assert.deepEqual(required.filter(family => !families.includes(family)), [], path);
  }
});

test('an api-surface path outside the generated files and an unknown API owner fail closed', () => {
  assert.throws(() => selectImpact(['api-surface/README.md']), /reviewed CI mapping required/i);
  assert.throws(() => selectImpact(['api-surface/other.md']), /reviewed CI mapping required/i);
  const cwd = mkdtempSync(join(tmpdir(), 'ci-unknown-owner-'));
  try {
    mkdirSync(join(cwd, 'api-surface'));
    const entries = join(cwd, 'api-surface/entries.json');
    writeFileSync(entries, '{}');
    writeFileSync(join(cwd, 'api-surface/README.md'), '# restored\n');
    assert.throws(() => selectImpact(['api-surface/README.md'], { cwd }), /reviewed CI mapping required/i);
    const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(git('init').status, 0);
    assert.equal(git('add', '.').status, 0);
    assert.equal(git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'base').status, 0);
    const base = git('rev-parse', 'HEAD').stdout.trim();
    writeFileSync(entries, JSON.stringify({ '@byok-sdk/unknown': {} }));
    assert.throws(() => selectImpact(['api-surface/entries.json'], { cwd, base }), /reviewed CI mapping required/i);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('vendored npm runtime manifests and locks select the runtime contract matrix', () => {
  for (const runtime of ['dsh', 'claude', 'codex', 'grok', 'opencode1', 'opencode2']) {
    for (const file of ['package.json', 'package-lock.json']) {
      const path = `scripts/ci/vendor/npm-runtimes/${runtime}/${file}`;
      const impact = selectImpact([path]);
      assert.deepEqual(impact.files, [path]);
      assert.ok(impact.families.includes('runtime-contract'), path);
    }
  }
});

test('owned helper build scripts keep release packaging qualification', () => {
  for (const path of ['packages/platform/scripts/build-agent-memory-helper.mjs', 'packages/platform/scripts/check-agent-memory-helper-build.mjs', 'packages/platform/scripts/agent-memory-helper-source.mjs']) {
    const families = selectImpact([path]).families;
    for (const id of ['npm-release-pack', 'agent-memory-helper', 'agent-memory-helper-non-darwin']) assert.ok(families.includes(id), `${path}: ${id}`);
  }
});

// Each test file and script that a family job runs must select that family.
// The job steps are read from ci.yml, whatever their shell. The registered
// families run complete workspace suites chosen by package membership, not by
// owned paths.
const suiteFamilies = new Set(['build-test', 'macos-client', 'dataplane']);
// Job inputs and run-step paths that do not have to select the family, each
// with its reason. Each entry must still occur in its job.
const registeredJobInputs = {
  'agent-memory-helper': {
    'packages/platform/dist/native/agent-memory-fs/win32-x64.exe': 'build output that the Windows junction smoke runs',
  },
  desktop: {
    'packages/platform/dist/index.js': 'platform build output that the #1803 D0 Secret Service probe imports',
    'examples/desktop-bot-app/dist/host/host.cjs': 'the build:host output that the #1811 Host bundle smoke starts',
    'examples/desktop-bot-app/scripts/package/appimage-runtime-notice.txt': 'reviewed source pin and licenses read by the static runtime build and packaging',
    'packages/platform/scripts/build-agent-memory-helper.mjs': 'build:agent-memory-helper stages the helper binaries this job packages; a change to it runs the helper and pack families',
    'packages/platform/scripts/check-agent-memory-helper-build.mjs': 'build:agent-memory-helper stages the helper binaries this job packages; a change to it runs the helper and pack families',
  },
  'packageability-smoke': {
    'packages/platform/scripts/build-agent-memory-helper.mjs': 'build:agent-memory-helper stages the helper binaries this job packages; a change to it runs the helper and pack families',
    'packages/platform/scripts/check-agent-memory-helper-build.mjs': 'build:agent-memory-helper stages the helper binaries this job packages; a change to it runs the helper and pack families',
    'templates/packaging/${{ matrix.recipe }}/smoke-test.sh': 'one smoke per recipe under templates/packaging/',
  },
  'packaging-consistency': {
    'packages/platform/scripts/build-agent-memory-helper.mjs': 'build:agent-memory-helper stages the helper binaries this job packages; a change to it runs the helper and pack families',
    'packages/platform/scripts/check-agent-memory-helper-build.mjs': 'build:agent-memory-helper stages the helper binaries this job packages; a change to it runs the helper and pack families',
  },
  'runtime-contract': { 'packages/worker/src/__tests__/runtime-contract/${{ matrix.runtime }}.contract.ts': 'one contract per runtime under src/__tests__/runtime-contract/' },
};
test('family owners cover every test file and script their CI job runs', () => {
  const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  const dirOf = name => Object.keys(workspaceGraph).find(dir => workspaceGraph[dir].name === name);
  const scriptsOf = dir => JSON.parse(readFileSync(new URL(`${dir ? `${dir}/` : ''}package.json`, root), 'utf8')).scripts;
  const unchecked = Object.keys(registeredJobInputs).filter(family => suiteFamilies.has(family) || !knownFamilies.includes(family));
  assert.deepEqual(unchecked, []);
  const repoPath = /(?<![\w./$-])((?:packages|examples|templates|scripts)\/(?:[\w./-]|\$\{\{[^}]*\}\})+)/;
  let checked = 0;
  for (const family of knownFamilies.filter(id => !suiteFamilies.has(id))) {
    const start = workflow.indexOf(`\n  ${family}:\n`);
    assert.ok(start >= 0, family);
    const next = workflow.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    const steps = workflow.slice(start, next < 0 ? undefined : start + 1 + next)
      .split('\n').filter(line => !/^\s*#/.test(line)).join('\n').split(/\n {6}- /).slice(1);
    const inputs = [];
    const named = [];
    for (const step of steps) {
      const lines = step.split('\n');
      const at = lines.findIndex(line => /^(?: {8})?run: /.test(line));
      if (at < 0) continue;
      const body = [lines[at].replace(/^\s*run: /, '')];
      for (const line of lines.slice(at + 1)) { if (line && !/^ {9}/.test(line)) break; body.push(line); }
      const run = body.join('\n').replace(/[`\\]\r?\n\s*/g, ' ');
      // A command that names a repo path is a job input; any other path the step names must be registered.
      const captured = new Set();
      for (const match of run.matchAll(/bun run (?:--filter (\S+) |--cwd (\S+) )?(test|[a-z]+:[a-z-]+)(?=\s|$)(?: --([^\n]*))?/g)) {
        const dir = match[2] ?? (match[1] && dirOf(match[1]));
        assert.ok(dir || !match[1], match[0]);
        assert.ok(dir || match[3] !== 'test', `${family}: ${match[0]} runs every workspace suite`);
        if (match[2]) captured.add(match[2]);
        const files = [...(match[4] ?? '').matchAll(/(?:\$\{\{[^}]*\}\}|\S)+/g)].map(([arg]) => arg.replace(/^["']|["')]+$/g, '')).filter(arg => /\.[cm]?[jt]s$/.test(arg));
        const own = files.map(file => `${dir}/${file}`);
        if (match[3] === 'test') own.push(...(files.length ? [] : [`${dir}/src/suite-probe.ts`]));
        else {
          const script = scriptsOf(dir)[match[3]];
          assert.ok(script, `${family}: ${match[0]} names no package script`);
          for (const path of script.matchAll(/(?:node|bun) ((?:packages|examples|templates|scripts)\/[\w./-]+\.mjs)/g)) own.push(dir ? `${dir}/${path[1]}` : path[1]);
          assert.ok(own.length > 0, `${family}: ${match[0]} runs no checkable file`);
        }
        inputs.push(...own);
      }
      for (const [, path] of run.matchAll(/(?:node|bun) ((?:packages|examples|templates|scripts)\/[\w./-]+\.mjs)/g)) { inputs.push(path); captured.add(path); }
      for (const [, path] of run.matchAll(/(?:^|\bbash )((?:packages|examples|templates|scripts)\/(?:[\w./-]|\$\{\{[^}]*\}\})+\.sh)/g)) { inputs.push(path); captured.add(path); }
      for (const [, path] of run.matchAll(/\bpwsh\b[^\n]*? -File (\S+)/g)) inputs.push(path);
      if (/\bcargo (?:test|nextest run)\b/.test(run)) {
        const directory = /^ {8}working-directory: (\S+)$/m.exec(step);
        assert.ok(directory, `${family}: a cargo test step names no working-directory`);
        inputs.push(`${directory[1]}/src/suite-probe.rs`);
        for (const [, cfg] of run.matchAll(/--config-file\s+(\S+)/g)) {
          inputs.push(posix.normalize(`${directory[1]}/${cfg}`));
        }
      }
      for (const [, path] of run.matchAll(new RegExp(repoPath, 'g'))) {
        if (!captured.has(path)) named.push(path);
      }
    }
    assert.ok(inputs.length > 0, `${family}: no job input checked`);
    const registered = registeredJobInputs[family] ?? {};
    for (const path of named) assert.ok(path in registered, `${family} names ${path} in a run step that no job input pattern reads; register it`);
    for (const input of new Set(inputs)) {
      if (input in registered) continue;
      assert.ok(!/[$*]|\/$/.test(input), `${family} runs ${input}, which names no single path; register it`);
      assert.ok(selectImpact([input]).families.includes(family), `${family} runs ${input} but a change to it does not select ${family}`);
      checked++;
    }
    for (const input of Object.keys(registered)) assert.ok(inputs.includes(input) || named.includes(input), `${family} no longer runs registered ${input}`);
  }
  assert.ok(checked >= 30, `only ${checked} job inputs checked`);
});

test('no routine selection ever includes the complete test suite', () => {
  const tracked = spawnSync('git', ['ls-files'], { cwd: fileURLToPath(root), encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const selectable = tracked.filter(path => { try { selectImpact([path]); return true; } catch { return false; } });
  assert.ok(selectable.length > 1000);
  const all = selectImpact(selectable);
  assert.ok(!all.families.includes('build-test'));
  assert.notDeepEqual(all.families, [...knownFamilies].sort());
});

test('portable keys and protocol changes run the core QuickJS gate', () => {
  for (const path of ['examples/desktop-bot-app/src/keys/model-route.ts', 'examples/desktop-bot-app/src/reports/layout/report-layout.ts']) {
    assert.ok(selectImpact([path]).dirs.includes('packages/wire'), path);
  }
});

test('shared protocol changes propagate through multiple dependency levels', () => {
  const impact = selectImpact(['packages/wire/src/task.ts']);
  for (const dir of ['packages/host', 'packages/device', 'packages/store', 'packages/bot-collaboration']) assert.ok(impact.dirs.includes(dir), dir);
  assert.ok(impact.families.includes('dataplane'));
  assert.ok(!impact.dirs.includes('packages/market-data'));
});

test('isolated example changes do not select unrelated native families', () => {
  assert.deepEqual(selectImpact(['examples/codex-interaction-host/src/index.ts']).dirs, ['examples/codex-interaction-host']);
  assert.deepEqual(selectImpact(['examples/codex-interaction-host/src/index.ts']).families, []);
});

test('schema, native memory and SEA changes retain relevant qualification', () => {
  const schema = selectImpact(['packages/store/migrations/0010.sql']);
  assert.ok(schema.families.includes('dataplane'));
  assert.ok(schema.families.includes('release-pack-migrate'));
  for (const path of ['packages/platform/native/agent-memory-fs/src/main.rs', 'templates/packaging/sea/build.sh', 'examples/packaging/src/index.ts']) {
    const impact = selectImpact([path]);
    assert.ok(impact.families.includes('packageability-smoke'));
    assert.ok(impact.families.includes('npm-release-pack'));
  }
  for (const path of ['packages/cli/src/pi-provider-launcher-core.ts', 'packages/cli/src/pi-projection-windows.test.ts', 'packages/device/src/fixtures/acl-evidence-budget.ts']) {
    assert.ok(selectImpact([path]).families.includes('npm-release-pack'), path);
  }
});

test('the removed Windows memory workflow selects the families that run its checks', () => {
  assert.deepEqual(selectImpact(['.github/workflows/agent-memory-windows.yml']).families, ['agent-memory-helper', 'agent-memory-helper-non-darwin']);
});

test('the native canary validates the current different-workspace refusal', () => {
  const refusal = { phase: 'start', retry: 'non-retryable', message: 'session resumes it only there' };
  assert.equal(isCwdRefusal(refusal), true);
  for (const invalid of [null, 'error', { ...refusal, phase: 'run' }, { ...refusal, retry: 'retryable' },
    { ...refusal, message: 'unrelated error' }, { ...refusal, message: undefined },
    { phase: 'start', category: 'authority', message: refusal.message }]) {
    assert.equal(isCwdRefusal(invalid), false);
  }
});

test('the operator-only OpenCode canary selects a built client without admitting sibling scripts', () => {
  const path = 'scripts/qualification/opencode-native-canary.ts';
  const plan = selectImpact([path]);
  assert.ok(plan.dirs.includes('packages/device'));
  assert.equal(needsBuild(plan), true);
  assert.throws(() => selectImpact(['scripts/qualification/unreviewed.ts']), /reviewed CI mapping required/i);
});

test('unknown, broad policy/dependency inputs and malformed paths fail closed', () => {
  for (const path of ['bun.lock', 'package.json', 'packages/worker/package.json', 'api-surface/entries.json', '.github/workflows/unreviewed.yml', 'packages/new/src/index.ts', 'packages/worker/vendor/new.js', 'scripts/release/pg-unreviewed-smoke.mjs', 'other/a.md', '../README.md', './README.md', '/README.md', 'docs//a.md', 'docs/../README.md', 'docs/a\nb.md', 'docs\\a.md', '', null]) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required|requires exact CI_BASE/i, String(path));
  }
  for (const paths of [[], null, {}, 'README.md']) assert.throws(() => selectImpact(paths), /reviewed CI mapping required|requires exact CI_BASE/i);
  assert.throws(() => selectImpact(['README.md', 'unknown']), /reviewed CI mapping required|requires exact CI_BASE/i);
});

// #649: the owner reviewed exactly these release script paths for 0.28.2.
test('reviewed release scripts select the tests and the jobs that run them', () => {
  const tracked = new Set(spawnSync('git', ['ls-files'], { cwd: fileURLToPath(root), encoding: 'utf8' }).stdout.split('\n').filter(Boolean));
  const scripts = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).scripts;
  assert.deepEqual(Object.keys(reviewedScripts).sort(), [
    'scripts/api-surface/byok-rust-api.tsv',
    'scripts/api-surface/check-api-surface.mjs', 'scripts/api-surface/check-api-surface.test.mjs',
    'scripts/api-surface/check-version-authority.mjs', 'scripts/api-surface/check-version-authority.test.mjs',
    'scripts/api-surface/entry-closure.mjs', 'scripts/api-surface/entry-closure.test.mjs', 'scripts/api-surface/module-scan.mjs',
    'scripts/api-surface/public-name-map.mjs', 'scripts/api-surface/public-name-map.tsv',
    'scripts/architecture/byok-rust-architecture.toml', 'scripts/architecture/dependency-baseline.json', 'scripts/architecture/dependency-graph.mjs', 'scripts/architecture/dependency-graph.test.mjs',
    'scripts/architecture/package-directions-baseline.json', 'scripts/architecture/package-directions.mjs', 'scripts/architecture/package-homes.mjs',
    'scripts/ci/with-secret-service.sh',
    'scripts/docs/device-setup.mjs', 'scripts/docs/device-setup.test.mjs',
    'scripts/public-packages.mjs',
    'scripts/release/beta-release.test.mjs', 'scripts/release/check-package-graph.mjs', 'scripts/release/check-retired-identities.mjs',
    'scripts/release/check-upgrade-manifest.mjs', 'scripts/release/check-upgrade-manifest.test.mjs',
    'scripts/release/execution-submit-smoke.mjs',
    'scripts/release/install-graph.mjs',
    'scripts/release/node-next-consumer-probe.mjs',
    'scripts/release/pack-and-smoke.mjs',
    'scripts/release/pack-and-smoke.test.mjs',
    'scripts/release/packaging-plugin-smoke.mjs',
    'scripts/release/packed-examples.mjs',
    'scripts/release/pg-migrate-smoke.mjs',
    'scripts/release/pi-launcher-smoke.mjs',
    'scripts/release/pi-runtime-identity.mjs',
    'scripts/release/publish-recovery.test.mjs', 'scripts/release/publish.mjs', 'scripts/release/publish.test.mjs', 'scripts/release/published-store-paths.mjs', 'scripts/release/registry-contract.mjs', 'scripts/release/registry-npm.test.mjs', 'scripts/release/registry-readback.mjs',
    'scripts/release/upgrade-manifest/dts-surface.mjs', 'scripts/release/upgrade-manifest/history.mjs', 'scripts/release/upgrade-manifest/manifest.mjs',
    'scripts/release/upgrade-manifest/next.mjs', 'scripts/release/upgrade-manifest/snapshot.mjs',
  ]);
  for (const [path, { tests, families = [] }] of Object.entries(reviewedScripts)) {
    assert.ok(tracked.has(path), `reviewed path is not tracked: ${path}`);
    assert.deepEqual(selectImpact([path]), {
      dirs: [], files: [path], families: sorted(families), reason: families.length ? 'impacted' : 'root-ci-scripts',
    });
    if (path.endsWith('.test.mjs')) assert.ok(tests.includes(path), `${path} must run itself`);
    for (const file of tests) {
      assert.ok(tracked.has(file) && scripts['test:scripts'].includes(file), `${path}: ${file} must be a tracked test:scripts file`);
      if (file !== path) {
        const source = readFileSync(new URL(file, root), 'utf8');
        if (path === 'scripts/api-surface/module-scan.mjs' && file === 'scripts/api-surface/check-api-surface.test.mjs') {
          assert.ok(source.includes('check-api-surface.mjs'));
          assert.ok(readFileSync(new URL('scripts/api-surface/check-api-surface.mjs', root), 'utf8').includes('entry-closure.mjs'));
          assert.ok(readFileSync(new URL('scripts/api-surface/entry-closure.mjs', root), 'utf8').includes('module-scan.mjs'));
        } else if (path === 'scripts/release/upgrade-manifest/dts-surface.mjs' && file === 'scripts/api-surface/check-api-surface.test.mjs') {
          assert.ok(source.includes('check-api-surface.mjs'));
          assert.ok(readFileSync(new URL('scripts/api-surface/check-api-surface.mjs', root), 'utf8').includes('dts-surface.mjs'));
        } else assert.ok(source.includes(path.split('/').pop()), `${file} does not run ${path}`);
      }
    }
  }
  assert.deepEqual(reviewedScripts['scripts/api-surface/entry-closure.mjs'], { tests: ['scripts/api-surface/entry-closure.test.mjs'], install: true, families: ['npm-release-pack'] });
  assert.deepEqual(selectImpact(['scripts/api-surface/entry-closure.mjs']).families, ['npm-release-pack']);
  assert.deepEqual(selectImpact(['scripts/api-surface/entry-closure.test.mjs']).families, []);
  assert.deepEqual(reviewedScripts['scripts/api-surface/module-scan.mjs'], {
    tests: ['scripts/api-surface/check-api-surface.test.mjs', 'scripts/api-surface/entry-closure.test.mjs'], install: true, families: ['agent-memory-helper', 'dataplane', 'npm-release-pack', 'packed-examples', 'release-pack-migrate'],
  });
  assert.deepEqual(reviewedScripts['scripts/api-surface/entry-closure.test.mjs'], { tests: ['scripts/api-surface/entry-closure.test.mjs'], install: true });
  // pack-and-smoke.mjs selects exactly the family jobs that run it (directly, or via packed-examples.mjs --pack-only).
  assert.equal(scripts['check:release-pack'], 'node scripts/release/pack-and-smoke.mjs');
  assert.match(readFileSync(new URL('scripts/release/packed-examples.mjs', root), 'utf8'), /scripts\/release\/pack-and-smoke\.mjs/);
  const workflow = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
  const runners = knownFamilies.filter(family => {
    const start = workflow.indexOf(`\n  ${family}:\n`);
    assert.ok(start >= 0, family);
    const next = workflow.slice(start + 1).search(/\n  [a-z0-9-]+:\n/);
    return /(?:bun run check:release-pack|node scripts\/release\/(?:pack-and-smoke|packed-examples)\.mjs)(?:\s|$)/.test(workflow.slice(start, next < 0 ? undefined : start + 1 + next));
  });
  assert.deepEqual(selectImpact(['scripts/release/pack-and-smoke.mjs']).families, sorted(runners));
  assert.deepEqual(selectImpact(['scripts/release/node-next-consumer-probe.mjs']).families, sorted(runners));
  assert.ok(runners.includes('npm-release-pack'));
  assert.ok(runners.includes('packed-examples'));
  // Its store-path guard runs inside those same jobs.
  assert.deepEqual(selectImpact(['scripts/release/published-store-paths.mjs']).families, sorted(runners));
});

// #1102: the upgrade-manifest data files run the root script checks and the store tests that read the baseline version; the shipped manifest also packs.
test('upgrade-manifest data files select the script checks and the store suites', () => {
  const storeSuites = ['packages/cli', 'packages/device', 'packages/host'];
  assert.deepEqual(selectImpact(['scripts/release/upgrade-manifest/baseline.json']), {
    dirs: storeSuites, files: ['scripts/release/upgrade-manifest/baseline.json'], families: [], reason: 'impacted',
  });
  assert.deepEqual(selectImpact(['packages/cli/upgrade-manifest.json']), {
    dirs: storeSuites, files: ['packages/cli/upgrade-manifest.json'], families: ['npm-release-pack'], reason: 'impacted',
  });
  assert.throws(() => selectImpact(['scripts/release/upgrade-manifest/other.json']), /reviewed CI mapping required/i);
  // #2928: next-release files select nothing; the Release bookkeeping gate reads them.
  for (const path of ['docs/releases/next/2885.json', 'docs/releases/next/2885.md', 'docs/changelog.d/2885.breaking.md']) {
    assert.deepEqual(selectImpact([path]), { dirs: [], files: [path], families: [], reason: 'docs-only' });
  }
  assert.throws(() => selectImpact(['docs/releases/next/Bad.json']), /reviewed CI mapping required/i);
  // #1316: each archived manifest is admitted by its exact path.
  assert.deepEqual(selectImpact(['packages/cli/upgrade-history/0.57.0-0.57.1.json']), {
    dirs: [], files: ['packages/cli/upgrade-history/0.57.0-0.57.1.json'], families: ['npm-release-pack'], reason: 'impacted',
  });
  assert.throws(() => selectImpact(['packages/cli/upgrade-history/0.42.0-0.42.0.json']), /reviewed CI mapping required/i);
});

// #1102: the store precheck fixtures run the suites of the three inspectors (and their dependents).
test('store precheck fixtures select the server, keys and client suites', () => {
  for (const path of ['scripts/release/fixtures/stores/index.json', 'scripts/release/fixtures/stores/generate.mjs',
    'scripts/release/fixtures/stores/0.43.0/server-sqlite.db',
    'scripts/release/fixtures/stores/main/daemon-store/durable-replicas/fixture/durable-fixture.sqlite']) {
    const { dirs } = selectImpact([path]);
    for (const dir of ['packages/host', 'packages/device', 'packages/cli']) assert.ok(dirs.includes(dir), `${path} selects ${dir}`);
  }
  for (const path of ['scripts/release/fixtures/stores/notes.txt', 'scripts/release/fixtures/stores/next/server-sqlite.db']) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required/i);
  }
});

test('release script siblings outside the reviewed list still fail closed', () => {
  for (const path of ['scripts/release/publish-unreviewed.test.mjs', 'scripts/release/pg-unreviewed-smoke.mjs', 'scripts/release/registry-unreviewed.mjs',
    'scripts/release/nested/publish.mjs', 'scripts/api-surface/check-api-surface.js', 'scripts/api-surface/check-version-authority.js']) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required/i, path);
  }
});

test('selection is deterministic, deduplicated, and uses only known family IDs', () => {
  const paths = ['packages/device/src/a.ts', 'packages/wire/src/b.ts', 'README.md'];
  const selection = selectImpact(paths);
  assert.deepEqual(selection, selectImpact([...paths].reverse().concat(paths)));
  assert.ok(selection.families.every(id => knownFamilies.includes(id)));
  assert.equal(knownFamilies.length, 24);
});

test('CLI accepts JSON stdin and fails closed without an output selection on bad JSON', () => {
  const script = fileURLToPath(new URL('./select-impact.mjs', import.meta.url));
  const good = spawnSync(process.execPath, [script], { input: '["README.md"]', encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
  assert.equal(JSON.parse(good.stdout).reason, 'root-ci-scripts');
  for (const input of ['{', '[]', '["unknown"]']) {
    const bad = spawnSync(process.execPath, [script], { input, encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    assert.equal(bad.stdout, '');
  }
});


test('actual exported migration runner selects installed-tarball upgrade validation', () => {
  const path = 'packages/store/src/migrate.ts';
  assert.match(readFileSync(new URL(path, root), 'utf8'), /export/);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./select-impact.mjs', import.meta.url))], {
    input: JSON.stringify([path]), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  // The hosted example (#793 D2b-1) and its Worker composition (#794 D3) depend on cloud-dataplane, so the graph also selects them.
  assert.deepEqual(plan.dirs, Object.keys(workspaceGraph).filter(dir => dir !== 'packages/market-data').sort());
  assert.deepEqual(plan.families, ['dataplane', 'packed-examples', 'release-pack-migrate']);
});


test('native asset packaging fixtures select their real platform smoke without broad fallback', () => {
  for (const path of ['examples/packaging/native-assets-fixture.ts', 'examples/packaging/native-assets-smoke.mjs']) {
    assert.deepEqual(selectImpact([path]), {
      dirs: ['examples/packaging'], files: [path], families: ['packageability-smoke'], reason: 'impacted',
    });
  }
  for (const path of ['examples/packaging/native-assets-unknown.ts', 'examples/packaging/unreviewed-smoke.mjs']) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required/i);
  }
});


// #1104: the packaging consistency lane runs on the paths it bundles and qualifies, and nowhere else.
test('the embedded Host packaging paths select the packaging consistency lane', () => {
  for (const path of ['examples/packaging/embedded-host-fixture.ts', 'examples/packaging/embedded-host-smoke.mjs', 'examples/packaging/fake-acp-cli.ts', 'examples/packaging/bundle-import-meta.test.ts']) {
    const impact = selectImpact([path]);
    assert.ok(impact.families.includes('packaging-consistency') && impact.dirs.includes('examples/packaging'), path);
  }
  assert.deepEqual(selectImpact(['examples/packaging/vitest.config.ts']).families, ['packageability-smoke']);
  for (const path of ['packages/cli/src/adapters/packaging.ts', 'packages/worker/src/adapters/npm-child.ts', 'packages/worker/src/adapters/npm-acp/driver.ts',
    'packages/worker/src/adapters/opencode/relay.mjs', 'packages/device/src/sdk-distribution-bins.json', 'packages/worker/src/adapters/pi/runtime-assets.ts',
    'packages/worker/src/adapters/pi/jiti-seed.mjs', 'packages/cli/src/pi-provider-launcher-core.ts']) assert.ok(selectImpact([path]).families.includes('packaging-consistency'), path);
  // #1927: the seed generator is a reviewed client build input that also gates the release pack.
  const seed = selectImpact(['packages/worker/scripts/build-pi-jiti-seed.mjs']);
  assert.ok(seed.dirs.includes('packages/device') && seed.families.includes('npm-release-pack') && seed.families.includes('packaging-consistency'), JSON.stringify(seed));
  // #2332: the journal worker source ships inside every client bundle and compiled launcher.
  const worker = selectImpact(['packages/device/scripts/journal-worker-source.ts']);
  for (const family of ['npm-release-pack', 'packageability-smoke', 'execution-recovery-native']) assert.ok(worker.dirs.includes('packages/device') && worker.families.includes(family), JSON.stringify(worker));
  // Package membership alone never selects it: the bundle test in the example suite guards every SDK source change.
  for (const path of ['packages/device/src/daemon/task-runner.ts', 'packages/host/src/server.ts', 'examples/packaging/launcher.ts']) {
    assert.ok(!selectImpact([path]).families.includes('packaging-consistency'), path);
    if (path.startsWith('packages/device/')) assert.ok(selectImpact([path]).dirs.includes('examples/packaging'), path);
  }
  assert.throws(() => selectImpact(['examples/packaging/embedded-host-other.ts']), /reviewed CI mapping required/i);
});

test('SQLite packaging fixtures select only their reviewed packaging owner', () => {
  for (const path of ['examples/packaging/sqlite-fixture.ts', 'examples/packaging/sqlite-smoke.mjs']) {
    assert.deepEqual(selectImpact([path]), {
      dirs: ['examples/packaging'], files: [path], families: ['packageability-smoke'], reason: 'impacted',
    });
  }
  for (const path of ['examples/packaging/sqlite-unknown.ts', 'examples/packaging/sqlite-smoke-extra.mjs',
    'examples/packaging/nested/sqlite-fixture.ts']) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required/i);
  }
});

test('gate packaging fixtures select only their reviewed packaging owner (#1149)', () => {
  for (const path of ['examples/packaging/gate-fixture.ts', 'examples/packaging/gate-smoke.mjs']) {
    assert.deepEqual(selectImpact([path]), {
      dirs: ['examples/packaging'], files: [path], families: ['packageability-smoke'], reason: 'impacted',
    });
  }
  assert.throws(() => selectImpact(['examples/packaging/gate-unknown.ts']), /reviewed CI mapping required/i);
});

test('#793 O5: a direct hosted example path selects that example, its Worker composition (#794 D3) and the dataplane/packed-examples families', () => {
  for (const path of ['examples/hosted-bot-collaboration/src/k8-entry.test.ts', 'examples/hosted-bot-collaboration/vitest.config.ts']) {
    assert.deepEqual(selectImpact([path]), { dirs: ['examples/hosted-bot-collaboration', 'examples/hosted-bot-collaboration-worker'], files: [path],
      families: ['dataplane', 'packed-examples'], reason: 'impacted' });
  }
});

test('#794 D3: a direct Worker example path selects only that example and the dataplane/packed-examples families', () => {
  for (const path of ['examples/hosted-bot-collaboration-worker/src/worker.ts', 'examples/hosted-bot-collaboration-worker/src/wrangler.json',
    'examples/hosted-bot-collaboration-worker/vitest.config.ts']) {
    assert.deepEqual(selectImpact([path]), { dirs: ['examples/hosted-bot-collaboration-worker'], files: [path], families: ['dataplane', 'packed-examples'], reason: 'impacted' });
  }
  assert.throws(() => selectImpact(['examples/hosted-bot-collaboration-worker/wrangler.json']), /reviewed CI mapping required/i);
});

test('the Codex helper loopback and MCP hub comparison select client checks without admitting arbitrary scripts', () => {
  for (const path of ['packages/worker/scripts/codex-reserved-mcp-loopback.mjs', 'packages/device/scripts/codex-mcp-hub-comparison.mjs']) {
    assert.deepEqual(selectImpact([path]), {
      ...selectImpact(['packages/worker/scripts/codex-app-server-real.mjs']), files: [path],
    });
  }
  assert.throws(() => selectImpact(['packages/device/scripts/unreviewed-codex-loopback.mjs']), /reviewed CI mapping required/i);
});

test('the #1022 task events route selects only examples/basic', () => {
  for (const path of ['examples/basic/task-events-route.ts', 'examples/basic/task-events-route.test.ts']) {
    assert.deepEqual(selectImpact([path]).dirs, ['examples/basic'], path);
  }
  assert.throws(() => selectImpact(['examples/basic/task-events-other.ts']));
});

test('the example page and its DOM test select only examples/basic (#1036)', () => {
  for (const path of ['examples/basic/public/index.html', 'examples/basic/page-runtimes.test.ts']) {
    assert.deepEqual(selectImpact([path]).dirs, ['examples/basic'], path);
  }
  assert.throws(() => selectImpact(['examples/basic/public/other.html']));
});

test('wire v4 (#925) reviewed paths select only their owners', () => {
  assert.deepEqual(selectImpact(['examples/packaging/launcher.ts']).families, ['packageability-smoke']);
  assert.ok(selectImpact(['examples/packaging/launcher.ts']).dirs.includes('examples/packaging'));
  for (const path of ['examples/basic/quickstart-smoke.test.ts', 'examples/basic/server.ts', 'examples/basic/clarification.ts', 'examples/basic/goal-btw.ts',
    'examples/basic/clarification-store.ts', 'examples/basic/goal-btw-store.ts']) {
    assert.deepEqual(selectImpact([path]).dirs, ['examples/basic'], path);
  }
  for (const path of ['packages/cli/scripts/fixtures/packed-cli-mcp-codex.mjs']) {
    assert.ok(selectImpact([path]).dirs.includes('packages/device'), path);
  }
  assert.ok(selectImpact(['packages/cli/scripts/fixtures/packed-cli-mcp-codex.mjs']).families.includes('npm-release-pack'));
  for (const path of ['templates/service/README.md', 'examples/byok-mcp-server/docs/hermes.md']) {
    assert.deepEqual(selectImpact([path]), { dirs: [], files: [path], families: [], reason: 'docs-only' }, path);
  }
  for (const path of ['templates/service/notes.md', 'examples/byok-mcp-server/docs/nested/hermes.md', 'scripts/integration/other.test.ts']) {
    assert.throws(() => selectImpact([path]), /reviewed CI mapping required/i, path);
  }
});

// #1030: the shared vitest globalSetup reruns every consumer suite and every family with a windows-latest vitest leg.
test('scripts/vitest/tmp-root.mjs selects every workspace that uses it and every Windows vitest leg', () => {
  const consumers = spawnSync('git', ['grep', '-l', 'scripts/vitest/tmp-root.mjs', '--', 'packages/*/vitest.config.ts', 'examples/*/vitest.config.ts'],
    { cwd: fileURLToPath(root), encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(file => file.slice(0, -'/vitest.config.ts'.length)).sort();
  assert.deepEqual([...vitestTmpRootConsumers].sort(), consumers);
  const plan = selectImpact(['scripts/vitest/tmp-root.mjs']);
  for (const dir of consumers) assert.ok(plan.dirs.includes(dir), dir);
  assert.deepEqual(plan.families, ['adapter-lifecycle-smoke', 'agent-memory-helper', 'dataplane', 'ipc-smoke',
    'npm-release-pack', 'packageability-smoke', 'packed-examples', 'windows-client']);
  assert.deepEqual(selectImpact(['scripts/vitest/tmp-root.test.mjs']),
    { dirs: [], files: ['scripts/vitest/tmp-root.test.mjs'], families: [], reason: 'root-ci-scripts' });
  assert.match(readFileSync(new URL('scripts/ci/run-targeted.mjs', root), 'utf8'), /extraTests\.push\('scripts\/vitest\/tmp-root\.test\.mjs'\)/);
  assert.throws(() => selectImpact(['scripts/vitest/other.mjs']), /reviewed CI mapping required/i);
});

// #1030: only the Windows client job exercises the 8.3, letter-case and junction branches of the path fold.
test('the configured path fold selects the client suite and the Windows client job', () => {
  // dataplane comes from cloud-dataplane depending on the client.
  assert.deepEqual(selectImpact(['packages/platform/src/util/fold-name-aliases.ts']).families, ['dataplane', 'packed-examples', 'windows-client']);
  assert.ok(selectImpact(['packages/platform/src/util/fold-name-aliases.ts']).dirs.includes('packages/device'));
});


test('the todo build config selects the client build that runs it', () => {
  // check-adapters-entry.mjs --build-todo runs tsup.todo.config.ts in the client build.
  const runner = selectImpact(['packages/worker/scripts/check-adapters-entry.mjs']);
  const todo = selectImpact(['packages/worker/tsup.todo.config.ts']);
  assert.deepEqual(todo, { ...runner, files: todo.files });
  assert.ok(todo.dirs.includes('packages/device'));
  assert.ok(todo.families.includes('npm-release-pack'));
});

test('reviewed M package build configs keep owner consumers and packed artifacts, not adjacent unknown configs', () => {
  for (const owner of ['store', 'host', 'wire', 'kernel', 'testkit', 'watch-worker']) {
    const path = `packages/${owner}/tsup.config.ts`;
    const plan = selectImpact([path]);
    const ownerScope = selectImpact([`packages/${owner}/tsconfig.json`]);
    assert.deepEqual(plan.dirs, ownerScope.dirs, path);
    assert.deepEqual(plan.families, sorted(new Set([...ownerScope.families, 'npm-release-pack'])), path);
    assert.throws(() => selectImpact([`packages/${owner}/tsup.unreviewed.config.ts`]), /reviewed CI mapping required/i);
    assert.throws(() => selectImpact([`packages/${owner}/tsup.config.mjs`]), /reviewed CI mapping required/i);
  }
  assert.throws(() => selectImpact(['packages/device/tsup.other.config.ts']), /reviewed CI mapping required/i);
  assert.throws(() => selectImpact(['packages/unreviewed/tsup.config.ts']), /reviewed CI mapping required/i);
});


test('device setup guide selects schema/example admission and generator checks', () => {
  assert.ok(selectImpact(['docs/device-setup.md']).dirs.includes('packages/device'));
  for (const path of ['scripts/docs/device-setup.mjs', 'scripts/docs/device-setup.test.mjs']) {
    assert.deepEqual(reviewedScripts[path].tests, ['scripts/docs/device-setup.test.mjs']);
  }
});

test('#3088/#3092: mobile remote app and keychain nshm paths select root CI checks without desktop fan-out', () => {
  for (const path of [
    'examples/mobile-remote-app/.gitignore',
    'examples/mobile-remote-app/nsh.json',
    'examples/mobile-remote-app/nsh.lock',
    'examples/mobile-remote-app/capabilities.expected.json',
    'examples/mobile-remote-app/tsconfig.json',
    'examples/mobile-remote-app/App.tsx',
    'examples/mobile-remote-app/scripts/verify-keychain.test.mjs',
    'examples/mobile-remote-app/device/phone-shell.test.tsx',
    'examples/mobile-remote-app/src/App.test.tsx',
    'examples/mobile-remote-app/src/theme/brand.ts',
    'examples/mobile-remote-app/src/platform/keychain.ts',
    'examples/mobile-remote-app/src/platform/keychain.test.tsx',
    'examples/mobile-remote-app/src/platform/qr.ts',
    'examples/mobile-remote-app/src/transport/client.ts',
    'examples/mobile-remote-app/src/transport/transport.test.tsx',
    'examples/mobile-remote-app/src/shell/PhoneShell.tsx',
    'examples/mobile-remote-app/src/screens/PairScreen.tsx',
    'examples/mobile-remote-app/ext/byok-keychain/Cargo.toml',
    'examples/mobile-remote-app/ext/byok-keychain/Cargo.lock',
    'examples/mobile-remote-app/ext/byok-keychain/rust-toolchain.toml',
    'examples/mobile-remote-app/ext/byok-keychain/src/lib.rs',
    'examples/mobile-remote-app/ext/byok-keychain/src/ios.rs',
    'examples/mobile-remote-app/ext/byok-keychain/src/android.rs',
  ]) {
    assert.deepEqual(selectImpact([path]), {
      dirs: [], files: [path], families: [], reason: 'root-ci-scripts',
    }, path);
  }
  assert.equal(needsBuild({ dirs: [], files: ['examples/mobile-remote-app/App.tsx'], families: [] }), true);
  for (const path of [
    'examples/mobile-remote-app/other.json',
    'examples/mobile-remote-app/ext/byok-keychain/build.rs',
    'examples/mobile-remote-app/ext/other/src/lib.rs',
  ]) {
    assert.throws(() => selectImpact([path]), /Reviewed CI mapping required/i, path);
  }
});

test('release-publish workflow and c07 runtime-record rejection fixtures select their owners', () => {
  assert.deepEqual(selectImpact(['.github/workflows/release-publish.yml']), {
    dirs: [], files: ['.github/workflows/release-publish.yml'], families: [], reason: 'root-ci-scripts',
  });
  assert.deepEqual(selectImpact(['plans/plan-20261014-399-retention.md']), {
    dirs: [], files: ['plans/plan-20261014-399-retention.md'], families: [], reason: 'docs-only',
  });
  const c07 = selectImpact(['tests/fixtures/c07-runtime-record/rejections.v1.json']);
  assert.ok(c07.dirs.includes('packages/device'));
});

test('deleted files from a retired private example workspace or retired integration scripts pass with base while unmapped live paths fail closed', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-retired-example-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(git('init').status, 0);
  mkdirSync(join(cwd, 'examples/retired-demo/src'), { recursive: true });
  mkdirSync(join(cwd, 'examples/public-demo/src'), { recursive: true });
  mkdirSync(join(cwd, 'examples/live-unmapped/src'), { recursive: true });
  mkdirSync(join(cwd, 'scripts/integration/fixtures'), { recursive: true });
  writeFileSync(join(cwd, 'examples/retired-demo/package.json'), JSON.stringify({ name: '@byok-sdk/example-retired-demo', private: true }));
  writeFileSync(join(cwd, 'examples/retired-demo/src/index.ts'), 'export const demo = 1;\n');
  writeFileSync(join(cwd, 'examples/public-demo/package.json'), JSON.stringify({ name: '@byok-sdk/example-public-demo', private: false }));
  writeFileSync(join(cwd, 'examples/public-demo/src/index.ts'), 'export const demo = 2;\n');
  writeFileSync(join(cwd, 'examples/live-unmapped/src/index.ts'), 'export const live = 1;\n');
  writeFileSync(join(cwd, 'scripts/integration/fixtures/old-daemon.ts'), 'export {};\n');
  writeFileSync(join(cwd, 'scripts/integration/old-recovery.test.ts'), 'export {};\n');
  assert.equal(git('add', '.').status, 0);
  assert.equal(git('-c', 'user.name=CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'base').status, 0);
  const base = git('rev-parse', 'HEAD').stdout.trim();

  rmSync(join(cwd, 'examples/retired-demo'), { recursive: true, force: true });
  rmSync(join(cwd, 'examples/public-demo'), { recursive: true, force: true });
  rmSync(join(cwd, 'scripts/integration'), { recursive: true, force: true });

  const retiredPaths = [
    'examples/retired-demo/package.json',
    'examples/retired-demo/src/index.ts',
    'scripts/integration/fixtures/old-daemon.ts',
    'scripts/integration/old-recovery.test.ts',
  ];
  assert.deepEqual(selectImpact(retiredPaths, { base, cwd }), {
    dirs: [], files: sorted(retiredPaths), families: [], reason: 'root-ci-scripts',
  });
  assert.throws(
    () => selectImpact(['examples/retired-demo/src/index.ts'], { cwd }),
    /Reviewed CI mapping required/i,
  );
  assert.throws(
    () => selectImpact(['examples/public-demo/src/index.ts'], { base, cwd }),
    /Reviewed CI mapping required/i,
  );
  assert.throws(
    () => selectImpact(['examples/live-unmapped/src/index.ts'], { base, cwd }),
    /Reviewed CI mapping required/i,
  );
  assert.throws(
    () => selectImpact(['scripts/integration/never-existed.test.ts'], { base, cwd }),
    /Reviewed CI mapping required/i,
  );
});

test('the package migration selects its own regression and every routine family', () => {
  const migration = 'scripts/stage-e/migrate.test.mjs';
  for (const file of [migration, 'scripts/stage-e/migrate.mjs', 'scripts/stage-e/migration-plan.mjs']) {
    const plan = selectImpact([file]);
    assert.deepEqual(plan.dirs, Object.keys(workspaceGraph).sort());
    assert.deepEqual(plan.families, knownFamilies.filter(f => f !== 'build-test' && f !== 'macos-client').sort());
    assert.ok(scriptChecksForPaths(plan.files).tests.includes(migration));
  }
  assert.throws(() => selectImpact(['scripts/stage-e/other.mjs']), /reviewed CI mapping required/i);
});
