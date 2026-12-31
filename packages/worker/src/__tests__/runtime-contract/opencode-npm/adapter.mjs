import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCodeAdapter } from '../../../adapters/opencode/opencode-adapter.js';
import { sealRuntimeOperationManifest } from '@byok-sdk/runtime';

const cwd = process.env.HOME;
const model = 'fixture/first';
const selection = { mode: 'device-default' };
const target = { lane: 'harness', harnessId: 'opencode', selection };
const adapter = new OpenCodeAdapter({
  resolveBin: () => ({ command: path.join(import.meta.dirname, '../../fixtures/fake-acp-agent.mjs'), source: 'env' }),
  runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*'] },
  models: [model, 'fixture/next'],
});
Object.assign(process.env, { FAKE_ACP_OPENCODE: '1', FAKE_ACP_VERSION: 'opencode v2.3.0',
  FAKE_ACP_SESSION_ID: 'ses_test', FAKE_ACP_LISTED_CWD: cwd });
const detected = await adapter.detect();
assert.equal(detected.kind, 'available');

async function run(instruction, id) {
  const log = path.join(cwd, id + '.jsonl');
  const { env } = await adapter.runtimeEnvironment();
  env.FAKE_ACP_LOG = log;
  const offer = { target, instruction };
  const prepared = await adapter.prepare({ descriptor: adapter.driverDescriptor, offer, requiredToolsetIds: [] });
  assert.equal(prepared.kind, 'prepared');
  const manifest = sealRuntimeOperationManifest({ taskId: id, runtimeId: 'opencode', descriptor: adapter.driverDescriptor,
    selection, workspace: { workspaceDir: cwd }, requiredSkillIds: [], requiredToolsetIds: [], forwardedEnvironmentNames: Object.keys(env) });
  const scratch = { env: { TMPDIR: process.env.TMPDIR }, release: async () => {} };
  const session = await prepared.operation.start({ kind: 'instruction', manifest, instruction, env, scratch, mcpEnv: {} });
  const events = [];
  let failure;
  try { for await (const event of session.events) events.push(event); }
  catch (error) { failure = error; }
  finally { await session.close(); }
  const prompts = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'prompt');
  return { events, failure, attempts: prompts.length };
}

for (const [id, input, expected] of [
  ['auth-prose', 'opencode-error:APIError|invalid x-api-key', 'unknown'],
  ['rate-prose', 'opencode-limit-text', 'unknown'],
  ['unrecognized', 'opencode-error:provider.something-new|Rate limit exceeded', 'unknown'],
  ['quota', 'opencode-error:provider.free-limit|Rate limit exceeded', 'quota'],
]) {
  const { events, failure, attempts } = await run(input, id);
  assert.equal(failure.failure.class, expected);
  assert.equal(failure.retry, 'non-retryable');
  assert.equal(attempts, 1);
  assert.equal(events.some(event => event.type === 'error'), false);
}
const fallback = await run('opencode-limit', 'rate-native');
assert.equal(fallback.failure, undefined);
assert.equal(fallback.attempts, 2);
assert.equal(fallback.events.filter(event => event.type === 'error' && JSON.parse(event.message).event === 'model_switch').length, 1);
assert.equal(fallback.events.at(-1).type, 'turn_end');
console.log('PASS built adapter failure classes and single native rate-limit switch');

// The public catalog reader has a timeout but no caller signal. Verify that
// cancellation stops both the v1 command and the v2 foreground discovery service.
for (const [version, command] of [['1.19.5', 'models'], ['opencode v2.3.0', 'serve']]) {
  const executable = path.join(cwd, command + '.mjs');
  const receipt = path.join(cwd, command + '.pid');
  await writeFile(executable, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
if (process.argv[2] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }
if (process.argv[2] !== ${JSON.stringify(command)}) process.exit(2);
writeFileSync(${JSON.stringify(receipt)}, String(process.pid));
setTimeout(() => process.exit(1), 20000);
`, { mode: 0o700 });
  const reader = new OpenCodeAdapter({
    resolveBin: () => ({ command: executable, source: 'env' }), runtimeEnvironment: { base: 'allowlist' },
  });
  const controller = new AbortController();
  const listing = assert.rejects(reader.listModels({ signal: controller.signal }), /runtime read cancelled/);
  const deadline = performance.now() + 10000;
  let pid;
  try {
    while (!pid && performance.now() < deadline) {
      await delay(25);
      pid = Number(await readFile(receipt, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      }));
    }
    assert.ok(pid, 'catalog command did not start');
  } finally { controller.abort(); }
  await listing;
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  console.log('PASS cancelled catalog process exited', command);
}
