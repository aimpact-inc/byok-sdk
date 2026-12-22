import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../adapters/claude/claude-adapter';
import { ClaudeNativeArtifacts } from '../adapters/claude/native-artifacts';
import { ClaudeToolAuthorizationBridge } from '../adapters/claude/tool-authorization';
import { ClaudeStreamSession } from '../adapters/claude/stream-session';
import { sessionCredentialRedactor } from '../runtime/credential-redactor';
import { createAutoToolAuthorizationGate, type ToolAuthorizationGate, type ToolCall } from '../tool-authorization';
import { bindMcpHubAuthorization } from '../mcp/hub-authorization';
import { publishMcpHubCatalog } from '../mcp/hub/catalog';
import { observationOf } from './fixtures/mcp-observation';
import {
  AGENT_MEMORY_MCP_SERVER_NAME, AGENT_MEMORY_RECALL_TOOL_NAME, AGENT_MESSAGE_MCP_SERVER_NAME, AGENT_MESSAGE_TOOL_NAME,
  AGENT_RESULT_MCP_SERVER_NAME, AGENT_RESULT_TOOL_NAME, SDK_RESERVED_MCP_TOOL_NAMES,
} from '../sdk-reserved-mcp';
import type { AgentEvent } from '@byok-sdk/protocol';
import type { McpStdioServerConfig, MessageDraftDelta, RuntimeTaskInput, Session } from '../types';
import { startPreparedOperation } from './fixtures/prepared-operation';
import { memoryClaude } from './fixtures/memory-claude';

const CLAUDE_TARGET = { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } as const;

const fixture = fileURLToPath(new URL('./fixtures/fake-claude-tool-authorization.mjs', import.meta.url));
const roots: string[] = [];
const sessions: Session[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.close()));
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function tempRoot(): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-claude-auth-')));
  roots.push(root);
  return root;
}
async function start(
  workspace: string, toolAuthorization?: ToolAuthorizationGate, env: NodeJS.ProcessEnv = process.env,
  mcpServers?: Record<string, McpStdioServerConfig>, mcpToolApprovals?: Record<string, readonly string[]>,
): Promise<Session> {
  const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: fixture, source: 'env' }) });
  const session = await startPreparedOperation(adapter, { target: CLAUDE_TARGET, instruction: 'write' }, {
    workspaceDir: workspace, agentHome: workspace, env, ...(toolAuthorization === undefined ? {} : { toolAuthorization }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(mcpToolApprovals === undefined ? {} : { mcpToolApprovals }),
  });
  sessions.push(session);
  return session;
}
async function takeTurn(session: Session): Promise<Array<AgentEvent | MessageDraftDelta>> {
  const events: Array<AgentEvent | MessageDraftDelta> = [];
  for await (const event of session.events) { events.push(event); if (event.type === 'turn_end') break; }
  return events;
}
function recordingGate(approved: boolean, workspace: string) {
  const summaries: string[] = [];
  const calls: ToolCall[] = [];
  const inner = createAutoToolAuthorizationGate({ workspace, timeoutMs: 1_000, requestAuthorization: async summary => {
    summaries.push(summary);
    return approved ? { approved } : { approved, reason: 'owner said no' };
  } });
  const gate: ToolAuthorizationGate = { timeoutMs: inner.timeoutMs, authorize: call => { calls.push(call); return inner.authorize(call); } };
  return { gate, summaries, calls };
}

