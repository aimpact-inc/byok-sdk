import { PI_MEMORY_LANE } from '../../adapters/pi/memory-lane-contract.js';
// `handleOffer` stage: hand the started session to an active task
// (see ./support.ts for how a member module runs).
import { AgentMessageDraftPublisher } from '../agent-message-draft.js';
import { createEnvelope } from '@byok-sdk/protocol';
import type { Session } from '../../types.js';
import { ExecutionRecordAccumulator } from '../execution-record.js';
import type { DeclaredSessionMembers } from '../session-contract.js';
import { ProgressBatcher } from '../progress-batcher.js';
import type { ActiveTask, OfferPhaseContext } from './support.js';
import { outboundErrorMessage } from '../outbound-error.js';
import { pendingCancelBeforeActive } from './support.js';
import type { TaskRunner } from '../task-runner.js';
import type { AcceptedOfferPayload } from './deps.js';
import type { OfferHeld, OfferLimits, OfferManifest, OfferRequest, OfferRuntime, OfferWorkspace } from './offer.js';
import { hostFor } from './host.js';
import { beginTerminal, drainApprovals } from './finish.js';
import { endMemoryStartWait } from './agent-memory.js';
import { TaskMcpObservationIndex } from '../task-mcp-observations.js';

export interface OfferActivationInput
  extends Pick<OfferRequest, 'readerAttempt'>,
    Pick<OfferLimits, 'resolvedMcp'>,
    Pick<OfferRuntime, 'pick' | 'scratch'>,
    Pick<OfferWorkspace, 'appliedAgentHomeProjection' | 'readerMemoryBaseline'>,
    Pick<OfferManifest, 'preparedObservation' | 'toolAuthorization'>,
    Pick<OfferWorkspace, 'workspaceDir' | 'runtimeCwd' | 'handoffWithoutAsking'> {
  readonly agentBinding: OfferWorkspace['agentBinding'];
  readonly blobAbort: AbortController;
  readonly payload: AcceptedOfferPayload;
  readonly session: Session;
  readonly sessionMembers: DeclaredSessionMembers;
  readonly messageRequirement: ActiveTask['messageRequirement'];
  readonly terminalProjection: ActiveTask['terminalProjection'];
  readonly residentMemoryStart: ActiveTask['residentMemoryStart'];
}

/**
 * Moves the started session from startup ownership to an active task: binds
 * the lease to the session, records the Agent handoff, honours a cancel that
 * raced the start, then registers the task and starts its event pump.
 */
