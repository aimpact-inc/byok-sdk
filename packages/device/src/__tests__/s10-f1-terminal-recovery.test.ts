import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { AgentHomeManager } from '../agent-home';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { AgentMessageOutbox } from '../daemon/agent-message-outbox';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { ApprovalRegistry } from '../daemon/approvals';
import { TaskRunner } from '../daemon/task-runner';
import { PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX } from '@byok-sdk/kernel/internal';
import { contextFor } from '../daemon/task-runner/context';
import { hostFor } from '../daemon/task-runner/host';
import { PI_MEMORY_LANE } from '@byok-sdk/runtime';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import * as mutationGate from '../../../platform/src/util/path-mutation-gate';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { reservedMcpToken } from '../../../platform/src/__tests__/fixtures/execution-scratch';

const roots: string[] = [];
const heldGates = new Set<string>();
const acquireNativeGate = mutationGate.acquirePathMutationGate;
beforeEach(() => {
  // The sandbox cannot bind the native Unix mutation-gate socket. Keep the
  // real home/lease/filesystem implementation and inject only this test port.
  vi.spyOn(mutationGate, 'acquirePathMutationGate').mockImplementation(async input => {
    if (input.targetPath === undefined) return acquireNativeGate(input);
    const targetPath = await mutationGate.resolvePathWithoutCreate(input.targetPath);
    const identity = `${input.scope}:${targetPath}`;
    if (heldGates.has(identity)) throw new mutationGate.PathMutationGateBusyError(input.scope, targetPath);
    heldGates.add(identity);
    let released = false;
    return { scope: input.scope, targetPath, identity, async release() {
      if (released) return;
      released = true; heldGates.delete(identity);
    } };
  });
});
afterEach(async () => {
  expect(heldGates.size).toBe(0);
  vi.restoreAllMocks();
  expect(mutationGate.acquirePathMutationGate).toBe(acquireNativeGate);
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function temporary(prefix: string): Promise<string> {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(value);
  return value;
}

async function cancellationFixture(overrides: Partial<TaskRunnerDeps> = {}) {
    const sent: Envelope[] = [];
    const storeDir = await temporary('byok-publish-cancel-store-');
    const hostStorageRoot = await temporary('byok-publish-cancel-home-');
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available' }, {
      steer: false, resume: true, approvalInteractive: false, mcpToolsets: true,
    });
    const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
      adapters: [adapter],
      agentHome: new AgentHomeManager({ hostStorageRoot }), agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      agentSessionHandoffs: new AgentSessionHandoffStore(), deviceId: 'device-cancel',
      send: envelope => sent.push(envelope),
      blobClient: { resolveInstruction: async () => '', uploadArtifact: async () => { throw new Error('unused'); } },
      approvalRegistry: new ApprovalRegistry(),
      storeDir, productId: 'cancel-test', tenantId: 'tenant-cancel',
      agentMessageMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-message-mcp.js'] },
      agentMessageMcpPreflight: async () => {},
      ...overrides,
    };
    return { runner: new TaskRunner(deps), adapter, sent, deps };
}


function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const AGENT = { agentId: 'active-revoke-agent', profileRevision: '1' };
const TASK = 'active-revoke-task';

async function activeFixture(unsent: boolean, overrides: Partial<TaskRunnerDeps> = {}) {
  const h = await cancellationFixture(overrides);
  // This fixture never spawns MCP/runtime processes.
  await h.runner.handleEnvelope(createEnvelope('task.offer', {
    instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
    session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
  }, { taskId: TASK, seq: 1 }));
  expect(h.runner.activeTaskCount, JSON.stringify(h.sent)).toBe(1);
  expect(h.sent.filter(e => e.type === 'task.started')).toHaveLength(1);
  const ctx = h.adapter.startCalls[0]!.ctx;
  const token = reservedMcpToken(ctx.mcpServers!.byokagentmessage);
  const entered = deferred(); const gate = deferred();
  const activate = AgentMessageOutbox.prototype.activate;
  const activation = unsent ? vi.spyOn(AgentMessageOutbox.prototype, 'activate').mockImplementationOnce(async function (this: AgentMessageOutbox, ...args) {
    entered.resolve(); await gate.promise; return activate.apply(this, args);
  }) : undefined;
  const publishing = h.runner.publishAgentMessage({ contextToken: token, body: 'selected message' })
    .then(value => ({ value }), error => ({ error }));
  if (unsent) await entered.promise;
  else expect(await publishing).toMatchObject({ value: { state: 'pending' } });
  return { ...h, ctx, token, publishing, release: () => { gate.resolve(); activation?.mockRestore(); } };
}

function cancel(runner: TaskRunner, reason = 'first cancellation') {
  return runner.handleEnvelope(createEnvelope('task.cancel', { reason }, { taskId: TASK, seq: 2 }));
}
/** A reject names the approval it decides, so the task first asks for one. */
async function reject(h: { runner: TaskRunner; sent: Envelope[] }) {
  void h.runner.requestApproval(TASK, 'gate');
  const request = await vi.waitFor(() => {
    const envelope = h.sent.find(e => e.type === 'task.await_approval');
    if (envelope?.type !== 'task.await_approval') throw new Error('no approval request yet');
    return envelope;
  });
  return h.runner.handleEnvelope(createEnvelope('task.reject', { reason: 'first rejection', approvalId: request.payload.approvalId }, { taskId: TASK, seq: 3 }));
}
function terminals(sent: Envelope[]) {
  return sent.filter(e => ['task.cancelled', 'task.fail', 'task.complete'].includes(e.type));
}
async function assertReleased(h: Awaited<ReturnType<typeof activeFixture>>, expected: 'cancelled' | 'failed') {
  expect(h.runner.activeTaskCount).toBe(0);
  expect(h.adapter.sessions[0]!.closeCalled).toBe(true);
  expect(terminals(h.sent)).toHaveLength(1);
  expect(terminals(h.sent)[0]).toMatchObject({ type: expected === 'cancelled' ? 'task.cancelled' : 'task.fail',
    payload: { reason: expected === 'cancelled' ? 'first cancellation' : 'first rejection' } });
  expect((await AgentMessageOutbox.open(h.ctx.workspaceDir)).retryableRecords()).toHaveLength(0);
  const binding = await h.deps.agentHome!.acquire(AGENT);
  await binding.lease.release();
  await h.runner.shutdownActiveTasks('idempotent shutdown');
  await h.runner.shutdownActiveTasks('idempotent shutdown again');
}