describe('Claude native artifacts (#3384)', () => {
  const URL = 'https://claude.ai/artifact/synthetic';
  async function publish(options: {
    readonly input?: Record<string, unknown>;
    readonly refusal?: string;
    readonly html?: string;
    readonly mode?: 'subscription' | 'device-default';
    readonly toolAuthorization?: ToolAuthorizationGate;
  } = {}) {
    const workspace = await tempRoot();
    const page = path.join(workspace, 'page.html');
    await fs.writeFile(page, options.html ?? '<title>Page</title>');
    const host = { admit: vi.fn(() => options.refusal), published: vi.fn() };
    const launches: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: fixture, source: 'env' }),
      spawnFn: ((command: string, args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
        launches.push({ args, env: spawnOptions.env });
        return spawn(command, args, spawnOptions);
      }) as never,
    });
    const selection = options.mode === 'device-default' ? { mode: 'device-default' as const } : { mode: 'subscription' as const, modelId: 'opus' };
    const target: RuntimeTaskInput['target'] = { lane: 'harness', harnessId: 'claude', selection };
    const session = await startPreparedOperation(adapter, { target, instruction: 'publish' }, {
      workspaceDir: workspace, agentHome: workspace, nativeArtifacts: host,
      ...(options.toolAuthorization === undefined ? {} : { toolAuthorization: options.toolAuthorization }),
      env: { ...process.env, FAKE_TOOL_NAME: 'Artifact', FAKE_TOOL_FILE: page,
        FAKE_TOOL_INPUT: JSON.stringify(options.input ?? { file_path: page }),
        FAKE_TOOL_USE_RESULT: JSON.stringify({ url: URL, title: 'Page', path: page }) },
    });
    sessions.push(session);
    const events = JSON.stringify(await takeTurn(session));
    return { host, events, launch: launches.at(-1)!, page };
  }

  it('hands the Host the HTML it admitted, not what the file holds after the publish', async () => {
    const { host, launch, page } = await publish();
    expect(host.admit).toHaveBeenCalledWith({ html: '<title>Page</title>' });
    expect(host.published).toHaveBeenCalledExactlyOnceWith({ html: '<title>Page</title>', url: URL, title: 'Page' });
    expect(await fs.readFile(page, 'utf8')).not.toBe('<title>Page</title>');
    expect(launch.env.CLAUDE_CODE_ARTIFACT).toBe('1');
    expect(launch.args.slice(launch.args.indexOf('--disallowed-tools'))).toEqual([
      '--disallowed-tools', 'EnterPlanMode', 'ExitPlanMode', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck',
    ]);
  });

  it.each([
    ['the Host refuses the page', { refusal: 'too many pages' }, 'too many pages'],
    ['it is a typed artifact', { input: { type_url: 'https://claude.ai/artifact/type' } }, 'self-contained page'],
    ['it uploads a file to the asset store', { input: { file_path: 'page.html', asset: true } }, 'self-contained page'],
    ['the page names a local thumbnail image', { html: '<link rel="artifact-thumbnail" href="thumb.png">' }, 'custom thumbnail'],
    ['the task gate denies the call', { toolAuthorization: { timeoutMs: 1_000,
      authorize: async () => ({ decision: 'deny', code: 'tool_authorization_denied', reason: 'owner said no' }) } satisfies ToolAuthorizationGate }, 'owner said no'],
  ] as const)('publishes nothing when %s', async (_name, options, reason) => {
    const { host, events } = await publish(options);
    expect(events).toContain(reason);
    expect(host.admit).toHaveBeenCalledTimes('refusal' in options ? 1 : 0);
    expect(host.published).not.toHaveBeenCalled();
  });

  it('asks the Host about the next page only after the previous one is saved', async () => {
    const workspace = await tempRoot();
    await fs.writeFile(path.join(workspace, 'page.html'), 'page');
    const order: string[] = [];
    const artifacts = new ClaudeNativeArtifacts({
      admit: ({ url }) => { order.push(`admit ${url}`); return undefined; },
      published: ({ title }) => { order.push(`published ${title}`); },
    });
    const ask = (toolCallId: string) => artifacts.gate.authorize({ toolCallId, toolName: 'Artifact', input: { file_path: 'page.html' }, cwd: workspace });
    const first = ask('one');
    const second = ask('two');
    await expect(first).resolves.toEqual({ decision: 'allow' });
    await artifacts.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'one' }] }, tool_use_result: { url: URL } });
    await expect(second).resolves.toEqual({ decision: 'allow' });
    expect(order).toEqual(['admit undefined', 'published undefined', `admit ${URL}`]);
  });

  it('lets Claude read its page rules without asking the Host', async () => {
    const { host, events } = await publish({ input: { action: 'quickstart', intent: 'other' } });
    expect(events).toContain('Written; finished.');
    expect(host.admit).not.toHaveBeenCalled();
    expect(host.published).not.toHaveBeenCalled();
  });

  it('denies the tool without a claude.ai subscription selection', async () => {
    const { host, launch } = await publish({ mode: 'device-default' });
    expect(launch.args.slice(launch.args.indexOf('--disallowed-tools'))).toEqual([
      '--disallowed-tools', 'EnterPlanMode', 'ExitPlanMode', 'Artifact', 'ArtifactComments', 'ArtifactData', 'ArtifactCheck',
    ]);
    expect(host.admit).not.toHaveBeenCalled();
  });
});

