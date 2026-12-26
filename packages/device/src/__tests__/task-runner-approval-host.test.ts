// #1099 S5: production wiring proof for the approval path.
//
// The behavioral oracles stay `task-runner-approval`,
// `task-runner-approval-resolved`, `task-runner-queue-watermarks`,
// `task-runner-tool-authorization`, `confirm-mode-approval-e2e` and
// `daemon-task-loop`. This file adds the seam those cannot see: the reducer
// host owns `TaskStateV1.approval` (pending + FIFO queue), every resolution
// reaches it as an `approval.decided`, and an approval event can never jump a
// queued barrier completion (#1218).
import { describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { TaskRunner } from '../daemon/task-runner';
import { contextFor } from '../daemon/task-runner/context';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { ApprovalRegistry } from '../daemon/approvals';
import { createDeviceOffer, hostFor, forgetHost, type TaskRunnerHost } from '../daemon/task-runner/host';
import { type DeviceExecution, executionReport } from '@byok-sdk/kernel';
import type { BlobResolver } from '../daemon/blob-client';
import { FRESH_OFFER, freshOfferRunnerDeps } from './fixtures/fresh-offer';
import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => { throw new Error('not used in this test'); },
  uploadArtifact: async () => { throw new Error('not used in this test'); },
};

function makeRunner(
  adapter: StubRuntimeAdapter,
  sent: Envelope[],
  overrides: Partial<TaskRunnerDeps> = {},
): { runner: TaskRunner; approvalRegistry: ApprovalRegistry } {
  const approvalRegistry = new ApprovalRegistry();
  const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); },
    ...freshOfferRunnerDeps(),
    getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement,
    scratchRoot: testScratchOwner(),
    adapters: [adapter],
    ...testAgentHomeDeps(),
    deviceId: 'device-1',
    send: envelope => { sent.push(envelope); },
    blobClient: unusedBlobClient,
    storeDir: 'unused-store-dir',
    productId: 'unused-product-id',
    approvalRegistry,
    ...overrides,
  };
  return { runner: new TaskRunner(deps), approvalRegistry };
}

function offerEnvelope(taskId: string, seq = 1): Envelope {
  return createEnvelope(
    'task.offer',
    { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), instruction: 's5 approval', ...FRESH_OFFER },
    { taskId, seq },
  );
}

function wireTypes(sent: Envelope[], taskId: string): string[] {
  return sent.filter(envelope => envelope.task_id === taskId).map(envelope => envelope.type);
}

function awaitApprovals(sent: Envelope[]): Array<Extract<Envelope, { type: 'task.await_approval' }>> {
  return sent.filter((envelope): envelope is Extract<Envelope, { type: 'task.await_approval' }> =>
    envelope.type === 'task.await_approval');
}

function approvalsOf(execution: DeviceExecution | undefined): readonly string[] {
  return execution?.phase.phase === 'running' ? execution.phase.approvals : [];
}

