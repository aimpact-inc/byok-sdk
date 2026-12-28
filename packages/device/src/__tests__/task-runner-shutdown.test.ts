import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { describe, expect, it } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { ApprovalRegistry } from '../daemon/approvals';
import type { BlobResolver } from '../daemon/blob-client';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { AgentEgressController } from '../daemon/agent-egress-controller';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

/**
 * M4 Phase 2 (daemon control socket `shutdown` RPC): `TaskRunner.
 * stopAcceptingOffers`/`shutdownActiveTasks` in isolation, driven directly
 * (not through a full daemon/control socket) — mirrors
 * `task-runner-cancel-race.test.ts`'s own convention for exercising
 * `TaskRunner` on its own.
 */

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => {
    throw new Error('not used in this test');
  },
  uploadArtifact: async () => {
    throw new Error('not used in this test');
  },
};

async function makeRunner(
  adapter: StubRuntimeAdapter,
  sent: Envelope[],
  overrides: Partial<Pick<TaskRunnerDeps, 'shutdownInterruptTimeoutMs' | 'onRuntimeDisposalFailure'>> = {},
): Promise<TaskRunner> {
  const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }), scratchRoot: testScratchOwner(),
    adapters: [adapter],
    ...testAgentHomeDeps(),
    deviceId: 'device-1',
    send: (envelope) => {
      sent.push(envelope);
    },
    blobClient: unusedBlobClient,
    approvalRegistry: new ApprovalRegistry(),
    storeDir: 'unused-store-dir',
    productId: 'unused-product-id',
    shutdownInterruptTimeoutMs: overrides.shutdownInterruptTimeoutMs,
    onRuntimeDisposalFailure: overrides.onRuntimeDisposalFailure,
  };
  return new TaskRunner(deps);
}

describe('TaskRunner.stopAcceptingOffers', () => {
  it('declines (never claims) a task.offer arriving after it is called', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);

    runner.stopAcceptingOffers();
    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'too late' }, { taskId: 'task-late', seq: 1 }),
    );

    expect(adapter.startCalls).toHaveLength(0);
    expect(sent.some((e) => e.type === 'task.claim')).toBe(false);
    const decline = sent.find((e) => e.type === 'task.decline');
    expect(decline).toBeDefined();
    expect((decline?.payload as { reason: string }).reason).toMatch(/shutting down/i);
  });

  it('is idempotent — calling it twice has no additional effect', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);

    runner.stopAcceptingOffers();
    runner.stopAcceptingOffers();
    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-1', seq: 1 }),
    );
    expect(sent.filter((e) => e.type === 'task.decline')).toHaveLength(1);
  });

  it('does not affect an offer already claimed before it was called', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'already running' }, { taskId: 'task-early', seq: 1 }),
    );
    expect(runner.activeTaskCount).toBe(1);

    runner.stopAcceptingOffers();
    expect(runner.activeTaskCount).toBe(1); // unaffected — stopAcceptingOffers only gates FUTURE offers
  });
});

