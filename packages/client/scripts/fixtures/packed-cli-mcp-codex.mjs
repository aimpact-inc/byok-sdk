import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { prependAgentMemoryModeGuidance } from '../../src/daemon/memory-guidance.ts';

// Packed-artifact probe: emulate the qualified app-server transport, but call
// the actual projected MCP child. No model request or exec compatibility lane.
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('codex-cli 0.175.0'); process.exit(0); }
if (argv[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (argv[0] === 'app-server' && argv.includes('--help')) {
  console.log('app-server --listen stdio://'); process.exit(0);
}
const overrides = new Map();
for (let index = 0; index < argv.length; index++) {
  if (argv[index] === '-c') {
    const value = argv[++index];
    const equal = value.indexOf('=');
    overrides.set(value.slice(0, equal), JSON.parse(value.slice(equal + 1)));
  }
}
assert.equal(argv[0], 'app-server', 'fixture supports only app-server');
assert.equal(argv[argv.indexOf('--listen') + 1], 'stdio://');
assert.equal(overrides.get('sandbox_mode'), undefined);
// Task MCP servers arrive in the thread/start or thread/resume config, as
// OAR `mcpServers`, never in argv. Each server carries its exact grants.
assert.ok(![...overrides.keys()].some(key => key.startsWith('mcp_servers')), 'MCP servers must not be in argv');
let echoServer;
let resultServer;

async function callTool(server, tool, args) {
  assert.ok(server, 'the open request carried no requested MCP server');
  assert.equal(server.enabled, true);
  const env = { ...process.env, ...server.env };
  const child = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  const requests = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const message = JSON.parse(line);
    const resolve = requests.get(message.id);
    if (resolve) { requests.delete(message.id); resolve(message); }
  });
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    requests.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => { if (error) reject(error); });
  });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`MCP helper exited ${code}: ${stderr}`)));
  });
  // A closed pipe or missing response must fail the smoke, never count as echo.
  const prematureExit = exit.then(() => { throw new Error('MCP helper exited before its response'); });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { child.kill(); reject(new Error(`MCP helper response timed out (${tool}): ${stderr}`)); }, 5000);
  });
  const request = (...args) => Promise.race([rpc(...args), prematureExit, timeout]);
  try {
    const initialized = await request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'packed-codex-probe', version: '1' } });
    assert.ok(initialized.result);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = await request(2, 'tools/list', {});
    assert.ok(tools.result.tools.some(entry => entry.name === tool));
    const reply = await request(3, 'tools/call', { name: tool, arguments: args });
    assert.notEqual(reply.result?.isError, true);
    if (tool === 'echo') assert.ok(reply.result.content.some(item => item.type === 'text' && item.text === 'byok-echo:CLI_MCP_OK'));
    else {
      assert.equal(tool, 'submit_result');
      const receipt = JSON.parse(reply.result.content.find(item => item.type === 'text').text);
      assert.equal(receipt.state, 'staged'); assert.match(receipt.receiptId, /^[0-9a-f-]{36}$/);
    }
    child.stdin.end(); await Promise.race([exit, timeout]);
    return reply.result;
  } finally {
    // A successful exit may reject the premature-exit branch after the last
    // request; Promise.race has already installed its rejection handler.
    clearTimeout(timer); lines.close(); requests.clear(); child.kill();
  }
}

const send = message => console.log(JSON.stringify(message));
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });
const threadId = 'packed-cli-session';
let initialized = false;
let ready = false;
let opened = false;
let active = false;
let turn = 0;
async function runTurn(turnId) {
  notify('turn/started', { threadId, turn: { id: turnId } });
  const item = { id: `echo-${turn}`, type: 'mcpToolCall', server: 'echo', tool: 'echo', arguments: { text: 'CLI_MCP_OK' } };
  notify('item/started', { threadId, turnId, item: { ...item, status: 'inProgress' } });
  try {
    const result = await callTool(echoServer, 'echo', { text: 'CLI_MCP_OK' });
    if (resultServer) await callTool(resultServer, 'submit_result', { verdict: 'pass', source: 'packed-cli' });
    notify('item/completed', { threadId, turnId, item: { ...item, status: 'completed', result } });
    notify('item/completed', { threadId, turnId, item: { id: `reply-${turn}`, type: 'agentMessage', text: 'CLI_MCP_OK' } });
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: {
      last: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
      total: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 },
    } });
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
  } catch (error) {
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error: { message: String(error) } } });
  } finally { active = false; }
}
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  const { id, method, params = {} } = frame;
  if (method === 'initialized') { assert.ok(initialized); ready = true; return; }
  if (id === undefined) return;
  if (method === 'initialize') {
    assert.equal(params.capabilities.experimentalApi, true);
    initialized = true; send({ jsonrpc: '2.0', id, result: { userAgent: 'packed-codex-probe' } }); return;
  }
  assert.ok(ready, 'initialize/initialized must precede session requests');
  if (method === 'config/read') {
    send({ jsonrpc: '2.0', id, result: { config: { mcp_servers: {} }, layers: [] } }); return;
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    assert.equal(params.approvalPolicy, 'on-request');
    assert.equal(params.sandbox, 'workspace-write');
    if (method === 'thread/resume') assert.equal(params.threadId, threadId);
    const servers = params.config?.mcp_servers ?? {};
    const grants = new Map([
      ['echo', { echo: { approval_mode: 'approve' } }],
      ['byokagentmessage', { send_agent_message: { approval_mode: 'approve' } }],
      ['byokagentmemory', { memory_recall: { approval_mode: 'approve' }, memory_save: { approval_mode: 'approve' } }],
      ['byokagentresult', { submit_result: { approval_mode: 'approve' } }],
    ]);
    for (const [name, server] of Object.entries(servers)) {
      const tools = grants.get(name);
      assert.deepEqual(server.enabled_tools, Object.keys(tools ?? {}), `${name}: exact tool visibility`);
      assert.deepEqual(server.tools, tools, `${name}: exact approval modes`);
    }
    echoServer = servers.echo;
    resultServer = servers.byokagentresult;
    opened = true;
    send({ jsonrpc: '2.0', id, result: { thread: { id: threadId }, model: params.model ?? 'packed-probe', reasoningEffort: null } }); return;
  }
  if (method === 'turn/start') {
    assert.ok(opened); assert.equal(params.threadId, threadId); assert.equal(active, false);
    // Every v4 task is an Agent task, so the daemon prefixes each
    // instruction with its memory guidance.
    // A packed daemon admits the memory MCP, so this fresh task carries the new Agent's empty MEMORY.md.
    const instruction = prependAgentMemoryModeGuidance('call echo', 'read-write', false, {
      content: '', revision: `sha256:${createHash('sha256').digest('hex')}`, byteCount: 0,
    });
    assert.ok(params.input.some(item => item.type === 'text' && item.text === instruction));
    active = true; const turnId = `turn-${++turn}`;
    send({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } });
    void runTurn(turnId); return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported probe method: ${method}` } });
});