describe('S10-F1 active terminal revocation recovery', () => {
  it.each([
    ['cancelled', 'cancel'], ['cancelled', 'shutdown'],
    ['failed', 'cancel'], ['failed', 'shutdown'],
    ['cancelled', 'finalization'], ['failed', 'finalization'],
  ] as const)('retries the selected %s terminal through %s after revoke failure', async (cause, retry) => {
    const h = await activeFixture(cause === 'failed');
    const originalRevoke = AgentMessageOutbox.prototype.revoke;
    const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke').mockRejectedValueOnce(new Error('transient revoke failure'));
    try {
      await expect(cause === 'cancelled' ? cancel(h.runner) : reject(h)).rejects.toThrow('transient revoke failure');
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(terminals(h.sent)).toHaveLength(0);
      expect(h.runner.activeTaskCount, JSON.stringify(h.sent)).toBe(1);
      await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();
      await expect(h.runner.publishAgentMessage({ contextToken: h.token, body: 'late' })).rejects.toThrow();
      const published = h.sent.filter(e => e.type === 'agent.message.publish').length;
      revoke.mockImplementation(originalRevoke);
      if (retry === 'cancel') await cancel(h.runner, 'competing retry must not replace reason');
      else if (retry === 'shutdown') await h.runner.shutdownActiveTasks('competing shutdown must not replace reason');
      else await h.runner.retryTerminalFinalization(TASK);
      expect(revoke.mock.calls.length).toBeGreaterThanOrEqual(2);
      h.release(); await h.publishing;
      expect(h.sent.filter(e => e.type === 'agent.message.publish')).toHaveLength(published);
      await assertReleased(h, cause);
      const recovered = new TaskRunner(h.deps);
      await recovered.recoverAgentMessageOutboxes(path.dirname(h.ctx.workspaceDir));
      recovered.retryRecoveredAgentMessages();
      expect(h.sent.filter(e => e.type === 'agent.message.publish')).toHaveLength(published);
    } finally {
      h.release(); revoke.mockRestore(); await h.publishing;
      await h.runner.shutdownActiveTasks('fixture cleanup').catch(() => {});
      h.runner.stopAcceptingOffers();
    }
  });
});

it.each(['cancelled', 'failed'] as const)('S10-F1 shares one failed and one recovered %s attempt across concurrent controls', async cause => {
  const h = await activeFixture(cause === 'failed');
  const first = deferred(); const retry = deferred(); const entered = deferred(); const retried = deferred();
  const original = AgentMessageOutbox.prototype.revoke;
  const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke')
    .mockImplementationOnce(async () => { entered.resolve(); await first.promise; throw new Error('first revoke failed'); })
    .mockImplementationOnce(async function (this: AgentMessageOutbox, taskId) { retried.resolve(); await retry.promise; return original.call(this, taskId); });
  try {
    const selected = cause === 'cancelled' ? cancel(h.runner) : reject(h);
    await entered.promise;
    const waiting = Promise.allSettled([selected, cancel(h.runner, 'competing cancel'), h.runner.shutdownActiveTasks('competing shutdown')]);
    first.resolve();
    expect((await waiting).map(result => result.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    const recovery = cancel(h.runner, 'retry cancel');
    await retried.promise;
    let settled = false;
    const recovered = Promise.all([recovery, h.runner.shutdownActiveTasks('retry shutdown'), h.runner.retryTerminalFinalization(TASK)])
      .then(() => { settled = true; });
    await new Promise<void>(done => setImmediate(done));
    expect(settled).toBe(false);
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(terminals(h.sent)).toHaveLength(0);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();
    retry.resolve(); await recovered;
    h.release(); await h.publishing;
    await assertReleased(h, cause);
  } finally {
    first.resolve(); retry.resolve(); h.release(); revoke.mockRestore(); await h.publishing;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {}); h.runner.stopAcceptingOffers();
  }
});

it('S10-F1 retries a runtime-selected failure without replacing its reason or retryability', async () => {
  const h = await activeFixture(true);
  const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke').mockRejectedValueOnce(new Error('runtime revoke failed'));
  const pump = contextFor(h.runner).tasks.get(TASK)!.eventPump!;
  const outcome = pump.then(() => undefined, error => error);
  try {
    h.adapter.sessions[0]!.fail(new RuntimeExecutionFailure({ phase: 'run', retry: 'retryable', reason: 'original runtime failure' }));
    expect(await outcome).toMatchObject({ message: 'runtime revoke failed' });
    expect(terminals(h.sent)).toHaveLength(0);
    await cancel(h.runner, 'later cancellation');
    h.release(); await h.publishing;
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.fail', payload: { reason: 'original runtime failure', retryable: true } });
    expect(h.runner.activeTaskCount).toBe(0);
    const binding = await h.deps.agentHome!.acquire(AGENT); await binding.lease.release();
  } finally { h.release(); revoke.mockRestore(); await h.publishing; await h.runner.shutdownActiveTasks('cleanup').catch(() => {}); h.runner.stopAcceptingOffers(); }
});

it('S10-F1 retains exact terminal bytes through a synchronous sender failure', async () => {
  const h = await activeFixture(false);
  const send = h.deps.send;
  const attempts: Envelope[] = [];
  vi.spyOn(h.deps, 'send').mockImplementation(envelope => {
    if (envelope.type === 'task.cancelled') {
      attempts.push(structuredClone(envelope));
      if (attempts.length === 1) throw new Error('sender temporarily failed');
    }
    send(envelope);
  });
  try {
    await expect(cancel(h.runner)).rejects.toThrow('sender temporarily failed');
    expect(h.runner.activeTaskCount).toBe(1);
    await h.runner.shutdownActiveTasks('different terminal decision');
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    await assertReleased(h, 'cancelled');
  } finally { h.release(); await h.runner.shutdownActiveTasks('cleanup').catch(() => {}); h.runner.stopAcceptingOffers(); }
});

it('S10-F1 retains home ownership through recovered revoke, close and terminal commit barriers', async () => {
  const committed = deferred(); const committing = deferred();
  const h = await activeFixture(false, { awaitTerminalCommit: async () => { committing.resolve(); await committed.promise; } });
  const releaseClose = h.adapter.sessions[0]!.blockClose();
  const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke').mockRejectedValueOnce(new Error('revoke failed'));
  try {
    // Under `device.json`, cancellation waits for `session.close()` before `send(settle)`.
    const cancelling = cancel(h.runner);
    await vi.waitFor(() => expect(h.adapter.sessions[0]!.interruptCalled).toBe(true));
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    releaseClose();
    await expect(cancelling).rejects.toThrow('revoke failed');
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    const recovering = h.runner.shutdownActiveTasks('retry');
    await committing.promise;
    expect(terminals(h.sent)).toHaveLength(1);
    expect(h.runner.activeTaskCount).toBe(1);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();
    committed.resolve(); await recovering;
    expect(revoke).toHaveBeenCalledTimes(2);
    await assertReleased(h, 'cancelled');
  } finally { releaseClose(); committed.resolve(); h.release(); revoke.mockRestore(); await h.runner.shutdownActiveTasks('cleanup').catch(() => {}); h.runner.stopAcceptingOffers(); }
});

it('S10-F1 retries terminal commitment without republishing or repeating durable revocation', async () => {
  const commit = vi.fn().mockRejectedValueOnce(new Error('journal failure')).mockResolvedValue(undefined);
  const h = await activeFixture(false, { awaitTerminalCommit: commit });
  const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke');
  try {
    await cancel(h.runner);
    expect(h.runner.activeTaskCount).toBe(1);
    expect(terminals(h.sent)).toHaveLength(1);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();
    await h.runner.shutdownActiveTasks('retry journal');
    expect(commit).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledTimes(1);
    await assertReleased(h, 'cancelled');
  } finally { h.release(); revoke.mockRestore(); await h.runner.shutdownActiveTasks('cleanup').catch(() => {}); h.runner.stopAcceptingOffers(); }
});

it('S10-F1 keeps actual uncertain outbox I/O quarantined without terminal or home release', async () => {
  const h = await activeFixture(false);
  const file = path.join(h.ctx.workspaceDir, '.byok', 'messages', 'outbox-v1.jsonl');
  const open = fs.open.bind(fs);
  let inject = true;
  const io = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (inject && String(args[0]) === file) { inject = false; throw new Error('injected filesystem failure'); }
    return open(...args);
  });
  const originalRevoke = AgentMessageOutbox.prototype.revoke;
  const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke');
  try {
    await expect(cancel(h.runner)).rejects.toThrow('injected filesystem failure');
    io.mockRestore();
    await expect(cancel(h.runner)).rejects.toThrow('quarantined');
    await expect(h.runner.shutdownActiveTasks('still quarantined')).rejects.toThrow('quarantined');
    expect(revoke).toHaveBeenCalledTimes(3);
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();
  } finally {
    // Test cleanup supplies an explicitly reopened, validated outbox only to
    // this fixture's revoke port. Product code never clears uncertain I/O.
    io.mockRestore();
    const validated = await AgentMessageOutbox.open(h.ctx.workspaceDir);
    revoke.mockImplementation(taskId => originalRevoke.call(validated, taskId));
    h.release(); await h.runner.shutdownActiveTasks('fixture validated cleanup'); h.runner.stopAcceptingOffers();
  }
});

