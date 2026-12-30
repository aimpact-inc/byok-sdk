// #1099 S4: production wiring proof for claim/start/cancel.
//
// The behavioral oracles stay `task-runner-cancel-race`,
// `task-runner-cancel-native`, `task-runner-offer-scratch`,
// `task-runner-shutdown-startup`, `handle-offer-characterization` and
// `daemon-task-loop`. This file adds the seam those cannot see: the reducer
// host recorded the same claim/start/cancel transitions the wire saw, and a
// cancel reduced while start is suspended makes C6 win over C5 (#1218).
import { describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { ApprovalRegistry } from '../daemon/approvals';
import { hostFor, forgetHost } from '../daemon/task-runner/host';
import { executionReport } from '@byok-sdk/kernel';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import type { BlobResolver } from '../daemon/blob-client';
import type { RuntimeAdapterPrepareInput, RuntimeAdapterPrepareResult } from '@byok-sdk/runtime';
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
  sent: Envelope[],
  overrides: Partial<TaskRunnerDeps> = {},
): { runner: TaskRunner; deps: TaskRunnerDeps } {
  const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); },
    ...freshOfferRunnerDeps(),
    getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement,
    scratchRoot: testScratchOwner(),
    adapters: [new StubRuntimeAdapter()],
    ...testAgentHomeDeps(),
    deviceId: 'device-1',
    send: envelope => { sent.push(envelope); },
    blobClient: unusedBlobClient,
    storeDir: 'unused-store-dir',
    productId: 'unused-product-id',
    approvalRegistry: new ApprovalRegistry(),
    ...overrides,
  };
  return { runner: new TaskRunner(deps), deps };
}

function offerEnvelope(taskId: string, seq = 1): Envelope {
  return createEnvelope(
    'task.offer',
    { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), instruction: 's4 claim/start', ...FRESH_OFFER },
    { taskId, seq },
  );
}

function wireTypes(sent: Envelope[], taskId: string): string[] {
  return sent.filter(envelope => envelope.task_id === taskId).map(envelope => envelope.type);
}

type ClaimSettlement = Awaited<ReturnType<NonNullable<TaskRunnerDeps['awaitClaimSettlement']>>>;

/** A cloud stand-in that settles each posted claim only when the test says so (#2294). */
function claimGate(): { deps: Pick<TaskRunnerDeps, 'awaitClaimSettlement'>; settle: (settlement: ClaimSettlement) => void } {
  let settleClaim: ((settlement: ClaimSettlement) => void) | undefined;
  return {
    deps: {
      awaitClaimSettlement: (_taskId, _claimId, signal) => new Promise((resolve) => {
        settleClaim = resolve;
        signal.addEventListener('abort', () => resolve(undefined), { once: true });
      }),
    },
    settle: settlement => settleClaim?.(settlement),
  };
}

/** A start that waits for the test and then throws a typed quiescent failure, so a cancel can race it. */
class GatedFailingAdapter extends StubRuntimeAdapter {
  private enter!: () => void;
  private releaseGate!: () => void;
  readonly entered = new Promise<void>(resolve => { this.enter = resolve; });
  private readonly gate = new Promise<void>(resolve => { this.releaseGate = resolve; });
  constructor(private readonly errorFactory: () => Error = () => new RuntimeExecutionFailure({
    phase: 'start',
    retry: 'non-retryable',
    reason: 'fixture start failure',
  })) {
    super();
  }

  release(): void { this.releaseGate(); }

  override async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const base = await super.prepare(input);
    if (base.kind !== 'prepared') return base;
    return {
      ...base,
      operation: {
        ...base.operation,
        start: async () => {
          this.enter();
          await this.gate;
          throw this.errorFactory();
        },
      },
    };
  }
}

