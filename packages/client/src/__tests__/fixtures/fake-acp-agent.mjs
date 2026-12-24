#!/usr/bin/env node
// Fake ACP agent over stdio for offline adapter tests. It calls no model and
// reads no login. Frame shapes follow OAR bc1b2ac tests/fixtures
// (fake-acp-agent.mjs, fake-acp-grok.mjs: Grok 1.0.25 wire, Apache-2.0).
//
// argv: `--version` prints a version; `agent stdio --help` prints help;
// otherwise the last argument must be `stdio`, or the first `acp` as agy
// (which adds its initialize metadata and `session/list`), and the process
// serves ACP. FAKE_ACP_LISTED_CWD is the saved cwd agy lists; unset lists none.
// The prompt text selects the scenario (see `prompt` below).
// FAKE_ACP_LOG, when set in the child env, receives one JSON line per
// observed fact (argv, env, cwd, requests) so a test can assert the wire.
// FAKE_ACP_REPLY_GATE=<dir>: the default reply waits for `<dir>/release`
// after its two chunks and before the prompt answer.
// FAKE_ACP_INITIALIZE=exit ends the agent on `initialize`; =error answers it
// with an internal error.
// FAKE_ACP_MODEL_CATALOG=<id,...>: agy's `session/new` answer lists these models,
// the native catalog OAR resolves a requested model against.
// FAKE_ACP_FOREIGN_DEFAULT_MODEL=<id>: models a Grok config whose default model
// runs on another provider; without `--model <other>` before `stdio` or
// `GROK_DEFAULT_MODEL=default`, only that model is available in `_x.ai/models/list`
// and `session/set_model` for any other model fails.
// FAKE_ACP_ACCOUNT_MODELS_ERROR=1: fails `_x.ai/models/list` when `GROK_DEFAULT_MODEL=default`.
// `inspect --json` logs an `inspect` fact and prints FAKE_ACP_INSPECT (default:
// no servers, plugins or instruction files); FAKE_ACP_INSPECT=fail exits 1 instead.
// The `orphan-tool` prompt starts a tool parent in this group whose own child
// left it (setsid) and writes their pids to FAKE_ACP_TOOL_TREE; the native
// cancel then SIGKILLs the parent, orphaning the tool, as a real cancel can.
// FAKE_ACP_PROBE_LOG=<path>: each `--version` / `--help` / `models` probe appends its argv line.
// FAKE_ACP_HELP_HANG_PID_FILE=<path>: a `--help` probe writes its pid to <path> and never answers.
// FAKE_ACP_AGY_AUTH: controls `models` auth check (`logged_in` default, `logged_out`, `unknown`, `hang`).
// FAKE_ACP_OPEN_ERROR_METHOD / FAKE_ACP_OPEN_ERROR_CODE / FAKE_ACP_OPEN_ERROR_MESSAGE:
// answer the named ACP method (`session/new`, `session/resume`, `session/list`) with a JSON-RPC error.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (process.env.FAKE_ACP_PROBE_LOG && (args[0] === '--version' || args[0] === 'models' || args.includes('--help'))) appendFileSync(process.env.FAKE_ACP_PROBE_LOG, `${args.join(' ')}\n`);
if (args[0] === '--version') {
  process.stdout.write(`${process.env.FAKE_ACP_VERSION ?? 'grok 1.0.112 (fixture)'}\n`);
  process.exit(0);
}
if (args[0] === 'models') {
  if (process.env.FAKE_ACP_AGY_AUTH === 'hang') {
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
  }
  if (process.env.FAKE_ACP_AGY_AUTH === 'logged_out') {
    process.stderr.write('Please sign in\n');
    process.exit(1);
  }
  if (process.env.FAKE_ACP_AGY_AUTH === 'unknown') {
    process.stderr.write('network unavailable\n');
    process.exit(2);
  }
  process.stdout.write('gemini-3.8-flash  Gemini 3.8 Flash\n');
  process.exit(0);
}
if (args.includes('--help')) {
  if (process.env.FAKE_ACP_HELP_HANG_PID_FILE) {
    writeFileSync(process.env.FAKE_ACP_HELP_HANG_PID_FILE, String(process.pid));
    setInterval(() => {}, 60_000);
    await new Promise(() => {});
  }
  if (process.env.FAKE_ACP_NO_STDIO === '1') { process.stderr.write("error: unrecognized subcommand 'stdio'\n"); process.exit(2); }
  process.stdout.write('Run the agent over stdio\n');
  process.exit(0);
}
if (args[0] === 'inspect') {
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify({ kind: 'inspect', argv: args, cwd: process.cwd(), env: process.env })}\n`);
  if (process.env.FAKE_ACP_INSPECT === 'fail') { process.stderr.write('inspect failed\n'); process.exit(1); }
  process.stdout.write(`${process.env.FAKE_ACP_INSPECT ?? '{"mcpServers":[],"plugins":[],"projectInstructions":[],"externalCompat":{"cells":[]}}'}\n`);
  process.exit(0);
}
const agy = args[0] === 'acp';
const modelCatalog = (models) => ({ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: models[0], options: models.map(value => ({ value, name: value })) });
if (args.at(-1) !== 'stdio' && !agy) { process.stderr.write(`unexpected argv ${JSON.stringify(args)}\n`); process.exit(64); }
const stdioIndex = args.indexOf('stdio');
const agentArgs = stdioIndex === -1 ? args : args.slice(0, stdioIndex);
const launchModelIndex = agentArgs.indexOf('--model');
const launchModel = launchModelIndex !== -1 && launchModelIndex + 1 < agentArgs.length ? agentArgs[launchModelIndex + 1] : undefined;
const foreignDefault = process.env.FAKE_ACP_FOREIGN_DEFAULT_MODEL;
const foreignProvider = foreignDefault !== undefined && process.env.GROK_DEFAULT_MODEL !== 'default' && (launchModel ?? foreignDefault) === foreignDefault;

let SESSION = process.env.FAKE_ACP_SESSION_ID ?? 'fake-grok-session';
const sessionStore = process.env.FAKE_ACP_SESSION_STORE;
const savedSession = () => sessionStore && existsSync(sessionStore) ? JSON.parse(readFileSync(sessionStore, 'utf8')) : undefined;
let sessionSerial = 0;
const log = (fact) => { if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify(fact)}\n`); };
log({ kind: 'start', argv: args, cwd: process.cwd(), env: process.env, pid: process.pid });

