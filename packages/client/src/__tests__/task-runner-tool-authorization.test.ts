import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemonWithAdapters, type Daemon } from '../daemon/create-daemon';
import { TestServer } from './fixtures/test-server';
import { testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from './fixtures/execution-scratch';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { CodexProjection } from '../adapters/codex/projection';
import { CursorAdapter } from '../adapters/cursor/cursor-adapter';
import { GrokProjection } from '../adapters/grok/projection';
import { createDaemonRecordProjector } from '../daemon/daemon-record';
import { DaemonObserver, type DaemonEvent } from '../daemon/observer';
import { createSessionKernel } from '../../vendor/oar/shared/session-kernel';
import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from './fixtures/execution-scratch';
import { describe, expect, it, vi } from 'vitest';
import { createEnvelope, type Envelope } from '@byok-sdk/protocol';
import { APPROVAL_REQUIRES_HOST, ApprovalRegistry, ApprovalRequiresHostError } from '../daemon/approvals';
import { connectControlClient } from '../daemon/control-client';
import { ControlError } from '../daemon/control-protocol';
import type { BlobResolver } from '../daemon/blob-client';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { McpToolsetRegistry } from '../daemon/toolset-registry';
import { connectMcpStdio } from '../daemon/remote-mcp-oauth';
import { McpStdioClient } from '../mcp/client';
import { StubRuntimeAdapter } from './fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { FRESH_OFFER, freshOfferEgressDeps, resumeSession } from './fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { freezeRuntimeAdapterDescriptor, type RuntimeAdapter, type RuntimeAdapterPrepareInput, type RuntimeAdapterPrepareResult, type RuntimeCapabilities, type RuntimeOperationStartInput } from '../types';
import { parseToolAuthorizationPolicy, toolAuthorizationResolver, type ToolAuthorizationDecision, type ToolAuthorizationResolver, type ToolAuthorizationTask, type ToolReminder } from '../tool-authorization';

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => { throw new Error('not used in this test'); },
  uploadArtifact: async () => { throw new Error('not used in this test'); },
};

/** Records the daemon-built start input, including the `auto` gate. */
class GateCapturingAdapter extends StubRuntimeAdapter {
  readonly inputs: RuntimeOperationStartInput[] = [];
  constructor(capabilities: RuntimeCapabilities, runtimeId = 'pi') { super(runtimeId, { kind: 'available', version: '0.0.0' }, capabilities); }
  override async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const result = await super.prepare(input);
    if (result.kind !== 'prepared') return result;
    const start = result.operation.start;
    return { ...result, operation: { ...result.operation, start: (startInput) => { this.inputs.push(startInput); return start(startInput); } } };
  }
}

const AUTO_CAPABLE: RuntimeCapabilities = { steer: true, resume: true, approvalInteractive: false, mcpToolsets: true, toolAuthorizationAuto: true };
const NO_AUTO: RuntimeCapabilities = { steer: true, resume: true, approvalInteractive: false, mcpToolsets: true };

function makeRunner(adapter: RuntimeAdapter, sent: Envelope[], extra: Partial<Pick<TaskRunnerDeps,
  'toolAuthorization' | 'onToolReminder' | 'onToolAuthorizationDecision' | 'approvalTimeoutMs'
  | 'getMcpToolsetSnapshot' | 'readerToolsetDefaults' | 'resolveOfferOptions'>> = {}) {
  const approvalRegistry = new ApprovalRegistry();
  const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },
    advertisedCapabilities: advertiseEveryDeviceFlag, ...freshOfferEgressDeps(), getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
    adapters: [adapter], ...testAgentHomeDeps(), deviceId: 'device-1', send: (envelope) => { sent.push(envelope); },
    blobClient: unusedBlobClient, approvalRegistry, storeDir: 'unused-store-dir', productId: 'unused-product-id', ...extra,
  });
  return { runner, approvalRegistry };
}
async function offer(runner: TaskRunner, taskId: string): Promise<void> {
  await runner.handleEnvelope(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'do work' }, { taskId, seq: 1 }));
}
const plainDecline = (sent: Envelope[]) => {
  const decline = sent.find(e => e.type === 'task.decline');
  return decline?.type === 'task.decline' && decline.payload.sealed === undefined ? decline.payload : undefined;
};

