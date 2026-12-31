// `handleOffer` stage: hand the started session to an active task.
import { createEnvelope } from '@byok-sdk/wire';
import { PI_MEMORY_LANE } from '@byok-sdk/runtime';
import type { DriverSession as Session } from '@byok-sdk/runtime/internal';
import { AgentMessageDraftPublisher } from '../agent-message-draft.js';
import { ExecutionRecordAccumulator } from '../execution-record.js';
import { outboundErrorMessage } from '../outbound-error.js';
import { ProgressBatcher } from '../progress-batcher.js';
import type { DeclaredSessionMembers } from '../session-contract.js';
import { TaskMcpObservationIndex } from '../task-mcp-observations.js';
import { endMemoryStartWait } from './agent-memory.js';
import { activateAgentMessage, sendAgentMessageRecord } from './agent-message.js';
import type { TaskRunnerContext } from './context.js';
import type { AcceptedOfferPayload } from './deps.js';
import { pump } from './event-pump.js';
import { beginTerminal, drainApprovals, failClaimedAgent, terminalEffectsHost } from './finish.js';
import { armMaxDurationTimer, interruptBounded } from './lifecycle.js';
import type { OfferHeld, OfferLimits, OfferManifest, OfferRequest, OfferRuntime, OfferWorkspace } from './offer.js';
import { pendingCancelBeforeActive, type ActiveTask, type OfferPhaseContext } from './support.js';
import { agentTerminalPayload, persistAgentTerminalEvidence, terminalInferenceUsagePayload } from './terminal-evidence.js';

export interface ActivationSettlementState {
  failureReason?: string;
  settled: boolean;
}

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
  readonly resultContract: ActiveTask['resultContract'];
  readonly residentMemoryStart: ActiveTask['residentMemoryStart'];
  readonly activationSettlement: ActivationSettlementState;
}

/**
 * Moves the started session from startup ownership to an active task: binds
 * the lease to the session, records the Agent handoff, honours a cancel that
 * raced the start, then registers the task and starts its event pump.
 */
