import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { CONTRACT, botTurnOutcomeFragments, composeBotTurnOutcomeSchema } from '@byok-sdk/wire/internal';
import { RESULT_ISSUES_MAX_COUNT } from '../../../wire/src/result-schema.js';
import { AgentHomeManager } from '../agent-home';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { ApprovalRegistry } from '../daemon/approvals';
import { TaskRunner } from '../daemon/task-runner';
import { contextFor } from '../daemon/task-runner/context';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { RESULT_NOT_SUBMITTED_REASON_PREFIX } from '../daemon/task-runner/result-reason-prefixes';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { AgentEgressController } from '../daemon/agent-egress-controller';
import { reservedMcpContext, reservedMcpToken } from '../../../platform/src/__tests__/fixtures/execution-scratch';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'score'],
  properties: {
    verdict: { type: 'string', enum: ['pass', 'fail'] },
    score: { type: 'integer', minimum: 0, maximum: 10 },
    notes: { type: 'array', items: { type: 'string', maxLength: 40 }, maxItems: 3 },
  },
} as const;
const SELECTION = { mode: 'result-document', contract: 'example.review.v1', schema: SCHEMA } as const;
const AGENT_REF = { agentId: 'review-agent', profileRevision: '7' } as const;

async function harness(overrides: Partial<TaskRunnerDeps> = {}) {
  const sent: Envelope[] = [];
  const hostStorageRoot = await temporary('byok-result-home-');
  const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, {
    steer: false, resume: true, approvalInteractive: false, mcpToolsets: true,
  });
  const preflight = vi.fn<NonNullable<TaskRunnerDeps['agentResultMcpPreflight']>>(async () => {});
  const storeDir = await temporary('byok-result-control-');
  const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }), scratchRoot: testScratchOwner(),
    adapters: [adapter],
    agentHome: new AgentHomeManager({ hostStorageRoot }),
    agentSessionHandoffs: new AgentSessionHandoffStore(),
    deviceId: 'device-result',
    send: (envelope) => sent.push(envelope),
    blobClient: { resolveInstruction: async () => '', uploadArtifact: async () => { throw new Error('unused'); } },
    approvalRegistry: new ApprovalRegistry(),
    storeDir,
    productId: 'result-test',
    tenantId: 'tenant-result',
    agentResultMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-result-mcp.js'] },
    agentResultMcpPreflight: preflight,
    ...overrides,
  };
  return { adapter, runner: new TaskRunner(deps), sent, preflight, storeDir, hostStorageRoot };
}

async function offerResult(runner: TaskRunner, taskId: string, terminalProjection: unknown = SELECTION): Promise<void> {
  await runner.handleEnvelope(createEnvelope('task.offer', {
    ...FRESH_OFFER, instruction: 'review', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT_REF,
    terminalProjection: terminalProjection as typeof SELECTION,
  }, { taskId, seq: 1 }));
}

function resultToken(adapter: StubRuntimeAdapter, index = 0): string {
  const token = reservedMcpToken(adapter.startCalls[index]?.ctx.mcpServers?.byokagentresult);
  if (token === undefined) throw new Error('result helper was not injected');
  return token;
}

function terminal(sent: Envelope[], taskId: string): Envelope | undefined {
  return sent.find((e) => e.task_id === taskId && (e.type === 'task.complete' || e.type === 'task.fail' || e.type === 'task.cancelled'));
}

async function waitForTerminal(sent: Envelope[], taskId: string): Promise<Envelope> {
  await vi.waitFor(() => expect(terminal(sent, taskId)).toBeDefined());
  return terminal(sent, taskId)!;
}

function noDocumentAnywhere(sent: Envelope[]): void {
  expect(sent.some((e) => JSON.stringify(e.payload).includes('"document"'))).toBe(false);
}

function stagedInMemory(runner: TaskRunner, taskId: string) {
  return contextFor(runner).resultContextByTask.get(taskId)?.staged;
}

