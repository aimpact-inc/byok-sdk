#!/usr/bin/env node
// Qualified app-server JSON-RPC fixture. No exec parser or exec event compatibility lane.
// FAKE_CODEX_USER_CONFIG: JSON of the user's effective config. `config/read`
// answers it; `mcpServerStatus/list` reports its `mcp_servers` merged with the
// thread's, a `codex_apps` server while it has `apps` and the thread did not
// turn the feature off, and one server per enabled plugin likewise.
// FAKE_CODEX_PROJECT_CONFIG: JSON of the project layer, in a `config/read` with a cwd only.
// FAKE_CODEX_STATUS_EXTRA: JSON array of more status entries, a source config/read does not show.
// FAKE_CODEX_LOGIN_HANG=1 / FAKE_CODEX_APP_SERVER_HELP_HANG=1: `login status` / `app-server --help` never answer.
// FAKE_CODEX_HANG_PID_FILE=<path>: a hanging probe first writes its pid to <path>.
// FAKE_CODEX_PROBE_LOG=<path>: each `--version`, `--help` or `login` probe appends its argv line,
// prefixed with FAKE_CODEX_PROBE_TAG when set.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnProcessTreeDescendant } from '../../../../platform/src/__tests__/fixtures/process-tree-receipt.mjs';
const argv = process.argv.slice(2);
const config = {};
for (let i = 0; i < argv.length; i++)
  if (argv[i] === '-c') {
    const value = argv[++i];
    const eq = value.indexOf('=');
    config[value.slice(0, eq)] = value.slice(eq + 1);
  }
if (process.env.FAKE_CODEX_PROBE_LOG && (argv.includes('--version') || argv.includes('--help') || argv[0] === 'login'))
  appendFileSync(process.env.FAKE_CODEX_PROBE_LOG, `${process.env.FAKE_CODEX_PROBE_TAG ? `${process.env.FAKE_CODEX_PROBE_TAG} ` : ''}${argv.join(' ')}\n`);
if (argv.includes('--version')) {
  console.log(process.env.FAKE_CODEX_VERSION ?? 'codex-cli 0.175.0');
  process.exit(0);
}
if ((argv[0] === 'login' && process.env.FAKE_CODEX_LOGIN_HANG === '1')
  || (argv.includes('app-server') && argv.includes('--help') && process.env.FAKE_CODEX_APP_SERVER_HELP_HANG === '1')) {
  if (process.env.FAKE_CODEX_HANG_PID_FILE) writeFileSync(process.env.FAKE_CODEX_HANG_PID_FILE, String(process.pid));
  setInterval(() => {}, 60_000);
  await new Promise(() => {});
}
if (argv[0] === 'login') {
  console.error(
    process.env.FAKE_CODEX_LOGIN_STATUS_OUTPUT ??
      (process.env.FAKE_CODEX_LOGGED_IN === '0'
        ? 'Not logged in'
        : 'Logged in using ChatGPT'),
  );
  process.exit(process.env.FAKE_CODEX_LOGGED_IN === '0' ? 1 : 0);
}
if (!argv.includes('app-server')) {
  console.error('fixture requires app-server; exec is removed');
  process.exit(2);
}
if (argv.includes('--help')) {
  if (process.env.FAKE_CODEX_NO_APP_SERVER === '1') process.exit(2);
  console.log('app-server --listen stdio://');
  process.exit(0);
}
if (process.env.FAKE_CODEX_ENV_RECEIPT) {
  // Presence and comparisons only: never persist credential or ambient values.
  writeFileSync(process.env.FAKE_CODEX_ENV_RECEIPT, JSON.stringify({
    present: Object.fromEntries(Object.keys(process.env).map((name) => [name, true])),
    configMatches: process.env.MY_ALLOWED_CONFIG === 'synthetic-config',
    authDiscoveryMatches: process.env.HOME === process.env.CODEX_HOME && process.env.USER === 'synthetic-user',
  }));
}
// FAKE_CODEX_HOME_RECEIPT: each CODEX_HOME entry and the target of its symbolic link.
if (process.env.FAKE_CODEX_HOME_RECEIPT) {
  const { readdirSync, readlinkSync } = await import('node:fs');
  const home = process.env.CODEX_HOME;
  writeFileSync(process.env.FAKE_CODEX_HOME_RECEIPT, JSON.stringify({ home, entries: Object.fromEntries(readdirSync(home).map(name => [name, readlinkSync(path.join(home, name))])) }));
}
if (process.env.FAKE_CODEX_PROCESS_TREE_FILE)
  await spawnProcessTreeDescendant({
    receiptFile: process.env.FAKE_CODEX_PROCESS_TREE_FILE,
    rootPid: process.pid,
    ignoreTerm: process.env.FAKE_CODEX_IGNORE_SIGTERM === '1',
  });
