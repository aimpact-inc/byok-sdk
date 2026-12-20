import assert from 'node:assert/strict';
import path from 'node:path';
import { promptAndWait } from '@botiverse/oar';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { observeOpenCodeRecords, openOpenCodeSession } from '../../../adapters/opencode/npm-session.mjs';

const runtime = opencodeRuntime.withPlacement('isolated');
const session = await openOpenCodeSession(runtime, {
  kind: 'available', via: 'executable', version: '2.3.0',
  command: path.join(import.meta.dirname, 'opencode-qualification-entry.mjs'),
}, {
  cwd: process.env.HOME, model: 'fixture/first', retainedBytes: 1,
  env: {
    BYOK_OC_BIN: path.join(import.meta.dirname, '../../fixtures/fake-acp-agent.mjs'),
    FAKE_ACP_OPENCODE: '1', FAKE_ACP_VERSION: 'opencode v2.3.0', FAKE_ACP_SESSION_ID: 'ses_root',
  },
});

const records = [];
const unsubscribe = observeOpenCodeRecords(session, record => records.push(record));
try {
  // The fixture writes both late updates in the same chunk as the prompt result.
  const turn = await promptAndWait(session, 'opencode-background-child', { timeoutMs: 5000 });
  assert.equal(turn.kind, 'ended');
  assert.equal(turn.outcome.kind, 'completed');
  const replay = [];
  const stop = observeOpenCodeRecords(session, record => replay.push(record));
  stop();
  const observed = stream => stream.filter(r => r.kind === 'frame' && r.sessionId === 'ses_bg_child')
    .map(r => [r.seq, r.body.type, r.body.events.map(e => e.kind)]);
  assert.ok(replay.some(r => r.kind === 'frame' && r.body.elided && r.body.type.endsWith('/after_answer')));
  assert.deepEqual(observed(replay), observed(records));
} finally {
  await session.dispose();
  unsubscribe();
}
const frames = records.filter(record => record.kind === 'frame');
const child = frames.filter(record => record.sessionId === 'ses_bg_child');
const calls = child.filter(record => record.body.native?.update?.toolCallId);
assert.deepEqual(calls.map(record => record.body.native.update.toolCallId),
  ['ses_bg_child:in-call', 'ses_bg_child:in-call', 'ses_bg_child:bg-call', 'ses_bg_child:bg-call']);
assert.deepEqual(child.flatMap(record => record.body.events.map(event => event.kind)).filter(kind => kind.startsWith('tool_call_')),
  ['tool_call_started', 'tool_call_ended']);
for (const record of calls.slice(2)) {
  assert.equal(record.body.type, 'opencode/session/child_update/after_answer');
  assert.deepEqual(record.body.events, []);
}
assert.equal(frames.flatMap(record => record.body.events).filter(event => event.kind === 'turn_ended').length, 1);
console.log('PASS OpenCode child tools, two late diagnostics, one terminal event and matching replay');
