#!/usr/bin/env node
// Synthetic SDK control-protocol fixture for the auto gate, not evidence of native Claude coverage.
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
if (process.argv.includes('--version')) { process.stdout.write('2.1.336\n'); process.exit(0); }
if (process.argv.includes('auth')) { process.stdout.write('{"loggedIn":true,"authMethod":"claude.ai"}\n'); process.exit(0); }
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const pending = new Map();
let hooks;
const flag = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const allowRules = flag('--settings') === undefined ? [] : JSON.parse(readFileSync(flag('--settings'), 'utf8')).permissions?.allow ?? [];
/** Claude's own rules for the few calls the tests make: what they do not allow is refused, because nobody answers. */
const ownRulesAllow = (toolName, filePath) => process.argv.includes('--dangerously-skip-permissions')
  || (toolName === 'Write' && flag('--permission-mode') === 'acceptEdits' && path.dirname(filePath) === process.cwd())
  || allowRules.some(rule => rule.startsWith('mcp__') && rule.endsWith('__*') && toolName.startsWith(rule.slice(0, -1)));
let turn = 0;
const sessionId = 'claude-tool-authorization-fixture';
const lines = createInterface({ input: process.stdin });
lines.on('line', line => { void handle(JSON.parse(line)); });
async function handle(frame) {
  if (frame.type === 'control_request' && frame.request.subtype === 'mcp_status') {
    if (process.env.FAKE_MCP_STATUS_RECEIPT) appendFileSync(process.env.FAKE_MCP_STATUS_RECEIPT, 'lookup\n');
    if (process.env.FAKE_MCP_STATUS_NO_ACK) return;
    const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
    const response = process.env.FAKE_MCP_STATUS ? JSON.parse(process.env.FAKE_MCP_STATUS) : {
      mcpServers: Object.entries(config.mcpServers).map(([name, config]) => ({ name, config,
        tools: (process.env.FAKE_MCP_TOOLS ? JSON.parse(process.env.FAKE_MCP_TOOLS)[name] ?? [] : ['delete.ticket']).map(tool => ({ name: tool })) })),
    };
    emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
    return;
  }
  if (frame.type === 'control_response') { pending.get(frame.response.request_id)?.(frame.response.response); return; }
  if (frame.type === 'control_request' && frame.request.subtype === 'initialize') {
    hooks = frame.request.hooks;
    const mode = process.env.FAKE_HOOK_REGISTRATION;
    emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
      response: mode === 'missing' ? {} : { hooks_applied: mode !== 'false' } } });
    return;
  }
  if (frame.type !== 'user') return;
  turn++;
  emit({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-test' });
  const toolId = `write-${turn}`;
  const filePath = process.env.FAKE_TOOL_FILE ?? path.join(process.cwd(), `tool-${turn}.txt`);
  const input = process.env.FAKE_TOOL_INPUT ? JSON.parse(process.env.FAKE_TOOL_INPUT)
    : { file_path: filePath, content: 'actual fixture write' };
  const toolName = process.env.FAKE_TOOL_NAME ?? 'Write';
  emit({ type: 'assistant', session_id: sessionId, message: { id: `message-${turn}`, role: 'assistant', model: 'claude-test', content: [{ type: 'tool_use', id: toolId, name: toolName, input }] } });
  let decision;
  const callbackId = hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0];
  if (callbackId) {
    const requestId = `hook-${turn}`;
    const response = new Promise(resolve => pending.set(requestId, resolve));
    emit({ type: 'control_request', request_id: requestId, request: { subtype: 'hook_callback', callback_id: callbackId,
      input: { hook_event_name: 'PreToolUse', tool_name: toolName, tool_use_id: toolId, tool_input: input,
        cwd: process.cwd(), session_id: sessionId, ...(process.env.FAKE_HOOK_NATIVE_AGENT_ID ? { agent_id: process.env.FAKE_HOOK_NATIVE_AGENT_ID } : {}) } } });
    decision = (await response)?.hookSpecificOutput;
    pending.delete(requestId);
  }
  const denied = decision?.permissionDecision === 'deny' || (decision?.permissionDecision !== 'allow' && !ownRulesAllow(toolName, filePath));
  if (!denied) writeFileSync(filePath, 'actual fixture write');
  emit({ type: 'user', session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId,
    content: denied ? decision?.permissionDecisionReason ?? 'This tool call requires approval' : 'written', is_error: denied }] },
    ...(denied || !process.env.FAKE_TOOL_USE_RESULT ? {} : { tool_use_result: JSON.parse(process.env.FAKE_TOOL_USE_RESULT) }) });
  emit({ type: 'assistant', session_id: sessionId, message: { id: `final-${turn}`, role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: denied ? 'Blocked; finished.' : 'Written; finished.' }] } });
  emit({ type: 'result', subtype: 'success', session_id: sessionId, is_error: false, result: 'finished', usage: {} });
}