it('S10-F1 preserves cancellation selected during the durable startup handoff', async () => {
  const h = await cancellationFixture(); const recorded = deferred(); const gate = deferred();
  const record = h.deps.agentSessionHandoffs!.record.bind(h.deps.agentSessionHandoffs);
  vi.spyOn(h.deps.agentSessionHandoffs!, 'record').mockImplementationOnce(async (...args) => {
    const result = await record(...args); recorded.resolve(); await gate.promise; return result;
  });
  const offering = h.runner.handleEnvelope(createEnvelope('task.offer', {
    instruction: 'no message contract', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
    session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
  }, { taskId: TASK, seq: 1 }));
  try {
    await recorded.promise;
    await cancel(h.runner);
    gate.resolve(); await offering;
    expect(h.sent.filter(e => e.type === 'task.started')).toHaveLength(0);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.cancelled', payload: { reason: 'first cancellation' } });
    expect(h.runner.activeTaskCount).toBe(0);
    expect(h.adapter.sessions[0]!.closeCalled).toBe(true);
    const binding = await h.deps.agentHome!.acquire(AGENT); await binding.lease.release();
  } finally { gate.resolve(); await offering; await h.runner.shutdownActiveTasks('cleanup').catch(() => {}); h.runner.stopAcceptingOffers(); }
});

