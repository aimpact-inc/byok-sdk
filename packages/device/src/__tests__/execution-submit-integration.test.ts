import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runId } from '@byok-sdk/kernel';
import { expect, it, vi } from 'vitest';
import { type EmbeddedHost, openEmbeddedHost } from '@byok-sdk/host/node';
import type { AgentMessagePublishPlainPayload } from '@byok-sdk/wire';
import { AgentHomeManager } from '../agent-home.js';
import { createTestDaemonWithAdapters } from './fixtures/test-device';
import { InMemoryDeviceCredentialBackend } from './fixtures/device-credentials';
import { connectControlClient } from '../daemon/control-client';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { firstAttempt, submitAgentRun, waitForTerminal } from './fixtures/agent-run';
import { OPEN_LIFECYCLE } from './fixtures/lifecycle-barrier';
import { KEEP_MS, startRealServer } from './fixtures/real-server';
import { reservedMcpToken } from '../../../platform/src/__tests__/fixtures/execution-scratch';

const attemptOf = (run: string) => firstAttempt(runId(run));
const conversationTurn = (freshnessCursor: string) => ({
  offer: { messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 1024 } },
  messageContext: { destinationBinding: 'conversation', freshnessCursor },
} as const);

it('runs two recurring executions through real HTTP and TaskRunner with distinct fresh sessions', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-execution-submit-integration-'));
  const accepted: Array<{ taskId: string; payload: AgentMessagePublishPlainPayload }> = [];
  const real = await startRealServer({ productId: 'execution-submit-integration', longPollHoldMs: 50,
    agentMessage: { consume: async ({ taskId, payload }) => { accepted.push({ taskId, payload }); return { outcome: 'accepted' }; } } });
  const sdk = real.host;
  const adapter = new StubRuntimeAdapter('pi');
  const daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
    localAgentRelease: { version: '0.0.0-recurring-test' }, productName: 'recurring test', productId: 'execution-submit-integration',
    serverUrl: real.url, storeDir: path.join(root, 'store'),
    agentHome: { hostStorageRoot: path.join(root, 'home') }, agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
  }, [adapter], { deviceCredentials: new InMemoryDeviceCredentialBackend() });
  let releaseClose: (() => void) | undefined;
  try {
    const pairing = await real.createPairingCode();
    const { deviceId } = await daemon.pair(pairing.code);
    await daemon.start();
    await vi.waitFor(() => expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE));
    for (let index = 0; index < 2; index++) {
      // Host context fixture; this test does not implement the product's transcript builder.
      const instruction = index === 0 ? 'U1' : 'U1\nA1\nU2';
      const { attempt } = await submitAgentRun(sdk, {
        deviceId, run: `recurring-${index}`, instruction, agentRef: { agentId: 'recurring-agent', profileRevision: 'profile-v1' }, ...conversationTurn(`turn-${index}`),
      });
      await vi.waitFor(async () => {
        const terminal = await sdk.runs.terminal(sdk.tenant, attempt);
        if (terminal) throw new Error(JSON.stringify(terminal.envelope));
        expect(adapter.sessions).toHaveLength(index + 1);
      }, { timeout: 10000 });
      const session = adapter.sessions[index]!;
      expect(adapter.startCalls[index]?.task.sessionRef).toBeUndefined();
      expect(adapter.startCalls[index]?.task.instruction).toContain(instruction);
      releaseClose = session.blockClose();
      session.emit({ type: 'progress', text: `A${index + 1}` });
      session.emit({ type: 'turn_end' });
      await vi.waitFor(() => expect(accepted).toHaveLength(index + 1), { timeout: 10000 });
      await waitForTerminal(sdk, attempt, 'task.complete', 10_000);
      expect(await sdk.runs.agentMessage(sdk.tenant, attempt)).toMatchObject({ payload: accepted[index]!.payload, disposition: { outcome: 'accepted' } });
      // Device terminal is visible while Session.close is still deliberately blocked.
      expect(daemon.status().activeTaskCount).toBeGreaterThan(0);
      releaseClose(); releaseClose = undefined;
      await vi.waitFor(() => expect(daemon.status().activeTaskCount).toBe(0));
    }
    expect(adapter.sessions[0]!.sessionRef).not.toBe(adapter.sessions[1]!.sessionRef);
    expect(accepted.map(item => item.payload.body)).toEqual(['A1', 'A2']);
  } finally {
    releaseClose?.();
    await daemon.stop(); await real.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30000);

