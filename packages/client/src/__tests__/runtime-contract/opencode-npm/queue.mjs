// The fixture holds the first ACP handshake so the other launches cannot win a timing race.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { locks } from 'node:worker_threads';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { openOpenCodeSession } from '../../../adapters/opencode/npm-session.mjs';

const runtime = opencodeRuntime.withPlacement('isolated');
const cwd = await mkdtemp(path.join(tmpdir(), 'oc-queue-'));
const data = path.join(cwd, '.local/share');
const alias = path.join(cwd, 'alias');
const gate = path.join(cwd, 'release');
const log = name => path.join(cwd, name + '.jsonl');
const sessions = [];
const installation = {
  kind: 'available', via: 'executable', version: '2.3.0',
  command: path.join(import.meta.dirname, 'opencode-qualification-entry.mjs'),
};

function start(name, extra, signal) {
  const env = {
    HOME: cwd, USERPROFILE: cwd, XDG_DATA_HOME: null, ...extra,
    BYOK_OC_BIN: path.join(import.meta.dirname, '../../fixtures/fake-acp-agent.mjs'),
    FAKE_ACP_LOG: log(name), FAKE_ACP_OPENCODE: '1', FAKE_ACP_SESSION_ID: name,
    FAKE_ACP_VERSION: 'opencode v2.3.0',
  };
  const opening = openOpenCodeSession(runtime, installation, { cwd, env, model: 'fixture/first' }, signal);
  sessions.push(opening);
  return opening;
}

async function waitFor(check) {
  const deadline = performance.now() + 5000;
  while (!await check()) {
    assert.ok(performance.now() < deadline, 'OpenCode startup state not reached');
    await delay(10);
  }
}

try {
  await mkdir(data, { recursive: true });
  await symlink(data, alias, 'dir');
  const owner = start('owner', { FAKE_ACP_INITIALIZE_GATE: gate });
  await waitFor(() => existsSync(log('owner')) && readFileSync(log('owner'), 'utf8').includes('"kind":"initialize"'));
  const cancel = new AbortController();
  const waiting = start('cancelled', { XDG_DATA_HOME: alias }, cancel.signal);
  const rejected = assert.rejects(waiting, error => error === cancel.signal.reason);
  await waitFor(async () => (await locks.query()).pending.length === 1);
  const next = start('next', { XDG_DATA_HOME: data });
  await waitFor(async () => (await locks.query()).pending.length === 2);
  cancel.abort();
  await Promise.race([rejected, delay(1000, null, { ref: false }).then(() => assert.fail('queued abort did not settle'))]);
  const other = await start('independent', { XDG_DATA_HOME: path.join(cwd, 'other') });
  assert.equal(other.id, 'independent');
  assert.ok(!existsSync(log('next')));
  writeFileSync(gate, '');
  assert.equal((await owner).id, 'owner');
  assert.equal((await next).id, 'next');
  assert.ok(!existsSync(log('cancelled')), 'cancelled CLI was launched');
  console.log('PASS queued cancellation, canonical aliases, independent store and next waiter');
} finally {
  writeFileSync(gate, '');
  const results = await Promise.allSettled(sessions);
  await Promise.all(results.filter(result => result.status === 'fulfilled').map(result => result.value.dispose()));
  await rm(cwd, { recursive: true, force: true });
}