describe('TaskRunner approval host wiring (S5)', () => {
  it('records approvals[0] on request and pops it back to [] on wire approve', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner } = makeRunner(adapter, sent);
    const taskId = 'task-s5-approve';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Bash: echo hi');
    const dispatched = awaitApprovals(sent);
    expect(dispatched).toHaveLength(1);
    const approvalId = dispatched[0]!.payload.approvalId;
    if (dispatched[0]!.payload.sealed !== undefined) throw new Error('unreachable');
    expect(dispatched[0]!.payload.summary).toBe('Bash: echo hi');

    const pendingState = hostFor(runner).current(taskId);
    expect(pendingState?.phase.phase).toBe('running');
    expect(approvalsOf(pendingState)).toEqual([approvalId]);

    await runner.handleEnvelope(createEnvelope('task.approve', { approvalId }, { taskId, seq: 2 }));
    await expect(outcome).resolves.toEqual({ approved: true, reason: undefined });

    const resumed = hostFor(runner).current(taskId);
    expect(resumed?.phase.phase).toBe('running');
    expect(approvalsOf(resumed)).toEqual([]);
    // Wire decisions are never echoed back as task.approval_resolved.
    expect(wireTypes(sent, taskId)).not.toContain('task.approval_resolved');
    forgetHost(runner);
  });

  it('an approval requested while start() is pending waits for activation and is recorded only afterwards', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner } = makeRunner(adapter, sent);
    const taskId = 'task-s5-early';
    const releaseStart = adapter.blockStart();
    const offering = runner.handleEnvelope(offerEnvelope(taskId));
    await vi.waitFor(() => expect(adapter.startCalls).toHaveLength(1));

    const early = adapter.startCalls[0]!.ctx.approvalChannel!.request('Bash: early');
    await new Promise(resolve => setTimeout(resolve, 20));
    // Still starting: nothing may be dispatched, registered or recorded yet.
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('starting');
    expect(approvalsOf(hostFor(runner).current(taskId))).toEqual([]);
    expect(awaitApprovals(sent)).toHaveLength(0);

    releaseStart();
    await offering;
    await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('running');
    expect(approvalsOf(hostFor(runner).current(taskId))).toEqual([awaitApprovals(sent)[0]!.payload.approvalId]);

    await runner.handleEnvelope(createEnvelope('task.approve', {
      approvalId: awaitApprovals(sent)[0]!.payload.approvalId,
    }, { taskId, seq: 2 }));
    await expect(early).resolves.toEqual({ approved: true, reason: undefined });
    forgetHost(runner);
  });

  it('a tool-authorization deny reports the local decision and keeps the turn running', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner, approvalRegistry } = makeRunner(adapter, sent);
    const taskId = 'task-s5-tool-deny';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Bash: rm -rf /', undefined, 'tool-authorization');
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;
    approvalRegistry.resolve(approvalId, 'reject', 'operator said no', 'control');
    await expect(outcome).resolves.toEqual({ approved: false, reason: 'operator said no' });

    const current = hostFor(runner).current(taskId);
    expect(current?.phase.phase).toBe('running');
    expect(executionReport(current!)).toBeNull();
    expect(approvalsOf(current)).toEqual([]);
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');
    const resolved = sent.find(envelope => envelope.type === 'task.approval_resolved');
    expect(resolved?.type === 'task.approval_resolved' && resolved.payload).toMatchObject({
      approvalId, decision: 'reject', resolvedBy: 'local',
    });
    forgetHost(runner);
  });

  it('a task-terminal deny selects the failed terminal once and fails the task once', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner } = makeRunner(adapter, sent);
    const taskId = 'task-s5-terminal-deny';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Continue?');
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;
    await runner.handleEnvelope(createEnvelope('task.reject', { reason: 'no continuation', approvalId }, { taskId, seq: 2 }));
    await expect(outcome).resolves.toEqual({ approved: false, reason: 'no continuation' });

    await vi.waitFor(() => expect(wireTypes(sent, taskId)).toContain('task.fail'));
    expect(wireTypes(sent, taskId).filter(type => type === 'task.fail')).toEqual(['task.fail']);
    const archived = hostFor(runner).archivedTask(taskId);
    expect(executionReport(archived!)).toMatchObject({ kind: 'failed', reason: 'no continuation', retryable: false });
    expect(approvalsOf(archived)).toEqual([]);
    expect(wireTypes(sent, taskId).filter(type => type === 'task.await_approval')).toHaveLength(1);
    forgetHost(runner);
  });

  it('expiry fails closed and reports approval_resolved', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner } = makeRunner(adapter, sent, { approvalTimeoutMs: 20 });
    const taskId = 'task-s5-expiry';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = await runner.requestApproval(taskId, 'Bash: sleep forever');
    expect(outcome.approved).toBe(false);
    expect(outcome.reason).toMatch(/timed out/);
    await vi.waitFor(() => expect(wireTypes(sent, taskId)).toContain('task.fail'));
    const recorded = hostFor(runner).current(taskId) ?? hostFor(runner).archivedTask(taskId);
    expect(approvalsOf(recorded)).toEqual([]);
    expect(executionReport(recorded!)).toMatchObject({ kind: 'failed' });
    const resolved = sent.find(envelope => envelope.type === 'task.approval_resolved');
    expect(resolved?.type === 'task.approval_resolved' && resolved.payload.decision).toBe('reject');
    forgetHost(runner);
  });

  it('redelivery of an already-resolved decision only audits and never re-sends', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const stale: Array<{ taskId: string; decision: string; reason?: string }> = [];
    const { runner } = makeRunner(adapter, sent, {
      onStaleApprovalDecision: (taskId, decision, reason) => {
        stale.push({ taskId, decision, ...(reason === undefined ? {} : { reason }) });
      },
    });
    const taskId = 'task-s5-redelivery';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Continue?');
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;
    await runner.handleEnvelope(createEnvelope('task.approve', { approvalId }, { taskId, seq: 2 }));
    await expect(outcome).resolves.toEqual({ approved: true, reason: undefined });

    // Redelivered as if the server retried the same frame.
    await runner.handleEnvelope(createEnvelope('task.approve', { approvalId }, { taskId, seq: 3 }));
    expect(stale).toHaveLength(1);
    expect(stale[0]!.reason).toContain('does not match the currently pending approval (none pending)');
    expect(wireTypes(sent, taskId).filter(type => type === 'task.await_approval')).toHaveLength(1);
    expect(wireTypes(sent, taskId)).not.toContain('task.approval_resolved');
    expect(approvalsOf(hostFor(runner).current(taskId))).toEqual([]);
    forgetHost(runner);
  });

  it('cancel while an approval is pending settles the caller fail-closed and selects the cancelled terminal', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner, approvalRegistry } = makeRunner(adapter, sent);
    const taskId = 'task-s5-cancel-race';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Continue?');
    const queued = runner.requestApproval(taskId, 'Second?');
    expect(awaitApprovals(sent)).toHaveLength(1);
    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'stop now' }, { taskId, seq: 2 }));

    const [settled, queuedOutcome] = await Promise.all([outcome, queued]);
    expect(settled.approved).toBe(false);
    expect(settled.reason).toContain('finished');
    expect(queuedOutcome.approved).toBe(false);
    expect(queuedOutcome.reason).toContain('finished before this queued approval request could be dispatched');
    expect(awaitApprovals(sent)).toHaveLength(1);
    expect(wireTypes(sent, taskId).filter(type => type === 'task.cancelled')).toEqual(['task.cancelled']);
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');
    expect(approvalRegistry.list()).toEqual([]);
    expect(approvalsOf(hostFor(runner).archivedTask(taskId))).toEqual([]);
    forgetHost(runner);
  });

  it('fail-closed eviction of a task-terminal approval denies the call without failing the task', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner, approvalRegistry } = makeRunner(adapter, sent);
    const taskId = 'task-s5-eviction';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Continue?');
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;
    approvalRegistry.resolve(approvalId, 'reject', 'evicted: approval registry exceeded 200 pending entries', 'fail-closed');
    await expect(outcome).resolves.toEqual({
      approved: false,
      reason: 'evicted: approval registry exceeded 200 pending entries',
    });

    const current = hostFor(runner).current(taskId);
    expect(current?.phase.phase).toBe('running');
    expect(executionReport(current!)).toBeNull();
    expect(approvalsOf(current)).toEqual([]);
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');
    const resolved = sent.find(envelope => envelope.type === 'task.approval_resolved');
    expect(resolved?.type === 'task.approval_resolved' && resolved.payload).toMatchObject({
      approvalId, decision: 'reject', resolvedBy: 'local',
    });
    forgetHost(runner);
  });

  it('drains queued host_decided when promoted ask_host throws inside dispatchSync so a3 promotes cleanly', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    let failSecondSend = true;
    const { runner } = makeRunner(adapter, sent, {
      send: (envelope) => {
        if (envelope.type === 'task.await_approval' && envelope.payload.sealed === undefined && envelope.payload.summary === 'second' && failSecondSend) {
          failSecondSend = false;
          throw new Error('oversized approval frame');
        }
        sent.push(envelope);
      },
    });
    const taskId = 'task-s5-dispatch-throw-unwind';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const first = runner.requestApproval(taskId, 'first', undefined, 'tool-authorization');
    const second = runner.requestApproval(taskId, 'second', undefined, 'tool-authorization');
    const third = runner.requestApproval(taskId, 'third', undefined, 'tool-authorization');
    const firstId = awaitApprovals(sent)[0]!.payload.approvalId;

    // Approving a1 via wire promotes a2 synchronously; a2's send throws, but
    // dispatchSync must still drain the enqueued fail-closed host_decided(a2)
    // on unwind so a3 promotes instead of wedging behind a2.
    await expect(runner.handleEnvelope(createEnvelope('task.approve', { approvalId: firstId }, { taskId, seq: 2 }))).rejects.toThrow('oversized approval frame');
    await expect(first).resolves.toEqual({ approved: true, reason: undefined });
    await expect(second).resolves.toMatchObject({ approved: false });
    await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(2));
    const thirdEnvelope = awaitApprovals(sent)[1]!;
    if (thirdEnvelope.payload.sealed !== undefined) throw new Error('unreachable');
    expect(thirdEnvelope.payload.summary).toBe('third');
    await runner.handleEnvelope(createEnvelope('task.approve', { approvalId: thirdEnvelope.payload.approvalId }, { taskId, seq: 3 }));
    await expect(third).resolves.toEqual({ approved: true, reason: undefined });
    expect(approvalsOf(hostFor(runner).current(taskId))).toEqual([]);
    forgetHost(runner);
  });

  it('D5B-105: failed host_decided async persist restores registry entry and propagates error so retry succeeds', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    let failOnce = true;
    const { runner, approvalRegistry } = makeRunner(adapter, sent, {
      persistExecution: async ({ input }) => {
        if (input.kind === 'host_decided' && failOnce) {
          failOnce = false;
          throw new Error('host_decided persist failed');
        }
      },
    });
    const taskId = 'task-s5-persist-retry';
    await runner.handleEnvelope(offerEnvelope(taskId));

    let resolved = false;
    const outcome = runner.requestApproval(taskId, 'Continue?', undefined, 'tool-authorization').then((value) => {
      resolved = true;
      return value;
    });
    await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;

    await expect(
      runner.handleEnvelope(createEnvelope('task.approve', { approvalId }, { taskId, seq: 2 })),
    ).rejects.toThrow('host_decided persist failed');
    expect(resolved).toBe(false);
    expect(approvalRegistry.list().map((entry) => entry.approvalId)).toEqual([approvalId]);

    await runner.handleEnvelope(createEnvelope('task.approve', { approvalId }, { taskId, seq: 3 }));
    await expect(outcome).resolves.toEqual({ approved: true, reason: undefined });
    expect(approvalRegistry.list()).toEqual([]);
    expect(approvalsOf(hostFor(runner).current(taskId))).toEqual([]);
    forgetHost(runner);
  });

  it('#529-2a: concurrent redelivered task.approve during async host_decided persist joins cleanly without ApprovalNotFoundError', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    let releasePersist!: () => void;
    let enteredPersist!: () => void;
    const persistEntered = new Promise<void>((resolve) => { enteredPersist = resolve; });
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
    const { runner, approvalRegistry } = makeRunner(adapter, sent, {
      persistExecution: async ({ input }) => {
        if (input.kind === 'host_decided') {
          enteredPersist();
          await persistGate;
        }
      },
    });
    const taskId = 'task-s5-concurrent-approve';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Continue?', undefined, 'tool-authorization');
    await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;

    const first = runner.handleEnvelope(createEnvelope('task.approve', { approvalId }, { taskId, seq: 2 }));
    await persistEntered;
    const redelivered = runner.handleEnvelope(createEnvelope('task.approve', { approvalId }, { taskId, seq: 3 }));
    releasePersist();
    await expect(Promise.all([first, redelivered])).resolves.toEqual([undefined, undefined]);
    await expect(outcome).resolves.toEqual({ approved: true, reason: undefined });
    expect(approvalRegistry.list()).toEqual([]);
    forgetHost(runner);
  });

  it('#529-2b & D5B-202: task-terminal reject propagates failed follow-up fail persist and retries only fail on replay', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    let failPersistOnce = true;
    const { runner } = makeRunner(adapter, sent, {
      persistExecution: async ({ input }) => {
        if (input.kind === 'fail' && failPersistOnce) {
          failPersistOnce = false;
          throw new Error('reject follow-up fail persist failed');
        }
      },
    });
    const taskId = 'task-s5-reject-fail-persist';
    await runner.handleEnvelope(offerEnvelope(taskId));

    let settledCount = 0;
    const outcome = runner.requestApproval(taskId, 'Continue?', undefined, 'task-terminal').then((res) => {
      settledCount += 1;
      return res;
    });
    await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;

    await expect(
      runner.handleEnvelope(createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 2 })),
    ).rejects.toThrow('reject follow-up fail persist failed');
    await expect(outcome).resolves.toEqual({ approved: false, reason: 'denied' });
    expect(settledCount).toBe(1);
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('running');
    expect(approvalsOf(hostFor(runner).current(taskId))).toEqual([]);
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');

    // Replay of `task.reject` retries ONLY the uncommitted `fail` transition without resolving the approval twice.
    await runner.handleEnvelope(createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 3 }));
    expect(settledCount).toBe(1);
    expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(1);
    expect(sent.find((e) => e.task_id === taskId && e.type === 'task.fail')?.payload)
      .toMatchObject({ reason: 'denied', retryable: false });
    expect(runner.activeTaskCount).toBe(0);

    // Further replay is idempotently dropped without a second `task.fail`.
    await runner.handleEnvelope(createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 4 }));
    expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(1);
    forgetHost(runner);
  });

  it('D5B-GK-001: intervening turn_end after committed task-terminal rejection and failed fail persist cannot commit task.complete', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    let blockFailPersist = true;
    const { runner } = makeRunner(adapter, sent, {
      persistExecution: async ({ input }) => {
        if (input.kind === 'fail' && blockFailPersist) {
          throw new Error('reject follow-up fail persist unavailable');
        }
      },
    });
    const taskId = 'task-d5b-gk-001-turn-end';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const outcome = runner.requestApproval(taskId, 'Continue?', undefined, 'task-terminal');
    await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;

    await expect(
      runner.handleEnvelope(createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 2 })),
    ).rejects.toThrow('reject follow-up fail persist unavailable');
    await expect(outcome).resolves.toEqual({ approved: false, reason: 'denied' });
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('running');
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');

    // Deliver intervening `turn_end` while `fail` persist is still rejecting: must NEVER select `completed`!
    adapter.sessions[0]!.emit({ type: 'progress', text: 'late model output' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(wireTypes(sent, taskId)).not.toContain('task.complete');
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('running');

    // Once persistence recovers, replaying `task.reject` commits ONE `task.fail` and zero `task.complete`.
    blockFailPersist = false;
    await runner.handleEnvelope(createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 3 }));
    expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.complete')).toHaveLength(0);
    expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(1);
    expect(sent.find((e) => e.task_id === taskId && e.type === 'task.fail')?.payload)
      .toMatchObject({ reason: 'denied', retryable: false });
    expect(runner.activeTaskCount).toBe(0);
    forgetHost(runner);
  });

  it('D5B-GK-004: turn_end queued behind suspended task-terminal host_decided persist cannot overtake fail (including when fail persist also rejects)', async () => {
    // Subcase A: `host_decided` persist suspended while `turn_end` queues `completed`;
    // once `host_decided` commits, `fail` prepends ahead of `completed` and wins.
    {
      const adapter = new StubRuntimeAdapter();
      const sent: Envelope[] = [];
      let enteredDecided!: () => void;
      const decidedEntered = new Promise<void>((resolve) => { enteredDecided = resolve; });
      let releaseDecided!: () => void;
      const decidedGate = new Promise<void>((resolve) => { releaseDecided = resolve; });
      const { runner } = makeRunner(adapter, sent, {
        persistExecution: async ({ input }) => {
          if (input.kind === 'host_decided') {
            enteredDecided();
            await decidedGate;
          }
        },
      });
      const taskId = 'task-d5b-gk-004-prepend';
      await runner.handleEnvelope(offerEnvelope(taskId));

      const outcome = runner.requestApproval(taskId, 'Continue?', undefined, 'task-terminal');
      await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
      const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;

      const rejectPromise = runner.handleEnvelope(
        createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 2 }),
      );
      await decidedEntered;

      // Deliver `turn_end` while `host_decided` persist is suspended so `completed` queues behind it.
      adapter.sessions[0]!.emit({ type: 'progress', text: 'late output' });
      adapter.sessions[0]!.emit({ type: 'turn_end' });
      await new Promise((resolve) => setTimeout(resolve, 40));

      releaseDecided();
      await rejectPromise;
      await expect(outcome).resolves.toEqual({ approved: false, reason: 'denied' });
      expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.complete')).toHaveLength(0);
      expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(1);
      expect(sent.find((e) => e.task_id === taskId && e.type === 'task.fail')?.payload)
        .toMatchObject({ reason: 'denied', retryable: false });
      expect(runner.activeTaskCount).toBe(0);
      forgetHost(runner);
    }

    // Subcase B: double fault — `host_decided` suspended while `turn_end` queues `completed`,
    // then follow-up `fail` persist ALSO rejects once; queued `completed` is dropped and replay commits `task.fail`.
    {
      const adapter = new StubRuntimeAdapter();
      const sent: Envelope[] = [];
      let enteredDecided!: () => void;
      const decidedEntered = new Promise<void>((resolve) => { enteredDecided = resolve; });
      let releaseDecided!: () => void;
      const decidedGate = new Promise<void>((resolve) => { releaseDecided = resolve; });
      let blockFailPersist = true;
      const { runner } = makeRunner(adapter, sent, {
        persistExecution: async ({ input }) => {
          if (input.kind === 'host_decided') {
            enteredDecided();
            await decidedGate;
          }
          if (input.kind === 'fail' && blockFailPersist) {
            throw new Error('fail persist unavailable after suspended host_decided');
          }
        },
      });
      const taskId = 'task-d5b-gk-004-double-fault';
      await runner.handleEnvelope(offerEnvelope(taskId));

      const outcome = runner.requestApproval(taskId, 'Continue?', undefined, 'task-terminal');
      await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
      const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;

      const rejectPromise = runner.handleEnvelope(
        createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 2 }),
      );
      await decidedEntered;

      adapter.sessions[0]!.emit({ type: 'progress', text: 'late output' });
      adapter.sessions[0]!.emit({ type: 'turn_end' });
      await new Promise((resolve) => setTimeout(resolve, 40));

      releaseDecided();
      await expect(rejectPromise).rejects.toThrow('fail persist unavailable after suspended host_decided');
      await expect(outcome).resolves.toEqual({ approved: false, reason: 'denied' });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.complete')).toHaveLength(0);
      expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(0);
      expect(hostFor(runner).current(taskId)?.phase.phase).toBe('running');

      blockFailPersist = false;
      await runner.handleEnvelope(createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 3 }));
      expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.complete')).toHaveLength(0);
      expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(1);
      expect(sent.find((e) => e.task_id === taskId && e.type === 'task.fail')?.payload)
        .toMatchObject({ reason: 'denied', retryable: false });
      expect(runner.activeTaskCount).toBe(0);
      forgetHost(runner);
    }
  });

  it('D5B-GK-009: queued semantic refusal fail cannot commit after suspended task-terminal rejection commits even when rejection fail persist fails once', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    let enteredDecided!: () => void;
    const decidedEntered = new Promise<void>((resolve) => { enteredDecided = resolve; });
    let releaseDecided!: () => void;
    const decidedGate = new Promise<void>((resolve) => { releaseDecided = resolve; });
    let failRejectedOnce = true;
    const { runner } = makeRunner(adapter, sent, {
      persistExecution: async ({ input }) => {
        if (input.kind === 'host_decided') {
          enteredDecided();
          await decidedGate;
        }
        if (input.kind === 'fail' && input.reason === 'denied' && failRejectedOnce) {
          failRejectedOnce = false;
          throw new Error('rejected fail persist failed once');
        }
      },
    });
    const taskId = 'task-d5b-gk-009-semantic-fail-fenced';
    await runner.handleEnvelope(offerEnvelope(taskId));
    // Mark task as prepared with no usage observed so `turn_end` queues a semantic `usage_unavailable` fail.
    contextFor(runner).tasks.get(taskId)!.prepared = {
      requestDigest: `sha256:${'b'.repeat(64)}`,
      contextWindow: 128_000,
      calls: 0,
    };

    const outcome = runner.requestApproval(taskId, 'Continue?', undefined, 'task-terminal');
    await vi.waitFor(() => expect(awaitApprovals(sent)).toHaveLength(1));
    const approvalId = awaitApprovals(sent)[0]!.payload.approvalId;

    const rejectPromise = runner.handleEnvelope(
      createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 2 }),
    );
    await decidedEntered;

    // `turn_end` queues semantic refusal `{ kind: 'fail', reason: 'usage_unavailable: ...' }` behind `host_decided`.
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    releaseDecided();
    await expect(rejectPromise).rejects.toThrow('rejected fail persist failed once');
    await expect(outcome).resolves.toEqual({ approved: false, reason: 'denied' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Queued `usage_unavailable` fail must be fenced (never committed!), leaving ZERO `task.fail` until replay.
    expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(0);
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('running');

    // Replay commits the rejection `'denied'` fail once.
    await runner.handleEnvelope(createEnvelope('task.reject', { approvalId, reason: 'denied' }, { taskId, seq: 3 }));
    expect(sent.filter((e) => e.task_id === taskId && e.type === 'task.fail')).toHaveLength(1);
    expect(sent.find((e) => e.task_id === taskId && e.type === 'task.fail')?.payload)
      .toMatchObject({ reason: 'denied', retryable: false });
    expect(runner.activeTaskCount).toBe(0);
    forgetHost(runner);
  });
});