describe('daemon tool authorization', () => {
  it('carries refuse through policy resolution and audits the refusal without queuing approval', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const decisions: ToolAuthorizationDecision[] = [];
    const policy = parseToolAuthorizationPolicy({ default: 'auto', onAsk: 'refuse' });
    const { runner, approvalRegistry } = makeRunner(adapter, sent, {
      toolAuthorization: toolAuthorizationResolver(policy),
      onToolAuthorizationDecision: decision => decisions.push(decision),
    });

    await offer(runner, 'non-interactive-auto');
    const input = adapter.inputs[0]!;
    await expect(input.toolAuthorization!.authorize({
      toolCallId: 'ask', toolName: 'bash', input: { command: 'sudo true' }, cwd: input.manifest.workspace.workspaceDir,
    })).resolves.toMatchObject({
      decision: 'deny', code: 'tool_authorization_denied', reason: expect.any(String),
    });
    // Host MCP asks and Daemon.requestToolAuthorization reach the same approval path and are refused there.
    await expect(runner.requestApproval('non-interactive-auto', 'Authorize MCP tool effects/visit?', undefined, 'tool-authorization'))
      .resolves.toEqual({ approved: false, reason: expect.any(String) });
    expect(approvalRegistry.list()).toEqual([]);
    expect(sent.some(event => event.type === 'task.await_approval')).toBe(false);
    expect(decisions).toEqual([expect.objectContaining({ decision: 'deny', code: 'tool_authorization_denied', toolCallId: 'ask' })]);
  });

  it('F6 preserves suppressed built-in risks in an auto allow audit', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const decisions: ToolAuthorizationDecision[] = [];
    const { runner } = makeRunner(adapter, sent, {
      toolAuthorization: () => ({ default: 'auto', rules: { allowWithoutAsking: [
        { id: 'push-origin', match: { toolName: 'bash', commandGlob: 'git push origin *' } },
      ] } }),
      onToolAuthorizationDecision: decision => decisions.push(decision),
    });
    await offer(runner, 'F6-auto-allow');
    const input = adapter.inputs[0]!;
    await expect(input.toolAuthorization!.authorize({ toolCallId: 'push', toolName: 'bash',
      input: { command: 'git push origin main' }, cwd: input.manifest.workspace.workspaceDir }))
      .resolves.toMatchObject({ decision: 'allow', authorization: { source: 'rule', ruleIds: ['push-origin'] } });
    expect(decisions).toEqual([{
      taskId: 'F6-auto-allow', toolName: 'bash', toolCallId: 'push', decision: 'allow',
      authorization: { source: 'rule', ruleIds: ['push-origin'] }, reasons: [], suppressedReasons: ['destructive-git'],
    }]);
    expect(sent.some(event => event.type === 'task.await_approval')).toBe(false);
  });

  it('audits a denial that happens before classification', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const decisions: ToolAuthorizationDecision[] = [];
    const { runner } = makeRunner(adapter, sent, {
      toolAuthorization: () => ({ default: 'auto', rules: { alwaysAsk: [{ id: 'mcp-delete', match: { mcpServer: 'linear' } }] } }),
      onToolAuthorizationDecision: decision => decisions.push(decision),
    });
    await offer(runner, 'pre-classification-audit');
    const input = adapter.inputs[0]!;
    await expect(input.toolAuthorization!.authorize({ toolCallId: 'missing-identity', toolName: 'mcp__linear__delete_issue',
      input: {}, cwd: input.manifest.workspace.workspaceDir }, async () => undefined))
      .resolves.toMatchObject({ decision: 'deny', code: 'tool_authorization_unavailable' });
    expect(decisions).toEqual([{
      taskId: 'pre-classification-audit', toolName: 'mcp__linear__delete_issue', toolCallId: 'missing-identity',
      decision: 'deny', authorization: { source: 'built-in', ruleIds: [] }, reasons: [], code: 'tool_authorization_unavailable',
    }]);
  });

  it('F6 audits a high-risk all call suppressed by allow without emitting a reminder', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const decisions: ToolAuthorizationDecision[] = [];
    const reminders: ToolReminder[] = [];
    const { runner } = makeRunner(adapter, sent, {
      toolAuthorization: () => ({ default: 'all', rules: { allowWithoutAsking: [
        { id: 'push-origin', match: { toolName: 'bash', commandGlob: 'git push origin *' } },
      ] } }),
      onToolAuthorizationDecision: decision => decisions.push(decision),
      onToolReminder: reminder => reminders.push(reminder),
    });
    await offer(runner, 'F6-all-allow');
    expect(adapter.inputs[0]!.toolAuthorization).toBeUndefined();
    adapter.sessions[0]!.queue.push({ type: 'tool_use', tool: 'bash', toolCallId: 'allowed-push',
      input: { command: 'git push origin main' } });
    await vi.waitFor(() => expect(decisions).toHaveLength(1));
    expect(decisions[0]).toEqual({ taskId: 'F6-all-allow', toolName: 'bash', toolCallId: 'allowed-push', decision: 'allow',
      authorization: { source: 'rule', ruleIds: ['push-origin'] }, reasons: [], suppressedReasons: ['destructive-git'] });
    expect(reminders).toEqual([]);
    expect(sent.some(event => event.type === 'task.await_approval')).toBe(false);
  });

  it('defaults to all: no gate reaches the runtime, a high-risk tool_use only emits a reminder', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const reminders: ToolReminder[] = [];
    const { runner } = makeRunner(adapter, sent, { onToolReminder: reminder => reminders.push(reminder) });
    await offer(runner, 'task-all');
    expect(adapter.inputs[0]?.toolAuthorization).toBeUndefined();
    const session = adapter.sessions[0]!;
    session.queue.push({ type: 'tool_use', tool: 'bash', toolCallId: 'c1', input: { command: 'ls -la' } });
    session.queue.push({ type: 'tool_use', tool: 'bash', toolCallId: 'c2', input: { command: 'git push --force origin main' } });
    await vi.waitFor(() => expect(reminders).toHaveLength(1));
    expect(reminders[0]).toMatchObject({ taskId: 'task-all', toolName: 'bash', toolCallId: 'c2', reasons: ['destructive-git'] });
    expect(reminders[0]!.summary).toContain('git push --force origin main');
    expect(sent.some(e => e.type === 'task.await_approval')).toBe(false);
  });

  it('all: real Codex fileChange projection reminds on every changed high-risk path', async () => {
    const adapter = new GateCapturingAdapter(NO_AUTO);
    const sent: Envelope[] = [];
    const reminders: ToolReminder[] = [];
    const { runner } = makeRunner(adapter, sent, { onToolReminder: r => reminders.push(r) });
    await offer(runner, 'codex-file-change');
    const workspace = adapter.inputs[0]!.manifest.workspace.workspaceDir;
    const kernel = createSessionKernel('root');
    const projection = new CodexProjection(workspace, 'root');
    const body = { type: 'item/started', origin: 'byok-native', events: [], native: {
      item: { type: 'fileChange', id: 'files', changes: [
        { path: path.join(workspace, 'ordinary.txt'), kind: { type: 'add' } },
        { path: path.join(workspace, '..', 'outside.txt'), kind: { type: 'delete' } },
        { path: path.join(os.homedir(), '.ssh', 'id_ed25519'), kind: { type: 'update' } },
      ] },
    } };
    const frame = kernel.frame(body, { sessionId: 'root' });
    projection.consume(kernel, frame, event => adapter.sessions[0]!.queue.push(event));
    await vi.waitFor(() => expect(reminders).toHaveLength(1));
    expect(reminders[0]).toMatchObject({ toolName: 'file_change', toolCallId: 'files',
      reasons: expect.arrayContaining(['write-outside-workspace', 'sensitive-path']) });
    expect(sent.some(e => e.type === 'task.await_approval')).toBe(false);
  });

  it('all: Grok native frames remind on its real tool names and keys, never on a workspace read', async () => {
    const adapter = new GateCapturingAdapter(NO_AUTO);
    const reminders: ToolReminder[] = [];
    const { runner } = makeRunner(adapter, [], { onToolReminder: r => reminders.push(r) });
    await offer(runner, 'grok-native-input');
    const workspace = adapter.inputs[0]!.manifest.workspace.workspaceDir;
    const projection = new GrokProjection('root');
    const calls: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
      ['inside', 'read_file', { target_file: path.join(workspace, 'note.txt') }],
      ['ssh', 'read_file', { target_file: path.join(os.homedir(), '.ssh', 'id_ed25519') }],
      ['edit', 'search_replace', { file_path: path.join(workspace, '..', 'outside.txt'), old_string: 'a', new_string: 'b' }],
      ['push', 'run_terminal_command', { command: 'git push origin main', description: 'publish' }],
    ];
    calls.forEach(([callId, tool, rawInput], seq) => projection.consume({ seq, sessionId: 'root', agentPath: [], kind: 'frame', body: {
      events: [{ kind: 'tool_call_started', callId, tool, input: JSON.stringify(rawInput) }],
      native: { update: { sessionUpdate: 'tool_call', toolCallId: callId, status: 'in_progress', rawInput } },
    } }, event => { if (event.type === 'tool_use') adapter.sessions[0]!.queue.push(event); }, () => {}));
    await vi.waitFor(() => expect(reminders).toHaveLength(3));
    expect(reminders.map(r => [r.toolCallId, r.reasons])).toEqual([
      ['ssh', ['sensitive-path']], ['edit', ['write-outside-workspace']], ['push', ['destructive-git']],
    ]);
  });

  it('auto: the Host resolver sees local task identity; high-risk calls wait for the task approval path', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const reminders: ToolReminder[] = [];
    const seen: ToolAuthorizationTask[] = [];
    const resolver: ToolAuthorizationResolver = (task) => { seen.push(task); return { default: 'auto', onAsk: 'prompt' }; };
    const { runner, approvalRegistry } = makeRunner(adapter, sent, { toolAuthorization: resolver, onToolReminder: r => reminders.push(r) });
    await offer(runner, 'task-auto');
    expect(seen).toEqual([expect.objectContaining({ taskId: 'task-auto', runtimeId: 'pi', agentRef: expect.any(Object) })]);
    const gate = adapter.inputs[0]!.toolAuthorization!;
    expect(gate).toBeDefined();
    const workspace = adapter.inputs[0]!.manifest.workspace.workspaceDir;

    await expect(gate.authorize({ toolCallId: 'n', toolName: 'write', input: { path: 'notes/a.md' }, cwd: workspace }))
      .resolves.toEqual({ decision: 'allow', authorization: { source: 'built-in', ruleIds: [] } });
    expect(sent.some(e => e.type === 'task.await_approval')).toBe(false);

    const denied = gate.authorize({ toolCallId: 'h1', toolName: 'bash', input: { command: 'sudo rm -rf /var/db' }, cwd: workspace });
    await vi.waitFor(() => expect(approvalRegistry.list()).toHaveLength(1));
    const request = sent.find(e => e.type === 'task.await_approval');
    if (request?.type !== 'task.await_approval' || request.payload.sealed !== undefined) throw new Error('missing await_approval');
    expect(request.payload.summary).toContain('privilege-escalation');
    approvalRegistry.resolve(approvalRegistry.list()[0]!.approvalId, 'reject', 'not now', 'control');
    await expect(denied).resolves.toEqual({ decision: 'deny', code: 'tool_authorization_denied', reason: 'not now', authorization: { source: 'built-in', ruleIds: [] } });

    const allowed = gate.authorize({ toolCallId: 'h2', toolName: 'edit', input: { file_path: '~/.zshrc' }, cwd: workspace });
    await vi.waitFor(() => expect(approvalRegistry.list()).toHaveLength(1));
    const pending = approvalRegistry.list()[0]!;
    expect(pending.kind).toBe('tool-authorization');
    // #1101: the control socket cannot approve a tool authorization; it stays pending for the Host.
    expect(() => approvalRegistry.resolve(pending.approvalId, 'approve', undefined, 'control')).toThrow(ApprovalRequiresHostError);
    expect(approvalRegistry.list()).toEqual([pending]);
    await runner.resolveApprovalLocally('task-auto', pending.approvalId, 'approve');
    await expect(allowed).resolves.toEqual({ decision: 'allow', authorization: { source: 'floor', ruleIds: [] } });

    // `auto` already asked before execution; the event stream adds no reminder.
    adapter.sessions[0]!.queue.push({ type: 'tool_use', tool: 'bash', toolCallId: 'h1', input: { command: 'sudo rm -rf /var/db' } });
    adapter.sessions[0]!.queue.push({ type: 'progress', text: 'done' });
    await vi.waitFor(() => expect(sent.some(e => e.type === 'task.progress')).toBe(true), { timeout: 3_000 }).catch(() => {});
    expect(reminders).toEqual([]);
  });

  it('auto: two concurrent unanswered calls are both denied within the gate deadline, queue wait included', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const { runner, approvalRegistry } = makeRunner(adapter, sent, { toolAuthorization: () => ({ default: 'auto' }), approvalTimeoutMs: 6_000 });
    await offer(runner, 'task-queued');
    const gate = adapter.inputs[0]!.toolAuthorization!;
    const workspace = adapter.inputs[0]!.manifest.workspace.workspaceDir;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const settled: string[] = [];
      const first = gate.authorize({ toolCallId: 'h1', toolName: 'bash', input: { command: 'sudo rm -rf /var/db' }, cwd: workspace });
      const second = gate.authorize({ toolCallId: 'h2', toolName: 'bash', input: { command: 'git push --force origin main' }, cwd: workspace });
      void first.then(() => settled.push('first'));
      void second.then(() => settled.push('second'));
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(first).resolves.toMatchObject({ decision: 'deny', code: 'tool_authorization_denied' });
      // The queued call was only now dispatched, with its own 6s approval
      // window that would end at 12s: past the gate's 11s wall-clock bound.
      expect(approvalRegistry.list()).toHaveLength(1);
      const dispatchedLate = approvalRegistry.list()[0]!.approvalId;
      await vi.advanceTimersByTimeAsync(gate.timeoutMs - 6_000);
      expect(settled).toEqual(['first', 'second']);
      await expect(second).resolves.toEqual({ decision: 'deny', code: 'tool_authorization_unavailable', reason: `tool authorization timed out after ${gate.timeoutMs}ms`, authorization: { source: 'built-in', ruleIds: [] } });
      // Withdrawn: a late decision cannot revive it, and nothing stays queued.
      expect(approvalRegistry.list()).toEqual([]);
      expect(() => approvalRegistry.resolve(dispatchedLate, 'approve', undefined, 'in-process')).toThrow();
      expect(sent.filter(e => e.type === 'task.await_approval')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('auto: the gate withdraws a queued approval it stops waiting for, before it is ever dispatched', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const { runner, approvalRegistry } = makeRunner(adapter, sent, { toolAuthorization: () => ({ default: 'auto' }), approvalTimeoutMs: 60_000 });
    await offer(runner, 'task-withdraw');
    const holder = runner.requestApproval('task-withdraw', 'hold the approval slot');
    const withdraw = new AbortController();
    const queued = runner.requestApproval('task-withdraw', 'queued', withdraw.signal);
    expect(approvalRegistry.list()).toHaveLength(1);
    withdraw.abort();
    await expect(queued).resolves.toMatchObject({ approved: false });
    approvalRegistry.resolve(approvalRegistry.list()[0]!.approvalId, 'approve', undefined, 'control');
    await expect(holder).resolves.toEqual({ approved: true, reason: undefined });
    // The withdrawn request never reached the server.
    expect(sent.filter(e => e.type === 'task.await_approval')).toHaveLength(1);
    expect(approvalRegistry.list()).toEqual([]);
  });

  it('auto on a runtime without a pre-execution gate is declined before claim, never run ungated', async () => {
    const adapter = new GateCapturingAdapter(NO_AUTO);
    const sent: Envelope[] = [];
    const { runner } = makeRunner(adapter, sent, { toolAuthorization: () => ({ default: 'auto' }) });
    await offer(runner, 'task-unsupported');
    expect(adapter.inputs).toEqual([]);
    expect(sent.some(e => e.type === 'task.claim')).toBe(false);
    expect(plainDecline(sent)).toMatchObject({ code: 'tool_authorization_unsupported', reason: expect.stringMatching(/^runtime pi /) });
  });

  it.each([
    { reader: true }, { reader: false },
  ])('mediates direct MCP tools (reader=$reader)', async ({ reader }) => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    Object.defineProperty(adapter, 'descriptor', { value: freezeRuntimeAdapterDescriptor({
      ...adapter.descriptor, mcpLoopbackGateway: true,
    }) });
    const spec = { command: process.execPath, args: [path.join(import.meta.dirname, 'fixtures', 'mcp-fixture-server.mjs')] };
    const registry = new McpToolsetRegistry(undefined, {
      docs: { mcpServers: { docs: { ...spec, approveTools: ['find_leads'] } } },
      'agent-browser': { mcpServers: { 'agent-browser': spec } },
      'cua-driver': { mcpServers: { 'cua-driver': spec } },
    });
    const sent: Envelope[] = [];
    const resolveOfferOptions = vi.fn<NonNullable<TaskRunnerDeps['resolveOfferOptions']>>(() => ({
      mcpToolRules: [{ server: 'docs', tool: 'find_leads', access: 'read' }],
    }));
    const { runner, approvalRegistry } = makeRunner(adapter, sent, {
      getMcpToolsetSnapshot: () => registry.snapshot(),
      readerToolsetDefaults: ['agent-browser', 'cua-driver'],
      ...(reader ? { resolveOfferOptions } : {}),
    });
    const taskId = 'direct-mcp';
    try {
      const payload = {
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'read docs',
        ...(reader ? { homeAccess: 'memory-reader' as const } : {}),
      } as const;
      await runner.handleEnvelope(createEnvelope('task.offer', { ...payload, requiredToolsets: ['docs'] }, { taskId, seq: 2 }));
      if (reader) expect(resolveOfferOptions).toHaveBeenCalledWith(expect.objectContaining({ taskId }));
      expect(sent.filter(e => e.type === 'task.decline' || e.type === 'task.fail')).toEqual([]);
      const servers = adapter.inputs[0]!.mcpServers!;
      expect(Object.keys(servers).sort()).toEqual(reader ? ['agent-browser', 'cua-driver', 'docs'] : ['docs']);
      const client = new McpStdioClient(servers.docs!, { env: {} });
      try {
        await client.connect();
        expect((await client.listTools()).map(tool => tool.name)).toEqual(['find_leads', 'echo']);
        await expect(client.callTool('find_leads', { query: 'fixture' })).resolves.toMatchObject({
          content: [{ type: 'text', text: expect.stringContaining('fixture') }],
        });
        const unclassified = client.callTool('echo', { text: 'unclassified' });
        await vi.waitFor(() => expect(approvalRegistry.list()).toHaveLength(1));
        approvalRegistry.resolve(approvalRegistry.list()[0]!.approvalId, 'approve', undefined, 'in-process');
        await expect(unclassified).resolves.toMatchObject({
          content: [{ type: 'text', text: expect.stringContaining('unclassified') }],
        });
      } finally {
        await client.close();
      }
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: 3 }));
    }
  });

  it('joins the Host toolsets of one offer to its MCP projection under the same checks, and records the wire selection as sent', async () => {
    const spec = { command: process.execPath, args: [path.join(import.meta.dirname, 'fixtures', 'mcp-fixture-server.mjs')] };
    const registry = new McpToolsetRegistry(undefined, {
      docs: { mcpServers: { docs: spec } },
      notes: { mcpServers: { notes: spec } },
      clash: { mcpServers: { docs: spec } },
    });
    const run = async (taskId: string, requiredToolsets: readonly string[] | undefined, toolsets: unknown) => {
      const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
      const sent: Envelope[] = [];
      const resolveOfferOptions = vi.fn<NonNullable<TaskRunnerDeps['resolveOfferOptions']>>(() => ({ toolsets: toolsets as readonly string[] }));
      const { runner } = makeRunner(adapter, sent, { getMcpToolsetSnapshot: () => registry.snapshot(), resolveOfferOptions });
      try {
        await runner.handleEnvelope(createEnvelope('task.offer', {
          target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
          agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'read docs',
          ...(requiredToolsets === undefined ? {} : { requiredToolsets: [...requiredToolsets] }),
        }, { taskId, seq: 1 }));
        expect(resolveOfferOptions).toHaveBeenCalledWith(expect.objectContaining({ taskId }));
        const input = adapter.inputs[0];
        return {
          decline: plainDecline(sent),
          servers: input === undefined ? undefined : Object.keys(input.mcpServers ?? {}).sort(),
          wire: input?.manifest.requiredToolsetIds,
        };
      } finally {
        await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: 2 }));
      }
    };

    expect(await run('host-toolsets-joined', ['docs'], ['notes', 'notes'])).toEqual({
      decline: undefined, servers: ['docs', 'notes'], wire: ['docs'],
    });
    expect(await run('host-toolsets-alone', undefined, ['notes'])).toEqual({ decline: undefined, servers: ['notes'], wire: [] });
    // The Host's toolsets get the checks the offer's own get: a shared server name or an unknown toolset declines.
    expect(await run('host-toolsets-clash', ['docs'], ['clash'])).toMatchObject({
      decline: { reason: expect.stringContaining('collide on server name "docs"') }, servers: undefined,
    });
    expect(await run('host-toolsets-unknown', ['docs'], ['absent'])).toMatchObject({
      decline: { reason: expect.stringContaining('"absent" is not configured') }, servers: undefined,
    });
    for (const invalid of ['notes', [7], Array.from({ length: 65 }, (_, index) => `t${index}`)]) {
      expect(await run('host-toolsets-invalid', ['docs'], invalid)).toMatchObject({
        decline: { code: 'invalid_request', retryable: false }, servers: undefined,
      });
    }
  });

  it('re-checks DaemonOfferOptions.authorizeMcpToolCall before every loopback MCP call and fails closed on mid-Turn revocation, non-escalation, post-approval revocation, or error', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    Object.defineProperty(adapter, 'descriptor', { value: freezeRuntimeAdapterDescriptor({
      ...adapter.descriptor, mcpLoopbackGateway: true,
    }) });
    const recordDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-live-mcp-auth-'));
    const recordFile = path.join(recordDir, 'calls.jsonl');
    const spec = {
      command: process.execPath,
      args: [path.join(import.meta.dirname, 'fixtures', 'mcp-fixture-server.mjs'), JSON.stringify({ recordTo: recordFile })],
    };
    const registry = new McpToolsetRegistry(undefined, {
      docs: { mcpServers: { docs: { ...spec, approveTools: ['find_leads', 'echo'] } } },
    });
    const sent: Envelope[] = [];
    let mode: 'allow' | 'revoked' | 'throw' | 'malformed' = 'allow';
    const seenCalls: Array<{ server: string; tool: string; query?: unknown }> = [];
    const { runner, approvalRegistry } = makeRunner(adapter, sent, {
      getMcpToolsetSnapshot: () => registry.snapshot(),
      resolveOfferOptions: () => ({
        mcpToolRules: [
          { server: 'docs', tool: 'find_leads', access: 'read', decision: 'allow' },
          { server: 'docs', tool: 'echo', access: 'read', decision: 'ask' },
        ],
        authorizeMcpToolCall: call => {
          seenCalls.push({ server: call.server, tool: call.tool, query: call.arguments.query });
          if (mode === 'revoked') {
            return { decision: 'deny', code: 'tool_authorization_denied', reason: 'routine grant revoked mid-turn' };
          }
          if (mode === 'throw') throw new Error('live grant store unavailable');
          if (mode === 'malformed') return { decision: 'allow_everything' } as never;
          // Returning allow must still enforce static `ask`/`deny` rules (never elevates).
          return { decision: 'allow' };
        },
      }),
    });
    const taskId = 'live-mcp-auth';
    try {
      await runner.handleEnvelope(createEnvelope('task.offer', {
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'read docs', requiredToolsets: ['docs'],
      }, { taskId, seq: 1 }));
      expect(plainDecline(sent)).toBeFalsy();
      const servers = adapter.inputs[0]!.mcpServers!;
      expect(servers.docs).toEqual({ type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) });
      const client = new McpStdioClient(servers.docs!, { env: {} });
      try {
        await client.connect();
        // 1. Call 1 succeeds while live grant is active.
        await expect(client.callTool('find_leads', { query: 'first' })).resolves.toMatchObject({
          content: [{ type: 'text', text: expect.stringContaining('first') }],
        });

        // 2. Mid-Turn revocation denies Call 2 immediately without prompting or calling upstream.
        mode = 'revoked';
        await expect(client.callTool('find_leads', { query: 'second' })).resolves.toMatchObject({
          isError: true,
          structuredContent: { code: 'tool_authorization_denied', reason: 'routine grant revoked mid-turn' },
        });
        expect(approvalRegistry.list()).toEqual([]);

        // 3. Throwing or returning a malformed verdict fails closed as tool_authorization_unavailable.
        mode = 'throw';
        await expect(client.callTool('find_leads', { query: 'third' })).resolves.toMatchObject({
          isError: true,
          structuredContent: { code: 'tool_authorization_unavailable' },
        });
        mode = 'malformed';
        await expect(client.callTool('find_leads', { query: 'fourth' })).resolves.toMatchObject({
          isError: true,
          structuredContent: { code: 'tool_authorization_unavailable' },
        });

        // 4. Non-escalation + post-approval revocation: static `ask` still prompts even when live hook returns `allow`;
        //    revoking while the approval is pending denies after approval resolves without reaching upstream.
        mode = 'allow';
        const askCall = client.callTool('echo', { text: 'needs-ask' });
        await vi.waitFor(() => expect(approvalRegistry.list()).toHaveLength(1));
        mode = 'revoked';
        approvalRegistry.resolve(approvalRegistry.list()[0]!.approvalId, 'approve', undefined, 'in-process');
        await expect(askCall).resolves.toMatchObject({
          isError: true,
          structuredContent: { code: 'tool_authorization_denied', reason: 'routine grant revoked mid-turn' },
        });

        const upstreamCalls = (await fs.readFile(recordFile, 'utf8'))
          .trim().split('\n').map(line => JSON.parse(line) as { method?: string })
          .filter(entry => entry.method === 'tools/call');
        expect(upstreamCalls).toHaveLength(1);
        expect(seenCalls.map(entry => `${entry.tool}:${String(entry.query ?? '')}`)).toEqual([
          'find_leads:first',
          'find_leads:second',
          'find_leads:third',
          'find_leads:fourth',
          'echo:',
          'echo:',
        ]);
      } finally {
        await client.close();
      }
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: 2 }));
      await fs.rm(recordDir, { recursive: true, force: true });
    }
  });

  it('requires loopback mediation when authorizeMcpToolCall is set without mcpToolRules and declines invalid authorizers at admission', async () => {
    const spec = { command: process.execPath, args: [path.join(import.meta.dirname, 'fixtures', 'mcp-fixture-server.mjs')] };
    const registry = new McpToolsetRegistry(undefined, {
      docs: { mcpServers: { docs: { ...spec, approveTools: ['find_leads'] } } },
    });

    // Runtime without mcpLoopbackGateway must decline non-retryably when authorizeMcpToolCall is present.
    const noGateway = new GateCapturingAdapter(AUTO_CAPABLE);
    Object.defineProperty(noGateway, 'descriptor', { value: freezeRuntimeAdapterDescriptor({
      ...noGateway.descriptor, mcpLoopbackGateway: false,
    }) });
    const sentNoGw: Envelope[] = [];
    const { runner: noGwRunner } = makeRunner(noGateway, sentNoGw, {
      getMcpToolsetSnapshot: () => registry.snapshot(),
      resolveOfferOptions: () => ({ authorizeMcpToolCall: () => undefined }),
    });
    await noGwRunner.handleEnvelope(createEnvelope('task.offer', {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'read docs', requiredToolsets: ['docs'],
    }, { taskId: 'live-auth-no-gw', seq: 1 }));
    expect(plainDecline(sentNoGw)).toMatchObject({ code: 'tool_authorization_unsupported', retryable: false });
    expect(noGateway.inputs).toEqual([]);

    // Non-function authorizeMcpToolCall declines at admission with invalid_request.
    const badAdapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sentBad: Envelope[] = [];
    const { runner: badRunner } = makeRunner(badAdapter, sentBad, {
      getMcpToolsetSnapshot: () => registry.snapshot(),
      resolveOfferOptions: () => ({ authorizeMcpToolCall: 'not-a-fn' as never }),
    });
    await badRunner.handleEnvelope(createEnvelope('task.offer', {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'read docs', requiredToolsets: ['docs'],
    }, { taskId: 'live-auth-invalid', seq: 2 }));
    expect(plainDecline(sentBad)).toMatchObject({ code: 'invalid_request', retryable: false });
    expect(badAdapter.inputs).toEqual([]);
  });

  it.each([true, false])('projects a Host connection only through the authorized gateway (supported=%s)', async supported => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    Object.defineProperty(adapter, 'descriptor', { value: freezeRuntimeAdapterDescriptor({
      ...adapter.descriptor, mcpLoopbackGateway: supported, requiresMcpToolsetToolObservation: true,
    }) });
    const lifetime = new AbortController();
    const open = vi.fn((signal: AbortSignal) => connectMcpStdio({
      command: process.execPath, args: [path.join(import.meta.dirname, 'fixtures', 'mcp-fixture-server.mjs')],
    }, signal));
    const registry = new McpToolsetRegistry({
      docs: { mcpServers: { docs: { connectionId: 'local-connection-v1' } } },
    }, undefined, () => ({ connect: open, signal: lifetime.signal }));
    const sent: Envelope[] = [];
    const { runner, approvalRegistry } = makeRunner(adapter, sent, { getMcpToolsetSnapshot: () => registry.snapshot() });
    const taskId = 'host-connection';
    try {
      await runner.handleEnvelope(createEnvelope('task.offer', {
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'read docs', requiredToolsets: ['docs'],
      }, { taskId, seq: 1 }));
      if (!supported) {
        expect(plainDecline(sent)).toMatchObject({ code: 'tool_authorization_unsupported' });
        expect(adapter.inputs).toHaveLength(0);
        expect(open).not.toHaveBeenCalled();
        return;
      }
      expect(plainDecline(sent)).toBeFalsy();
      const input = adapter.inputs[0]!;
      expect(input.mcpServers).toEqual({ docs: { type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) } });
      expect(input.mcpToolsetTools?.docs?.tools.map(tool => tool.name)).toEqual(['echo', 'find_leads']);
      const client = new McpStdioClient(input.mcpServers!.docs!, { env: {} });
      try {
        await client.connect();
        const call = client.callTool('echo', { text: 'hello' });
        // Selecting a connected toolset alone never grants a tool call.
        await vi.waitFor(() => expect(approvalRegistry.list()).toHaveLength(1));
        approvalRegistry.resolve(approvalRegistry.list()[0]!.approvalId, 'approve', undefined, 'in-process');
        await expect(call).resolves.toMatchObject({ content: [{ type: 'text', text: expect.stringContaining('hello') }] });
        expect(open).toHaveBeenCalledTimes(1);
        lifetime.abort();
        await expect(client.listTools()).rejects.toThrow();
      } finally {
        await client.close();
      }
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: 2 }));
    }
  });

  it('all uses the same rule precedence: ask reminds, allow suppresses, floor still reminds', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const reminders: ToolReminder[] = [];
    const { runner } = makeRunner(adapter, sent, {
      toolAuthorization: () => ({ default: 'all', rules: {
        alwaysAsk: [{ id: 'ask-tests', match: { commandGlob: 'npm test' } }],
        allowWithoutAsking: [{ id: 'allow-bash', match: { toolName: 'bash' } }],
      } }),
      onToolReminder: reminder => reminders.push(reminder),
    });
    await offer(runner, 'all-rule-precedence');
    expect(adapter.inputs[0]!.toolAuthorization).toBeUndefined();
    const session = adapter.sessions[0]!;
    session.queue.push({ type: 'tool_use', tool: 'bash', toolCallId: 'allowed', input: { command: 'git push origin main' } });
    session.queue.push({ type: 'tool_use', tool: 'bash', toolCallId: 'asked', input: { command: 'npm test' } });
    session.queue.push({ type: 'tool_use', tool: 'bash', toolCallId: 'floor', input: { command: 'cat ~/.ssh/id_ed25519' } });
    session.queue.push({ type: 'tool_use', tool: 'Bash', toolCallId: 'builtin', input: { command: 'sudo true' } });
    await vi.waitFor(() => expect(reminders).toHaveLength(3));
    expect(reminders.map(reminder => [reminder.toolCallId, reminder.authorization])).toEqual([
      ['asked', { source: 'rule', ruleIds: ['ask-tests'] }],
      ['floor', { source: 'floor', ruleIds: [] }],
      ['builtin', { source: 'built-in', ruleIds: [] }],
    ]);
    expect(sent.some(event => event.type === 'task.await_approval')).toBe(false);
  });

  it('all matches MCP selectors from the event identity, never by splitting the tool label', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const reminders: ToolReminder[] = [];
    const { runner } = makeRunner(adapter, sent, {
      toolAuthorization: () => ({ default: 'all', rules: { alwaysAsk: [{ id: 'mcp-delete', match: { mcpServer: 'x__y', mcpTool: 'delete_*' } }] } }),
      onToolReminder: reminder => reminders.push(reminder),
    });
    await offer(runner, 'all-mcp-rules');
    const session = adapter.sessions[0]!;
    session.queue.push({ type: 'tool_use', tool: 'mcp__x__y__delete_item', toolCallId: 'label-only', input: {} });
    session.queue.push({ type: 'tool_use', tool: 'mcp__x__y__delete_item', toolCallId: 'identified', input: {}, mcp: { server: 'x__y', tool: 'delete_item' } });
    await vi.waitFor(() => expect(reminders).toHaveLength(1));
    expect(reminders[0]).toMatchObject({ toolCallId: 'identified', authorization: { source: 'rule', ruleIds: ['mcp-delete'] } });
  });

  it('copies the resolved policy before claim and isolates later tasks from the active snapshot', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const decisions: ToolAuthorizationDecision[] = [];
    const policy = { default: 'auto' as const, rules: { alwaysAsk: [{ id: 'read-once', match: { toolName: 'read' } }] } };
    const { runner, approvalRegistry } = makeRunner(adapter, sent, {
      toolAuthorization: () => policy, onToolAuthorizationDecision: decision => decisions.push(decision),
    });
    await offer(runner, 'snapshot-first');
    policy.rules.alwaysAsk[0]!.id = 'changed';
    policy.rules.alwaysAsk[0]!.match.toolName = 'write';
    await offer(runner, 'snapshot-second');
    const call = { toolCallId: 'reading', toolName: 'read', input: { path: 'notes.md' }, cwd: adapter.inputs[0]!.manifest.workspace.workspaceDir };
    const first = adapter.inputs[0]!.toolAuthorization!.authorize(call);
    await vi.waitFor(() => expect(approvalRegistry.list()).toHaveLength(1));
    approvalRegistry.resolve(approvalRegistry.list()[0]!.approvalId, 'reject', 'ask rule applies', 'control');
    await expect(first).resolves.toMatchObject({ decision: 'deny', authorization: { source: 'rule', ruleIds: ['read-once'] } });
    await expect(adapter.inputs[1]!.toolAuthorization!.authorize({ ...call, toolCallId: 'new-reading', cwd: adapter.inputs[1]!.manifest.workspace.workspaceDir }))
      .resolves.toMatchObject({ decision: 'allow', authorization: { source: 'built-in', ruleIds: [] } });
    expect(decisions.map(decision => [decision.taskId, decision.decision, decision.authorization])).toEqual([
      ['snapshot-first', 'deny', { source: 'rule', ruleIds: ['read-once'] }],
      ['snapshot-second', 'allow', { source: 'built-in', ruleIds: [] }],
    ]);
    expect(JSON.stringify(decisions)).not.toContain('notes.md');
  });

  it('re-resolves rules for a resume offer of the same Agent instead of reviving a previous allow', async () => {
    const adapter = new GateCapturingAdapter(AUTO_CAPABLE);
    const sent: Envelope[] = [];
    const seen: string[] = [];
    let askOnResume = false;
    const { runner, approvalRegistry } = makeRunner(adapter, sent, { toolAuthorization: task => {
      seen.push(task.taskId);
      return { default: 'auto', rules: askOnResume
        ? { alwaysAsk: [{ id: 'resumed-read', match: { toolName: 'read' } }] }
        : { allowWithoutAsking: [{ id: 'first-read', match: { toolName: 'read' } }] } };
    } });
    const agentRef = freshTestAgentRef();
    await runner.handleEnvelope(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef, ...FRESH_OFFER, instruction: 'first turn' }, { taskId: 'first-turn', seq: 1 }));
    const first = adapter.inputs[0]!;
    await expect(first.toolAuthorization!.authorize({ toolCallId: 'first-read', toolName: 'read', input: { path: 'notes.md' }, cwd: first.manifest.workspace.workspaceDir }))
      .resolves.toMatchObject({ decision: 'allow', authorization: { source: 'rule', ruleIds: ['first-read'] } });
    const sessionRef = adapter.sessions[0]!.sessionRef;
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some(event => event.type === 'task.complete' && event.task_id === 'first-turn')).toBe(true));
    askOnResume = true;
    await runner.handleEnvelope(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef, ...resumeSession(sessionRef), instruction: 'resumed turn' }, { taskId: 'resumed-turn', seq: 2 }));
    expect(adapter.inputs).toHaveLength(2);
    expect(adapter.inputs[1]!.manifest.sessionRef).toBe(sessionRef);
    expect(seen).toEqual(['first-turn', 'resumed-turn']);
    const verdict = adapter.inputs[1]!.toolAuthorization!.authorize({ toolCallId: 'resumed-read', toolName: 'read', input: { path: 'notes.md' }, cwd: first.manifest.workspace.workspaceDir });
    await vi.waitFor(() => expect(approvalRegistry.list()).toHaveLength(1));
    approvalRegistry.resolve(approvalRegistry.list()[0]!.approvalId, 'reject', 'resume needs approval', 'control');
    await expect(verdict).resolves.toMatchObject({ decision: 'deny', authorization: { source: 'rule', ruleIds: ['resumed-read'] } });
    expect(adapter.sessions[1]!.interruptCalled).toBe(false);
  });

  it.each(['codex', 'grok'])('auto rules do not add missing pre-tool support to %s', async runtimeId => {
    const adapter = new GateCapturingAdapter(NO_AUTO, runtimeId);
    const sent: Envelope[] = [];
    const { runner } = makeRunner(adapter, sent, { toolAuthorization: () => ({ default: 'auto', rules: {
      allowWithoutAsking: [{ id: 'allow-read', match: { toolName: 'read' } }],
    } }) });
    await offer(runner, `unsupported-${runtimeId}`);
    expect(plainDecline(sent)).toMatchObject({ code: 'tool_authorization_unsupported', reason: expect.stringMatching(new RegExp(`^runtime ${runtimeId} `)) });
    expect(sent.some(event => event.type === 'task.claim')).toBe(false);
    expect(adapter.inputs).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('declines auto for the Cursor adapter before claiming', async () => {
    const fixture = path.join(import.meta.dirname, 'fixtures/fake-cursor-agent.mjs');
    const adapter = new CursorAdapter({ resolveBin: () => ({ command: fixture, source: 'path' }), runtimeEnvironment: { base: 'allowlist' } });
    const probes = vi.spyOn(adapter, 'detect').mockResolvedValue({ kind: 'available', version: '2026.09.18-9a7762b' });
    const start = vi.fn();
    vi.spyOn(adapter, 'prepare').mockResolvedValue({ kind: 'prepared', operation: { start } });
    try {
      const sent: Envelope[] = [];
      const { runner } = makeRunner(adapter, sent, { toolAuthorization: () => ({ default: 'auto' }) });
      await runner.handleEnvelope(createEnvelope('task.offer', { target: { lane: 'harness', harnessId: 'cursor', selection: { mode: 'device-default' } },
        agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'do work' }, { taskId: 'cursor-auto', seq: 1 }));
      expect(probes).toHaveBeenCalled();
      expect(plainDecline(sent)).toMatchObject({ code: 'tool_authorization_unsupported', retryable: false });
      expect(sent.some(event => event.type === 'task.claim')).toBe(false);
      expect(start).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });

  it('publishes content-free gate audit records and redacts reminder summaries', () => {
    const observer = new DaemonObserver();
    const events: DaemonEvent[] = [];
    observer.subscribe(event => events.push(event));
    const decision: ToolAuthorizationDecision = {
      taskId: 'audit-task', toolName: 'bash', toolCallId: 'audit-call', decision: 'allow',
      authorization: { source: 'rule', ruleIds: ['push-origin'] }, reasons: [],
    };
    observer.noteToolAuthorizationDecision(decision);
    observer.noteToolReminder({ taskId: 'audit-task', toolName: 'read', toolCallId: 'read-call',
      authorization: { source: 'floor', ruleIds: [] }, reasons: ['sensitive-path'], summary: 'private summary and path' });
    expect(events[0]).toMatchObject({ kind: 'tool-authorization', ...decision });
    const projector = createDaemonRecordProjector();
    const records = events.flatMap(event => projector.project(event));
    expect(records[0]).toEqual({ kind: 'tool-authorization', ts: events[0]!.ts, taskId: decision.taskId,
      toolCallId: decision.toolCallId, decision: decision.decision, authorization: decision.authorization, reasons: decision.reasons });
    expect(records[1]).toEqual({ kind: 'tool-reminder', ts: events[1]!.ts, taskId: 'audit-task',
      authorization: { source: 'floor', ruleIds: [] }, reasons: ['sensitive-path'], summaryBytes: Buffer.byteLength('private summary and path') });
    expect(JSON.stringify(records)).not.toContain('private summary');
    expect(JSON.stringify(records)).not.toContain('description');
  });
});


async function withPublicDaemon(
  run: (daemon: Daemon, server: TestServer, adapter: GateCapturingAdapter, storeDir: string) => Promise<void>,
  extra: { localToolApproval?: 'allow' } = {},
): Promise<void> {
  const server = await TestServer.start();
  const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-tool-auth-public-'));
  const adapter = new GateCapturingAdapter({ ...AUTO_CAPABLE, approvalInteractive: true });
  const daemon = createDaemonWithAdapters({
    localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'tool-auth-public',
    serverUrl: server.url, storeDir, agentMemoryMcp: 'off',
    agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
    storage: { scratchRoot: testScratchRoot() }, toolAuthorization: { default: 'auto' }, ...extra,
  }, [adapter]);
  try {
    await daemon.pair('pairing-code');
    await daemon.start();
    server.send(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'do work' },
      { taskId: 'public-task', seq: server.nextSeq() }));
    await server.waitFor(e => e.type === 'task.started' && e.task_id === 'public-task');
    await run(daemon, server, adapter, storeDir);
  } finally {
    await daemon.stop();
    await server.close();
    await fs.rm(storeDir, { recursive: true, force: true });
  }
}

