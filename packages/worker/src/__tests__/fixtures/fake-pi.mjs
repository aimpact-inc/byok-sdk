#!/usr/bin/env node
// Fake `pi --mode rpc`: replays a representative, empirically grounded frame
// sequence (pi's bundled docs/rpc.md, cross-checked against live probes of
// @earendil-works/pi-coding-agent 0.84.2 against its documented RPC contract
// traffic) without spawning a real LLM call. Substituted for the real pi
// binary via PiAdapterOptions.resolveBin/spawnFn in tests.
//
// Argv validation (2026-07-16 hardening): real pi rejects any flag it
// doesn't recognize with `Error: Unknown option: --xxx` on stderr and exit
// code 1. ALLOWED_FLAGS below is deliberately
// scoped to exactly what packages/client/src/adapters/pi/*.ts can ever
// construct (not pi's full flag surface) — anything else fails exactly like
// real pi would, so a future flag regression fails a test instead of
// silently passing.
//
// Env toggles:
//   FAKE_PI_REPLY_GATE=<dir>     -> after each reply delta, wait for the Host
//                                    to create `next` or `finish` in this dir.
//                                    Tests can read each real draft before
//                                    the next delta or terminal is emitted.
//   FAKE_PI_NO_KEY=1              -> `prompt` responds success:false, mirroring
//                                    pi's real "No API key found..." rejection.
//   FAKE_PI_VERSION=<text>        -> overrides the `--version` output.
//   FAKE_PI_SESSION_ID=<id>       -> this run's "real" pi session id, reported
//                                    via get_state.data.sessionId (default
//                                    'fake-session-1'). A `--session <id>`
//                                    arg is validated against this exactly
//                                    like real pi validates a resume target
//                                    against its own session store: a
//                                    mismatch exits 1 with pi's real
//                                    "No session found matching '<id>'"
//                                    message (empirically confirmed).
//   FAKE_PI_GET_STATE_FAIL=1     -> get_state responds success:false instead
//                                    of reporting a sessionId — simulates pi
//                                    failing to yield an authoritative
//                                    session id on a fresh (non-resume)
//                                    start(), which must now fail closed
//                                    (finding F8) instead of falling back to
//                                    a locally-generated UUID.
//   FAKE_PI_GET_STATE_EXIT=1     -> exit 1 on get_state, before answering it.
//   FAKE_PI_CRASH_WITH_STDERR=<msg> -> write <msg> to stderr and exit 1
//                                    immediately, before reading any stdin —
//                                    simulates finding #1's "bad flag ->
//                                    instant exit" shape for testing
//                                    rpc-client.ts's stderr-ring-buffer
//                                    surfacing, independent of any specific
//                                    argv-validation failure.
//   FAKE_PI_EXTENSION_UI_REQUEST=<method> -> before the final assistant
//                                    text, emit an `extension_ui_request`
//                                    with this `method` (e.g. "confirm") and
//                                    BLOCK (exactly like real pi per its own
//                                    docs/rpc.md) until a matching
//                                    `extension_ui_response` arrives on
//                                    stdin. The final assistant text then
//                                    echoes the received response
//                                    (`ui-response:<json>`) so a test can
//                                    assert rpc-client.ts answered it
//                                    correctly without a separate
//                                    side-channel.
//   FAKE_PI_ARTIFACT_NAME=<path>  -> before the normal reply, write a file of
//                                    FAKE_PI_ARTIFACT_SIZE bytes (default
//                                    70000, i.e. >64KB) at this path (relative
//                                    to cwd == the task workspace dir) and
//                                    emit an `artifact` RPC message naming it.
//                                    `events.ts` maps `artifact` 1:1 to a
//                                    byok `AgentEvent` (M1-4 blob-path e2e —
//                                    real pi has no native equivalent; see the
//                                    doc comment on that mapping case).
//   FAKE_PI_ARTIFACT_SIZE=<bytes>        -> overrides the artifact file size.
//   FAKE_PI_ARTIFACT_CONTENT_TYPE=<mime> -> overrides the reported contentType
//                                           (default application/octet-stream).
//   FAKE_PI_HANG_AFTER_TOOL=1     -> after the bash tool_use/tool_result (and
//                                    the artifact block, if any), stop —
//                                    never send turn_end/agent_end/agent_settled on its
//                                    own. Without this, the whole canned
//                                    sequence sends synchronously fast enough
//                                    that a task.cancel racing it can lose
//                                    every time (the task reaches Complete
//                                    before the cancel arrives). Leaves the
//                                    task genuinely `Running` so an M1-4 e2e
//                                    cancel test has something real to cancel;
//                                    the daemon's own `handleCancel` doesn't
//                                    wait on this process's events at all —
//                                    it reports task.cancelled and kills this
//                                    process directly (SIGTERM), so no reply
//                                    to `abort` is required for the cancel
//                                    path to complete correctly.
//   FAKE_PI_STEERS_DELIVERED=<n> -> deliver only the first n steers and leave
//                                    the later ones queued (default: all).
//   FAKE_PI_ABORT_SILENT=1       -> never answer `abort` and keep running.
//   FAKE_PI_AUTO_RETRY_FAIL=1    -> emit an exhausted native retry terminal
//                                    instead of agent_settled.
//   FAKE_PI_AUTO_RETRY_FINAL_ERROR=<text> -> that terminal's `finalError`.
//   FAKE_PI_TRAJECTORY=<gap>     -> one trajectory gap for the execution
//                                    record (Octop T1); the rest of the
//                                    sequence is unchanged:
//                                    `exit-before-tool` exits after accepting the prompt.
//                                    `missing-tool-end` never ends call_1;
//                                    `stdout-noise` writes one non-JSON stdout
//                                    line; `killed` answers get_state, writes
//                                    half of call_1's end frame, then
//                                    SIGKILLs itself;
//                                    `open-calls` first starts 4097 calls
//                                    that never end.
//   FAKE_PI_IGNORE_TERM=1        -> root and lifecycle descendant ignore
//                                    SIGTERM, proving close escalates to SIGKILL.
//   FAKE_PI_ESCAPE_LOG=<path>    -> escape-race fixture: the descendant spawns
//                                    a fresh child every 100ms and appends each
//                                    pid to this file, so a test can assert
//                                    close() never resolves while a recorded pid
//                                    is still alive. See
//                                    ./process-tree-descendant.mjs.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { spawnProcessTreeDescendant } from '../../../../platform/src/__tests__/fixtures/process-tree-receipt.mjs';

