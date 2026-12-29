import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { selectImpact } from './select-impact.mjs';
import { windowsBotArgs } from './run-windows-bot-tests.mjs';

test('the K8 Windows runner runs every suite', () => {
  assert.deepEqual(windowsBotArgs(), ['run', '--cwd', 'packages/bot-collaboration', 'test']);
});

test('Host, K8 and Windows runner changes require the Windows-containing family', () => {
  for (const path of ['packages/host/src/runs/runs.ts', 'packages/bot-collaboration/src/turns/ear.ts', 'scripts/ci/run-windows-bot-tests.mjs']) {
    assert.ok(selectImpact([path]).families.includes('adapter-lifecycle-smoke'));
  }
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = workflow.split('  adapter-lifecycle-smoke:')[1].split('\n  dataplane:')[0];
  assert.match(job, /os: \[ubuntu-latest, macos-latest, windows-latest\]/);
  assert.match(job, /name: K8 Windows portable Bot qualification\n        if: matrix.os == 'windows-latest'\n        run: node scripts\/ci\/run-windows-bot-tests.mjs/);
});

test('the Windows Host step keeps its SQLite temp root on the runner local disk', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = workflow.split('  adapter-lifecycle-smoke:')[1].split('\n  dataplane:')[0];
  const step = job.split('      - name: K8 Windows portable Bot qualification\n')[1].split('\n      - name:')[0].split('\n      #')[0];
  assert.match(step, /\n        env:\n          TEMP: \$\{\{ runner\.temp \}\}\n          TMP: \$\{\{ runner\.temp \}\}(\n|$)/);
});