describe('public tool authorization decisions', () => {
  it.each(['local', 'wire'] as const)('auto: public %s reject denies only the tool and the turn continues', async entry => {
    await withPublicDaemon(async (daemon, server, adapter) => {
      const decisions: DaemonEvent[] = [];
      const unsubscribe = daemon.subscribe(event => { if (event.kind === 'tool-authorization') decisions.push(event); });
      const input = adapter.inputs[0]!;
      const gate = input.toolAuthorization!;
      const session = adapter.sessions[0]!;
      const call = { toolCallId: 'dangerous', toolName: 'bash', input: { command: 'sudo rm -rf /var/db' }, cwd: input.manifest.workspace.workspaceDir };
      const verdict = gate.authorize(call);
      const awaited = await server.waitFor(e => e.type === 'task.await_approval');
      if (awaited.type !== 'task.await_approval' || awaited.payload.sealed !== undefined) throw new Error('missing approval');
      const approvalId = awaited.payload.approvalId;
      if (entry === 'local') await daemon.reject('public-task', { approvalId, reason: 'choose a safer tool' });
      else server.send(createEnvelope('task.reject', { approvalId, reason: 'choose a safer tool' },
        { taskId: 'public-task', seq: server.nextSeq() }));
      await expect(verdict).resolves.toEqual({ decision: 'deny', code: 'tool_authorization_denied', reason: 'choose a safer tool', authorization: { source: 'built-in', ruleIds: [] } });
      await expect(gate.authorize({ ...call, toolCallId: 'safe', input: { command: 'ls -la' } })).resolves.toEqual({ decision: 'allow', authorization: { source: 'built-in', ruleIds: [] } });
      expect(decisions).toMatchObject([
        { kind: 'tool-authorization', taskId: 'public-task', toolCallId: 'dangerous', decision: 'deny', authorization: { source: 'built-in', ruleIds: [] } },
        { kind: 'tool-authorization', taskId: 'public-task', toolCallId: 'safe', decision: 'allow', authorization: { source: 'built-in', ruleIds: [] } },
      ]);
      unsubscribe();
      expect(session.interruptCalled).toBe(false);
      expect(session.closeCalled).toBe(false);
      session.queue.push({ type: 'progress', text: 'continuing with the safer alternative' });
      await server.waitFor(e => e.type === 'task.progress');
      expect(session.interruptCalled).toBe(false);
      expect(session.closeCalled).toBe(false);
      expect(server.received.filter(e => e.type === 'task.fail')).toEqual([]);
      expect(server.received.filter(e => e.type === 'task.approval_resolved')).toHaveLength(entry === 'local' ? 1 : 0);
    });
  });

  it.each(['local', 'wire'] as const)('public %s task-terminal approval still rejects the task', async entry => {
    await withPublicDaemon(async (daemon, server, adapter) => {
      const session = adapter.sessions[0]!;
      const outcome = session.requestApproval('task-terminal approval');
      const awaited = await server.waitFor(e => e.type === 'task.await_approval');
      if (awaited.type !== 'task.await_approval' || awaited.payload.sealed !== undefined) throw new Error('missing approval');
      const approvalId = awaited.payload.approvalId;
      if (entry === 'local') await daemon.reject('public-task', { approvalId, reason: 'stop this task' });
      else server.send(createEnvelope('task.reject', { approvalId, reason: 'stop this task' }, { taskId: 'public-task', seq: server.nextSeq() }));
      await outcome;
      await server.waitFor(e => e.type === 'task.fail');
      expect(session.interruptCalled).toBe(true);
      expect(session.approvalResults).toEqual([{ approved: false, reason: 'stop this task' }]);
    });
  });

  it.each(['tool-authorization', 'task-terminal'] as const)('queued %s keeps its kind across the preceding decision', async queuedKind => {
    await withPublicDaemon(async (daemon, server, adapter) => {
      const input = adapter.inputs[0]!;
      const session = adapter.sessions[0]!;
      const call = { toolCallId: 'first', toolName: 'bash', input: { command: 'sudo true' }, cwd: input.manifest.workspace.workspaceDir };
      const first = input.toolAuthorization!.authorize(call);
      const awaited = await server.waitFor(e => e.type === 'task.await_approval');
      if (awaited.type !== 'task.await_approval' || awaited.payload.sealed !== undefined) throw new Error('missing first approval');
      const firstId = awaited.payload.approvalId;
      const queued = queuedKind === 'tool-authorization'
        ? input.toolAuthorization!.authorize({ ...call, toolCallId: 'second' })
        : session.requestApproval('task-terminal queued');
      await daemon.reject('public-task', { approvalId: firstId, reason: 'first tool denied' });
      await expect(first).resolves.toMatchObject({ decision: 'deny' });
      expect(session.interruptCalled).toBe(false);
      const next = await server.waitFor(e => e.type === 'task.await_approval' && e.payload.approvalId !== firstId);
      if (next.type !== 'task.await_approval' || next.payload.sealed !== undefined) throw new Error('missing queued approval');
      await daemon.reject('public-task', { approvalId: next.payload.approvalId, reason: 'queued denied' });
      if (queuedKind === 'tool-authorization') {
        await expect(queued).resolves.toMatchObject({ decision: 'deny', code: 'tool_authorization_denied' });
        expect(session.interruptCalled).toBe(false);
        expect(server.received.some(e => e.type === 'task.fail')).toBe(false);
      } else {
        await queued;
        await server.waitFor(e => e.type === 'task.fail');
        expect(session.interruptCalled).toBe(true);
      }
    });
  });

  it.each(['local', 'wire'] as const)('auto: public %s approve permits the tool without stopping the task', async entry => {
    await withPublicDaemon(async (daemon, server, adapter) => {
      const input = adapter.inputs[0]!;
      const verdict = input.toolAuthorization!.authorize({ toolCallId: 'dangerous', toolName: 'bash', input: { command: 'sudo true' }, cwd: input.manifest.workspace.workspaceDir });
      const awaited = await server.waitFor(e => e.type === 'task.await_approval');
      if (awaited.type !== 'task.await_approval' || awaited.payload.sealed !== undefined) throw new Error('missing approval');
      const approvalId = awaited.payload.approvalId;
      if (entry === 'local') await daemon.approve('public-task', { approvalId });
      else server.send(createEnvelope('task.approve', { approvalId }, { taskId: 'public-task', seq: server.nextSeq() }));
      await expect(verdict).resolves.toEqual({ decision: 'allow', authorization: { source: 'built-in', ruleIds: [] } });
      expect(adapter.sessions[0]!.interruptCalled).toBe(false);
    });
  });
});