const argv = process.argv.slice(2);

if (argv.includes('--version')) {
  process.stdout.write(`${process.env.FAKE_PI_VERSION ?? '1.9.1'}\n`);
  process.exit(0);
}

if (process.env.FAKE_PI_CRASH_WITH_STDERR) {
  process.stderr.write(`${process.env.FAKE_PI_CRASH_WITH_STDERR}\n`);
  process.exit(1);
}

// Exactly the flags packages/client/src/adapters/pi/*.ts can ever construct
// today — see the module doc comment above for why this is intentionally
// narrow rather than mirroring pi's entire `--help` surface.
const FLAG_TAKES_VALUE = {
  '--config': true,
  '--no-skills': false,
  '--no-extensions': false,
  '--mode': true,
  '--session': true,
  '--thinking': true,
  '--provider': true,
  '--model': true,
  '--exact-model': true,
  '--extension': true,
  '--tools': true,
  '--exclude-tools': true,
  '--no-tools': false,
};

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (/^--config-digest=[0-9a-f]{64}$/.test(arg)) continue;
  if (!arg.startsWith('--')) continue;
  if (!(arg in FLAG_TAKES_VALUE)) {
    process.stderr.write(`Error: Unknown option: ${arg}\n`);
    process.exit(1);
  }
  if (FLAG_TAKES_VALUE[arg]) i += 1; // skip this flag's value token
}

// The SDK entry separates the tool/session cwd from the process cwd. Mirror
// that explicit config contract; do not change process.cwd() in this fixture.
const configIndex = argv.indexOf('--config');
const rpcConfig = configIndex < 0 ? undefined : JSON.parse(readFileSync(argv[configIndex + 1], 'utf8'));
const sessionCwd = rpcConfig?.cwd ?? process.cwd();