it('D5B-001: retries rejected memory-lane interrupt through cancel and shutdown before publishing task.cancelled', async () => {
  const h = await activeFixture(false);
  const active = contextFor(h.runner).tasks.get(TASK)!;
  (active as { memoryLane?: typeof PI_MEMORY_LANE }).memoryLane = PI_MEMORY_LANE;
  let interruptAttempts = 0;
  const origInterrupt = active.session.interrupt.bind(active.session);
  vi.spyOn(active.session, 'interrupt').mockImplementation(async () => {
    interruptAttempts += 1;
    if (interruptAttempts === 1) throw new Error('rpc abort failed');
    if (interruptAttempts === 2) throw new Error('rpc abort still failing');
    await origInterrupt();
  });
  try {
    await expect(cancel(h.runner, 'memory-lane cancel')).rejects.toThrow('rpc abort failed');
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    await expect(cancel(h.runner, 'competing reason')).rejects.toThrow('rpc abort still failing');
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);

    await h.runner.shutdownActiveTasks('retry memory-lane interrupt');
    expect(interruptAttempts).toBe(3);
    expect(h.runner.activeTaskCount).toBe(0);
    expect(h.adapter.sessions[0]!.closeCalled).toBe(true);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.cancelled', payload: { reason: 'memory-lane cancel' } });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    h.release();
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-002: claiming cancellation awaits outbox.revoke without detached rejection and retains ownership until retry succeeds', async () => {
  const claimEntered = deferred();
  const h = await cancellationFixture({
    awaitClaimSettlement: (_taskId, _claimId, signal) => new Promise((resolve) => {
      claimEntered.resolve();
      signal.addEventListener('abort', () => resolve(undefined), { once: true });
    }),
  });
  const revokeGate = deferred();
  const originalRevoke = AgentMessageOutbox.prototype.revoke;
  let failRevoke = true;
  const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke').mockImplementation(async function (this: AgentMessageOutbox, taskId) {
    if (failRevoke) {
      await revokeGate.promise;
      throw new Error('claim cancel revoke failed');
    }
    return originalRevoke.call(this, taskId);
  });
  const offering = h.runner.handleEnvelope(createEnvelope('task.offer', {
    instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
    session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
  }, { taskId: TASK, seq: 1 }));
  try {
    await claimEntered.promise;
    const cancelling = cancel(h.runner, 'cancel while claiming');
    revokeGate.resolve();
    await expect(cancelling).rejects.toThrow('claim cancel revoke failed');
    await offering;
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    expect(hostFor(h.runner).current(TASK)?.phase.phase).toBe('ending');
    expect(hostFor(h.runner).offerSettled(TASK)).toBe(false);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    failRevoke = false;
    await h.runner.shutdownActiveTasks('retry claiming cancel');
    expect(h.runner.activeTaskCount).toBe(0);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.cancelled', payload: { reason: 'cancel while claiming' } });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    failRevoke = false;
    revokeGate.resolve();
    revoke.mockRestore();
    await offering;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-003: pre-start cancellation during instruction resolution retains startup ownership when outbox.revoke fails and delivers once on retry', async () => {
  const resolveEntered = deferred();
  const resolveRelease = deferred();
  const h = await cancellationFixture({
    blobClient: {
      resolveInstruction: async () => {
        resolveEntered.resolve();
        await resolveRelease.promise;
        throw new Error('instruction fetch aborted');
      },
      uploadArtifact: async () => { throw new Error('unused'); },
    },
  });
  const originalRevoke = AgentMessageOutbox.prototype.revoke;
  const revoke = vi.spyOn(AgentMessageOutbox.prototype, 'revoke').mockRejectedValueOnce(new Error('pre-start revoke failed'));
  const offering = h.runner.handleEnvelope(createEnvelope('task.offer', {
    instruction: { blobRef: { blobId: 'b1', contentHash: `sha256:${'0'.repeat(64)}`, size: 10, contentType: 'text/plain' } },
    target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
    session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
  } as never, { taskId: TASK, seq: 1 }));
  try {
    await resolveEntered.promise;
    await cancel(h.runner, 'cancel during blob fetch');
    resolveRelease.resolve();
    await offering;

    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    expect(h.runner.getStuckStartups().map(record => record.taskId)).toContain(TASK);
    expect(hostFor(h.runner).current(TASK)?.phase).toMatchObject({ phase: 'ending', open: 'worker_and_answer', report: { kind: 'cancelled' } });
    expect(hostFor(h.runner).offerSettled(TASK)).toBe(false);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    revoke.mockImplementation(originalRevoke);
    await h.runner.shutdownActiveTasks('retry pre-start cancel');
    expect(h.runner.activeTaskCount).toBe(0);
    expect(h.runner.getStuckStartups()).toEqual([]);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.cancelled', payload: { reason: 'cancel during blob fetch' } });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    resolveRelease.resolve();
    revoke.mockRestore();
    await offering;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('#508-2: racing completed and cancel preserves cancel plan and sends task.cancelled when completed async persist fails', async () => {
  const completedPersistEntered = deferred();
  const completedPersistRelease = deferred();
  let failedCompletedOnce = false;
  const h = await cancellationFixture({
    persistExecution: async ({ execution }) => {
      if (execution.phase.phase === 'ending' && execution.phase.report.kind === 'completed' && !failedCompletedOnce) {
        failedCompletedOnce = true;
        completedPersistEntered.resolve();
        await completedPersistRelease.promise;
        throw new Error('completed persist failed');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));
    expect(h.runner.activeTaskCount).toBe(1);
    const session = h.adapter.sessions[0]!;
    // Trigger `turn_end` -> `completed` (holds mailbox while async persist is pending).
    session.emit({ type: 'turn_end' });
    await completedPersistEntered.promise;
    expect(hostFor(h.runner).current(TASK)?.phase.phase).toBe('running');

    // Enqueue concurrent cancel while `completed`'s persist is still unresolved.
    const cancelling = cancel(h.runner, 'cancel behind failed completed persist');
    completedPersistRelease.resolve();
    await cancelling;

    expect(session.interruptCalled).toBe(true);
    expect(session.closeCalled).toBe(true);
    expect(h.runner.activeTaskCount).toBe(0);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({
      type: 'task.cancelled',
      payload: { reason: 'cancel behind failed completed persist' },
    });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    completedPersistRelease.resolve();
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('#508-3: persist failure on worker_started retains startup ownership until task.fail persists and delivers once', async () => {
  let blockStartPersist = true;
  const h = await cancellationFixture({
    persistExecution: async ({ execution }) => {
      if (!blockStartPersist) return;
      if (execution.phase.phase === 'running' || (execution.phase.phase === 'ending' && execution.phase.report.kind === 'failed')) {
        throw new Error('journal persist unavailable on worker_started');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));

    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    expect(h.runner.getStuckStartups().map(record => record.taskId)).toContain(TASK);
    expect(hostFor(h.runner).current(TASK)?.phase.phase).toBe('starting');
    expect(hostFor(h.runner).offerSettled(TASK)).toBe(false);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    blockStartPersist = false;
    await h.runner.shutdownActiveTasks('retry activation failure settlement');
    expect(h.runner.activeTaskCount).toBe(0);
    expect(h.runner.getStuckStartups()).toEqual([]);
    expect(hostFor(h.runner).offerSettled(TASK)).toBe(true);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({
      type: 'task.fail',
      payload: { retryable: true },
    });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    blockStartPersist = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-101: cancel queued behind worker_started persist runs interrupt, outbox.revoke, and awaitTerminalCommit before releasing home', async () => {
  const startPersistEntered = deferred();
  const startPersistRelease = deferred();
  const events: string[] = [];
  const originalRevoke = AgentMessageOutbox.prototype.revoke;
  const revokeSpy = vi.spyOn(AgentMessageOutbox.prototype, 'revoke').mockImplementation(async function (this: AgentMessageOutbox, taskId) {
    events.push('outbox.revoke');
    return originalRevoke.call(this, taskId);
  });
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'worker_started') {
        startPersistEntered.resolve();
        await startPersistRelease.promise;
      }
    },
    awaitTerminalCommit: async () => {
      events.push('awaitTerminalCommit');
    },
  });
  const origSend = h.deps.send;
  (h.deps as { send: TaskRunnerDeps['send'] }).send = (envelope) => {
    if (envelope.type === 'task.started' || envelope.type === 'task.cancelled') events.push(`send:${envelope.type}`);
    origSend(envelope);
  };
  try {
    const offering = h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
    }, { taskId: TASK, seq: 1 }));
    await startPersistEntered.promise;
    const cancelling = cancel(h.runner, 'cancel behind worker_started');
    startPersistRelease.resolve();
    await Promise.all([offering, cancelling]);

    const session = h.adapter.sessions[0]!;
    expect(session.interruptCalled).toBe(true);
    expect(session.closeCalled).toBe(true);
    expect(events).toEqual(['send:task.started', 'outbox.revoke', 'send:task.cancelled', 'awaitTerminalCommit']);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.cancelled', payload: { reason: 'cancel behind worker_started' } });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    startPersistRelease.resolve();
    revokeSpy.mockRestore();
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-102: rejected worker_stopped persist clears expectRelease and retries without repeating interrupt or close', async () => {
  let failWorkerStoppedOnce = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'worker_stopped' && failWorkerStoppedOnce) {
        failWorkerStoppedOnce = false;
        throw new Error('worker_stopped persist failed');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));
    const session = h.adapter.sessions[0]!;
    let interruptCount = 0;
    let closeCount = 0;
    const origInterrupt = session.interrupt.bind(session);
    const origClose = session.close.bind(session);
    session.interrupt = async () => { interruptCount += 1; return origInterrupt(); };
    session.close = async () => { closeCount += 1; return origClose(); };

    await expect(cancel(h.runner, 'cancel worker_stopped persist failure')).rejects.toThrow('worker_stopped persist failed');
    expect(interruptCount).toBe(1);
    expect(closeCount).toBe(1);
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    expect(contextFor(h.runner).homeHolders.get(TASK)?.expectRelease).toBe(false);

    await h.runner.shutdownActiveTasks('retry worker_stopped persist');
    expect(interruptCount).toBe(1);
    expect(closeCount).toBe(1);
    expect(h.runner.activeTaskCount).toBe(0);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.cancelled', payload: { reason: 'cancel worker_stopped persist failure' } });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    failWorkerStoppedOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-103: rejected decline persist still cleans up inFlightOffers and homeHolders so redelivery succeeds', async () => {
  let failDeclineOnce = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'fail' && failDeclineOnce) {
        failDeclineOnce = false;
        throw new Error('decline persist failed');
      }
    },
  });
  try {
    // Unknown runtime triggers an admission-stage decline after home reservation.
    const offer = createEnvelope('task.offer', {
      instruction: 'reply',
      target: { lane: 'harness', harnessId: 'nonexistent-runtime', selection: { mode: 'device-default' } },
      agentRef: AGENT,
      session: { mode: 'fresh' },
      egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 });
    await expect(h.runner.handleEnvelope(offer)).rejects.toThrow('decline persist failed');
    expect(contextFor(h.runner).inFlightOffers.has(TASK)).toBe(false);
    expect(contextFor(h.runner).homeHolders.has(TASK)).toBe(false);
    expect(h.sent.filter((e) => e.type === 'task.decline')).toHaveLength(0);

    // Redelivery must not be blocked by leaked offer state and now declines cleanly.
    await h.runner.handleEnvelope(offer);
    expect(h.sent.filter((e) => e.type === 'task.decline')).toHaveLength(1);
  } finally {
    failDeclineOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-104: rejected claim_accepted persist retains startup ownership until task.fail persists and delivers once', async () => {
  let blockClaimPersist = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (!blockClaimPersist) return;
      if (input.kind === 'claim_accepted' || input.kind === 'fail') {
        throw new Error('claim_accepted persist unavailable');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));

    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    expect(h.runner.getStuckStartups().map((record) => record.taskId)).toContain(TASK);
    expect(hostFor(h.runner).offerSettled(TASK)).toBe(false);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    blockClaimPersist = false;
    await h.runner.shutdownActiveTasks('retry claim_accepted failure');
    expect(h.runner.activeTaskCount).toBe(0);
    expect(h.runner.getStuckStartups()).toEqual([]);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.fail', payload: { retryable: true } });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    blockClaimPersist = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-106 & D5B-107: say persist precedes agent.message.publish and failed message_decided persist retains completion gate for retry', async () => {
  let failSayOnce = true;
  let failDecidedOnce = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'say' && failSayOnce) {
        failSayOnce = false;
        throw new Error('say persist failed');
      }
      if (input.kind === 'message_decided' && failDecidedOnce) {
        failDecidedOnce = false;
        throw new Error('message_decided persist failed');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
    }, { taskId: TASK, seq: 1 }));
    const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);

    // D5B-106: first `say` persist fails -> ZERO `agent.message.publish` sent and `said === null`.
    const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'final reply' });
    expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(0);
    expect(hostFor(h.runner).current(TASK)?.said).toBeNull();

    // Retry timer fires -> `say` commits and publishes exact same `messageId`.
    await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1), { timeout: 3000 });
    const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;
    expect(pub.payload).toMatchObject({ messageId: published.messageId });
    expect(hostFor(h.runner).current(TASK)?.said).toEqual({ message: published.messageId, accepted: null });

    // Trigger `turn_end` to arm the completion gate.
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(hostFor(h.runner).peekMessageCompletion(TASK)).toBeDefined());

    // D5B-107: `message_decided(accepted)` persist fails -> rejects, retains completion gate & `said.accepted === null`.
    const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
    const disp = createEnvelope('agent.message.disposition', {
      agentRef: AGENT,
      sessionRef: pubPayload.sessionRef,
      contract: 'chat.v1',
      messageId: published.messageId,
      cursor: pubPayload.cursor,
      contentHash: pubPayload.contentHash,
      receiptId: '00000000-0000-4000-8000-000000000107',
      outcome: 'accepted',
    }, { taskId: TASK, seq: 2 });
    await expect(h.runner.handleEnvelope(disp)).rejects.toThrow('message_decided persist failed');
    expect(hostFor(h.runner).peekMessageCompletion(TASK)).toBeDefined();
    expect(hostFor(h.runner).current(TASK)?.said).toEqual({ message: published.messageId, accepted: null });
    expect(terminals(h.sent)).toHaveLength(0);

    // Redelivery commits `message_decided` and drains the completion gate into `task.complete`.
    await h.runner.handleEnvelope(disp);
    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1));
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete' });
    expect(h.runner.activeTaskCount).toBe(0);
  } finally {
    failSayOnce = false;
    failDecidedOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-203: accepted disposition retains completion gate when completed persist rejects and retries cleanly on replay', async () => {
  let failCompletedOnce = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'completed' && failCompletedOnce) {
        failCompletedOnce = false;
        throw new Error('completed persist failed after message_decided');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
    }, { taskId: TASK, seq: 1 }));
    const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);

    const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'final reply' });
    await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1));
    const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;

    // Trigger `turn_end` to arm the completion gate before the disposition arrives.
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(hostFor(h.runner).peekMessageCompletion(TASK)).toBeDefined());

    const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
    const disp = createEnvelope('agent.message.disposition', {
      agentRef: AGENT,
      sessionRef: pubPayload.sessionRef,
      contract: 'chat.v1',
      messageId: published.messageId,
      cursor: pubPayload.cursor,
      contentHash: pubPayload.contentHash,
      receiptId: '00000000-0000-4000-8000-000000000203',
      outcome: 'accepted',
    }, { taskId: TASK, seq: 2 });

    // `message_decided(accepted)` commits, then `completed` persist fails -> gate + accepted disposition must stay retained!
    await expect(h.runner.handleEnvelope(disp)).rejects.toThrow('completed persist failed after message_decided');
    expect(hostFor(h.runner).current(TASK)?.phase.phase).toBe('running');
    expect(hostFor(h.runner).current(TASK)?.said).toEqual({ message: published.messageId, accepted: true });
    expect(hostFor(h.runner).peekMessageCompletion(TASK)).toBeDefined();
    expect(contextFor(h.runner).tasks.get(TASK)?.acceptedMessageDisposition).toBe(published.messageId);
    expect(terminals(h.sent)).toHaveLength(0);

    // Replay of `agent.message.disposition` retries the uncommitted `completed` transition and delivers `task.complete` once.
    await h.runner.handleEnvelope(disp);
    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1));
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete' });
    expect(hostFor(h.runner).peekMessageCompletion(TASK)).toBeUndefined();
    expect(h.runner.activeTaskCount).toBe(0);
  } finally {
    failCompletedOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-GK-002a: empty turn_end after failed message_decided persist processes retained disposition first and preserves completion gate across completed persist failure', async () => {
  let failDecidedOnce = true;
  let blockCompleted = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'message_decided' && failDecidedOnce) {
        failDecidedOnce = false;
        throw new Error('message_decided persist failed');
      }
      if (input.kind === 'completed' && blockCompleted) {
        throw new Error('completed persist failed on turn_end');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
    }, { taskId: TASK, seq: 1 }));
    const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);

    const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'tool reply' });
    await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1));
    const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;
    const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
    const disp = createEnvelope('agent.message.disposition', {
      agentRef: AGENT,
      sessionRef: pubPayload.sessionRef,
      contract: 'chat.v1',
      messageId: published.messageId,
      cursor: pubPayload.cursor,
      contentHash: pubPayload.contentHash,
      receiptId: '00000000-0000-4000-8000-000000000204',
      outcome: 'accepted',
    }, { taskId: TASK, seq: 2 });

    // Outbox deletes the accepted draft while `message_decided` persist rejects once.
    await expect(h.runner.handleEnvelope(disp)).rejects.toThrow('message_decided persist failed');
    expect(contextFor(h.runner).tasks.get(TASK)?.messageOutbox?.get(TASK)).toBeUndefined();
    expect(contextFor(h.runner).tasks.get(TASK)?.acceptedMessageDisposition).toBe(published.messageId);

    // Intervening `turn_end` with EMPTY output: must consume retained disposition (not fail on empty outbox),
    // commit `message_decided`, and NOT misclassify `completed` persist failure as an adapter error!
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(hostFor(h.runner).current(TASK)?.said).toEqual({ message: published.messageId, accepted: true }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1);
    expect(hostFor(h.runner).current(TASK)?.phase.phase).toBe('running');
    expect(hostFor(h.runner).peekMessageCompletion(TASK)).toBeDefined();
    expect(contextFor(h.runner).tasks.get(TASK)?.acceptedMessageDisposition).toBe(published.messageId);

    // Unblock persistence and replay `agent.message.disposition`: retries `completed` and finishes cleanly.
    blockCompleted = false;
    await h.runner.handleEnvelope(disp);
    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1));
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete' });
    expect(h.runner.activeTaskCount).toBe(0);
  } finally {
    failDecidedOnce = false;
    blockCompleted = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-GK-002b: nonempty turn_end after failed message_decided persist never creates a duplicate outbox draft and preserves accepted identity', async () => {
  let blockDecided = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'message_decided' && blockDecided) {
        throw new Error('message_decided persist unavailable');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
    }, { taskId: TASK, seq: 1 }));
    const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);

    const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'tool reply' });
    await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1));
    const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;
    const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
    const disp = createEnvelope('agent.message.disposition', {
      agentRef: AGENT,
      sessionRef: pubPayload.sessionRef,
      contract: 'chat.v1',
      messageId: published.messageId,
      cursor: pubPayload.cursor,
      contentHash: pubPayload.contentHash,
      receiptId: '00000000-0000-4000-8000-000000000205',
      outcome: 'accepted',
    }, { taskId: TASK, seq: 2 });

    await expect(h.runner.handleEnvelope(disp)).rejects.toThrow('message_decided persist unavailable');

    // Emit NONEMPTY progress + `turn_end` while `message_decided` persist is still rejecting.
    h.adapter.sessions[0]!.emit({ type: 'progress', text: 'trailing summary' });
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(hostFor(h.runner).peekMessageCompletion(TASK)).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Must NOT append a duplicate outbox draft or publish a second message.
    expect(contextFor(h.runner).tasks.get(TASK)?.messageOutbox?.get(TASK)).toBeUndefined();
    expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1);
    expect(contextFor(h.runner).tasks.get(TASK)?.acceptedMessageDisposition).toBe(published.messageId);
    expect(terminals(h.sent)).toHaveLength(0);

    // Clear outage and replay disposition -> commits original `published.messageId` and completes once.
    blockDecided = false;
    await h.runner.handleEnvelope(disp);
    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1));
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete', payload: { summary: 'trailing summary' } });
    expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1);
    expect(h.runner.activeTaskCount).toBe(0);
  } finally {
    blockDecided = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-GK-005a: early-accepted message followed by transient completed persist failure on turn_end retries automatically and delivers task.complete', async () => {
  let failCompletedOnce = true;
  let completedAttempts = 0;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'completed') {
        completedAttempts += 1;
        if (failCompletedOnce) {
          failCompletedOnce = false;
          throw new Error('transient completed persist failure');
        }
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
    }, { taskId: TASK, seq: 1 }));
    const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);

    const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'early reply' });
    await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1));
    const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;
    const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
    // Disposition arrives and commits `said.accepted === true` BEFORE `turn_end` (so Host will never redeliver it).
    await h.runner.handleEnvelope(createEnvelope('agent.message.disposition', {
      agentRef: AGENT,
      sessionRef: pubPayload.sessionRef,
      contract: 'chat.v1',
      messageId: published.messageId,
      cursor: pubPayload.cursor,
      contentHash: pubPayload.contentHash,
      receiptId: '00000000-0000-4000-8000-000000000206',
      outcome: 'accepted',
    }, { taskId: TASK, seq: 2 }));
    expect(hostFor(h.runner).current(TASK)?.said).toEqual({ message: published.messageId, accepted: true });

    h.adapter.sessions[0]!.emit({ type: 'progress', text: 'done' });
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1), { timeout: 3_000 });
    expect(completedAttempts).toBe(2);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete', payload: { summary: 'done' } });
    await vi.waitFor(() => expect(h.runner.activeTaskCount).toBe(0), { timeout: 3_000 });
  } finally {
    failCompletedOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-GK-005b: ordinary task transient completed persist failure on turn_end retries automatically and delivers task.complete', async () => {
  let failCompletedOnce = true;
  let completedAttempts = 0;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'completed') {
        completedAttempts += 1;
        if (failCompletedOnce) {
          failCompletedOnce = false;
          throw new Error('transient ordinary completed persist failure');
        }
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'work', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));

    h.adapter.sessions[0]!.emit({ type: 'progress', text: 'ordinary result' });
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1), { timeout: 3_000 });
    expect(completedAttempts).toBe(2);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete', payload: { summary: 'ordinary result' } });
    await vi.waitFor(() => expect(h.runner.activeTaskCount).toBe(0), { timeout: 3_000 });
  } finally {
    failCompletedOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-GK-006: prepared task missing usage with transient fail persist failure retries and delivers usage_unavailable (never adapter contract violation)', async () => {
  let failOnce = true;
  let failAttempts = 0;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'fail') {
        failAttempts += 1;
        if (failOnce) {
          failOnce = false;
          throw new Error('transient usage_unavailable fail persist failure');
        }
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'prepared', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));
    // Mark task as a prepared Execution that observed no provider usage before `turn_end`.
    contextFor(h.runner).tasks.get(TASK)!.prepared = {
      requestDigest: `sha256:${'a'.repeat(64)}`,
      contextWindow: 128_000,
      calls: 0,
    };

    h.adapter.sessions[0]!.emit({ type: 'progress', text: 'unchecked output' });
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });

    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1), { timeout: 3_000 });
    expect(failAttempts).toBe(2);
    const failed = terminals(h.sent)[0]!;
    expect(failed.type).toBe('task.fail');
    const payload = failed.payload as { reason: string; retryable: boolean };
    expect(payload.reason.startsWith(`${PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX}:`)).toBe(true);
    expect(payload.reason).not.toContain('runtime adapter');
    expect(payload.retryable).toBe(false);
    await vi.waitFor(() => expect(h.runner.activeTaskCount).toBe(0), { timeout: 3_000 });
  } finally {
    failOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('D5B-GK-007: transient recordResultReplyFailure and combined marker + terminal persist failures retry cleanly inside semantic-terminal boundary', async () => {
  const REQUIRED_OUTCOME = {
    type: 'object',
    required: ['ok'],
    properties: { ok: { type: 'boolean' } },
    additionalProperties: false,
  } as const;
  for (const alsoFailTerminalPersist of [false, true] as const) {
    let failMarkerOnce = true;
    let markerCalls = 0;
    let failTerminalOnce = alsoFailTerminalPersist;
    const h = await cancellationFixture({
      agentResultMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-result-mcp.js'] },
      agentResultMcpPreflight: async () => {},
      recordResultReplyFailure: async () => {
        markerCalls += 1;
        if (failMarkerOnce) {
          failMarkerOnce = false;
          throw new Error('transient result-reply marker failure');
        }
      },
      persistExecution: async ({ input }) => {
        if (input.kind === 'fail' && failTerminalOnce) {
          failTerminalOnce = false;
          throw new Error('transient result-reply fail persist failure');
        }
      },
    });
    try {
      await h.runner.handleEnvelope(createEnvelope('task.offer', {
        instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
        session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
        messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
        terminalProjection: { mode: 'result-document', contract: 'outcome.v1', schema: REQUIRED_OUTCOME },
      }, { taskId: TASK, seq: 1 }));
      const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);

      const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'reply without result' });
      await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1));
      const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;
      const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
      // Early-accepted required message before `turn_end`.
      await h.runner.handleEnvelope(createEnvelope('agent.message.disposition', {
        agentRef: AGENT,
        sessionRef: pubPayload.sessionRef,
        contract: 'chat.v1',
        messageId: published.messageId,
        cursor: pubPayload.cursor,
        contentHash: pubPayload.contentHash,
        receiptId: '00000000-0000-4000-8000-000000000207',
        outcome: 'accepted',
      }, { taskId: TASK, seq: 2 }));

      // Emit `turn_end` without submitting the required result document.
      h.adapter.sessions[0]!.emit({ type: 'turn_end' });

      await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1), { timeout: 3_000 });
      // Marker ran twice (1 failed + 1 succeeded) and was NOT repeated when terminal persist retried.
      expect(markerCalls).toBe(2);
      const failed = terminals(h.sent)[0]!;
      expect(failed.type).toBe('task.fail');
      const payload = failed.payload as { reason: string; retryable: boolean };
      expect(payload.reason).toMatch(/^result_not_submitted:/);
      expect(payload.reason).not.toContain('runtime adapter');
      expect(payload.retryable).toBe(false);
      await vi.waitFor(() => expect(h.runner.activeTaskCount).toBe(0), { timeout: 3_000 });
    } finally {
      failMarkerOnce = false;
      failTerminalOnce = false;
      await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
      h.runner.stopAcceptingOffers();
    }
  }
});