it.each(['document', 'missing', 'invalid'] as const)('persists strict fresh Summary %s without the chat slot', async (outcome) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-summary-integration-'));
  const messages: string[] = [];
  const options = { productId: 'summary-integration', longPollHoldMs: 50,
    path: path.join(root, 'host.sqlite'),
    agentMessage: { consume: async ({ taskId }: { taskId: string }) => {
      messages.push(taskId); return { outcome: 'accepted' as const };
    } } };
  const real = await startRealServer(options);
  let sdk: EmbeddedHost = real.host;
  const adapter = new StubRuntimeAdapter('pi');
  const selector = { mode: 'result-document' as const, contract: 'test.internal-summary.v1', schema: {
    type: 'object' as const, additionalProperties: false as const, required: ['schemaVersion', 'text'],
    properties: { schemaVersion: { const: 'test.internal-summary.v1' }, text: { type: 'string' as const, minLength: 1 } },
  } };
  const agentRef = { agentId: 'shared-summary-agent', profileRevision: 'profile-v1' };
  const frozenInstructions = new Map<string, string>();
  const precedingTurns = outcome === 'document' ? 1 : 0;
  // Synthetic model output, not a production Summary schema/quality assessment.
  const document = { schemaVersion: 'test.internal-summary.v1', text: 'User constraint: 中文 🐝, no external tools.' };
  const storeDir = path.join(root, 'store');
  const daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
    localAgentRelease: { version: '0.0.0-summary-test' }, productName: 'summary test', productId: options.productId,
    serverUrl: real.url, storeDir,
    agentHome: { hostStorageRoot: path.join(root, 'home') }, agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
    // A result-document offer is admitted only by a daemon that journals its terminals.
  }, [adapter], { deviceCredentials: new InMemoryDeviceCredentialBackend() });
  /** The route the SDK result helper's submit_result forwards to. */
  const submit = async (index: number, value: unknown): Promise<unknown> => {
    const token = reservedMcpToken(adapter.startCalls[index]?.ctx.mcpServers?.byokagentresult);
    if (!token) throw new Error('missing Agent result context');
    const connected = await connectControlClient({ storeDir, productId: options.productId });
    if (!connected.ok) throw new Error(connected.reason);
    try { return await connected.client.request('agent_results.submit', { contextToken: token, outcome: value }); }
    finally { connected.client.close(); }
  };
  let releaseClose: (() => void) | undefined;
  let daemonStopped = false;
  try {
    const pairing = await real.createPairingCode();
    const { deviceId } = await daemon.pair(pairing.code);
    await daemon.start();
    await vi.waitFor(() => expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE));
    if (precedingTurns) {
      const instruction = 'Remember the constraint: 中文 🐝, no external tools.';
      frozenInstructions.set('preceding-user-turn', instruction);
      await submitAgentRun(sdk, { deviceId, run: 'preceding-user-turn', instruction, agentRef, ...conversationTurn('preceding-turn') });
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 10000 });
      expect(adapter.startCalls[0]?.task.sessionRef).toBeUndefined();
      expect(adapter.startCalls[0]?.task.instruction).toContain(instruction);
      adapter.sessions[0]!.emit({ type: 'progress', text: 'Constraint retained.' });
      adapter.sessions[0]!.emit({ type: 'turn_end' });
      await waitForTerminal(sdk, attemptOf('preceding-user-turn'), 'task.complete', 10_000);
      await vi.waitFor(() => expect(daemon.status().activeTaskCount).toBe(0));
      expect(messages).toEqual([attemptOf('preceding-user-turn')]);
    }
    const run = `summary-${outcome}`;
    const attempt = attemptOf(run);
    const precedingMessage = precedingTurns ? await sdk.runs.agentMessage(sdk.tenant, attemptOf('preceding-user-turn')) : undefined;
    if (precedingTurns) expect((precedingMessage?.payload as AgentMessagePublishPlainPayload | undefined)?.body).toBe('Constraint retained.');
    // The Host supplies these complete bytes; no SDK transcript builder or Summary CAS is simulated.
    const summaryInstruction = precedingTurns
      ? JSON.stringify({ instruction: 'Summarize only this frozen historical input.',
        history: [{ input: frozenInstructions.get('preceding-user-turn'), reply: (precedingMessage!.payload as AgentMessagePublishPlainPayload).body }] })
      : 'Summarize only this frozen historical input.';
    frozenInstructions.set(run, summaryInstruction);
    const input = { deviceId, instruction: summaryInstruction, agentRef, offer: { terminalProjection: selector } };
    await submitAgentRun(sdk, { ...input, run });
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(precedingTurns + 1), { timeout: 10000 });
    const session = adapter.sessions[precedingTurns]!;
    expect(adapter.startCalls[precedingTurns]?.task.sessionRef).toBeUndefined();
    expect(adapter.startCalls[precedingTurns]?.task.instruction).toContain(summaryInstruction);
    const offer = await sdk.runs.offer(sdk.tenant, attempt);
    expect(offer).toMatchObject({ agentRef, terminalProjection: selector });
    expect(offer).toMatchObject({ session: { mode: 'fresh' } });
    expect(offer?.session).not.toHaveProperty('sessionRef');
    expect(offer).not.toHaveProperty('messageEgress');
    releaseClose = session.blockClose();
    if (outcome === 'document') expect(await submit(precedingTurns, document)).toMatchObject({ state: 'staged' });
    // An outcome outside the frozen schema is refused and nothing is staged.
    if (outcome === 'invalid') expect(await submit(precedingTurns, { schemaVersion: 'other', text: '' })).toMatchObject({ state: 'rejected' });
    // Text that happens to be the document is never parsed into one.
    session.emit({ type: 'progress', text: JSON.stringify(document) });
    session.emit({ type: 'turn_end' });
    await waitForTerminal(sdk, attempt, outcome === 'document' ? 'task.complete' : 'task.fail', 10_000);
    const terminal = await sdk.runs.terminal(sdk.tenant, attempt);
    expect(adapter.startCalls[precedingTurns]?.ctx.mcpServers?.byokagentresult).toBeDefined();
    expect(messages).toEqual(precedingTurns ? [attemptOf('preceding-user-turn')] : []);
    expect(await sdk.runs.agentMessage(sdk.tenant, attempt)).toBeNull();
    expect(daemon.status().activeTaskCount).toBeGreaterThan(0);
    if (outcome === 'document') {
      expect(terminal).toMatchObject({ envelope: { payload: { document } } });
      // Deliberate competing probe, not Host scheduling or automatic retry.
      // #476: an offer for the same home that arrives while the Summary's
      // Session.close() is held waits for that finishing Attempt instead of
      // being declined busy, and no second writer starts until close resolves.
      // The daemon's busy gate is its only reader of this count, so a call
      // proves the competing offer reached admission before close is released.
      const leaseManagerPrototype = Object.getPrototypeOf(
        new AgentHomeManager({ hostStorageRoot: path.join(root, 'probe-home') }).executionLeaseManager,
      ) as { activeAttemptCount(canonicalHome: string, homeAccess: string): number };
      const admissionCounts = vi.spyOn(leaseManagerPrototype, 'activeAttemptCount');
      frozenInstructions.set('competing-before-close', summaryInstruction);
      const competing = attemptOf('competing-before-close');
      await submitAgentRun(sdk, { ...input, run: 'competing-before-close' });
      await vi.waitFor(() => expect(admissionCounts).toHaveBeenCalled(), { timeout: 10000 });
      admissionCounts.mockRestore();
      expect(await sdk.runs.terminal(sdk.tenant, competing)).toBeNull();
      expect(adapter.sessions).toHaveLength(precedingTurns + 1);
      expect(adapter.startCalls).toHaveLength(precedingTurns + 1);
    } else {
      expect(terminal).toMatchObject({ envelope: { payload: { retryable: false, reason: expect.stringContaining('result_not_submitted') } } });
      expect(terminal?.envelope.payload).not.toHaveProperty('document');
    }
    releaseClose(); releaseClose = undefined;
    if (outcome === 'document') {
      // The parked competing offer is admitted once the Summary released the home.
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(precedingTurns + 2), { timeout: 10000 });
      expect(adapter.startCalls).toHaveLength(precedingTurns + 2);
      expect(adapter.startCalls[precedingTurns + 1]?.task.sessionRef).toBeUndefined();
      expect(adapter.startCalls[precedingTurns + 1]?.ctx.workspaceDir).toBe(adapter.startCalls[precedingTurns]?.ctx.workspaceDir);
      const competingSession = adapter.sessions[precedingTurns + 1]!;
      expect(await submit(precedingTurns + 1, document)).toMatchObject({ state: 'staged' });
      competingSession.emit({ type: 'progress', text: JSON.stringify(document) });
      competingSession.emit({ type: 'turn_end' });
      expect(await waitForTerminal(sdk, attemptOf('competing-before-close'), 'task.complete', 10_000)).toMatchObject({ document });
    }
    await vi.waitFor(() => expect(daemon.status().activeTaskCount).toBe(0));
    if (outcome === 'document') {
      if (terminal?.envelope.type !== 'task.complete' || terminal.envelope.payload.sealed !== undefined) throw new Error('Missing Summary terminal');
      const recoveredDocument = terminal.envelope.payload.document;
      expect(recoveredDocument).toEqual(document);
      const instruction = JSON.stringify({ summary: recoveredDocument, recentHistory: [], input: 'Current user request' });
      frozenInstructions.set('dependent-user-turn', instruction);
      // New explicit user execution after Summary, not a retry of the competing probe.
      await submitAgentRun(sdk, { deviceId, run: 'dependent-user-turn', instruction, agentRef, ...conversationTurn('user-turn') });
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(precedingTurns + 3), { timeout: 10000 });
      const dependentSession = adapter.sessions[precedingTurns + 2]!;
      expect(adapter.startCalls[precedingTurns + 2]?.task.sessionRef).toBeUndefined();
      expect(adapter.startCalls[precedingTurns + 2]?.task.instruction).toContain(instruction);
      expect(new Set(adapter.sessions.map(item => item.sessionRef)).size).toBe(4);
      expect(new Set(adapter.startCalls.map(item => item.ctx.workspaceDir)).size).toBe(1);
      dependentSession.emit({ type: 'progress', text: 'User answer' });
      dependentSession.emit({ type: 'turn_end' });
      await waitForTerminal(sdk, attemptOf('dependent-user-turn'), 'task.complete', 10_000);
      await vi.waitFor(() => expect(daemon.status().activeTaskCount).toBe(0));
      expect(messages).toEqual([attemptOf('preceding-user-turn'), attemptOf('dependent-user-turn')]);
      // The Summary and the competing probe each carried the result-document channel; user turns did not.
      expect(adapter.startCalls.map(item => item.ctx.mcpServers?.byokagentresult !== undefined))
        .toEqual([false, true, true, false]);
    }
    await daemon.stop(); daemonStopped = true;
    await real.close();
    sdk = await openEmbeddedHost({ ...options, keepMs: KEEP_MS });
    expect(await sdk.runs.terminal(sdk.tenant, attempt)).toEqual(terminal);
    expect(await sdk.runs.offer(sdk.tenant, attempt)).toEqual(offer);
    for (const [id, instruction] of frozenInstructions) {
      const recoveredOffer = await sdk.runs.offer(sdk.tenant, attemptOf(id));
      if (!recoveredOffer || !('instruction' in recoveredOffer)
        || typeof recoveredOffer.instruction !== 'string') throw new Error(`Missing frozen instruction: ${id}`);
      expect(Buffer.from(recoveredOffer.instruction)).toEqual(Buffer.from(instruction));
    }
    expect(await sdk.runs.agentMessage(sdk.tenant, attempt)).toBeNull();
    if (precedingTurns) {
      expect(await sdk.runs.agentMessage(sdk.tenant, attemptOf('preceding-user-turn'))).toEqual(precedingMessage);
      expect(((await sdk.runs.agentMessage(sdk.tenant, attemptOf('dependent-user-turn')))?.payload as AgentMessagePublishPlainPayload | undefined)?.body).toBe('User answer');
    }
    expect(await sdk.runs.terminal(sdk.tenant, attemptOf('nonexistent-summary'))).toBeNull();
    expect(adapter.sessions).toHaveLength(outcome === 'document' ? 4 : 1);
  } finally {
    releaseClose?.();
    if (!daemonStopped) await daemon.stop();
    await real.close(); await sdk.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 45000);