async function resultsDirEntries(hostStorageRoot: string): Promise<string[]> {
  const dir = path.join(await fs.realpath(hostStorageRoot), 'agents', AGENT_REF.agentId, '.byok', 'results');
  return fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

describe('submit_result: injection and describe', () => {
  it('injects the reserved helper with only the context token and serves the frozen schema over describe', async () => {
    const { adapter, runner, preflight, storeDir } = await harness();
    await offerResult(runner, 'describe-task');
    const server = adapter.startCalls[0]!.ctx.mcpServers!.byokagentresult!;
    if ('url' in server) throw new Error('expected stdio result helper');
    expect(server).toMatchObject({ command: process.execPath, args: ['/sdk/byok-agent-result-mcp.js', expect.any(String)] });
    expect(server.env).toBeUndefined();
    const contextFile = server.args!.at(-1)!;
    expect(reservedMcpContext(server)).toEqual({ storeDir, productId: 'result-test', contextToken: resultToken(adapter) });
    if (process.platform !== 'win32') expect((await fs.stat(contextFile)).mode & 0o777).toBe(0o600);
    // R3: the schema never travels by env, argv or the context file.
    expect(JSON.stringify(server)).not.toContain('verdict');
    expect(await fs.readFile(contextFile, 'utf8')).not.toContain('verdict');
    expect(preflight).toHaveBeenCalledOnce();
    expect(preflight.mock.calls[0]![0]).toEqual(server);
    const described = runner.describeAgentResult({ contextToken: resultToken(adapter) });
    expect(described).toMatchObject({ name: 'submit_result', inputSchema: SCHEMA });
    expect(() => runner.describeAgentResult({ contextToken: '0'.repeat(64) })).toThrow(/invalid or expired/);
    await runner.shutdownActiveTasks('test cleanup');
    await expect(fs.stat(contextFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not inject the result helper for mode none and completes without a document', async () => {
    const { adapter, runner, sent } = await harness();
    await offerResult(runner, 'none-task', { mode: 'none' });
    expect(adapter.startCalls[0]!.ctx.mcpServers?.byokagentresult).toBeUndefined();
    adapter.sessions[0]!.emit({ type: 'progress', text: 'done' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    const done = await waitForTerminal(sent, 'none-task');
    expect(done.type).toBe('task.complete');
    expect(done.payload).not.toHaveProperty('document');
  });

  it('declines a result-document offer when the preflight cannot list submit_result', async () => {
    const { adapter, runner, sent } = await harness({ agentResultMcpPreflight: async () => { throw new Error('helper tools/list omitted submit_result'); } });
    await offerResult(runner, 'preflight-task');
    expect(adapter.startCalls).toHaveLength(0);
    expect(sent.find((e) => e.type === 'task.decline')).toMatchObject({
      payload: { retryable: false, reason: expect.stringContaining('required Agent result helper preflight failed') },
    });
  });
});

describe('submit_result: admission (R6, R8)', () => {
  it.each([
    ['no result helper', { agentResultMcpBin: undefined }, /cannot host the submit_result channel/],
    ['no enrolled tenant', { tenantId: undefined }, /cannot host the submit_result channel/],
  ] as const)('declines non-retryably with %s', async (_label, overrides, reason) => {
    const { adapter, runner, sent } = await harness(overrides as Partial<TaskRunnerDeps>);
    await offerResult(runner, 'declined-task');
    expect(adapter.startCalls).toHaveLength(0);
    const decline = sent.find((e) => e.type === 'task.decline');
    expect(decline).toMatchObject({ payload: { retryable: false } });
    expect(decline?.type === 'task.decline' && decline.payload.sealed === undefined ? decline.payload.reason : '').toMatch(reason);
    expect(decline?.payload).not.toHaveProperty('code');
  });
});

describe('submit_result: unknown SDK outcome contract (ADR-057 D5)', () => {
  it.each(['bot-turn-outcome.v3', 'bot-turn-outcome.v5'])('declines %s before claim, with no runtime start', async (contract) => {
    const { adapter, runner, sent } = await harness();
    const schema = composeBotTurnOutcomeSchema({ ask_user: botTurnOutcomeFragments.askUser() });
    await offerResult(runner, 'unknown-contract-task', { mode: 'result-document', contract, schema });
    expect(adapter.startCalls).toHaveLength(0);
    expect(sent.some((e) => e.type === 'task.claim')).toBe(false);
    expect(sent.find((e) => e.type === 'task.decline')).toMatchObject({ payload: { retryable: false, code: 'result_contract_unknown' } });
  });
});

describe('submit_result: stage, ack and turn_end', () => {
  it('stages a valid outcome, returns the same receipt for the same content and delivers it as the document', async () => {
    const { adapter, runner, sent, hostStorageRoot } = await harness();
    await offerResult(runner, 'valid-task');
    const contextToken = resultToken(adapter);
    const first = await runner.submitAgentResult({ contextToken, outcome: { verdict: 'pass', score: 9 } });
    expect(first).toMatchObject({ state: 'staged', receiptId: expect.any(String) });
    // Same content in another key order is the same staged record.
    const again = await runner.submitAgentResult({ contextToken, outcome: { score: 9, verdict: 'pass' } });
    expect(again).toEqual(first);
    await expect(runner.submitAgentResult({ contextToken, outcome: { verdict: 'fail', score: 1 } }))
      .rejects.toThrow(/already staged a different result/);
    const record = stagedInMemory(runner, 'valid-task');
    expect(record).toMatchObject({
      tenantId: 'tenant-result', agentRef: AGENT_REF,
      contract: 'example.review.v1', outcome: { verdict: 'pass', score: 9 },
      receiptId: first.state === 'staged' ? first.receiptId : '',
    });
    expect(await resultsDirEntries(hostStorageRoot)).toEqual([]);
    adapter.sessions[0]!.emit({ type: 'progress', text: 'reviewed' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    const done = await waitForTerminal(sent, 'valid-task');
    expect(done.type).toBe('task.complete');
    expect(done.payload).toMatchObject({ document: { verdict: 'pass', score: 9 }, summary: 'reviewed' });
    // The context is revoked at turn_end.
    await expect(runner.submitAgentResult({ contextToken, outcome: { verdict: 'pass', score: 9 } }))
      .rejects.toThrow(/invalid or expired/);
  });

  it('keeps one immutable in-memory staged receipt across identical resubmits with no .byok/results disk files (T28)', async () => {
    const { adapter, runner, sent, hostStorageRoot } = await harness();
    await offerResult(runner, 'fault-task');
    const contextToken = resultToken(adapter);
    const first = await runner.submitAgentResult({ contextToken, outcome: { verdict: 'pass', score: 4 } });
    expect(first).toMatchObject({ state: 'staged', receiptId: expect.any(String) });
    expect(await runner.submitAgentResult({ contextToken, outcome: { score: 4, verdict: 'pass' } })).toEqual(first);
    expect(await resultsDirEntries(hostStorageRoot)).toEqual([]);
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    expect((await waitForTerminal(sent, 'fault-task')).payload).toMatchObject({ document: { verdict: 'pass', score: 4 } });
  });

  it('rejects an invalid outcome with bounded issues, stores nothing, and accepts a corrected resubmit', async () => {
    const { adapter, runner, sent, hostStorageRoot } = await harness();
    await offerResult(runner, 'invalid-task');
    const contextToken = resultToken(adapter);
    const rejected = await runner.submitAgentResult({ contextToken, outcome: { verdict: 'maybe', score: 11, extra: true } });
    expect(rejected).toMatchObject({ state: 'rejected', reason: 'schema-mismatch', truncated: false });
    if (rejected.state !== 'rejected') throw new Error('unreachable');
    expect(rejected.issues.length).toBeGreaterThan(0);
    expect(rejected.issues.length).toBeLessThanOrEqual(RESULT_ISSUES_MAX_COUNT);
    for (const issue of rejected.issues) expect(issue).toEqual({ pointer: expect.any(String), keyword: expect.any(String), message: expect.any(String) });
    const tooBig = await runner.submitAgentResult({ contextToken, outcome: { verdict: 'pass', score: 1, notes: ['x'.repeat(140_000)] } });
    expect(tooBig).toMatchObject({ state: 'rejected', reason: 'over-cap' });
    expect(stagedInMemory(runner, 'invalid-task')).toBeUndefined();
    expect(await resultsDirEntries(hostStorageRoot)).toEqual([]);
    expect(await runner.submitAgentResult({ contextToken, outcome: { verdict: 'fail', score: 0 } })).toMatchObject({ state: 'staged' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    expect((await waitForTerminal(sent, 'invalid-task')).payload).toMatchObject({ document: { verdict: 'fail', score: 0 } });
  });

  it('rejects a bot-turn-outcome.v4 duplicate option id with contract-mismatch and stages the corrected resubmit', async () => {
    const { adapter, runner } = await harness();
    const schema = composeBotTurnOutcomeSchema({ ask_user: botTurnOutcomeFragments.askUser() });
    await offerResult(runner, 'contract-task', { mode: 'result-document', contract: CONTRACT, schema });
    const contextToken = resultToken(adapter);
    const ask = (second: string) => ({ ask_user: { question: 'which', answerKind: 'single_choice', recommended: 'a', undoable: true, options: [{ id: 'a', label: 'A' }, { id: second, label: 'B' }] } });
    expect(await runner.submitAgentResult({ contextToken, outcome: ask('a') })).toMatchObject({ state: 'rejected', reason: 'contract-mismatch',
      issues: [{ pointer: '/ask_user/options/1/id', keyword: 'duplicate-option-id', message: 'Duplicate option id' }] });
    expect(stagedInMemory(runner, 'contract-task')).toBeUndefined();
    expect(await runner.submitAgentResult({ contextToken, outcome: ask('b') })).toMatchObject({ state: 'staged' });
  });

  it('fails non-retryably when the turn ends with nothing staged and never derives a document from text', async () => {
    const { adapter, runner, sent } = await harness();
    await offerResult(runner, 'missing-task');
    adapter.sessions[0]!.emit({ type: 'progress', text: '{"verdict":"pass","score":9}' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    const failure = await waitForTerminal(sent, 'missing-task');
    expect(failure.type).toBe('task.fail');
    if (failure.type !== 'task.fail' || failure.payload.sealed !== undefined) throw new Error('unreachable');
    expect(failure.payload.retryable).toBe(false);
    expect(failure.payload.reason.startsWith(RESULT_NOT_SUBMITTED_REASON_PREFIX)).toBe(true);
    expect(failure.payload.reason).toContain('example.review.v1');
    noDocumentAnywhere(sent);
  });

  it('a runtime failure after staging reports task.fail with no document and leaves no result file on disk', async () => {
    const { adapter, runner, sent, hostStorageRoot } = await harness();
    await offerResult(runner, 'failed-task');
    await runner.submitAgentResult({ contextToken: resultToken(adapter), outcome: { verdict: 'pass', score: 3 } });
    adapter.sessions[0]!.fail(new RuntimeExecutionFailure({ phase: 'run', retry: 'retryable', reason: 'runtime exited' }));
    expect((await waitForTerminal(sent, 'failed-task')).type).toBe('task.fail');
    noDocumentAnywhere(sent);
    expect(await resultsDirEntries(hostStorageRoot)).toEqual([]);
  });

  it('a cancel after staging reports task.cancelled with no document and revokes the context', async () => {
    const { adapter, runner, sent } = await harness();
    await offerResult(runner, 'cancelled-task');
    const contextToken = resultToken(adapter);
    await runner.submitAgentResult({ contextToken, outcome: { verdict: 'pass', score: 3 } });
    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'host cancelled' }, { taskId: 'cancelled-task', seq: 2 }));
    expect((await waitForTerminal(sent, 'cancelled-task')).type).toBe('task.cancelled');
    noDocumentAnywhere(sent);
    await expect(runner.submitAgentResult({ contextToken, outcome: { verdict: 'pass', score: 3 } })).rejects.toThrow(/invalid or expired/);
  });
});

describe('submit_result: one document shape for every runtime lane', () => {
  // Durable Pi gets the same reserved helper (pi-durable-host registers every
  // reserved server's tools as bare durable tools) and the same daemon
  // resolution, so the document is the staged canonical outcome either way.
  it('durable Pi and a CLI runtime produce the identical task.complete document', async () => {
    const documents: unknown[] = [];
    for (const durableLane of [false, true]) {
      const { adapter, runner, sent } = await harness();
      if (durableLane) {
        Object.defineProperty(adapter, 'descriptor', { value: Object.freeze({ ...adapter.descriptor,
          capabilities: Object.freeze({ ...adapter.descriptor.capabilities, durableLane: true }) }) });
      }
      const taskId = durableLane ? 'durable-shape' : 'cli-shape';
      await offerResult(runner, taskId);
      expect(adapter.startCalls[0]!.ctx.mcpServers?.byokagentresult).toBeDefined();
      await runner.submitAgentResult({ contextToken: resultToken(adapter), outcome: { notes: ['a', 'b'], score: 5, verdict: 'pass' } });
      adapter.sessions[0]!.emit({ type: 'turn_end' });
      const done = await waitForTerminal(sent, taskId);
      if (done.type !== 'task.complete' || done.payload.sealed !== undefined) throw new Error(`expected plaintext task.complete, got ${done.type}`);
      documents.push(done.payload.document);
    }
    expect(documents[1]).toEqual(documents[0]);
    expect(JSON.stringify(documents[1])).toBe(JSON.stringify(documents[0]));
  });
});

describe('submit_result with a required Agent message (R10)', () => {
  it('parks the staged document behind the message gate and delivers both', async () => {
    const { adapter, runner, sent } = await harness({
      agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      agentMessageMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-message-mcp.js'] },
      agentMessageMcpPreflight: async () => {},
    });
    const taskId = 'message-and-result';
    await runner.handleEnvelope(createEnvelope('task.offer', {
      session: { mode: 'fresh' }, instruction: 'reply and review', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT_REF, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
      terminalProjection: SELECTION,
    }, { taskId, seq: 1 }));
    const servers = adapter.startCalls[0]!.ctx.mcpServers!;
    expect(Object.keys(servers).sort()).toEqual(['byokagentmessage', 'byokagentresult']);
    await runner.publishAgentMessage({ contextToken: reservedMcpToken(servers.byokagentmessage), body: 'reviewed' });
    await runner.submitAgentResult({ contextToken: resultToken(adapter), outcome: { verdict: 'pass', score: 8 } });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(terminal(sent, taskId)).toBeUndefined();
    const message = sent.find((e) => e.type === 'agent.message.publish');
    if (message?.type !== 'agent.message.publish' || message.payload.sealed !== undefined) throw new Error('missing message publish');
    await runner.handleEnvelope(createEnvelope('agent.message.disposition', {
      agentRef: AGENT_REF, sessionRef: message.payload.sessionRef, contract: message.payload.contract,
      messageId: message.payload.messageId, cursor: message.payload.cursor, contentHash: message.payload.contentHash,
      outcome: 'accepted', receiptId: '10000000-0000-4000-8000-000000000009',
    }, { taskId, seq: 2 }));
    const done = await waitForTerminal(sent, taskId);
    expect(done.type).toBe('task.complete');
    expect(done.payload).toMatchObject({ document: { verdict: 'pass', score: 8 } });
  });

  it('a message-required task without a staged result accepts its reply before failing result_not_submitted', async () => {
    const recordFailure = vi.fn<NonNullable<TaskRunnerDeps['recordResultReplyFailure']>>(async () => {});
    const { adapter, runner, sent } = await harness({
      recordResultReplyFailure: recordFailure,
      agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      agentMessageMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-message-mcp.js'] },
      agentMessageMcpPreflight: async () => {},
    });
    const taskId = 'message-no-result';
    await runner.handleEnvelope(createEnvelope('task.offer', {
      session: { mode: 'fresh' }, instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT_REF, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
      terminalProjection: SELECTION,
    }, { taskId, seq: 1 }));
    adapter.sessions[0]!.emit({ type: 'progress', text: 'reply text' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some(e => e.type === 'agent.message.publish')).toBe(true));
    expect(recordFailure).toHaveBeenCalledWith(taskId, 'required-reply-result-missing');
    expect(terminal(sent, taskId)).toBeUndefined();
    const message = sent.find(e => e.type === 'agent.message.publish');
    if (message?.type !== 'agent.message.publish' || message.payload.sealed !== undefined) throw new Error('missing message publish');
    expect(message.payload.body).toBe('reply text');
    await runner.handleEnvelope(createEnvelope('agent.message.disposition', {
      agentRef: AGENT_REF, sessionRef: message.payload.sessionRef, contract: message.payload.contract,
      messageId: message.payload.messageId, cursor: message.payload.cursor, contentHash: message.payload.contentHash,
      outcome: 'accepted', receiptId: '10000000-0000-4000-8000-000000000010',
    }, { taskId, seq: 2 }));
    const failure = await waitForTerminal(sent, taskId);
    expect(failure).toMatchObject({ type: 'task.fail', payload: { retryable: false, reason: expect.stringContaining(RESULT_NOT_SUBMITTED_REASON_PREFIX) } });
    expect(failure.payload).not.toHaveProperty('document');
    expect(sent.filter(e => e.type === 'agent.message.publish')).toHaveLength(1);
  });
});