it('D5B-GK-008: explicit retryTerminalFinalization and disposition replay rejections rearm semantic terminal retry timer', async () => {
  // Subcase A: explicit `retryTerminalFinalization` rejects while persist is blocked,
  // then unblocking allows the rearmed timer to complete with no further explicit call.
  {
    let blockCompleted = true;
    const h = await cancellationFixture({
      persistExecution: async ({ input }) => {
        if (input.kind === 'completed' && blockCompleted) {
          throw new Error('blocked completed persist');
        }
      },
    });
    try {
      await h.runner.handleEnvelope(createEnvelope('task.offer', {
        instruction: 'work', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
        session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      }, { taskId: TASK, seq: 1 }));
      h.adapter.sessions[0]!.emit({ type: 'progress', text: 'rearmed ordinary' });
      h.adapter.sessions[0]!.emit({ type: 'turn_end' });
      await vi.waitFor(() => expect(contextFor(h.runner).tasks.get(TASK)?.pendingSemanticTerminal).toBeDefined());

      await expect(h.runner.retryTerminalFinalization(TASK)).rejects.toThrow('blocked completed persist');
      expect(contextFor(h.runner).tasks.get(TASK)?.pendingSemanticTerminal?.retryTimer).toBeDefined();

      blockCompleted = false;
      await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1), { timeout: 3_000 });
      expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete', payload: { summary: 'rearmed ordinary' } });
      await vi.waitFor(() => expect(h.runner.activeTaskCount).toBe(0), { timeout: 3_000 });
    } finally {
      blockCompleted = false;
      await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
      h.runner.stopAcceptingOffers();
    }
  }

  // Subcase B: retained disposition replay rejects while persist is blocked,
  // then unblocking allows the rearmed timer to complete with no further redelivery.
  {
    let failDecidedOnce = true;
    let blockCompleted = true;
    const h = await cancellationFixture({
      persistExecution: async ({ input }) => {
        if (input.kind === 'message_decided' && failDecidedOnce) {
          failDecidedOnce = false;
          throw new Error('message_decided persist failed');
        }
        if (input.kind === 'completed' && blockCompleted) {
          throw new Error('blocked disposition completed persist');
        }
      },
    });
    try {
      await h.runner.handleEnvelope(createEnvelope('task.offer', {
        instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
        session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
        messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
      }, { taskId: TASK, seq: 1 }));
      const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);
      const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'tool reply' });
      await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1));
      const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;
      const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
      const disp = createEnvelope('agent.message.disposition', {
        agentRef: AGENT,
        sessionRef: pubPayload.sessionRef,
        contract: 'chat.v1',
        messageId: published.messageId,
        cursor: pubPayload.cursor,
        contentHash: pubPayload.contentHash,
        receiptId: '00000000-0000-4000-8000-000000000208',
        outcome: 'accepted',
      }, { taskId: TASK, seq: 2 });

      await expect(h.runner.handleEnvelope(disp)).rejects.toThrow('message_decided persist failed');
      h.adapter.sessions[0]!.emit({ type: 'turn_end' });
      await vi.waitFor(() => expect(contextFor(h.runner).tasks.get(TASK)?.pendingSemanticTerminal).toBeDefined());

      await expect(h.runner.handleEnvelope(disp)).rejects.toThrow('blocked disposition completed persist');
      expect(contextFor(h.runner).tasks.get(TASK)?.pendingSemanticTerminal?.retryTimer).toBeDefined();

      blockCompleted = false;
      await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1), { timeout: 3_000 });
      expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete' });
      await vi.waitFor(() => expect(h.runner.activeTaskCount).toBe(0), { timeout: 3_000 });
    } finally {
      failDecidedOnce = false;
      blockCompleted = false;
      await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
      h.runner.stopAcceptingOffers();
    }
  }
});