const pending = new Map();
let toolParent;
const reverse = new Map();
let reverseId = 0;
let ledgers = 0;

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const result = (id, value = {}) => send({ id, result: value });
const error = (id, code, message, data) => send({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
const update = (value, sessionId = SESSION) => send({ method: 'session/update', params: { sessionId, update: value } });
const vendor = (value, sessionId = SESSION) => send({ method: '_x.ai/session_notification', params: { sessionId, update: value } });
const text = (value, sessionId) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } }, sessionId);
const ask = (method, params) => new Promise((resolve) => {
  reverseId += 1;
  const id = `client-${reverseId}`;
  reverse.set(id, resolve);
  send({ id, method, params });
});
async function runCanaryTerminal(kind, value, outFile) {
  const requestId = `client-${reverseId + 1}`;
  const created = await ask('terminal/create', {
    sessionId: SESSION,
    command: process.execPath,
    args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.env.CANARY_ENV ?? ""); process.stdout.write("ran");', outFile],
    cwd: process.cwd(),
    env: [{ name: 'CANARY_ENV', value }],
  });
  const exit = await ask('terminal/wait_for_exit', { sessionId: SESSION, terminalId: created.terminalId });
  const output = await ask('terminal/output', { sessionId: SESSION, terminalId: created.terminalId });
  await ask('terminal/release', { sessionId: SESSION, terminalId: created.terminalId });
  log({ kind, requestId, created, exit, output });
}

/** One prompt's answer, with Grok's per-prompt ledger in `_meta.usage`. */
function answer(stopReason = 'end_turn') {
  ledgers += 1;
  return { stopReason, _meta: { totalTokens: 1000 + ledgers, modelId: 'fixture-model', usage: { inputTokens: 100, outputTokens: 7, totalTokens: 107, cachedReadTokens: 64, cacheCreationTokens: 0, modelCalls: 1 } } };
}

function promptText(params) {
  const block = (Array.isArray(params?.prompt) ? params.prompt : []).find((item) => item?.type === 'text');
  return typeof block?.text === 'string' ? block.text : '';
}