describe('TaskRunner.shutdownActiveTasks', () => {
  it('best-effort interrupts the session and reports task.fail (not task.cancelled) with the given reason, retryable', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'do work' }, { taskId: 'task-1', seq: 1 }),
    );
    expect(runner.activeTaskCount).toBe(1);
    const session = adapter.sessions[0];
    expect(session).toBeDefined();

    await runner.shutdownActiveTasks('control socket shutdown (unpair)');

    expect(session?.interruptCalled).toBe(true);
    expect(runner.activeTaskCount).toBe(0);
    const fail = sent.find((e) => e.type === 'task.fail' && e.task_id === 'task-1');
    expect(fail).toBeDefined();
    expect(fail?.payload).toMatchObject({ retryable: true });
    expect((fail?.payload as { reason: string }).reason).toContain('control socket shutdown (unpair)');
    expect(sent.some((e) => e.type === 'task.cancelled')).toBe(false);
  });

  it('still reports task.fail even when session.interrupt() itself throws', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'do work' }, { taskId: 'task-1', seq: 1 }),
    );
    const session = adapter.sessions[0];
    expect(session).toBeDefined();
    session!.interrupt = async () => {
      throw new Error('interrupt boom');
    };

    await expect(runner.shutdownActiveTasks('operator')).resolves.toBeUndefined();
    expect(sent.some((e) => e.type === 'task.fail' && e.task_id === 'task-1')).toBe(true);
  });

  it('finding F5(a): still reports task.fail even when session.interrupt() hangs forever — bounded by shutdownInterruptTimeoutMs rather than blocking the send indefinitely', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    // Short override so this test doesn't wait out the real 5s default —
    // proves the BOUND applies, not any particular duration.
    const runner = await makeRunner(adapter, sent, { shutdownInterruptTimeoutMs: 20 });

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'do work' }, { taskId: 'task-hang', seq: 1 }),
    );
    const session = adapter.sessions[0];
    expect(session).toBeDefined();
    // Never resolves, never rejects — the exact "misbehaving adapter" shape
    // this finding is about (distinct from the sibling test above, which
    // throws SYNCHRONOUSLY-from-the-caller's-perspective via a rejection).
    session!.interrupt = () => new Promise<void>(() => {});

    const startedAt = Date.now();
    await runner.shutdownActiveTasks('operator');
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2000); // bounded by the 20ms override, nowhere near "hung forever"
    expect(runner.activeTaskCount).toBe(0);
    const fail = sent.find((e) => e.type === 'task.fail' && e.task_id === 'task-hang');
    expect(fail).toBeDefined();
    expect(fail?.payload).toMatchObject({ retryable: true });
  });

  it('remote cancel reaches close after a hung soft interrupt', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent, { shutdownInterruptTimeoutMs: 10 });
    await runner.handleEnvelope(createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER,
      instruction: 'cancel me',
    }, { taskId: 'bounded-cancel', seq: 1 }));
    const session = adapter.sessions[0]!;
    session.interrupt = () => new Promise<void>(() => {});
    const cancel = runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'user' }, { taskId: 'bounded-cancel', seq: 2 }));
    await Promise.race([cancel, new Promise((_, reject) => setTimeout(() => reject(new Error('cancel did not reach close')), 500))]);
    expect(runner.activeTaskCount).toBe(0);
    expect(sent.filter(e => e.type === 'task.cancelled')).toHaveLength(1);
    expect(session.closeCalled).toBe(true);
  });

  it('handles multiple concurrently-active tasks', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'a' }, { taskId: 'task-a', seq: 1 }),
    );
    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'b' }, { taskId: 'task-b', seq: 2 }),
    );
    expect(runner.activeTaskCount).toBe(2);

    await runner.shutdownActiveTasks('operator');

    expect(runner.activeTaskCount).toBe(0);
    expect(sent.some((e) => e.type === 'task.fail' && e.task_id === 'task-a')).toBe(true);
    expect(sent.some((e) => e.type === 'task.fail' && e.task_id === 'task-b')).toBe(true);
  });

  it('retains runtime ownership after disposal failure and retries without publishing a second terminal', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const disposalEvidence: Array<{ taskId: string; reason: string }> = [];
    const runner = await makeRunner(adapter, sent, {
      onRuntimeDisposalFailure: (event) => disposalEvidence.push(event),
    });

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'do work' }, { taskId: 'task-disposal', seq: 1 }),
    );
    const session = adapter.sessions[0]!;
    const close = session.close.bind(session);
    let closeAttempts = 0;
    session.close = async () => {
      closeAttempts += 1;
      if (closeAttempts === 1) {
        throw new RuntimeDisposalFailure({ stage: 'quiescence', reason: 'fixture process tree remains live' });
      }
      await close();
    };

    await expect(runner.shutdownActiveTasks('operator')).rejects.toBeInstanceOf(RuntimeDisposalFailure);
    expect(runner.activeTaskCount).toBe(1);
    expect(sent.filter((event) => event.type === 'task.fail' && event.task_id === 'task-disposal')).toHaveLength(1);
    expect(disposalEvidence).toEqual([{ taskId: 'task-disposal', runtimeId: 'pi', stage: 'quiescence', reason: 'fixture process tree remains live' }]);

    await expect(runner.shutdownActiveTasks('operator retry')).resolves.toBeUndefined();
    expect(closeAttempts).toBe(2);
    expect(runner.activeTaskCount).toBe(0);
    expect(sent.filter((event) => event.type === 'task.fail' && event.task_id === 'task-disposal')).toHaveLength(1);
  });

  it('is a no-op when there are no active tasks', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent);

    await expect(runner.shutdownActiveTasks('operator')).resolves.toBeUndefined();
    expect(sent).toHaveLength(0);
  });
});