/* ------------------------- host-level FIFO (#1218) ------------------------- */

/** Brings a synthetic host task to `running` so approval rows are eligible. */
function bringToRunning(host: TaskRunnerHost): void {
  host.registerHandler('persist', () => undefined);
  host.beginOffer('t1');
  host.dispatchSync('t1', { kind: 'offer', offer: createDeviceOffer('t1') });
  host.dispatchSync('t1', { kind: 'admitted', runner: { executor: 'pi', steer: true } });
  host.dispatchSync('t1', { kind: 'claim_accepted' });
  host.dispatchSync('t1', { kind: 'worker_started' });
}

describe('TaskRunnerHost: approval FIFO ordering (#1218)', () => {
  it('an approval event cannot jump a queued barrier completion', async () => {
    const runner = {} as TaskRunner;
    const host = hostFor(runner);
    bringToRunning(host);
    expect(host.current('t1')?.phase.phase).toBe('running');

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    host.registerHandler('steer', async () => {
      await gate;
      // The barrier completes with an approval event; it must land at the
      // mailbox TAIL, behind everything already queued.
      return { completion: { input: { kind: 'approval_requested', approval: 'a-late' } } };
    });

    const steered = host.dispatch('t1', { kind: 'steer', sealed: false });
    const queuedApproval = host.dispatch('t1', { kind: 'approval_requested', approval: 'a-first' });
    // The barrier owns the mailbox: neither approval has reduced yet.
    expect(approvalsOf(host.current('t1'))).toEqual([]);

    release();
    await Promise.all([steered, queuedApproval]);

    // The queued approval reduced first, then the barrier completion queued behind it.
    expect(approvalsOf(host.current('t1'))).toEqual(['a-first', 'a-late']);
    forgetHost(runner);
  });
});