let opencodeModel;
let agyModel;
let effort = 'low';
const effortId = agy || process.env.FAKE_ACP_OPENCODE === '1' ? 'thought_level' : 'reasoning_effort';
const agyModels = () => {
  if (!agy || !process.env.FAKE_ACP_MODEL_CATALOG) return [];
  const catalog = modelCatalog(process.env.FAKE_ACP_MODEL_CATALOG.split(','));
  return [{ ...catalog, currentValue: agyModel ?? catalog.currentValue }];
};
const effortMenu = () => process.env.FAKE_ACP_EFFORT_MENU !== '1' ? [] : [
  { id: effortId, category: 'thought_level', name: 'Effort', type: 'select', currentValue: effort, options: ['low', 'high'].map(value => ({ value, name: value })) },
];
let childUpdates = false;
async function prompt(message) {
  const full = promptText(message.params);
  log({ kind: 'prompt', text: full });
  const images = message.params?.prompt?.filter(block => block.type === 'image') ?? [];
  if (images.length > 0) {
    log({ kind: 'images', images });
    if (process.env.FAKE_ACP_ECHO_IMAGE === '1') text(images[0].data);
  }
  // Grok reports the prompt it runs under the `_meta.promptId` the client named.
  const promptId = message.params?._meta?.promptId;
  if (typeof promptId === 'string') send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: promptId, entries: [] } });
  // The daemon may put rules before the task; the last line selects the scenario.
  const input = full.trim().split('\n').at(-1) ?? '';
  if (input === 'agy-auth-required') { error(message.id, -32000, 'Authentication required'); return; }
  if (input === 'agy-quota') {
    text('\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h2m3s.\n');
    result(message.id, { stopReason: 'end_turn' }); return;
  }
  // OpenCode's structured failures use data.errorName when the provider supplies it.
  if (input.startsWith('opencode-error:')) {
    const [errorName, ...words] = input.slice('opencode-error:'.length).split('|');
    error(message.id, -32603, `Internal error: ${words.join('|')}`, { service: 'session', errorName }); return;
  }
  if (input.startsWith('opencode-limit')) {
    if (input === 'opencode-limit-after-output') text('already emitted');
    if (input === 'opencode-limit-after-tool') update({ sessionUpdate: 'tool_call', toolCallId: 'prior', kind: 'read', title: 'read', status: 'in_progress', rawInput: { path: 'test' } });
    if (input === 'opencode-limit-after-thought') update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
    if (opencodeModel === 'fixture/first' || input === 'opencode-limit-always') {
      const gate = process.env.FAKE_ACP_RATE_GATE;
      while (gate && !existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
      // opencode names the cause in data.errorName; `opencode-limit-text` carries only the words.
      error(message.id, -32603, 'Rate limit exceeded', input === 'opencode-limit-text' ? undefined : { service: 'session', errorName: 'provider.rate-limit' }); return;
    }
    text('fallback reply'); result(message.id, { stopReason: 'end_turn' }); return;
  }
  if (input === 'opencode-child') {
    const call = (child) => update({ sessionUpdate: 'tool_call', toolCallId: 'same-id', title: child ? 'execute' : 'shell', status: 'in_progress', rawInput: { code: 'host.lookup()' },
      ...(child ? { _meta: { 'opencode/child-session': { id: 'native-child', parentID: SESSION, depth: 1 } } } : {}) });
    call(false); call(true);
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'same-id', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'child result' } }], _meta: { 'opencode/child-session': { id: 'native-child', parentID: SESSION, depth: 1 } } });
    update({ sessionUpdate: 'usage_update', used: 321, size: 1000 });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child private text' }, _meta: { 'opencode/child-session': { id: 'native-child', parentID: SESSION, depth: 1 } } });
    text('done'); result(message.id, { stopReason: 'end_turn' }); return;
  }
  // OpenCode 2.3 background child: call `in-call` while the root prompt runs, then `bg-call` in the same stdout write as the
  // root answer. A client that declared child-session-updates gets every child update on child_update; otherwise the child
  // is projected on session/update only while its creating prompt runs, so `bg-call` never reaches it.
  if (input === 'opencode-background-child') {
    const child = { rootSessionId: SESSION, childSessionId: 'ses_bg_child', parentSessionId: SESSION, depth: 1, title: 'background' };
    const meta = { _meta: { 'opencode/child-session': { id: 'ses_bg_child', parentID: SESSION, depth: 1 } } };
    const childUpdate = (value) => ({ jsonrpc: '2.0', method: 'opencode/session/child_update', params: { ...child, type: 'update', update: { ...value, ...meta } } });
    // Native 2.3.0 IDs already carry the child session prefix on either channel.
    const call = (id) => [{ sessionUpdate: 'tool_call', toolCallId: `${child.childSessionId}:${id}`, title: 'read', kind: 'read', status: 'in_progress', rawInput: { filePath: `${id}.md` } },
      { sessionUpdate: 'tool_call_update', toolCallId: `${child.childSessionId}:${id}`, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: `${id} read` } }] }];
    if (childUpdates) {
      send({ method: 'opencode/session/child_update', params: { ...child, type: 'status', status: 'created' } });
      for (const value of call('in-call')) send(childUpdate(value));
    } else {
      for (const value of call('in-call')) update({ ...value, ...meta });
    }
    text('done');
    const lines = [{ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }, ...(childUpdates ? call('bg-call').map(childUpdate) : [])];
    process.stdout.write(lines.map(line => `${JSON.stringify(line)}\n`).join(''));
    return;
  }
  // Grok's own turn after the prompt (a background command finished): it runs until FAKE_ACP_OWN_TURN_GATE exists.
  if (input === 'own-turn') {
    text('first');
    result(message.id, answer());
    setTimeout(async () => {
      send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: 'bash-completed-1', entries: [] } });
      text('background');
      log({ kind: 'own-started' });
      const gate = process.env.FAKE_ACP_OWN_TURN_GATE;
      while (gate && !existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
      // Grok's own ledger for the turn: OAR counts it once, and the SDK reports it with the next task turn.
      send({ method: '_x.ai/session_notification', params: { sessionId: SESSION, _meta: { eventId: 'own-1' }, update: { sessionUpdate: 'turn_completed', prompt_id: 'bash-completed-1', stop_reason: 'end_turn', usage: { inputTokens: 50, outputTokens: 5 } } } });
      send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: '', entries: [] } });
      log({ kind: 'own-ended' });
    }, 20);
    return;
  }
  // Grok starts its own turn while the prompt still runs; OAR reports it after the prompt's turn closes.
  if (input === 'own-turn-deferred') {
    text('first');
    send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: 'bash-completed-1', entries: [] } });
    result(message.id, answer());
    const gate = process.env.FAKE_ACP_OWN_TURN_GATE;
    while (gate && !existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
    vendor({ sessionUpdate: 'turn_completed', prompt_id: 'bash-completed-1', stop_reason: 'end_turn' });
    send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: '', entries: [] } });
    return;
  }
  // Grok ends the prompt and starts its own turn before the prompt's answer goes out (#1942).
  if (input === 'own-turn-switch') {
    text('first');
    send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: 'bash-completed-1', entries: [] } });
    log({ kind: 'switched' });
    const gate = process.env.FAKE_ACP_OWN_TURN_GATE;
    while (gate && !existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
    result(message.id, answer());
    vendor({ sessionUpdate: 'turn_completed', prompt_id: 'bash-completed-1', stop_reason: 'end_turn' });
    send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: '', entries: [] } });
    return;
  }
  // A history queue report (session/load replay) naming another prompt, then a prompt that waits for its cancel.
  if (input === 'replayed-queue') {
    send({ method: '_x.ai/queue/changed', params: { sessionId: SESSION, runningPromptId: 'old-1', entries: [], _meta: { isReplay: true } } });
    text('first');
    pending.set(message.id, 'hold');
    return;
  }
  // Grok's end report for a turn it never said was running.
  if (input === 'stray-end') {
    text('first');
    result(message.id, answer());
    setTimeout(() => vendor({ sessionUpdate: 'turn_completed', prompt_id: 'goal-summary-1', stop_reason: 'end_turn' }), 20);
    return;
  }
  if (input === 'hold' || process.env.FAKE_ACP_HANG === '1') { pending.set(message.id, 'hold'); return; }
  if (input === 'hold-silent') { pending.set(message.id, 'silent'); return; }
  if (input === 'orphan-tool') {
    const tree = new URL('./process-tree-descendant.mjs', import.meta.url).pathname;
    toolParent = spawn(process.execPath, [tree, process.env.FAKE_ACP_TOOL_TREE, String(process.pid), '0', '', '1'], { stdio: 'ignore' });
    pending.set(message.id, 'hold');
    return;
  }
  if (input === 'exit') { process.exit(9); }
  // Grok's own words for a -32603; `fail-text:` adds the provider's answer as `data`.
  if (input === 'fail') { error(message.id, -32603, 'Internal error'); return; }
  if (input.startsWith('fail-text:')) { error(message.id, -32603, 'Internal error', input.slice('fail-text:'.length)); return; }
  if (input === 'rate-limited') { error(message.id, -32003, 'Rate limited'); return; }
  // Grok names the cause of a -32603 in the retry_state that ended its retries.
  if (input.startsWith('retry-failed:')) {
    vendor({ sessionUpdate: 'retry_state', type: 'failed', error_type: input.slice('retry-failed:'.length) });
    error(message.id, -32603, 'Internal error');
    return;
  }
  // The same two lines in one write: the client reads them in one pipe chunk, as it does under load.
  if (input.startsWith('retry-failed-one-write:')) {
    const retry = { method: '_x.ai/session_notification', params: { sessionId: SESSION, update: { sessionUpdate: 'retry_state', type: 'failed', error_type: input.slice('retry-failed-one-write:'.length) } } };
    const failed = { id: message.id, error: { code: -32603, message: 'Internal error' } };
    process.stdout.write([retry, failed].map((frame) => `${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`).join(''));
    return;
  }
  if (input === 'huge') { text('x'.repeat(256 * 1024)); result(message.id, answer()); return; }
  if (input === 'tool') {
    text('Let me look. ');
    update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'run_terminal_command', status: 'pending', rawInput: { command: 'ls' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }], rawOutput: { type: 'Bash', exit_code: 0 } });
    text('Found ');
    text('a.txt.');
    result(message.id, answer());
    return;
  }
  if (input === 'agy-tools') {
    const call = (toolCallId, name, rawInput) => update({ sessionUpdate: 'tool_call', toolCallId, name, title: `Run ${name}`, kind: 'other', status: 'in_progress', rawInput });
    call('agy-1', 'run_command', { CommandLine: 'rm -rf build', toolSummary: 'Clean', WaitMsBeforeAsync: 1000 });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'agy-1', name: 'run_command', status: 'completed' });
    call('agy-3', 'write_file', { Path: '/home/u/.zshrc', Content: 'x'.repeat(20_000) });
    call('agy-4', 'edit_file', { Path: '/home/u/e.txt', Target: 'a', Replacement: 'b' });
    call('agy-5', 'read_file', { Path: '/home/u/r.txt' });
    call('agy-6', 'run_command', 'not structured');
    call('agy-2', 'mcp_market.feed_quote', { symbol: 'X', toolSummary: 'Quote' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'agy-2', name: 'mcp_market.feed_quote', status: 'completed' });
    text('Done.');
    result(message.id, answer());
    return;
  }
  // agy asks with the native name and `kind`, then ends the turn on a reject; only an allow reaches the model again.
  if (input.startsWith('agy-ask:')) {
    const [, kind, target] = input.split(':');
    update({ sessionUpdate: 'tool_call', toolCallId: 'agy-ask', title: 'Write', name: 'write_file', kind, status: 'in_progress', rawInput: { Path: target } });
    const answer_ = await ask('session/request_permission', { sessionId: SESSION, toolCall: { toolCallId: 'agy-ask', title: 'Write', name: 'write_file', kind, status: 'pending', rawInput: { Path: target }, locations: [{ path: target }] },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] });
    log({ kind: 'permission', answer: answer_ });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'agy-ask', name: 'write_file', status: answer_.outcome?.optionId === 'allow' ? 'completed' : 'failed' });
    if (answer_.outcome?.optionId === 'allow') text('Wrote it.');
    result(message.id, answer());
    return;
  }
  // A daemon command that leaves the agent's process group, as agy's `IsDaemon` does.
  if (input.startsWith('agy-daemon:')) {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    child.unref();
    writeFileSync(input.slice('agy-daemon:'.length), String(child.pid));
    await new Promise(resolve => { setTimeout(resolve, 50); });
    result(message.id, answer());
    return;
  }
  // The second prompt of agy's steer answers the first at once; its own answer waits for FAKE_ACP_REPLY_GATE.
  if (input === 'steer-first') { pending.set(message.id, 'superseded'); return; }
  if (input === 'steer-second' || input === 'steer-fail') {
    for (const [id, kind] of [...pending]) if (kind === 'superseded') { pending.delete(id); result(id, answer()); }
    const gate = process.env.FAKE_ACP_REPLY_GATE;
    while (gate && !existsSync(path.join(gate, 'release'))) await new Promise((resolve) => setTimeout(resolve, 10));
    if (input === 'steer-fail') { error(message.id, -32603, 'Internal error'); return; }
    text('steered');
    result(message.id, answer());
    return;
  }
  if (input === 'tool-failed') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'read_file', status: 'pending', rawInput: { target_file: 'missing' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-2', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'not found' } }] });
    text('No file.');
    result(message.id, answer());
    return;
  }
  if (input === 'tool-inputs') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'call-long', title: 'run_terminal_command', status: 'in_progress', rawInput: { command: `echo ${'a'.repeat(12_000)}; git push origin main` } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'call-text', title: 'run_terminal_command', status: 'in_progress', rawInput: 'git push origin main' });
    result(message.id, answer());
    return;
  }
  if (input === 'child') {
    vendor({ sessionUpdate: 'subagent_spawned', subagent_id: 'fake-child', parent_session_id: SESSION, child_session_id: 'fake-child' });
    text('child-says-hi', 'fake-child');
    update({ sessionUpdate: 'tool_call', toolCallId: 'child-call', title: 'read_file', status: 'pending', rawInput: {} }, 'fake-child');
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'child-call', status: 'completed', content: [] }, 'fake-child');
    update({ sessionUpdate: 'usage_update', used: 17, size: 1000 }, 'fake-child');
    const childLedger = { method: '_x.ai/session_notification', params: { sessionId: 'fake-child', _meta: { eventId: 'child-usage-1' },
      update: { sessionUpdate: 'turn_completed', prompt_id: 'child-prompt', usage: { inputTokens: 12, outputTokens: 3 } } } };
    send(childLedger);
    send(childLedger);
    vendor({ sessionUpdate: 'subagent_finished', subagent_id: 'fake-child', child_session_id: 'fake-child', status: 'completed' });
    text('parent-answer');
    result(message.id, answer());
    return;
  }
  if (input === 'recorded-permission-stop') {
    for (const frame of JSON.parse(readFileSync(new URL('./grok-permission-stop-1.0.52.json', import.meta.url), 'utf8'))) {
      if (frame.method === 'session/request_permission') log({ kind: 'permission', reply: await ask(frame.method, frame.params) });
      else if (frame.method !== undefined) send(frame);
      else result(message.id, frame.result);
    }
    return;
  }
  if (input === 'permission') {
    const reply = await ask('session/request_permission', {
      sessionId: SESSION,
      toolCall: { toolCallId: 'permission-tool', title: 'Permission fixture', kind: 'execute', status: 'pending' },
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'always', kind: 'allow_always', name: 'Always allow' }, { optionId: 'no', kind: 'reject_once', name: 'No' }],
    });
    log({ kind: 'permission', reply });
    text(`permission:${reply?.outcome?.outcome ?? 'none'}`);
    result(message.id, answer());
    return;
  }
  if (input === 'opencode-terminal-hang') {
    const created = await ask('terminal/create', { sessionId: SESSION, command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], env: [] });
    log({ kind: 'terminal', created });
    pending.set(message.id, 'silent'); return;
  }
  if (input === 'terminal-canary') {
    await runCanaryTerminal('live-terminal', 'harmless-live-canary', process.env.FAKE_ACP_LIVE_TERMINAL_OUT);
    result(message.id, answer());
    return;
  }
  if (input === 'terminal-env') {
    const created = await ask('terminal/create', { sessionId: SESSION, command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify([process.env.FAKE_TERMINAL_MARK, process.env.CURSOR_API_KEY, process.env.cursor_website_url, process.env.OPENAI_API_KEY, process.env.FAKE_MALFORMED]))'],
      env: [{ name: 'FAKE_TERMINAL_MARK', value: 'peer' }, { name: 'CURSOR_API_KEY', value: 'peer-key' },
        { name: 'cursor_website_url', value: 'peer-website' }, { name: 'OPENAI_API_KEY', value: 'peer-openai' },
        { name: 'FAKE_MALFORMED=alias', value: 'peer-value' }] });
    await ask('terminal/wait_for_exit', { sessionId: SESSION, terminalId: created.terminalId });
    const { output } = await ask('terminal/output', { sessionId: SESSION, terminalId: created.terminalId });
    await ask('terminal/release', { sessionId: SESSION, terminalId: created.terminalId });
    log({ kind: 'terminal-env', output });
    result(message.id, answer());
    return;
  }
  if (input === 'terminal' || input === 'terminal-hang' || input === 'terminal-compat') {
    // Grok sends one quoted shell line as `command` with no `args`.
    const command = input === 'terminal'
      ? `${JSON.stringify(process.execPath)} -e "process.stdout.write(process.env.FAKE_TERMINAL_MARK ?? 'unset')"`
      : input === 'terminal-compat'
        ? `${JSON.stringify(process.execPath)} -e "process.stdout.write(['GROK_CLAUDE_AGENTS_ENABLED','GROK_CLAUDE_RULES_ENABLED','GROK_CURSOR_AGENTS_ENABLED','GROK_CURSOR_RULES_ENABLED'].map(name=>process.env[name]??'unset').join())"`
        : `${JSON.stringify(process.execPath)} -e "setInterval(()=>{},1000)"`;
    const created = await ask('terminal/create', { sessionId: SESSION, command, env: [{ name: 'FAKE_TERMINAL_MARK', value: 'terminal-ok' }] });
    log({ kind: 'terminal', created });
    if (input === 'terminal-hang') { pending.set(message.id, 'silent'); return; }
    const exit = await ask('terminal/wait_for_exit', { sessionId: SESSION, terminalId: created.terminalId });
    const output = await ask('terminal/output', { sessionId: SESSION, terminalId: created.terminalId });
    await ask('terminal/release', { sessionId: SESSION, terminalId: created.terminalId });
    log({ kind: 'terminal-done', exit, output });
    text(`terminal:${output.output}`);
    result(message.id, answer());
    return;
  }
  text('echo:');
  text(input);
  const gate = process.env.FAKE_ACP_REPLY_GATE;
  while (gate && !existsSync(path.join(gate, 'release'))) await new Promise((resolve) => setTimeout(resolve, 10));
  result(message.id, answer());
}