it('D5B-GK-011: retained failure disposition replay coalesces in-flight recordResultReplyFailure without concurrent duplicate marker calls', async () => {
  const REQUIRED_OUTCOME = {
    type: 'object',
    required: ['ok'],
    properties: { ok: { type: 'boolean' } },
    additionalProperties: false,
  } as const;
  let failDecidedOnce = true;
  let markerCalls = 0;
  let inFlightMarkers = 0;
  let maxConcurrentMarkers = 0;
  const markerEntered = deferred();
  const markerRelease = deferred();
  const h = await cancellationFixture({
    agentResultMcpBin: { command: process.execPath, args: ['/sdk/byok-agent-result-mcp.js'] },
    agentResultMcpPreflight: async () => {},
    recordResultReplyFailure: async () => {
      markerCalls += 1;
      inFlightMarkers += 1;
      maxConcurrentMarkers = Math.max(maxConcurrentMarkers, inFlightMarkers);
      markerEntered.resolve();
      try {
        await markerRelease.promise;
      } finally {
        inFlightMarkers -= 1;
      }
    },
    persistExecution: async ({ input }) => {
      if (input.kind === 'message_decided' && failDecidedOnce) {
        failDecidedOnce = false;
        throw new Error('message_decided persist failed');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
      messageEgress: { mode: 'required', contract: 'chat.v1', contentType: 'text/markdown', maxBytes: 1000 },
      terminalProjection: { mode: 'result-document', contract: 'outcome.v1', schema: REQUIRED_OUTCOME },
    }, { taskId: TASK, seq: 1 }));
    const token = reservedMcpToken(h.adapter.startCalls[0]!.ctx.mcpServers!.byokagentmessage);
    const published = await h.runner.publishAgentMessage({ contextToken: token, body: 'tool reply without result' });
    await vi.waitFor(() => expect(h.sent.filter((e) => e.type === 'agent.message.publish')).toHaveLength(1));
    const pub = h.sent.find((e) => e.type === 'agent.message.publish')!;
    const pubPayload = pub.payload as { cursor: number; sessionRef: string; contentHash: string };
    const disp = createEnvelope('agent.message.disposition', {
      agentRef: AGENT,
      sessionRef: pubPayload.sessionRef,
      contract: 'chat.v1',
      messageId: published.messageId,
      cursor: pubPayload.cursor,
      contentHash: pubPayload.contentHash,
      receiptId: '00000000-0000-4000-8000-000000000211',
      outcome: 'accepted',
    }, { taskId: TASK, seq: 2 });

    // Retain `acceptedMessageDisposition` by failing `message_decided` persist once.
    await expect(h.runner.handleEnvelope(disp)).rejects.toThrow('message_decided persist failed');

    // `turn_end` commits `message_decided`, then suspends inside `recordResultReplyFailure`.
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });
    await markerEntered.promise;

    // Replay disposition while `recordResultReplyFailure` is still in flight -> must coalesce onto the same attempt!
    const replayPromise = h.runner.handleEnvelope(disp);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(markerCalls).toBe(1);
    expect(maxConcurrentMarkers).toBe(1);

    markerRelease.resolve();
    await replayPromise;
    await vi.waitFor(() => expect(terminals(h.sent)).toHaveLength(1), { timeout: 3_000 });
    expect(markerCalls).toBe(1);
    expect(maxConcurrentMarkers).toBe(1);
    expect(terminals(h.sent)[0]).toMatchObject({
      type: 'task.fail',
      payload: { reason: expect.stringMatching(/^result_not_submitted:/), retryable: false },
    });
    await vi.waitFor(() => expect(h.runner.activeTaskCount).toBe(0), { timeout: 3_000 });
  } finally {
    failDecidedOnce = false;
    markerRelease.resolve();
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('#529-1: worker_stopped persist failure inside commit retry marks workerStoppedFailed, clears expectRelease, and succeeds on next retry', async () => {
  let failCommitOnce = true;
  let failWorkerStoppedOnce = true;
  const h = await cancellationFixture({
    awaitTerminalCommit: async () => {
      if (failCommitOnce) {
        failCommitOnce = false;
        throw new Error('terminal commit transient failure');
      }
    },
    persistExecution: async ({ input }) => {
      if (input.kind === 'worker_stopped' && failWorkerStoppedOnce) {
        failWorkerStoppedOnce = false;
        throw new Error('worker_stopped persist failed during commit retry');
      }
    },
  });
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));
    // Trigger `turn_end` -> `task.complete` sent, close succeeds, `awaitTerminalCommit` fails (`commitFailed = true`).
    h.adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(hostFor(h.runner).terminalSettled(TASK)).toBe(true));
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.complete' });
    expect(h.runner.activeTaskCount).toBe(1);

    // Retry commit: `awaitTerminalCommit` succeeds, then `worker_stopped` persist rejects -> must stay retryable!
    await expect(h.runner.shutdownActiveTasks('retry commit hits worker_stopped persist failure'))
      .rejects.toThrow('worker_stopped persist failed during commit retry');
    expect(h.runner.activeTaskCount).toBe(1);
    expect(hostFor(h.runner).terminalIntent(TASK)?.workerStoppedFailed).toBe(true);
    expect(contextFor(h.runner).homeHolders.get(TASK)?.expectRelease).toBe(false);

    // Next retry finishes `worker_stopped` without sending a second terminal and releases the home lease.
    await h.runner.shutdownActiveTasks('retry worker_stopped after commit');
    expect(h.runner.activeTaskCount).toBe(0);
    expect(terminals(h.sent)).toHaveLength(1);
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    failCommitOnce = false;
    failWorkerStoppedOnce = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});