export async function activateOffer(ctx: TaskRunnerContext, phase: OfferPhaseContext, held: OfferHeld, input: OfferActivationInput): Promise<void> {
  const { taskId } = phase;
  const {
    agentBinding, readerAttempt, pick, scratch, appliedAgentHomeProjection, readerMemoryBaseline, preparedObservation,
    workspaceDir, runtimeCwd, handoffWithoutAsking, blobAbort, payload, session, sessionMembers, messageRequirement, terminalProjection, resultContract, toolAuthorization, residentMemoryStart, resolvedMcp, activationSettlement,
  } = input;
  const failActivation = async (reason: string, retryable = false): Promise<boolean> => {
    activationSettlement.failureReason = reason;
    try {
      const decision = await ctx.host.dispatch(taskId, { kind: 'fail', reason, retryable }, { suppressWireSettle: true });
      if (decision.decision.decision !== 'commit') return false;
    } catch {
      // Leave `activationSettlement.settled = false` so `startupOwnership.dispose`
      // retains ownership and retries settlement instead of stranding the claimed task.
      return false;
    }
    const ok = await failClaimedAgent(ctx, taskId, reason, retryable, {
      binding: agentBinding, runtimeId: pick.descriptor.id, sessionRef: session.sessionRef,
    });
    activationSettlement.settled = true;
    return ok;
  };
  try {
    try {
      await agentBinding.lease.bindSession(session.sessionRef);
      const holder = ctx.homeHolders.get(taskId);
      if (holder !== undefined) holder.sessionRef = session.sessionRef;
    } catch (error) {
      const reason = `Agent session execution lease could not bind the runtime session: ${outboundErrorMessage(error)}`;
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
            ? ctx.deps.agentEgress?.projectLatestValue({
                agentRef: active.agentRef,
                taskId,
                events,
              }) ?? []
            : events;
          if (projected.length > 0) ctx.deps.send(createEnvelope('task.progress', { seq, events: [...projected] }, { taskId, seq }));
        },
        ctx.deps.batcherOptions,
        () => ctx.ingressBudget,
      ),
      outputBytesSoFar: 0,
      startedAtMs: Date.now(),
      executionRecord: new ExecutionRecordAccumulator(taskId, pick.descriptor.trajectoryEvidence, sessionMembers.evidence),
      ...(preparedObservation === undefined ? {} : { prepared: preparedObservation }),
      ...(messageRequirement === undefined ? {} : {
        messageRequirement,
        messageOutbox: ctx.pendingMessageTasks.get(taskId)!.outbox,
      }),
      ...(terminalProjection === undefined ? {} : { terminalProjection }),
      ...(resultContract === undefined ? {} : { resultContract }),
    };
    if (active.messageRequirement !== undefined
      && pick.descriptor.capabilities.messageDraft === true
      && ctx.deps.sealedTasks?.isSealed(taskId) !== true) {
      active.messageDraft = new AgentMessageDraftPublisher({
        taskId,
        agentRef: active.agentRef,
        maxBytes: active.messageRequirement.maxBytes,
        maxCoalesceMs: ctx.deps.agentEgressPolicy!.activity.maxCoalesceMs,
        send: envelope => ctx.deps.send(envelope),
      });
    }

    try {
      await ctx.deps.agentHome!.mutateExecution(agentBinding, () =>
        ctx.deps.agentSessionHandoffs!.record({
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
      : await activateAgentMessage(active.messageOutbox, taskId, session.sessionRef,
        () => pendingCancelBeforeActive(ctx, taskId) === undefined && !blobAbort.signal.aborted);

    const teardownCancelledActive = async (reason: string | undefined): Promise<void> => {
      ctx.startupOwnership.transferToActive(taskId);
      ctx.tasks.set(taskId, active);
      endMemoryStartWait(ctx, taskId);
      held.owner = 'active';
      const receipt = beginTerminal(ctx, active, {
        kind: 'cancelled',
        cause: 'cancelled',
        reason,
        retryable: false,
        interrupt: async () => {
          active.eventPump ??= pump(ctx, active);
          await interruptBounded(ctx, active);
        },
        prepare: async () => {
          await persistAgentTerminalEvidence(ctx, active, 'cancelled', reason);
          return createEnvelope('task.cancelled', {
            reason, ...terminalInferenceUsagePayload(ctx, active), ...agentTerminalPayload(active),
          }, { taskId });
        },
      });
      void host.dispatchOrReject(taskId, { kind: 'stop_failed' });
      void drainApprovals(ctx, taskId);
      await receipt;
    };

    const host = terminalEffectsHost(ctx);
    const cancelled = pendingCancelBeforeActive(ctx, taskId);
    if (cancelled !== undefined) {
      await teardownCancelledActive(cancelled.reason);
      return;
    }

    let activeInstalled = false;
    const installActiveOnce = (): void => {
      if (activeInstalled) return;
      activeInstalled = true;
      ctx.inFlightBlobAborts.delete(taskId);
      ctx.startupOwnership.transferToActive(taskId);
      if (ctx.deps.sealedTasks?.isSealed(taskId) !== true) {
        active.mcpObservations = new TaskMcpObservationIndex(resolvedMcp);
      }
      ctx.tasks.set(taskId, active);
      endMemoryStartWait(ctx, taskId);
      held.owner = 'active';
      ctx.pendingMessageTasks.delete(taskId);
      host.setSendClaimedTerminal(taskId, undefined);
    };

    host.setSendStart(taskId, () => {
      ctx.deps.send(createEnvelope('task.started', {}, { taskId }));
      // Transfer ownership synchronously inside the committed `worker_started`
      // effect BEFORE any queued `cancel` behind it drains in the mailbox.
      installActiveOnce();
    });
    try {
      const started = await host.dispatch(taskId, { kind: 'worker_started' });
      // A cancel whose write spans this dispatch commits ahead of it: the teardown below still owns the session.
      if (started.decision.decision !== 'commit' && started.execution?.phase.phase !== 'running'
        && pendingCancelBeforeActive(ctx, taskId) === undefined) return;
    } catch (error) {
      if (host.current(taskId)?.phase.phase === 'running') throw error;
      const reason = `runtime start persistence failed: ${outboundErrorMessage(error)}`;
      await failActivation(reason, true);
      return;
    } finally {
      host.setSendStart(taskId, undefined);
    }

    if (!activeInstalled) {
      const cancelledDuringStart = pendingCancelBeforeActive(ctx, taskId);
      if (cancelledDuringStart !== undefined) {
        await teardownCancelledActive(cancelledDuringStart.reason);
        return;
      }
      installActiveOnce();
    }

    // If a queued cancel already drained right behind `worker_started`, leave
    // teardown to that active cancel and never start the pump or publish draft.
    if (host.current(taskId)?.phase.phase !== 'running') return;

    if (active.messageOutbox !== undefined && activatedMessageRecord !== undefined) {
      void sendAgentMessageRecord(ctx, active.messageOutbox, activatedMessageRecord);
    }
    const maxDurationMs = payload.limits?.maxDurationMs ?? ctx.deps.defaultMaxDurationMs;
    if (maxDurationMs !== undefined) {
      armMaxDurationTimer(ctx, active, maxDurationMs);
    }
    active.eventPump = pump(ctx, active);
  } catch (error) {
    if (ctx.tasks.has(taskId)) throw error;
    const reason = `runtime activation failed: ${outboundErrorMessage(error)}`;
    await failActivation(reason);
  }
}