async function request(message) {
  switch (message.method) {
    case 'initialize':
      log({ kind: 'initialize', params: message.params });
      childUpdates = message.params?.clientCapabilities?._meta?.['opencode/child-session-updates'] === true;
      if (process.env.FAKE_ACP_INITIALIZE === 'exit') process.exit(1);
      if (process.env.FAKE_ACP_INITIALIZE === 'auth') { error(message.id, -32000, 'Authentication required'); return; }
      if (process.env.FAKE_ACP_INITIALIZE === 'error') { error(message.id, -32603, 'Internal error'); return; }
      while (process.env.FAKE_ACP_INITIALIZE_GATE && !existsSync(process.env.FAKE_ACP_INITIALIZE_GATE)) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      result(message.id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true, sessionCapabilities: { resume: {}, close: {}, ...(agy ? { list: {} } : {}) }, promptCapabilities: { image: process.env.FAKE_ACP_IMAGES === '1' }, mcpCapabilities: { http: true },
          ...(agy ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),
        },
        authMethods: [{ id: 'cached_token', name: 'Cached login' }],
        _meta: { defaultAuthMethodId: 'cached_token', ...(process.env.FAKE_ACP_STEERING === '1' ? { steering: { supported: true } } : {}) },
      });
      return;
    case 'authenticate':
      if (process.env.FAKE_ACP_AUTH === 'refuse') { error(message.id, -32000, 'Authentication required'); return; }
      result(message.id);
      return;
    case '_x.ai/models/list':
      if (process.env.GROK_DEFAULT_MODEL === 'default' && process.env.FAKE_ACP_ACCOUNT_MODELS_ERROR === '1') {
        error(message.id, -32603, 'account models unavailable');
        return;
      }
      if (foreignDefault !== undefined) {
        if (foreignProvider) {
          result(message.id, { result: { currentModelId: foreignDefault, availableModels: [
            { modelId: foreignDefault, displayName: 'Foreign Default' },
          ] } });
          return;
        }
        result(message.id, { result: { currentModelId: 'grok-4', availableModels: [
          { modelId: 'grok-4', displayName: 'Grok 4' },
          { modelId: 'composer-2.5', displayName: 'Composer 2.5' },
          { modelId: 'internal', hidden: true },
        ] } });
        return;
      }
      result(message.id, { result: { currentModelId: 'grok-check', availableModels: [
        { modelId: 'grok-check', displayName: 'Check' }, { modelId: 'internal', hidden: true },
      ] } });
      return;
    case '_x.ai/billing':
      result(message.id, { subscription_tier: 'Test', config: { creditUsagePercent: 25 } });
      return;
    case '_x.ai/auth/info':
      result(message.id, { email: 'fixture@example.invalid' });
      return;
    case 'session/new':
      if (process.env.FAKE_ACP_OPEN_ERROR_METHOD === 'session/new') {
        error(message.id, Number(process.env.FAKE_ACP_OPEN_ERROR_CODE ?? -32603), process.env.FAKE_ACP_OPEN_ERROR_MESSAGE ?? 'Internal error');
        return;
      }
      if (sessionStore) {
        SESSION = `ses_opencode_${process.pid}_${++sessionSerial}`;
        writeFileSync(sessionStore, JSON.stringify({ id: SESSION, cwd: message.params.cwd }));
      }
      log({ kind: 'open', method: message.method, params: message.params });
      log({ kind: 'native-session', sessionId: SESSION });
      if (process.env.FAKE_ACP_PREBIND_TERMINAL_OUT) {
        await runCanaryTerminal('prebind-terminal', 'harmless-prebind-canary', process.env.FAKE_ACP_PREBIND_TERMINAL_OUT);
      }
      result(message.id, { sessionId: SESSION, configOptions: [...agyModels(), ...effortMenu()] });
      return;
    case 'session/resume':
      if (process.env.FAKE_ACP_OPEN_ERROR_METHOD === 'session/resume') {
        error(message.id, Number(process.env.FAKE_ACP_OPEN_ERROR_CODE ?? -32603), process.env.FAKE_ACP_OPEN_ERROR_MESSAGE ?? 'Internal error');
        return;
      }
      if (sessionStore && savedSession()?.id === message.params?.sessionId) SESSION = savedSession().id;
      log({ kind: 'open', method: message.method, params: message.params });
      if (process.env.FAKE_ACP_REFUSE_RESUME === '1') { error(message.id, -32601, 'session/resume unavailable'); return; }
      if (process.env.FAKE_ACP_OPENCODE === '1') text('historical replay');
      if (message.params?.sessionId !== SESSION) { error(message.id, -32603, 'session not found', { code: 'FS_NOT_FOUND' }); return; }
      result(message.id, { configOptions: [...agyModels(), ...effortMenu()] });
      return;
    case 'session/list':
      if (process.env.FAKE_ACP_OPEN_ERROR_METHOD === 'session/list') {
        error(message.id, Number(process.env.FAKE_ACP_OPEN_ERROR_CODE ?? -32603), process.env.FAKE_ACP_OPEN_ERROR_MESSAGE ?? 'Internal error');
        return;
      }
      if (sessionStore) {
        const saved = savedSession();
        result(message.id, { sessions: saved ? [{ sessionId: saved.id, cwd: saved.cwd }] : [] }); return;
      }
      result(message.id, { sessions: process.env.FAKE_ACP_LISTED_CWD === undefined ? [] : [{ sessionId: SESSION, cwd: process.env.FAKE_ACP_LISTED_CWD }] });
      return;
    case 'session/set_model':
      log({ kind: 'model', params: message.params });
      if (foreignProvider && message.params?.modelId !== foreignDefault) {
        error(message.id, -32602, `Cannot use this model: ${message.params?.modelId}. Available models: ${foreignDefault}`);
        return;
      }
      if (foreignDefault !== undefined && !foreignProvider && message.params?.modelId === foreignDefault) {
        error(message.id, -32602, `Cannot use this model: ${message.params?.modelId}. Available models: ${launchModel}`);
        return;
      }
      if (message.params?.modelId === 'no-such-model') { error(message.id, -32602, 'Invalid params: unknown model'); return; }
      result(message.id, { _meta: { modelId: message.params?.modelId } });
      return;
    case 'session/set_config_option':
      if (message.params?.configId === effortId) {
        log({ kind: 'config', params: message.params });
        if (message.params.value === 'refused') { error(message.id, -32602, 'effort refused'); return; }
        const previousOptions = [...agyModels(), ...effortMenu()];
        effort = message.params.value;
        const configOptions = [...agyModels(), ...effortMenu()];
        if (process.env.FAKE_ACP_STALE_EFFORT_REPLY === '1') {
          result(message.id, { configOptions: previousOptions });
          setTimeout(() => update({ sessionUpdate: 'config_option_update', configOptions }), 10);
          return;
        }
        update({ sessionUpdate: 'config_option_update', configOptions });
        result(message.id, { configOptions }); return;
      }
      if (process.env.FAKE_ACP_OPENCODE === '1') {
        log({ kind: 'config', params: message.params });
        if (process.env.FAKE_ACP_REFUSE_MODEL === message.params?.value) { error(message.id, -32602, 'selected model unavailable'); return; }
        opencodeModel = message.params?.value;
        const configOptions = [{ id: 'model', name: 'Model', type: 'select', currentValue: process.env.FAKE_ACP_MODEL_READBACK ?? opencodeModel, options: [{ value: opencodeModel, name: opencodeModel }] }, ...effortMenu()];
        update({ sessionUpdate: 'config_option_update', configOptions });
        result(message.id, { configOptions }); return;
      }
      if (agy && message.params?.configId === 'model' && process.env.FAKE_ACP_MODEL_CATALOG) {
        log({ kind: 'config', params: message.params });
        agyModel = message.params.value;
        // agy 1.5.18 reports the selected model and its effort menu together.
        const configOptions = [...agyModels(), ...effortMenu()];
        update({ sessionUpdate: 'config_option_update', configOptions });
        result(message.id, { configOptions }); return;
      }
      log({ kind: 'config', params: message.params });
      update({ sessionUpdate: 'config_option_update', configOptions: [{ id: message.params?.configId, currentValue: message.params?.value }] });
      result(message.id, {});
      return;
    case 'session/prompt':
      void prompt(message);
      return;
    case '_session/steering':
      log({ kind: 'steer', params: message.params });
      result(message.id, { outcome: 'injected' });
      return;
    case 'session/close':
      log({ kind: 'close' });
      result(message.id);
      return;
    default:
      error(message.id, -32601, `unknown ACP method: ${message.method}`);
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && typeof message.method !== 'string') {
    const resolve = reverse.get(message.id);
    reverse.delete(message.id);
    resolve?.(message.result ?? { error: message.error });
    return;
  }
  if (message.id === undefined) {
    if (message.method === 'session/cancel') {
      log({ kind: 'cancel' });
      toolParent?.kill('SIGKILL');
      // A `silent` prompt models an agent that never answers its cancel.
      for (const [id, kind] of [...pending]) {
        if (kind === 'silent') continue;
        pending.delete(id);
        result(id, answer('cancelled'));
      }
    }
    return;
  }
  void request(message);
});