it('#529-3: ordinary adapter.start() failure whose fail persist rejects retains startup ownership until task.fail persists and delivers once', async () => {
  let blockFailPersist = true;
  const h = await cancellationFixture({
    persistExecution: async ({ input }) => {
      if (input.kind === 'fail' && blockFailPersist) {
        throw new Error('start fail persist unavailable');
      }
    },
  });
  const origPrepare = h.adapter.prepare.bind(h.adapter);
  h.adapter.prepare = async (input) => {
    const prepared = await origPrepare(input);
    if (prepared.kind !== 'prepared') return prepared;
    return {
      kind: 'prepared',
      operation: {
        ...prepared.operation,
        start: async () => {
          throw new RuntimeExecutionFailure({
            phase: 'start',
            retry: 'non-retryable',
            failure: { class: 'provider' },
            reason: 'ordinary adapter start failure',
          });
        },
      },
    };
  };
  try {
    await h.runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'reply', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT,
      session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
    }, { taskId: TASK, seq: 1 }));

    expect(terminals(h.sent)).toHaveLength(0);
    expect(h.runner.activeTaskCount).toBe(1);
    expect(h.runner.getStuckStartups().map((record) => record.taskId)).toContain(TASK);
    expect(hostFor(h.runner).offerSettled(TASK)).toBe(false);
    await expect(h.deps.agentHome!.acquire(AGENT)).rejects.toThrow();

    blockFailPersist = false;
    await h.runner.shutdownActiveTasks('retry ordinary start failure settlement');
    expect(h.runner.activeTaskCount).toBe(0);
    expect(h.runner.getStuckStartups()).toEqual([]);
    expect(hostFor(h.runner).offerSettled(TASK)).toBe(true);
    expect(terminals(h.sent)).toHaveLength(1);
    expect(terminals(h.sent)[0]).toMatchObject({ type: 'task.fail', payload: { retryable: false } });
    const binding = await h.deps.agentHome!.acquire(AGENT);
    await binding.lease.release();
  } finally {
    blockFailPersist = false;
    await h.runner.shutdownActiveTasks('cleanup').catch(() => {});
    h.runner.stopAcceptingOffers();
  }
});