/** #1101: the control socket (`byok-agent approve`) is a same-user channel, not the Host. */
describe('control-socket decisions on tool authorization', () => {
  it("rejects a localToolApproval value other than 'allow' at construction", () => {
    expect(() => createDaemonWithAdapters({
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'tool-auth-config',
      serverUrl: 'http://127.0.0.1:1', storeDir: path.join(os.tmpdir(), 'byok-tool-auth-config-unused'), agentMemoryMcp: 'off',
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      storage: { scratchRoot: testScratchRoot() }, localToolApproval: 'deny' as unknown as 'allow',
    }, [new GateCapturingAdapter(AUTO_CAPABLE)])).toThrow('DaemonConfig.localToolApproval must be "allow"');
  });

  async function controlResolve(storeDir: string, params: { approvalId: string; decision: 'approve' | 'reject'; reason?: string }) {
    const conn = await connectControlClient({ storeDir, productId: 'tool-auth-public' });
    if (!conn.ok) throw new Error(conn.reason);
    try {
      return await conn.client.request('approvals.resolve', params);
    } finally {
      conn.client.close();
    }
  }
  async function controlList(storeDir: string) {
    const conn = await connectControlClient({ storeDir, productId: 'tool-auth-public' });
    if (!conn.ok) throw new Error(conn.reason);
    try {
      return (await conn.client.request<{ approvals: Array<{ approvalId: string; kind: string }> }>('approvals.list')).approvals;
    } finally {
      conn.client.close();
    }
  }
  function dangerousCall(adapter: GateCapturingAdapter) {
    const input = adapter.inputs[0]!;
    return input.toolAuthorization!.authorize({ toolCallId: 'dangerous', toolName: 'bash', input: { command: 'sudo true' }, cwd: input.manifest.workspace.workspaceDir });
  }
  async function awaitedApprovalId(server: TestServer): Promise<string> {
    const awaited = await server.waitFor(e => e.type === 'task.await_approval');
    if (awaited.type !== 'task.await_approval' || awaited.payload.sealed !== undefined) throw new Error('missing approval');
    return awaited.payload.approvalId;
  }

  it('by default refuses a control approve with approval_requires_host and keeps it pending; the Host then approves', async () => {
    await withPublicDaemon(async (daemon, server, adapter, storeDir) => {
      const verdict = dangerousCall(adapter);
      const approvalId = await awaitedApprovalId(server);
      expect(await controlList(storeDir)).toEqual([expect.objectContaining({ approvalId, kind: 'tool-authorization' })]);
      const refused = controlResolve(storeDir, { approvalId, decision: 'approve' });
      await expect(refused).rejects.toBeInstanceOf(ControlError);
      await expect(refused).rejects.toMatchObject({ code: APPROVAL_REQUIRES_HOST });
      expect(await controlList(storeDir)).toEqual([expect.objectContaining({ approvalId })]);
      expect(server.received.filter(e => e.type === 'task.approval_resolved')).toEqual([]);
      await daemon.approve('public-task', { approvalId });
      await expect(verdict).resolves.toEqual({ decision: 'allow', authorization: { source: 'built-in', ruleIds: [] } });
    });
  });

  it('by default still accepts a control reject, which denies only the tool', async () => {
    await withPublicDaemon(async (_daemon, server, adapter, storeDir) => {
      const verdict = dangerousCall(adapter);
      const approvalId = await awaitedApprovalId(server);
      await expect(controlResolve(storeDir, { approvalId, decision: 'reject', reason: 'not from here' })).resolves.toEqual({ resolved: true });
      await expect(verdict).resolves.toEqual({ decision: 'deny', code: 'tool_authorization_denied', reason: 'not from here', authorization: { source: 'built-in', ruleIds: [] } });
      await server.waitFor(e => e.type === 'task.approval_resolved');
      expect(adapter.sessions[0]!.interruptCalled).toBe(false);
    });
  });

  it("with localToolApproval: 'allow' accepts a control approve", async () => {
    await withPublicDaemon(async (_daemon, server, adapter, storeDir) => {
      const verdict = dangerousCall(adapter);
      const approvalId = await awaitedApprovalId(server);
      await expect(controlResolve(storeDir, { approvalId, decision: 'approve' })).resolves.toEqual({ resolved: true });
      await expect(verdict).resolves.toEqual({ decision: 'allow', authorization: { source: 'built-in', ruleIds: [] } });
      await server.waitFor(e => e.type === 'task.approval_resolved');
    }, { localToolApproval: 'allow' });
  });

  it('by default still accepts a control approve of a task-terminal approval', async () => {
    await withPublicDaemon(async (_daemon, server, adapter, storeDir) => {
      const session = adapter.sessions[0]!;
      const outcome = session.requestApproval('task-terminal approval');
      const approvalId = await awaitedApprovalId(server);
      expect(await controlList(storeDir)).toEqual([expect.objectContaining({ approvalId, kind: 'task-terminal' })]);
      await expect(controlResolve(storeDir, { approvalId, decision: 'approve' })).resolves.toEqual({ resolved: true });
      await outcome;
      expect(session.approvalResults).toEqual([{ approved: true }]);
    });
  });
});
