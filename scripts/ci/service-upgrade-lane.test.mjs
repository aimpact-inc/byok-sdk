import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { knownFamilies, selectImpact } from './select-impact.mjs';
import { planCi } from './plan-ci.mjs';

test('service upgrade inputs select the required three-platform smoke in routine and full modes', () => {
  for (const path of ['examples/service-upgrade/upgrade-smoke.mjs', 'examples/service-upgrade/app-installer.ts',
    'examples/service-upgrade/app-installer.test.ts', 'packages/cli/src/lifecycle/service-installation.ts',
    'packages/cli/src/bin/byok-agent.ts', 'packages/device/src/daemon/control-client.ts',
    'packages/cli/src/bin/commands/service.ts', 'packages/cli/src/bin/commands/upgrade.ts',
    'packages/device/src/util/daemon-owner.ts', 'packages/device/src/daemon/owned-process-ledger.ts',
    'packages/cli/src/diagnostics/store-compatibility.ts', 'packages/cli/src/adapters/packaging.ts',
    'templates/service/systemd/smoke-test.mjs', 'templates/service/launchd/install.sh', 'templates/service/winsw/smoke-test.mjs']) {
    assert.ok(selectImpact([path]).families.includes('service-upgrade-smoke'), path);
  }
  assert.ok(!selectImpact(['packages/wire/src/unrelated.ts']).families.includes('service-upgrade-smoke'));
  const sha = 'a'.repeat(40);
  for (const event of ['schedule', 'workflow_dispatch']) {
    assert.ok(planCi({ event, ref: 'refs/heads/main', sha, approvedSha: sha }).families.includes('service-upgrade-smoke'));
  }
  assert.ok(knownFamilies.includes('service-upgrade-smoke'));
});

test('upgrade lane provisions native credentials and managers without skip paths', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const block = workflow.split('\n  service-upgrade-smoke:\n')[1].split('\n  linux-systemd-smoke:\n')[0];
  assert.match(block, /os: \[macos-latest, ubuntu-latest, windows-latest\]/);
  assert.match(block, /bun ci[\s\S]*bun run build[\s\S]*node examples\/service-upgrade\/upgrade-smoke\.mjs/);
  assert.match(block, /loginctl enable-linger/);
  assert.match(block, /systemctl start "user@\$\{uid\}\.service"/);
  assert.match(block, /is-system-running --wait/);
  assert.match(block, /User manager unavailable: \$state.*exit 1/);
  assert.match(block, /DBUS_SESSION_BUS_ADDRESS="unix:path=\$\{XDG_RUNTIME_DIR\}\/bus"/);
  assert.match(block, /secret-tool store[\s\S]*secret-tool lookup[\s\S]*secret-tool clear/);
  assert.doesNotMatch(block, /dbus-run-session|continue-on-error|\|\| true/);
  assert.match(block, /Get-FileHash -Algorithm SHA256/);
  assert.match(block, /WINSW_BIN=\$out/);
  assert.match(block, /LongPathsEnabled -Value 1/);
  assert.match(workflow.split('\n  ci-required:')[1] ?? workflow.slice(workflow.indexOf('needs: ["select"')), /"service-upgrade-smoke"/);
});

test('what the update of the desktop from 0.57 and the way back depend on selects the lane that runs both', () => {
  const app = 'examples/desktop-bot-app/src';
  for (const path of [`${app}/host/upgrade/from-057.ts`, `${app}/host/upgrade/way-back/run.mjs`, `${app}/host/upgrade/fixtures/0.57.1/host/store.sqlite`,
    `${app}/host/upgrade/fixtures/0.57.1/sdk/daemon.db`, `${app}/host/store/store.ts`, `${app}/recovery/stores.ts`, `${app}/host/compose.ts`,
    `${app}/host/watch/from-057.ts`, `${app}/host/bots/watch-port.ts`,
    'packages/device/src/agent-home.ts', 'packages/device/src/agent-home-projection.ts', 'packages/host/src/runs/runs.ts', 'packages/host/src/runs/homes.ts']) {
    assert.ok(selectImpact([path]).families.includes('desktop-way-back'), path);
  }
  assert.ok(!selectImpact(['packages/wire/src/unrelated.ts']).families.includes('desktop-way-back'));
  const sha = 'a'.repeat(40);
  for (const event of ['schedule', 'workflow_dispatch']) {
    assert.ok(planCi({ event, ref: 'refs/heads/main', sha, approvedSha: sha }).families.includes('desktop-way-back'));
  }
});

test('the way-back lane has the released tag, runs the script, and cannot pass without it', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const block = workflow.split('\n  desktop-way-back:\n')[1].split(/\n  [a-z][a-z0-9-]+:\n/)[0];
  assert.match(block, /fetch-depth: 0/);
  assert.match(block, /bun ci[\s\S]*bun run build[\s\S]*node examples\/desktop-bot-app\/src\/host\/upgrade\/way-back\/run\.mjs "\$RUNNER_TEMP\/way-back"/);
  assert.doesNotMatch(block, /continue-on-error|\|\| true|secrets\./);
  assert.match(workflow.slice(workflow.indexOf('needs: ["select"')), /"desktop-way-back"/);
});