const sessionId = process.env.FAKE_PI_SESSION_ID ?? 'fake-session-1';

// Row 3 lifecycle fixture: the adapter-owned runtime root launches a real
// descendant, which launches a real grandchild — three levels, because a
// direct-child-only termination and a one-level sweep look identical at two.
// Both deliberately outlive a direct-child-only SIGTERM. The PID receipt (see
// ./process-tree-descendant.mjs, which writes it) lets tests prove process-tree
// quiescence without mocking process APIs. It is opt-in so the ordinary fixture
// remains byte-for-byte equivalent in behavior for every pre-existing adapter
// test.
const processTreeFile = process.env.FAKE_PI_PROCESS_TREE_FILE;
if (processTreeFile) {
  const ignoreTerm = process.env.FAKE_PI_IGNORE_TERM === '1';
  if (ignoreTerm) process.on('SIGTERM', () => {});
  // Awaited: the receipt must be complete before the first protocol frame.
  await spawnProcessTreeDescendant({
    receiptFile: processTreeFile,
    rootPid: process.pid,
    ignoreTerm,
    escapeLog: process.env.FAKE_PI_ESCAPE_LOG ?? '',
  });
}

const sessionIdx = argv.indexOf('--session');
if (sessionIdx !== -1) {
  const requested = argv[sessionIdx + 1];
  if (requested !== sessionId) {
    // Verbatim format, retained from an empirical pi resume failure given
    // an unknown/unminted session id in a fresh cwd.
    process.stderr.write(`No session found matching '${requested}'\n`);
    process.exit(1);
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function waitForReplyGate(name) {
  const gate = process.env.FAKE_PI_REPLY_GATE;
  if (!gate) return;
  while (!existsSync(path.join(gate, name))) await new Promise(resolve => setTimeout(resolve, 10));
}

/** Queued steers, and how many steers came in (see FAKE_PI_STEERS_DELIVERED). */
const steering = [];
let steersSeen = 0;
/** id -> resolve function, for extension_ui_request/response correlation (see FAKE_PI_EXTENSION_UI_REQUEST above). */
const pendingExtensionUiResolvers = new Map();
/** FAKE_PI_TRAJECTORY=killed: die mid-frame once start() has its session id. */

rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ type: 'response', command: 'parse', success: false, error: 'Failed to parse command' });
    return;
  }

  if (msg.type === 'extension_ui_response') {
    const resolver = pendingExtensionUiResolvers.get(msg.id);
    if (resolver) {
      pendingExtensionUiResolvers.delete(msg.id);
      resolver(msg);
    }
    return;
  }

  handleCommand(msg);
});