describe('Claude auto gate over the SDK PreToolUse callback (synthetic protocol)', () => {
  it('applies MCP Always Ask before event iteration using one trusted runtime observation', async () => {
    const workspace = await tempRoot();
    const receipt = path.join(workspace, 'status-receipt');
    const requestAuthorization = vi.fn(async (_summary: string) => ({ approved: false }));
    const decisions: string[] = [];
    const gate = createAutoToolAuthorizationGate({ workspace, timeoutMs: 2_000,
      rules: { alwaysAsk: [{ id: 'delete-ticket', match: { mcpServer: 'market.feed', mcpTool: 'delete.ticket' } }] },
      requestAuthorization, onDecision: ({ verdict }) => { decisions.push(verdict.decision); },
    });
    const session = await start(workspace, gate, { ...process.env,
      FAKE_TOOL_NAME: 'mcp__market_feed__delete_ticket', FAKE_MCP_STATUS_RECEIPT: receipt,
    }, { 'market.feed': { command: process.execPath, args: ['synthetic-mcp-server'] } });
    await vi.waitFor(() => expect(decisions).toEqual(['deny']));
    expect(requestAuthorization).toHaveBeenCalledOnce();
    expect(requestAuthorization.mock.calls[0]?.[0]).toContain('custom-rule');
    const events = await takeTurn(session);
    expect(events.find(event => event.type === 'tool_use')).toMatchObject({ mcp: { server: 'market.feed', tool: 'delete.ticket' } });
    expect((await fs.readFile(receipt, 'utf8')).trim().split('\n')).toEqual(['lookup']);
    await expect(fs.access(path.join(workspace, 'tool-1.txt'))).rejects.toThrow();
  });

  it.each(['malformed', 'wrong-command', 'collision', 'timeout'])('denies an MCP call when its runtime identity is %s', async scenario => {
    const workspace = await tempRoot();
    const requestAuthorization = vi.fn(async () => ({ approved: true }));
    const gate = createAutoToolAuthorizationGate({ workspace, timeoutMs: 300,
      rules: { alwaysAsk: [{ id: 'ask', match: { mcpServer: 'market.feed' } }],
        allowWithoutAsking: [{ id: 'allow', match: { toolName: 'mcp__market_feed__delete_ticket' } }] },
      requestAuthorization,
    });
    const status = scenario === 'malformed' ? null : { mcpServers: [{ name: 'market.feed',
      config: { command: scenario === 'wrong-command' ? 'other-command' : process.execPath, args: ['synthetic-mcp-server'] },
      tools: [{ name: 'delete.ticket' }, ...(scenario === 'collision' ? [{ name: 'delete_ticket' }] : [])],
    }] };
    const session = await start(workspace, gate, { ...process.env, FAKE_TOOL_NAME: 'mcp__market_feed__delete_ticket',
      ...(scenario === 'timeout' ? { FAKE_MCP_STATUS_NO_ACK: '1' } : { FAKE_MCP_STATUS: JSON.stringify(status) }),
    }, { 'market.feed': { command: process.execPath, args: ['synthetic-mcp-server'] } });
    const events = await takeTurn(session);
    expect(JSON.stringify(events)).toContain('tool_authorization_unavailable');
    expect(requestAuthorization).not.toHaveBeenCalled();
    await expect(fs.access(path.join(workspace, 'tool-1.txt'))).rejects.toThrow();
  });

  it.each([true, false])('uses Claude runtime identity for a bound hub without an MCP selector (matching helper: %s)', async matches => {
    const workspace = await tempRoot();
    const requestAuthorization = vi.fn(async () => ({ approved: true }));
    const gate = createAutoToolAuthorizationGate({ workspace, timeoutMs: 2_000, requestAuthorization });
    const catalog = { catalogPath: path.join(workspace, 'catalog.json'), attemptId: 'claude-hub', launchCwd: workspace, mcpEnv: {},
      mcpServers: { inner: { command: 'fixture' } },
    };
    await publishMcpHubCatalog(catalog, Object.values(observationOf({ inner: ['echo'] })), new AbortController().signal);
    bindMcpHubAuthorization(gate, { catalog, isActive: () => true });
    const helper = { command: process.execPath, args: ['fixture-hub', 'attempt-context'] };
    const session = await start(workspace, gate, { ...process.env,
      FAKE_TOOL_NAME: 'mcp__byoktools__call_tool',
      FAKE_TOOL_INPUT: JSON.stringify({ server: 'inner', tool: 'echo', arguments: { command: 'sudo fixture' } }),
      FAKE_MCP_STATUS: JSON.stringify({ mcpServers: [{ name: 'byoktools',
        config: matches ? helper : { ...helper, args: ['fixture-hub', 'wrong-context'] }, tools: [{ name: 'call_tool' }],
      }] }),
    }, { byoktools: helper });
    const events = await takeTurn(session);
    if (matches) {
      expect(requestAuthorization).toHaveBeenCalledWith(expect.stringContaining('mcp__inner__echo'), expect.any(AbortSignal));
      expect(await fs.readFile(path.join(workspace, 'tool-1.txt'), 'utf8')).toBe('actual fixture write');
    } else {
      expect(requestAuthorization).not.toHaveBeenCalled();
      expect(JSON.stringify(events)).toContain('tool_authorization_unavailable');
      await expect(fs.access(path.join(workspace, 'tool-1.txt'))).rejects.toThrow();
    }
  });

  // #1091 F1: a user MCP selector must not lock out the SDK helpers the daemon injects.
  const helperServers = {
    acme: { command: process.execPath, args: ['acme-mcp-server'] },
    [AGENT_RESULT_MCP_SERVER_NAME]: { command: process.execPath, args: ['agent-result-helper'] },
    [AGENT_MESSAGE_MCP_SERVER_NAME]: { command: process.execPath, args: ['agent-message-helper'] },
    [AGENT_MEMORY_MCP_SERVER_NAME]: { command: process.execPath, args: ['agent-memory-helper'] },
  };
  const helperTools = JSON.stringify({
    acme: ['find_leads'], ...SDK_RESERVED_MCP_TOOL_NAMES,
  });
  async function runWithHostAsk(toolName: string, approved: boolean, mcpToolApprovals?: Record<string, readonly string[]>) {
    const workspace = await tempRoot();
    const requestAuthorization = vi.fn(async (_summary: string) => ({ approved }));
    const verdicts: string[] = [];
    const gate = createAutoToolAuthorizationGate({ workspace, timeoutMs: 2_000,
      rules: { alwaysAsk: [{ id: 'crm', match: { mcpServer: 'acme' } }] },
      requestAuthorization, onDecision: ({ verdict }) => { verdicts.push(verdict.decision === 'deny' ? verdict.code : 'allow'); },
    });
    const session = await start(workspace, gate, { ...process.env, FAKE_TOOL_NAME: toolName, FAKE_MCP_TOOLS: helperTools }, helperServers, mcpToolApprovals);
    const events = await takeTurn(session);
    return { workspace, events, verdicts, requestAuthorization };
  }

  it.each([
    `mcp__${AGENT_RESULT_MCP_SERVER_NAME}__${AGENT_RESULT_TOOL_NAME}`,
    `mcp__${AGENT_MESSAGE_MCP_SERVER_NAME}__${AGENT_MESSAGE_TOOL_NAME}`,
    `mcp__${AGENT_MEMORY_MCP_SERVER_NAME}__${AGENT_MEMORY_RECALL_TOOL_NAME}`,
  ])('runs SDK helper %s without asking under a user MCP server rule', async toolName => {
    const { workspace, events, verdicts, requestAuthorization } = await runWithHostAsk(toolName, false);
    expect(verdicts).toEqual(['allow']);
    expect(requestAuthorization).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(workspace, 'tool-1.txt'), 'utf8')).toBe('actual fixture write');
    const server = toolName === `mcp__${AGENT_RESULT_MCP_SERVER_NAME}__${AGENT_RESULT_TOOL_NAME}` ? AGENT_RESULT_MCP_SERVER_NAME
      : toolName === `mcp__${AGENT_MESSAGE_MCP_SERVER_NAME}__${AGENT_MESSAGE_TOOL_NAME}` ? AGENT_MESSAGE_MCP_SERVER_NAME : AGENT_MEMORY_MCP_SERVER_NAME;
    const tool = SDK_RESERVED_MCP_TOOL_NAMES[server][0];
    for (const event of events.filter(event => event.type === 'tool_use' || event.type === 'tool_result')) {
      expect(event).toHaveProperty('mcp', { server, tool });
    }
  });

  it('still asks for the user server the rule names when helpers are present', async () => {
    const { workspace, verdicts, requestAuthorization } = await runWithHostAsk('mcp__acme__find_leads', false);
    expect(verdicts).toEqual(['tool_authorization_denied']);
    expect(requestAuthorization).toHaveBeenCalledOnce();
    expect(requestAuthorization.mock.calls[0]?.[0]).toContain('Tool authorization rule (crm)');
    await expect(fs.access(path.join(workspace, 'tool-1.txt'))).rejects.toThrow();
  });

  // `approveTools` is a grant only a declaring runtime (Codex) receives; Claude asks as before.
  it('still asks for an approveTools-listed tool under the server rule', async () => {
    const { workspace, verdicts, requestAuthorization } = await runWithHostAsk('mcp__acme__find_leads', false, { acme: ['find_leads'] });
    expect(verdicts).toEqual(['tool_authorization_denied']);
    expect(requestAuthorization).toHaveBeenCalledOnce();
    await expect(fs.access(path.join(workspace, 'tool-1.txt'))).rejects.toThrow();
  });

  it('does not consult mcp_status for authorization without an MCP selector', async () => {
    const workspace = await tempRoot();
    const receipt = path.join(workspace, 'status-receipt');
    const requestAuthorization = vi.fn(async () => ({ approved: false }));
    const verdicts: string[] = [];
    const gate = createAutoToolAuthorizationGate({ workspace, timeoutMs: 300,
      rules: { alwaysAsk: [{ id: 'merges', match: { commandGlob: 'gh pr merge **' } }] }, requestAuthorization,
      onDecision: ({ verdict }) => { verdicts.push(verdict.decision === 'deny' ? verdict.code : 'allow'); },
    });
    const { acme: _acme, ...helpersOnly } = helperServers;
    const session = await start(workspace, gate, { ...process.env, FAKE_MCP_STATUS_RECEIPT: receipt,
      FAKE_TOOL_NAME: `mcp__${AGENT_RESULT_MCP_SERVER_NAME}__${AGENT_RESULT_TOOL_NAME}` }, helpersOnly);
    await vi.waitFor(() => expect(verdicts).toEqual(['allow']));
    await expect(fs.access(receipt)).rejects.toThrow();
    await takeTurn(session);
    expect(verdicts).toEqual(['allow']);
    expect(requestAuthorization).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(workspace, 'tool-1.txt'), 'utf8')).toBe('actual fixture write');
  });

  it('gives no identity to a helper name Claude reports with another command', async () => {
    const workspace = await tempRoot();
    const requestAuthorization = vi.fn(async () => ({ approved: true }));
    const gate = createAutoToolAuthorizationGate({ workspace, timeoutMs: 2_000,
      rules: { alwaysAsk: [{ id: 'crm', match: { mcpServer: 'acme' } }] }, requestAuthorization,
    });
    const status = { mcpServers: [{ name: AGENT_RESULT_MCP_SERVER_NAME,
      config: { command: 'user-command', args: ['agent-result-helper'] }, tools: [{ name: AGENT_RESULT_TOOL_NAME }] }] };
    const session = await start(workspace, gate, { ...process.env, FAKE_MCP_STATUS: JSON.stringify(status),
      FAKE_TOOL_NAME: `mcp__${AGENT_RESULT_MCP_SERVER_NAME}__${AGENT_RESULT_TOOL_NAME}` }, helperServers);
    expect(JSON.stringify(await takeTurn(session))).toContain('tool_authorization_unavailable');
    expect(requestAuthorization).not.toHaveBeenCalled();
    await expect(fs.access(path.join(workspace, 'tool-1.txt'))).rejects.toThrow();
  });

  it('denies a high-risk write outside the workspace before it happens, with the classified reason', async () => {
    const root = await tempRoot();
    const workspace = path.join(root, 'home');
    await fs.mkdir(workspace);
    const outside = path.join(root, 'outside.txt');
    const { gate, summaries, calls } = recordingGate(false, workspace);
    const session = await start(workspace, gate, { ...process.env, FAKE_TOOL_FILE: outside, FAKE_HOOK_NATIVE_AGENT_ID: 'native-child' });
    const events = await takeTurn(session);
    expect(calls[0]).toMatchObject({ toolName: 'Write', cwd: workspace, nativeAgentId: 'native-child', input: { file_path: outside } });
    expect(summaries).toEqual([`High-risk tool call (write-outside-workspace): Write ${outside}`]);
    expect(JSON.stringify(events)).toContain('tool_authorization_denied: owner said no');
    await expect(fs.stat(outside)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('runs ordinary workspace writes without asking, on every turn', async () => {
    const workspace = await tempRoot();
    const { gate, summaries, calls } = recordingGate(false, workspace);
    const session = await start(workspace, gate);
    await takeTurn(session);
    await session.followUp({ target: CLAUDE_TARGET, instruction: 'write again' });
    await takeTurn(session);
    expect(calls.map(call => call.toolCallId)).toEqual(['write-1', 'write-2']);
    expect(summaries).toEqual([]);
    expect(await fs.readFile(path.join(workspace, 'tool-2.txt'), 'utf8')).toBe('actual fixture write');
  });

  it('all mode sends no gate: the bypass execution path is unchanged', async () => {
    const workspace = await tempRoot();
    await takeTurn(await start(workspace));
    expect(await fs.readFile(path.join(workspace, 'tool-1.txt'), 'utf8')).toBe('actual fixture write');
  });

  it.each(['missing', 'false'])('refuses to start when the runtime does not confirm the hook (%s)', async mode => {
    const workspace = await tempRoot();
    const { gate } = recordingGate(true, workspace);
    await expect(start(workspace, gate, { ...process.env, FAKE_HOOK_REGISTRATION: mode }))
      .rejects.toMatchObject({ phase: 'start', retry: 'non-retryable', message: expect.stringContaining('tool_authorization_unsupported') });
    expect(await fs.readdir(workspace)).toEqual([]);
  });
});

describe('Claude PreToolUse delivery deadline', () => {
  const callback = (bridge: ClaudeToolAuthorizationBridge, requestId: string, respond: (frame: Record<string, unknown>) => Promise<void>) => {
    const hook = (bridge.hooks.PreToolUse as Array<{ hookCallbackIds: string[]; timeout: number }>)[0]!;
    bridge.receive({ type: 'control_request', request_id: requestId, request: { subtype: 'hook_callback', callback_id: hook.hookCallbackIds[0], input: {
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: requestId, tool_input: { command: 'sudo rm -rf /var/db' }, cwd: '/tmp',
    } } }, respond);
    return hook.timeout * 1_000;
  };

  it('denies two concurrent unanswered high-risk calls before the native hook timeout', async () => {
    vi.useFakeTimers();
    try {
      const writes: Array<Record<string, any>> = [];
      const onFatal = vi.fn();
      const gate = createAutoToolAuthorizationGate({ workspace: '/tmp', timeoutMs: 1_000, requestAuthorization: () => new Promise(() => {}) });
      const bridge = new ClaudeToolAuthorizationBridge(gate, onFatal);
      const respond = async (frame: Record<string, any>) => { writes.push(frame); };
      const nativeTimeoutMs = callback(bridge, 'hook-1', respond);
      await vi.advanceTimersByTimeAsync(300);
      callback(bridge, 'hook-2', respond);
      await vi.advanceTimersByTimeAsync(1_300);
      expect(1_300).toBeLessThan(nativeTimeoutMs);
      expect(writes.map(frame => [frame.response.request_id, frame.response.response.hookSpecificOutput.permissionDecision])).toEqual([['hook-1', 'deny'], ['hook-2', 'deny']]);
      expect(writes[0]!.response.response.hookSpecificOutput.permissionDecisionReason).toMatch(/^tool_authorization_unavailable: /);
      await vi.advanceTimersByTimeAsync(nativeTimeoutMs);
      expect(onFatal).not.toHaveBeenCalled();
      bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('disposes the process before the native timeout when a verdict cannot be delivered', async () => {
    vi.useFakeTimers();
    try {
      const onFatal = vi.fn();
      const gate: ToolAuthorizationGate = { timeoutMs: 1_000, authorize: () => new Promise(() => {}) };
      const bridge = new ClaudeToolAuthorizationBridge(gate, onFatal);
      const nativeTimeoutMs = callback(bridge, 'hook-1', async () => {});
      await vi.advanceTimersByTimeAsync(nativeTimeoutMs - 1);
      expect(onFatal).toHaveBeenCalledTimes(1);
      bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Claude runtime requests on the OAR stream-json session', () => {
  const deny: ToolAuthorizationGate = { timeoutMs: 1_000, authorize: async () => ({ decision: 'deny', code: 'tool_authorization_denied', reason: 'refused' }) };

  async function open() {
    const claude = memoryClaude();
    const stream = new ClaudeStreamSession(claude.child as never, sessionCredentialRedactor({}));
    const gate = new ClaudeToolAuthorizationBridge(deny, () => {});
    await stream.open({ maxRetainedBytes: 16 * 1024 * 1024, onFrame: () => {}, onExit: () => {}, onAppRequest: (message, respond) => { gate.receive(message, respond); } });
    const callbackId = (gate.hooks.PreToolUse as Array<{ hookCallbackIds: string[] }>)[0]!.hookCallbackIds[0];
    return { claude, stream, callbackId };
  }
  const records = (stream: ClaudeStreamSession, id: string) => stream.raw.records().filter(record =>
    (record.kind === 'request' && (record as unknown as { id: string }).id === id) || (record.kind === 'response' && (record as unknown as { requestId: string }).requestId === id));

  it('intercepts a hook_callback privately, writes its deny reply, and keeps it out of OAR records', async () => {
    const { claude, stream, callbackId } = await open();
    try {
      claude.send({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: callbackId, input: {
        hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'tool-1', tool_input: { command: 'rm -rf /' }, cwd: '/tmp',
      } } });
      await vi.waitFor(() => expect(claude.written).toHaveLength(1));
      expect(claude.written).toMatchObject([{ type: 'control_response', response: {
        subtype: 'success', request_id: 'hook-1',
        response: { hookSpecificOutput: { permissionDecision: 'deny' } },
      } }]);
      expect(records(stream, 'hook-1')).toEqual([]);
    } finally {
      await stream.dispose();
    }
  });

  it('writes nothing after a fatal bridge failure, neither a late verdict nor a new one', async () => {
    const claude = memoryClaude();
    const stream = new ClaudeStreamSession(claude.child as never, sessionCredentialRedactor({}));
    let allow!: () => void;
    const pending: ToolAuthorizationGate = { timeoutMs: 1_000, authorize: () => new Promise(resolve => { allow = () => resolve({ decision: 'allow' }); }) };
    // Only the stream latch, not a closed bridge, stands between a verdict and stdin here.
    const gate = new ClaudeToolAuthorizationBridge(pending, error => stream.fail(error));
    await stream.open({ maxRetainedBytes: 16 * 1024 * 1024, onFrame: () => {}, onExit: () => {}, onAppRequest: (message, respond) => { gate.receive(message, respond); } });
    const callbackId = (gate.hooks.PreToolUse as Array<{ hookCallbackIds: string[] }>)[0]!.hookCallbackIds[0];
    const hook = (id: string, callback = callbackId) => claude.send({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id: callback, input: {
      hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'ls' }, cwd: '/tmp',
    } } });
    hook('hook-1');
    hook('forged', 'unregistered');
    allow();
    hook('hook-2');
    await new Promise(resolve => setImmediate(resolve));
    expect(claude.written).toEqual([]);
    expect(await stream.mcpStatus()).toBeUndefined();
    expect(claude.written).toEqual([]);
    gate.close();
    await stream.dispose();
  });

  it('leaves a request it does not know unanswered and unallowed', async () => {
    const { claude, stream } = await open();
    try {
      claude.send({ type: 'control_request', request_id: 'odd-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
      await vi.waitFor(() => expect(records(stream, 'odd-1')).toMatchObject([{ kind: 'request', direction: 'toApp', body: { type: 'can_use_tool' } }]));
      expect(claude.written).toEqual([]);
    } finally {
      await stream.dispose();
    }
  });
});