if (process.env.FAKE_CODEX_CRASH_WITH_STDERR) {
  console.error(process.env.FAKE_CODEX_CRASH_WITH_STDERR);
  process.exit(1);
}
const send = (value) => console.log(JSON.stringify(value));
const notify = (method, params) => send({ method, params });
let threadId = process.env.FAKE_CODEX_THREAD_ID ?? 'fake-thread-1';
/** Session MCP launch configs from the thread open, as real codex receives them. */
let sessionMcpServers = {};
/**
 * A real MCP stdio client, the way codex calls a session server's tool:
 * spawn it with its configured command/args/env, initialize, list tools,
 * call one tool, then close stdin and require the server to exit.
 */
async function callSessionMcpTool(name, tool, args) {
  const connection = await openSessionMcp(name);
  try { return await connection.call(tool, args); }
  finally { await connection.close(); }
}

async function openSessionMcp(name, detached = false) {
  const server = sessionMcpServers[name];
  if (!server) throw new Error(`no session MCP server ${name}`);
  const child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...(server.env ?? {}) }, detached, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
      const frame = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      pending.get(frame.id)?.(frame);
      pending.delete(frame.id);
    }
  });
  let next = 1;
  const rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-codex', version: '1' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const listed = await rpc('tools/list', {});
    if (process.env.FAKE_CODEX_MCP_TOOLS_RECEIPT) writeFileSync(process.env.FAKE_CODEX_MCP_TOOLS_RECEIPT, JSON.stringify(listed.result));
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  return { pid: child.pid, call: (name, args) => rpc('tools/call', { name, arguments: args }), close: async () => {
    child.stdin.end();
    // A stdio MCP server exits once its client closes stdin; codex does not reap it.
    const exited = child.exitCode !== null || child.signalCode !== null || await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5_000);
      child.once('exit', () => { clearTimeout(timer); resolve(true); });
    });
    if (!exited) {
      child.kill('SIGKILL');
      throw new Error(`session MCP server ${name} did not exit after its stdin closed`);
    }
  } };
}
let persistentMcp;
let turn = 0;
let active = null;
const receipt = (frame) => {
  if (process.env.FAKE_CODEX_RPC_RECEIPT)
    writeFileSync(
      process.env.FAKE_CODEX_RPC_RECEIPT,
      JSON.stringify(frame) + '\n',
      { flag: 'a' },
    );
};
const complete = (id, status = 'completed') => {
  if (active !== id) return;
  active = null;
  notify('turn/completed', {
    threadId,
    turn: {
      id,
      status,
      ...(status === 'failed'
        ? {
            error: {
              message:
                process.env.FAKE_CODEX_FAIL_MESSAGE ?? 'fixture turn failed',
              // JSON of the turn's `codexErrorInfo`, when set.
              ...(process.env.FAKE_CODEX_ERROR_INFO === undefined
                ? {}
                : { codexErrorInfo: JSON.parse(process.env.FAKE_CODEX_ERROR_INFO) }),
            },
          }
        : {}),
    },
  });
};
async function runTurn(id, input) {
  notify('turn/started', { threadId, turn: { id } });
  if (process.env.FAKE_CODEX_ABORT_TREE) {
    if (turn === 1) {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      await new Promise(resolve => child.once('spawn', resolve));
      writeFileSync(process.env.FAKE_CODEX_ABORT_TREE, JSON.stringify({ child: child.pid, mcp: (await persistentMcp).pid }));
      return;
    }
    const reply = await (await persistentMcp).call('echo', { text: 'after abort' });
    notify('item/completed', { threadId, turnId: id, item: { id: 'mcp-after-abort', type: 'mcpToolCall', server: 'host', tool: 'echo', result: reply.result, status: reply.error ? 'failed' : 'completed' } });
  }
  if (process.env.FAKE_CODEX_PLAN_UPDATES) {
    for (const update of JSON.parse(process.env.FAKE_CODEX_PLAN_UPDATES)) {
      notify('turn/plan/updated', { threadId, turnId: id, ...update });
    }
  }
  notify('item/started', {
    threadId,
    turnId: id,
    item: {
      id: 'cmd-1',
      type: 'commandExecution',
      command: 'echo hello',
      status: 'inProgress',
    },
  });
  if (process.env.FAKE_CODEX_EXIT_NO_TERMINAL === '1') {
    console.error('fixture stopped without terminal');
    process.exit(1);
  }
  if (process.env.FAKE_CODEX_SERVER_REQUEST) {
    send({
      id: 'server-req',
      method: process.env.FAKE_CODEX_SERVER_REQUEST,
      params: { threadId },
    });
  }
  if (process.env.FAKE_CODEX_HANG === '1') return;
  if (process.env.FAKE_CODEX_MISSING_TOOL_ID === '1') {
    notify('item/completed', {
      threadId,
      item: { type: 'commandExecution', status: 'completed' },
    });
    return;
  }
  notify('item/completed', {
    threadId,
    turnId: id,
    item: {
      id: 'cmd-1',
      type: 'commandExecution',
      command: 'echo hello',
      aggregatedOutput: 'hello\n',
      exitCode: 0,
      status: 'completed',
    },
  });
  if (process.env.FAKE_CODEX_ARTIFACT_NAME) {
    const name = process.env.FAKE_CODEX_ARTIFACT_NAME;
    writeFileSync(
      path.resolve(process.cwd(), name),
      process.env.FAKE_CODEX_ARTIFACT_CONTENT ?? 'artifact from fake codex',
    );
    notify('item/completed', {
      threadId,
      turnId: id,
      item: {
        id: 'file-1',
        type: 'fileChange',
        changes: [{ path: path.resolve(process.cwd(), name), kind: 'add' }],
        status: 'completed',
      },
    });
  }
  if (process.env.FAKE_CODEX_SUBMIT_RESULT) {
    const args = JSON.parse(process.env.FAKE_CODEX_SUBMIT_RESULT);
    const response = await callSessionMcpTool('byokagentresult', 'submit_result', args);
    notify('item/completed', {
      threadId,
      turnId: id,
      item: {
        id: 'mcp-result-1', type: 'mcpToolCall', server: 'byokagentresult', tool: 'submit_result', arguments: args,
        ...(response.error === undefined ? { result: response.result } : { error: response.error }),
        status: response.error === undefined && response.result?.isError !== true ? 'completed' : 'failed',
      },
    });
  }
  if (process.env.FAKE_CODEX_MCP_TOOL_CALL) {
    const [server, tool] = process.env.FAKE_CODEX_MCP_TOOL_CALL.split('/');
    // Real Codex enables every tool of a configured server unless the user's
    // own config narrows it with enabled_tools.
    const configured = config[`mcp_servers.${server}.enabled_tools`];
    if (config[`mcp_servers.${server}.command`] === undefined
      || (configured !== undefined && !JSON.parse(configured).includes(tool))) {
      notify('error', {
        threadId,
        error: { message: 'MCP tool requires approval' },
      });
      complete(id, 'failed');
      return;
    }
    notify('item/completed', {
      threadId,
      turnId: id,
      item: {
        id: 'mcp-1',
        type: 'mcpToolCall',
        server,
        tool,
        arguments: {},
        result: { ok: true },
        status: 'completed',
      },
    });
  }
  // FAKE_CODEX_ECHO_MCP=1: the reply echoes the session MCP configs raw and JSON-encoded once and twice.
  const echoed = JSON.stringify(sessionMcpServers);
  const messageText = process.env.FAKE_CODEX_ECHO_MCP === '1'
    ? `mcp ${echoed} ${JSON.stringify(echoed)}`
    : input.map((p) => p.text ?? '').join('')
      ? 'hello from fake codex'
      : 'empty prompt';
  // FAKE_CODEX_MESSAGE_DELTAS=1: stream the message as two deltas, plus one
  // delta of a stale turn. FAKE_CODEX_REPLY_GATE=<dir> then waits for
  // `<dir>/release` before the completed item.
  if (process.env.FAKE_CODEX_MESSAGE_DELTAS === '1') {
    notify('item/agentMessage/delta', { threadId, turnId: 'stale-turn', itemId: 'stale-item', delta: 'STALE' });
    const half = Math.ceil(messageText.length / 2);
    for (const delta of [messageText.slice(0, half), messageText.slice(half)])
      notify('item/agentMessage/delta', { threadId, turnId: id, itemId: 'message-1', delta });
    const gate = process.env.FAKE_CODEX_REPLY_GATE;
    while (gate && !existsSync(path.join(gate, 'release'))) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  notify('item/completed', {
    threadId,
    turnId: id,
    item: {
      id: 'message-1',
      type: 'agentMessage',
      text: messageText,
    },
  });
  notify('thread/tokenUsage/updated', {
    threadId,
    tokenUsage: {
      last: {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 10,
        reasoningOutputTokens: 2,
        totalTokens: 110,
      },
      total: {
        inputTokens: 100 * turn,
        cachedInputTokens: 20 * turn,
        outputTokens: 10 * turn,
        reasoningOutputTokens: 2 * turn,
      },
      modelContextWindow: 10000,
    },
  });
  if (process.env.FAKE_CODEX_TURN_FAILS === '1') {
    if (process.env.FAKE_CODEX_QUOTA_RESET_AT) {
      notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, resetsAt: Number(process.env.FAKE_CODEX_QUOTA_RESET_AT) } } });
    }
    notify('error', {
      threadId,
      error: {
        message: process.env.FAKE_CODEX_FAIL_MESSAGE ?? 'fixture turn failed',
      },
    });
    complete(id, 'failed');
    return;
  }
  complete(id);
}
const userConfig = JSON.parse(process.env.FAKE_CODEX_USER_CONFIG ?? '{}');
const projectConfig = JSON.parse(process.env.FAKE_CODEX_PROJECT_CONFIG ?? '{}');
let threadFeatures = {};
function mcpStatus() {
  const merged = { ...userConfig.mcp_servers };
  for (const [name, server] of Object.entries(sessionMcpServers)) merged[name] = { ...merged[name], ...server };
  const status = (name, on, pluginId = null) => ({ name, runtimeStatus: on ? 'connected' : 'disabled', pluginId, tools: {}, resources: [], resourceTemplates: [], authStatus: 'unsupported' });
  return [
    ...Object.entries(merged).map(([name, server]) => status(name, server.enabled !== false)),
    ...(userConfig.apps !== undefined && threadFeatures.apps !== false ? [status('codex_apps', true)] : []),
    ...Object.entries(userConfig.plugins ?? {}).filter(([, plugin]) => plugin.enabled !== false && threadFeatures.plugins !== false)
      .map(([pluginId]) => status(`${pluginId.split('@')[0]}_srv`, true, pluginId)),
    ...JSON.parse(process.env.FAKE_CODEX_STATUS_EXTRA ?? '[]'),
  ];
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    process.exit(2);
  }
  receipt(frame);
  if (frame.id === undefined) return;
  const { id, method, params = {} } = frame;
  if (!method) return;
  if (method === 'initialize') {
    send({ id, result: { userAgent: 'fake-codex/0.175.0' } });
    return;
  }
  if (method === 'account/read') {
    const type = process.env.FAKE_CODEX_ACCOUNT_TYPE ?? 'chatgpt';
    send({ id, result: { account: type === 'absent' ? null : { type }, requiresOpenaiAuth: true } });
    return;
  }
  if (method === 'config/read') {
    // As Codex: the project layer belongs to a cwd, and `layers` starts with the highest one.
    send({ id, result: { config: params.cwd === undefined ? userConfig : { ...userConfig, ...projectConfig }, origins: {},
      ...(params.includeLayers === true ? { layers: [{ name: { type: 'user' }, version: '1', config: userConfig }] } : {}) } });
    return;
  }
  if (method === 'mcpServerStatus/list') {
    send({ id, result: { data: mcpStatus(), nextCursor: null } });
    return;
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    if (process.env.FAKE_CODEX_HANG_BEFORE_THREAD === '1') return;
    if (params.serviceTier === 'turbo') {
      send({ id, error: { code: -32600, message: 'Invalid request: unknown variant `turbo`, expected one of `default`, `fast`, `flex`, `priority`' } });
      return;
    }
    threadFeatures = Object.fromEntries(
      Object.entries(params.config ?? {})
        .filter(([key]) => key.startsWith('features.'))
        .map(([key, value]) => [key.slice('features.'.length), value]),
    );
    // Session MCP servers arrive in the open's config; codex merges them into
    // the user's own config field by field.
    for (const [name, server] of Object.entries(params.config?.mcp_servers ?? {}))
      if (server.command !== undefined) config[`mcp_servers.${name}.command`] = JSON.stringify(server.command);
    sessionMcpServers = { ...sessionMcpServers, ...(params.config?.mcp_servers ?? {}) };
    if (process.env.FAKE_CODEX_ABORT_TREE) {
      persistentMcp = openSessionMcp('host', true);
      void persistentMcp.catch(error => { console.error(error.message); process.exit(1); });
    }
    if (method === 'thread/resume' && params.threadId !== threadId) {
      send({
        id,
        error: {
          code: Number(process.env.FAKE_CODEX_RESUME_ERROR_CODE ?? -32600),
          message: `no rollout found for thread id ${params.threadId}`,
        },
      });
      return;
    }
    send({
      id,
      result: {
        thread:
          process.env.FAKE_CODEX_NO_THREAD_STARTED === '1'
            ? {}
            : { id: process.env.FAKE_CODEX_REPORTED_THREAD_ID ?? threadId },
        model: params.model ?? userConfig.model ?? 'fake-model',
        reasoningEffort: method === 'thread/resume' ? null : (process.env.FAKE_CODEX_EFFORT_READBACK ?? params.config?.model_reasoning_effort ?? null),
        approvalPolicy: params.approvalPolicy,
        runtimeWorkspaceRoots: params.runtimeWorkspaceRoots,
        ...(params.serviceTier === undefined || process.env.FAKE_CODEX_TIER_READBACK === 'missing' ? {} : {
          serviceTier: process.env.FAKE_CODEX_TIER_READBACK === 'default' || params.serviceTier === 'default'
            ? null : process.env.FAKE_CODEX_TIER_READBACK ?? params.serviceTier,
        }),
      },
    });
    if (method === 'thread/resume')
      notify('thread/tokenUsage/updated', {
        threadId,
        tokenUsage: {
          total: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          last: null,
        },
      });
    return;
  }
  if (method === 'thread/settings/update') {
    send({ id, result: {} });
    notify('thread/settings/updated', { threadId, threadSettings: { effort: process.env.FAKE_CODEX_EFFORT_READBACK ?? params.effort } });
    return;
  }
  if (method === 'turn/start') {
    active = `turn-${++turn}`;
    if (turn > 1 && process.env.FAKE_CODEX_HANG_FOLLOWUP === '1') return;
    if (process.env.FAKE_CODEX_HANG_TURN_START === '1') return;
    // Two frames and no reply: a failed turn, then a frame a failing consumer can halt on.
    if (process.env.FAKE_CODEX_FAIL_IN_START === '1') {
      complete(active, 'failed');
      notify('thread/tokenUsage/updated', {
        threadId,
        tokenUsage: { total: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }, last: null },
      });
      return;
    }
    send({ id, result: { turn: { id: active } } });
    if (process.env.FAKE_CODEX_TIER_UPDATE) notify('thread/settings/updated', { threadId, threadSettings: { serviceTier: process.env.FAKE_CODEX_TIER_UPDATE } });
    const current = active;
    setTimeout(() => void runTurn(current, params.input ?? []), 5);
    return;
  }
  if (method === 'turn/steer') {
    if (process.env.FAKE_CODEX_HANG_STEER === '1') return;
    if (params.expectedTurnId !== active) {
      send({ id, error: { code: -32000, message: 'expected turn mismatch' } });
      return;
    }
    send({ id, result: {} });
    return;
  }
  if (method === 'turn/interrupt') {
    if (process.env.FAKE_CODEX_LATE_INTERRUPT === '1') return;
    send({ id, result: {} });
    if (active && process.env.FAKE_CODEX_CHILD_COMPLETES_FIRST) {
      const interrupted = active;
      notify('turn/completed', { threadId: process.env.FAKE_CODEX_CHILD_COMPLETES_FIRST, turn: { id: interrupted, status: 'completed' } });
      setTimeout(() => complete(interrupted, 'interrupted'), 50);
    } else if (active) complete(active, 'interrupted');
    return;
  }
  send({ id, error: { code: -32601, message: 'unsupported fake method' } });
});