async function handleCommand(msg) {
  const imageLog = process.env.FAKE_PI_IMAGE_RECEIPT;
  if (imageLog && (msg.type === 'prompt' || msg.type === 'steer')) {
    writeFileSync(imageLog, JSON.stringify({ type: msg.type, images: msg.images }) + '\n', { flag: 'a' });
  }
  switch (msg.type) {
    case 'get_session_stats':
      send({ type: 'response', command: 'get_session_stats', id: msg.id, success: true, data: { contextUsage: JSON.parse(process.env.FAKE_PI_CONTEXT_USAGE ?? '{"tokens":0,"contextWindow":1000000,"percent":0}') } });
      break;
    case 'get_state':
      if (process.env.FAKE_PI_GET_STATE_EXIT === '1') process.exit(1);
      if (process.env.FAKE_PI_GET_STATE_FAIL === '1') {
        // Simulates get_state failing/omitting sessionId (finding F8) —
        // start() must fail closed here, not mint a fabricated session id.
        send({
          type: 'response',
          command: 'get_state',
          success: false,
          id: msg.id,
          error: 'fake get_state failure (test fixture)',
        });
        break;
      }
      send({
        type: 'response',
        command: 'get_state',
        success: true,
        id: msg.id,
        data: { model: { id: 'fake-model', input: process.env.FAKE_PI_IMAGES === '1' ? ['text', 'image'] : ['text'] }, thinkingLevel: process.env.FAKE_PI_EFFORT_READBACK ?? (argv.includes('--thinking') ? argv[argv.indexOf('--thinking') + 1] : 'off'), isStreaming: false, sessionId },
      });
      break;

    case 'prompt': {
      if (process.env.FAKE_PI_NO_KEY === '1') {
        send({
          type: 'response',
          command: 'prompt',
          success: false,
          id: msg.id,
          error: 'No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key.',
        });
        break;
      }
      if (process.env.FAKE_PI_TRAJECTORY === 'exit-before-tool') {
        // A tool from an extension's earlier run does not belong to this prompt.
        send({ type: 'tool_execution_start', toolCallId: 'earlier', toolName: 'bash', args: {} });
        send({ type: 'agent_settled', aborted: false });
      }
      send({ type: 'response', command: 'prompt', success: true, id: msg.id, data: { disposition: 'started' } });
      // Representative event sequence (shapes verbatim from pi's docs/rpc.md
      // and this task's live probes): a bash tool call, then a streamed
      // assistant text reply, then the real settle event.
      send({ type: 'agent_start' });
      send({ type: 'turn_start' });
      if (process.env.FAKE_PI_PROVIDER_ERROR === '1' || process.env.FAKE_PI_OVERFLOW_RECOVERY === '1') {
        send({ type: 'message_end', message: { role: 'assistant', content: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
          stopReason: 'error', errorMessage: process.env.FAKE_PI_OVERFLOW_RECOVERY === '1'
            ? 'context window exceeded' : '401 authentication_error: Authorization: Bearer fake-secret' } });
        send({ type: 'agent_end', messages: [], willRetry: false });
        if (process.env.FAKE_PI_OVERFLOW_RECOVERY === '1') {
          send({ type: 'compaction_start', reason: 'overflow' });
          send({ type: 'compaction_end', aborted: false, willRetry: true });
          send({ type: 'agent_start' });
          send({ type: 'message_end', message: { role: 'assistant', content: [],
            usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 }, stopReason: 'stop' } });
          send({ type: 'agent_end', messages: [], willRetry: false });
        }
        send({ type: 'agent_settled', aborted: false });
        break;
      }
      const trajectory = process.env.FAKE_PI_TRAJECTORY;
      if (trajectory === 'exit-before-tool') {
        process.stdout.write('', () => process.exit(1));
        break;
      }
      if (trajectory === 'open-calls') {
        for (let index = 0; index < 4097; index++) {
          send({ type: 'tool_execution_start', toolCallId: `open_${index}`, toolName: 'bash', args: {} });
        }
      }
      send({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: { command: 'echo hi' },
      });
      if (trajectory === 'killed') {
        // Boot identity has already been answered; die during the admitted turn.
        process.stdout.write('{"type":"tool_execution_end"', () => process.kill(process.pid, 'SIGKILL'));

        break;
      }
      if (process.env.FAKE_PI_BUFFERED_EVENTS) {
        process.stdout.write('{"type":"turn_start"}\n'.repeat(Number(process.env.FAKE_PI_BUFFERED_EVENTS)), () => process.exit(1));
        break;
      }
      if (trajectory !== 'missing-tool-end') {
        send({
          type: 'tool_execution_end',
          toolCallId: 'call_1',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'hi\n' }] },
          isError: false,
        });
      }
      if (trajectory === 'stdout-noise') process.stdout.write('fake-pi diagnostic that is not a frame\n');
      const artifactName = process.env.FAKE_PI_ARTIFACT_NAME;
      if (artifactName) {
        const size = Number(process.env.FAKE_PI_ARTIFACT_SIZE ?? 70000);
        const contentType = process.env.FAKE_PI_ARTIFACT_CONTENT_TYPE ?? 'application/octet-stream';
        writeFileSync(path.resolve(sessionCwd, artifactName), Buffer.alloc(size, 'A'));
        send({
          type: 'tool_execution_start',
          toolCallId: 'call_artifact',
          toolName: 'write',
          args: { path: artifactName, content: `<${size} bytes written by fake-pi>` },
        });
        send({
          type: 'tool_execution_end',
          toolCallId: 'call_artifact',
          toolName: 'write',
          result: { content: [{ type: 'text', text: `Successfully wrote ${size} bytes to ${artifactName}` }] },
          isError: false,
        });
        send({ type: 'artifact', name: artifactName, contentType });
      }
      if (process.env.FAKE_PI_HANG_AFTER_TOOL === '1') {
        break; // stay Running indefinitely — see FAKE_PI_HANG_AFTER_TOOL above
      }
      if (process.env.FAKE_PI_AUTO_RETRY_FAIL === '1') {
        send({ type: 'auto_retry_end', success: false, attempt: 3, finalError: process.env.FAKE_PI_AUTO_RETRY_FINAL_ERROR ?? 'provider still unavailable' });
        break;
      }

      let finalTextPart1 = 'Hello ';
      let finalTextPart2 = 'world';
      const extUiMethod = process.env.FAKE_PI_EXTENSION_UI_REQUEST;
      if (extUiMethod) {
        const requestId = 'ext-ui-1';
        const responsePromise = new Promise((resolve) => pendingExtensionUiResolvers.set(requestId, resolve));
        send({
          type: 'extension_ui_request',
          id: requestId,
          method: extUiMethod,
          title: 'Fake extension dialog',
          ...(extUiMethod === 'confirm' ? { message: 'Proceed?' } : {}),
          ...(extUiMethod === 'select' ? { options: ['Allow', 'Block'] } : {}),
        });
        // Blocks exactly like real pi would per docs/rpc.md's "Extension UI
        // Protocol" — proves the adapter answers this instead of hanging.
        const uiResponse = await responsePromise;
        finalTextPart1 = `ui-response:${JSON.stringify(uiResponse)}`;
        finalTextPart2 = '';
      }

      send({ type: 'message_start', message: { role: 'assistant' } });
      send({
        type: 'message_update',
        message: {},
        assistantMessageEvent: { type: 'text_start', contentIndex: 0 },
      });
      send({
        type: 'message_update',
        message: {},
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: finalTextPart1 },
      });
      await waitForReplyGate('next');
      if (finalTextPart2) {
        send({
          type: 'message_update',
          message: {},
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: finalTextPart2 },
        });
      }
      await waitForReplyGate('finish');
      send({
        type: 'message_update',
        message: {},
        assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: finalTextPart1 + finalTextPart2 },
      });
      // Real pi always attaches the provider call's usage to an assistant
      // message_end (pi-ai initialises it before the first chunk), with
      // `input` already net of both cache figures.
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: finalTextPart1 + finalTextPart2 }],
          usage: {
            input: 90,
            output: 12,
            cacheRead: 30,
            cacheWrite: 0,
            totalTokens: 132,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
        },
      });
      send({ type: 'turn_end', message: {}, toolResults: [] });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: msg.message === 'fake native abort' });
      break;
    }

    case 'steer':
      // Real pi's order: the queue, the response, then at delivery the queue
      // again and the user message.
      steering.push(msg.message);
      send({ type: 'queue_update', steering, followUp: [] });
      send({ type: 'response', command: 'steer', success: true, id: msg.id, data: { disposition: 'queued' } });
      if (steersSeen++ < Number(process.env.FAKE_PI_STEERS_DELIVERED ?? Infinity)) {
        const message = { role: 'user', content: [{ type: 'text', text: steering.shift() }] };
        send({ type: 'queue_update', steering, followUp: [] });
        send({ type: 'message_start', message });
        send({ type: 'message_end', message });
      }
      break;

    case 'abort':
      if (process.env.FAKE_PI_ABORT_SILENT === '1') break;
      send({ type: 'response', command: 'abort', success: true, id: msg.id });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: true });
      break;

    case 'bash':
      send({
        type: 'response',
        command: 'bash',
        success: true,
        id: msg.id,
        data: { output: 'fake output\n', exitCode: 0, cancelled: false, truncated: false },
      });
      break;

    default:
      send({
        type: 'response',
        command: typeof msg.type === 'string' ? msg.type : 'unknown',
        success: false,
        id: msg.id,
        error: `Unknown command: ${msg.type}`,
      });
  }
}

if (process.env.FAKE_PI_HOST_READY === '1') process.stdout.write(JSON.stringify({ type: 'byok_host_ready', sessionId }) + '\n');