export async function activateOffer(this: TaskRunner, phase: OfferPhaseContext, held: OfferHeld, input: OfferActivationInput): Promise<void> {
  const { taskId } = phase;
  const {
    agentBinding, readerAttempt, pick, scratch, appliedAgentHomeProjection, readerMemoryBaseline, preparedObservation,
    workspaceDir, runtimeCwd, handoffWithoutAsking, blobAbort, payload, session, sessionMembers, messageRequirement, terminalProjection, toolAuthorization, residentMemoryStart, resolvedMcp,
  } = input;
  const failActivation = (reason: string): Promise<boolean> => {
    hostFor(this).dispatchSync({ type: 'runtime.activation_failed', taskId, atMs: Date.now(), reason });
    return this['failClaimedAgent'](taskId, reason, false, {
      binding: agentBinding, runtimeId: pick.descriptor.id, sessionRef: session.sessionRef,
    });
  };
  try {
  try {
    await agentBinding.lease.bindSession(session.sessionRef);
  } catch (error) {
    const reason = `Agent session execution lease could not bind the runtime session: ${outboundErrorMessage(error)}`;
    // C8: bind/handoff/message failures are always a non-retryable failed
    // terminal, recorded before evidence persistence and `task.fail` IO runs.
    await failActivation(reason);
    return;
  }

  let active!: ActiveTask;
  active = {
    taskId,
    ...(payload.nativeSessions === undefined ? {} : { memoryLane: PI_MEMORY_LANE }),
    blobAbort,
    egressEnabled: payload.egressPolicy !== undefined,
    adapter: pick.adapter,
    steer: pick.descriptor.capabilities.steer,
    session,
    sessionMembers,
    scratch,
    workspaceDir,
    toolAuthorization,
    agentBinding,
    agentRef: agentBinding.resolution.agentRef,
    agentHandoff: {
      sessionRef: session.sessionRef,
      runtimeId: pick.descriptor.id,
      home: agentBinding.resolution.canonicalHome,
      cwd: workspaceDir,
      ...(readerAttempt ? { homeAccess: 'memory-reader' as const } : {}),
    },
    ...(appliedAgentHomeProjection === undefined ? {} : { appliedAgentHomeProjection }),
    ...(readerMemoryBaseline === undefined ? {} : { readerMemoryBaseline }),
    ...(residentMemoryStart === undefined ? {} : { residentMemoryStart }),
    ...(payload.agentMemoryCommit === undefined ? {} : { agentMemoryCommit: true }),
    summaryParts: [],
    finalTextParts: [],
    batcher: new ProgressBatcher(
      (seq, events) => {
        if (active.memoryLane?.egress.taskProgress === false) return;
        const projected = active.egressEnabled
          ? this['deps'].agentEgress?.projectLatestValue({
              agentRef: active.agentRef,
              taskId,
              events,
            }) ?? []
          : events;
        if (projected.length > 0) this['deps'].send(createEnvelope('task.progress', { seq, events: [...projected] }, { taskId, seq }));
      },
      this['deps'].batcherOptions,
      () => this['ingressBudget'],
    ),
    outputBytesSoFar: 0,
    startedAtMs: Date.now(),
    executionRecord: new ExecutionRecordAccumulator(taskId, pick.descriptor.trajectoryEvidence, sessionMembers.evidence),
    ...(preparedObservation === undefined ? {} : { prepared: preparedObservation }),
    ...(messageRequirement === undefined ? {} : {
      messageRequirement,
      messageOutbox: this['pendingMessageTasks'].get(taskId)!.outbox,
    }),
    ...(terminalProjection === undefined ? {} : { terminalProjection }),
    ...(terminalProjection?.mode !== 'result-document' ? {} : { resultStore: this['resultContextByTask'].get(taskId)?.store }),
  };
  // #654 D9: a task with sealing streams no draft (design §6.1, §10.4).
  if (active.messageRequirement !== undefined
    && pick.descriptor.capabilities.messageDraft === true
    && this['deps'].sealedTasks?.isSealed(taskId) !== true) {
    active.messageDraft = new AgentMessageDraftPublisher({
      taskId,
      agentRef: active.agentRef,
      maxBytes: active.messageRequirement.maxBytes,
      maxCoalesceMs: this['deps'].agentEgressPolicy!.activity.maxCoalesceMs,
      send: envelope => this['deps'].send(envelope),
    });
  }

  // A strict Agent handoff is the local restart authority. It is
  // intentionally awaited and fsynced before task.started; an Agent
  // runtime session that has no durable exact-match receipt must never be
  // advertised as resumable.
  try {
    await this['deps'].agentHome!.mutateExecution(agentBinding, () =>
      this['deps'].agentSessionHandoffs!.record({
        agentRef: agentBinding.resolution.agentRef,
        taskId,
        sessionRef: session.sessionRef,
        runtimeId: pick.descriptor.id,
        home: agentBinding.resolution.canonicalHome,
        cwd: workspaceDir,
        ...(runtimeCwd === undefined ? {} : { runtimeCwd }),
        ...(handoffWithoutAsking === undefined ? {} : { withoutAsking: handoffWithoutAsking }),
        ...(readerAttempt ? { homeAccess: 'memory-reader' as const } : {}),
        leaseId: agentBinding.lease.leaseId,
      }));
  } catch (error) {
    const reason = `Agent session handoff could not be durably written before start: ${outboundErrorMessage(error)}`;
    await failActivation(reason);
    return;
  }
  const activatedMessageRecord = active.messageOutbox === undefined
    ? undefined
    : await this['activateAgentMessage'](active.messageOutbox, taskId, session.sessionRef,
      () => pendingCancelBeforeActive.call(this, taskId) === undefined && !blobAbort.signal.aborted);

  // Checkpoint 2 ("consulted when start() resolves"): a
  // task.cancel arrived while prepared-operation start() was in flight — i.e. AFTER
  // task.claim already went out above, so declining is no longer an
  // option. Tear the just-started session down before it's ever
  // registered as active (this.tasks.set below) or reported task.started,
  // so pump() never begins and no zombie turn runs — then report the
  // outcome exactly like a post-registration cancel would (M1 gap #6:
  // task.cancelled, not task.fail).
  //
  // A cancel reduced while start was in flight makes runtime.started take
  // C6: it selects the cancelled terminal and never sends task.started.
  const host = hostFor(this);
  const cancelled = pendingCancelBeforeActive.call(this, taskId);
  if (cancelled !== undefined) {
    const reason = cancelled.reason;
    // Register the task first: the plan (and C6's effects) must find it.
    this['startupOwnership'].transferToActive(taskId);
    this['tasks'].set(taskId, active);
    endMemoryStartWait.call(this, taskId);
    held.owner = 'active';
    const receipt = beginTerminal.call(this, active, {
      kind: 'cancelled',
      cause: 'cancelled',
      reason,
      retryable: false,
      prepare: async () => {
        active.eventPump ??= this['pump'](active);
        await this['interruptBounded'](active);
        await this['persistAgentTerminalEvidence'](active, 'cancelled', reason);
        return createEnvelope('task.cancelled', {
          reason, ...this['terminalInferenceUsagePayload'](active), ...this['agentTerminalPayload'](active),
        }, { taskId });
      },
    });
    void host.dispatchOrReject({ type: 'runtime.started', taskId, atMs: Date.now() });
    void drainApprovals.call(this, taskId);
    await receipt;
    return;
  }

  // Claimed -> Running (M1 gap #2): report `task.started` only once the
  // adapter session has actually started — never implied by `task.claim`.
  // #1099 S4: C5's send/register/arm/pump group stays on this one synchronous
  // path; the reducer records running immediately after the wire send.
  this['deps'].send(createEnvelope('task.started', {}, { taskId }));
  host.dispatchSync({ type: 'runtime.started', taskId, atMs: Date.now() });

  // This handoff (construct `active` -> register it -> kick off `pump()`)
  // must stay synchronous, with no `await` in between: a `task.cancel`
  // (or `task.steer`/`task.approve`/`task.reject`) for this exact taskId
  // can arrive and be processed by `handleEnvelope` at any `await` point,
  // and every one of those handlers starts with `this.tasks.get(taskId)`
  // — if this task isn't registered yet, they silently no-op (see e.g.
  // `handleCancel`).
  this['inFlightBlobAborts'].delete(taskId);
  this['startupOwnership'].transferToActive(taskId);
  if (this['deps'].sealedTasks?.isSealed(taskId) !== true) {
    active.mcpObservations = new TaskMcpObservationIndex(resolvedMcp);
  }
  this['tasks'].set(taskId, active);
  endMemoryStartWait.call(this, taskId);
  held.owner = 'active';
  this['pendingMessageTasks'].delete(taskId);
  if (active.messageOutbox !== undefined && activatedMessageRecord !== undefined) {
    this['sendAgentMessageRecord'](active.messageOutbox, activatedMessageRecord);
  }
  // M5 batch-3 (workstream 2): see `armMaxDurationTimer`'s own doc
  // comment — still inside the synchronous construct -> register -> arm
  // -> pump handoff described just below (no `await` yet). The offer's own
  // limit wins; the daemon default applies only when the offer sets none.
  const maxDurationMs = payload.limits?.maxDurationMs ?? this['deps'].defaultMaxDurationMs;
  if (maxDurationMs !== undefined) {
    this['armMaxDurationTimer'](active, maxDurationMs);
  }
  active.eventPump = this['pump'](active);
  } catch (error) {
    if (this['tasks'].has(taskId)) throw error;
    const reason = `runtime activation failed: ${outboundErrorMessage(error)}`;
    // C8 for the unexpected-throw path (message activation, or any error
    // outside the two explicit bind/handoff branches above).
    await failActivation(reason);
  }
}