describe('TaskRunner claim/start/cancel host wiring (S4)', () => {
  it('reduces a cancel while start is suspended and lets C6 win over C5', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner } = makeRunner(sent, { adapters: [adapter] });
    const taskId = 'task-s4-cancel-during-start';
    const releaseStart = adapter.blockStart();

    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await vi.waitFor(() => expect(adapter.startCalls).toHaveLength(1));
    // Claim accepted and start in flight: phase is `starting`.
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('starting');

    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'stop during start' }, { taskId, seq: 2 }));
    // The cancel reduced before start resolved: `ending(cancelled)` holds worker_and_answer.
    const cancelling = hostFor(runner).current(taskId);
    expect(cancelling?.phase.phase).toBe('ending');
    expect(executionReport(cancelling!)).toEqual({ kind: 'cancelled' });

    releaseStart();
    await offer;

    expect(wireTypes(sent, taskId).filter(type => type === 'task.claim')).toEqual(['task.claim']);
    expect(wireTypes(sent, taskId)).not.toContain('task.started');
    expect(wireTypes(sent, taskId).filter(type => type === 'task.cancelled')).toEqual(['task.cancelled']);
    const archived = hostFor(runner).archivedTask(taskId);
    expect(archived?.phase.phase).toBe('ending');
    expect(executionReport(archived!)).toEqual({ kind: 'cancelled' });
    expect(sent.find(e => e.type === 'task.cancelled')?.payload).toMatchObject({ reason: 'stop during start' });
    expect(runner.activeTaskCount).toBe(0);
    forgetHost(runner);
  });

  it('interrupts the session when the cancel is still being written while the start is recorded', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    let writeCancel!: () => void;
    const cancelWritten = new Promise<void>(resolve => { writeCancel = resolve; });
    const { runner } = makeRunner(sent, {
      adapters: [adapter],
      requirePersist: true,
      persistExecution: async ({ input }) => { if (input.kind === 'cancel') await cancelWritten; },
    });
    const taskId = 'task-s4-cancel-write-spans-start';
    const releaseStart = adapter.blockStart();
    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await vi.waitFor(() => expect(adapter.startCalls).toHaveLength(1));

    const cancel = runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'stop during start' }, { taskId, seq: 2 }));
    const recordStart = vi.spyOn(hostFor(runner), 'dispatch');
    releaseStart();
    await vi.waitFor(() => expect(recordStart).toHaveBeenCalledWith(taskId, { kind: 'worker_started' }));
    writeCancel();
    await Promise.all([offer, cancel]);

    expect({ interrupted: adapter.sessions[0]?.interruptCalled, closed: adapter.sessions[0]?.closeCalled })
      .toEqual({ interrupted: true, closed: true });
    expect(wireTypes(sent, taskId)).toEqual(['task.claim', 'task.cancelled']);
    expect(sent.at(-1)?.payload).toMatchObject({ reason: 'stop during start' });
    expect(runner.activeTaskCount).toBe(0);
    forgetHost(runner);
  });

  it('declines a cancel reduced while the claim journal is in flight and never sends task.claim', async () => {
    const sent: Envelope[] = [];
    let enterJournal!: () => void;
    const journalEntered = new Promise<void>(resolve => { enterJournal = resolve; });
    let releaseJournal!: () => void;
    const journalGate = new Promise<void>(resolve => { releaseJournal = resolve; });
    const { runner } = makeRunner(sent, {
      beforeClaim: async () => { enterJournal(); await journalGate; },
    });
    const taskId = 'task-s4-cancel-during-journal';
    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await journalEntered;
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('received');

    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'stop before claim' }, { taskId, seq: 2 }));
    // Pre-claim cancel transitions received -> ending(cancelled, executor: null) and declines immediately.
    const declined = hostFor(runner).current(taskId);
    expect(declined?.phase.phase).toBe('ending');
    expect(declined?.phase.phase === 'ending' ? declined.phase.executor : undefined).toBeNull();

    releaseJournal();
    await offer;

    const decline = sent.find(envelope => envelope.type === 'task.decline' && envelope.task_id === taskId);
    expect(decline?.payload).toMatchObject({ reason: 'cancelled before claim: stop before claim', retryable: false });
    expect(wireTypes(sent, taskId)).not.toContain('task.claim');
    expect(wireTypes(sent, taskId)).not.toContain('task.started');
    const archived = hostFor(runner).archivedTask(taskId);
    expect(archived?.phase.phase).toBe('ending');
    expect(executionReport(archived!)).toEqual({ kind: 'cancelled' });
    expect(runner.activeTaskCount).toBe(0);
    forgetHost(runner);
  });

  it('records claiming, starting and running before task.started is visible as running', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner } = makeRunner(sent, { adapters: [adapter] });
    const taskId = 'task-s4-claim-started';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const types = wireTypes(sent, taskId);
    expect(types.indexOf('task.claim')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('task.started')).toBeGreaterThan(types.indexOf('task.claim'));
    const current = hostFor(runner).current(taskId);
    expect(current?.phase.phase).toBe('running');
    expect(current?.phase.phase === 'running' ? current.phase.runner.executor : undefined).toBe('pi');

    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(wireTypes(sent, taskId)).toContain('task.complete'));
    forgetHost(runner);
  });

  it('start failure with a pending cancel sends task.cancelled, never task.fail', async () => {
    const adapter = new GatedFailingAdapter();
    const sent: Envelope[] = [];
    const { runner } = makeRunner(sent, { adapters: [adapter] });
    const taskId = 'task-s4-failed-start-cancel';
    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await adapter.entered;

    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'cancel the failing start' }, { taskId, seq: 2 }));
    adapter.release();
    await offer;
    // Wait for the late start to settle and confirm disposal via shutdown/retry.
    await runner.shutdownActiveTasks('confirm startup disposal');

    expect(wireTypes(sent, taskId)).not.toContain('task.started');
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');
    expect(wireTypes(sent, taskId).filter(type => type === 'task.cancelled')).toEqual(['task.cancelled']);
    expect(sent.find(e => e.type === 'task.cancelled')?.payload).toMatchObject({ reason: 'cancel the failing start' });
    const archived = hostFor(runner).archivedTask(taskId);
    expect(archived?.phase.phase).toBe('ending');
    expect(executionReport(archived!)).toEqual({ kind: 'cancelled' });
    runner.stopAcceptingOffers();
    forgetHost(runner);
  });

  it('withholds task.cancelled and retains host state when a cancelled start fails disposal into stuckStartups', async () => {
    const adapter = new GatedFailingAdapter(() => new Error('untyped start failure without cleanup receipt'));
    const sent: Envelope[] = [];
    const { runner } = makeRunner(sent, { adapters: [adapter] });
    const taskId = 'task-s4-cancelled-stuck-start';
    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await adapter.entered;

    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'cancel stuck start' }, { taskId, seq: 2 }));
    adapter.release();
    await offer;

    expect(wireTypes(sent, taskId)).not.toContain('task.cancelled');
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');
    const current = hostFor(runner).current(taskId);
    expect(current?.phase).toMatchObject({ phase: 'ending', open: 'worker_and_answer', report: { kind: 'cancelled' } });
    expect(runner.getStuckStartups().map((record) => record.taskId)).toContain(taskId);
    runner.stopAcceptingOffers();
    forgetHost(runner);
  });

  it('pre-start failBeforeStart after cancel won in starting sends task.cancelled and never task.fail', async () => {
    const sent: Envelope[] = [];
    let enteredSettle!: () => void;
    const settleEntered = new Promise<void>(resolve => { enteredSettle = resolve; });
    let failSettle!: () => void;
    const settleGate = new Promise<void>(resolve => { failSettle = resolve; });
    const { runner } = makeRunner(sent, {
      agentMemoryCommit: {
        settle: async () => {
          enteredSettle();
          await settleGate;
          throw new Error('memory commit settle failed');
        },
        copy: async () => undefined,
        finalize: async () => undefined,
      } as never,
    });
    const taskId = 'task-s4-cancel-prestart-fail';
    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await settleEntered;
    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'cancel during memory settle' }, { taskId, seq: 2 }));
    failSettle();
    await offer;

    expect(wireTypes(sent, taskId)).toEqual(['task.claim', 'task.cancelled']);
    expect(wireTypes(sent, taskId)).not.toContain('task.fail');
    expect(sent.find(e => e.type === 'task.cancelled')?.payload).toMatchObject({ reason: 'cancel during memory settle' });
    forgetHost(runner);
  });

  it('starts the runtime once the cloud answers the claim as a duplicate (#2294)', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const gate = claimGate();
    const { runner } = makeRunner(sent, { adapters: [adapter], ...gate.deps });
    const taskId = 'task-2294-duplicate';
    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await vi.waitFor(() => expect(wireTypes(sent, taskId)).toContain('task.claim'));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(adapter.startCalls).toHaveLength(0);
    expect(hostFor(runner).current(taskId)?.phase.phase).toBe('claiming');

    gate.settle({ outcome: 'duplicate' });
    await offer;
    expect(adapter.startCalls).toHaveLength(1);
    expect(wireTypes(sent, taskId)).toEqual(['task.claim', 'task.started']);
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(wireTypes(sent, taskId)).toContain('task.complete'));
    forgetHost(runner);
  });

  it('a cancel while the claim is unsettled sends task.cancelled and never starts; a late acceptance changes nothing (#2294)', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const gate = claimGate();
    const { runner } = makeRunner(sent, { adapters: [adapter], ...gate.deps });
    const taskId = 'task-2294-cancel';
    const offer = runner.handleEnvelope(offerEnvelope(taskId));
    await vi.waitFor(() => expect(wireTypes(sent, taskId)).toContain('task.claim'));

    await runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'stop before start' }, { taskId, seq: 2 }));
    await offer;
    gate.settle({ outcome: 'accepted' });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(adapter.startCalls).toHaveLength(0);
    expect(wireTypes(sent, taskId)).toEqual(['task.claim', 'task.cancelled']);
    const cancelled = sent.find(envelope => envelope.type === 'task.cancelled')!;
    expect(cancelled.payload).toMatchObject({ reason: 'stop before start', executor: { id: 'pi' } });
    expect(executionReport(hostFor(runner).archivedTask(taskId)!)).toEqual({ kind: 'cancelled' });
    expect(runner.activeTaskCount).toBe(0);
    forgetHost(runner);
  });

  it('the startup deadline ends an unsettled claim and never starts the runtime (#2294)', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const gate = claimGate();
    const { runner } = makeRunner(sent, { adapters: [adapter], startupTimeoutMs: 2_000, ...gate.deps });
    const taskId = 'task-2294-deadline';
    const handled = runner.handleEnvelope(offerEnvelope(taskId));
    // The deadline must find the claim sent and still unsettled.
    await vi.waitFor(() => expect(wireTypes(sent, taskId)).toEqual(['task.claim']));
    await handled;
    gate.settle({ outcome: 'accepted' });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(adapter.startCalls).toHaveLength(0);
    expect(wireTypes(sent, taskId)).toEqual(['task.claim', 'task.fail']);
    expect(sent.find(envelope => envelope.type === 'task.fail')?.payload).toMatchObject({
      reason: 'runtime startup deadline exceeded', retryable: true, executor: { id: 'pi' },
    });
    expect(executionReport(hostFor(runner).archivedTask(taskId)!)).toMatchObject({ kind: 'failed', retryable: true });
    forgetHost(runner);
  });

  it('records a claim journal failure as pre-claim decline and never claims', async () => {
    const sent: Envelope[] = [];
    const { runner } = makeRunner(sent, {
      beforeClaim: async () => { throw new Error('fixture journal failure'); },
    });
    const taskId = 'task-s4-journal-failed';
    await runner.handleEnvelope(offerEnvelope(taskId));

    const decline = sent.find(envelope => envelope.type === 'task.decline' && envelope.task_id === taskId);
    expect(decline?.payload).toMatchObject({
      reason: 'claim journal unavailable: fixture journal failure',
      retryable: true,
    });
    expect(wireTypes(sent, taskId)).not.toContain('task.claim');
    const archived = hostFor(runner).archivedTask(taskId);
    expect(archived?.phase.phase).toBe('ending');
    expect(executionReport(archived!)).toMatchObject({ kind: 'declined', retryable: true });
    forgetHost(runner);
  });

  it('records a start failure without a cancel and fails the claimed task', async () => {
    const adapter = new StubRuntimeAdapter();
    adapter.startError = new Error('fixture start boom');
    const sent: Envelope[] = [];
    const { runner } = makeRunner(sent, { adapters: [adapter] });
    const taskId = 'task-s4-start-failed';
    await runner.handleEnvelope(offerEnvelope(taskId));

    expect(wireTypes(sent, taskId).filter(type => type === 'task.fail')).toEqual(['task.fail']);
    expect(wireTypes(sent, taskId)).not.toContain('task.started');
    expect(wireTypes(sent, taskId)).not.toContain('task.cancelled');
    const archived = hostFor(runner).archivedTask(taskId);
    expect(archived?.phase.phase).toBe('ending');
    expect(executionReport(archived!)).toMatchObject({ kind: 'failed', retryable: false });
    forgetHost(runner);
  });

  it('records an activation failure and fails the claimed task', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { runner, deps } = makeRunner(sent, { adapters: [adapter] });
    vi.spyOn(deps.agentSessionHandoffs!, 'record').mockRejectedValueOnce(new Error('fixture handoff failure'));
    const taskId = 'task-s4-activation-failed';
    await runner.handleEnvelope(offerEnvelope(taskId));

    expect(wireTypes(sent, taskId).filter(type => type === 'task.fail')).toEqual(['task.fail']);
    expect(wireTypes(sent, taskId)).not.toContain('task.started');
    const archived = hostFor(runner).archivedTask(taskId);
    expect(executionReport(archived!)).toMatchObject({
      kind: 'failed',
      retryable: false,
      reason: expect.stringContaining('Agent session handoff could not be durably written before start'),
    });
    forgetHost(runner);
  });

  it('D5B-GK-003: post-commit synchronous task.claim send throw aborts claim waiter and settles claimed task.fail', async () => {
    const sent: Envelope[] = [];
    let claimSignalAborted = false;
    const { runner } = makeRunner(sent, {
      awaitClaimSettlement: (_taskId, _claimId, signal) => new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          claimSignalAborted = true;
          resolve(undefined);
        }, { once: true });
      }),
      send: (envelope) => {
        if (envelope.type === 'task.claim') throw new Error('claim transport boom');
        sent.push(envelope);
      },
    });
    const taskId = 'task-d5b-gk-003-claim-send-throw';
    await runner.handleEnvelope(offerEnvelope(taskId));

    expect(claimSignalAborted).toBe(true);
    expect(wireTypes(sent, taskId)).toEqual(['task.fail']);
    expect(sent.find((e) => e.type === 'task.fail' && e.task_id === taskId)?.payload).toMatchObject({
      reason: 'failed to send task.claim: claim transport boom',
      retryable: true,
    });
    expect(hostFor(runner).offerSettled(taskId)).toBe(true);
    expect(runner.activeTaskCount).toBe(0);
    const archived = hostFor(runner).archivedTask(taskId);
    expect(executionReport(archived!)).toMatchObject({
      kind: 'failed',
      retryable: true,
      reason: 'failed to send task.claim: claim transport boom',
    });
    forgetHost(runner);
  });
});
