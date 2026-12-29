// `TaskRunner.handleOffer`: one offer from redelivery guard to active task.
import { type Envelope, ResultContract, ResultSchema, UnknownContract } from '@byok-sdk/wire';
import {
  type PreparedAgentMemoryMode,
  offerSelectionViolation,
} from '@byok-sdk/wire/internal';
import { INPUT_IMAGES_CAPABILITY } from '@byok-sdk/wire/internal';
import type { AgentHomeExecutionBinding, AgentRef } from '../../agent-home.js';
import type { AgentHomeAccessMode } from '../../agent-home-readers.js';
import { outboundErrorMessage } from '../outbound-error.js';
import type { ExecutionScratch } from '@byok-sdk/platform';
import { agentMemoryMcpAdmitted, endMemoryStartWait, revokeAgentMemoryContext, settleAgentMemoryCommitCopy } from './agent-memory.js';
import { expectHomeRelease, releaseHomeHolder, revokeAgentMessageContext, revokeAgentResultContext, type TaskRunnerContext } from './context.js';
import type { AcceptedOfferPayload } from './deps.js';
import { releasePreparationPin } from './finish.js';
import { cancelledBeforeClaimReason, createDeviceOffer, type HostOfferContext } from './host.js';
import { deleteHostToolsetContexts, revokeHostToolsetContexts } from './mcp-contexts.js';
import type { OfferAdmissionTiming } from './offer-admission-timing.js';
import { admitOfferLimits, declineSealedOffer, declineStrict, offerAlreadyHandled, reserveOfferHome } from './offer-admission.js';
import { claimOffer, sealOfferManifest, startOfferRuntime } from './offer-launch.js';
import { prepareOfferRuntime } from './offer-runtime.js';
import { bindOfferWorkspace } from './offer-workspace.js';
import {
  errorMessage,
  hostDeclineSender,
  offeredAgentRef,
  offeredHomeAccess,
  offeredPreparation,
  offeredSessionRef,
  sameEgressPolicy,
  type OfferDecline,
  type OfferPhaseContext,
} from './support.js';

/** What the offer's `finally` releases. The stage that acquires a lease records it here at once, so a throw still releases it. */
export interface OfferHeld {
  owner: 'offer' | 'startup' | 'active';
  agentBinding?: AgentHomeExecutionBinding;
  /** This Attempt began a memory commit copy, so its lease release settles it first. */
  agentMemoryCommitCopy?: boolean;
}
export type OfferRequest = NonNullable<ReturnType<typeof readOfferRequest>>;
export type OfferLimits = NonNullable<ReturnType<typeof admitOfferLimits>>;
export type OfferRuntime = NonNullable<Awaited<ReturnType<typeof prepareOfferRuntime>>>;
export type OfferWorkspace = NonNullable<Awaited<ReturnType<typeof bindOfferWorkspace>>>;
export type OfferManifest = NonNullable<Awaited<ReturnType<typeof sealOfferManifest>>>;
export type OfferClaim = NonNullable<Awaited<ReturnType<typeof claimOffer>>>;

export async function handleSealedOffer(ctx: TaskRunnerContext, envelope: Envelope, admission: OfferAdmissionTiming): Promise<void> {
  const taskId = envelope.task_id!;
  if (offerAlreadyHandled(ctx, taskId) || ctx.sealedOpening.has(taskId)) return;
  const agentRef = (envelope.payload as { agentRef?: AgentRef }).agentRef;
  const sealedTasks = ctx.deps.sealedTasks;
  if (sealedTasks === undefined) {
    await declineSealedOffer(ctx, taskId, admission, agentRef, 'sealed_key_unavailable');
    return;
  }
  ctx.sealedOpening.add(taskId);
  try {
    const opened = await sealedTasks.openOffer(envelope);
    if (!opened.ok) {
      await declineSealedOffer(ctx, taskId, admission, agentRef, opened.code);
      return;
    }
    const payload = opened.offer.payload as AcceptedOfferPayload;
    if (payload.images !== undefined && !ctx.deps.advertisedCapabilities().includes(INPUT_IMAGES_CAPABILITY)) {
      await declineStrict(ctx, taskId, admission, agentRef, { reason: 'this daemon does not advertise input-images', code: 'offer_capability_missing' }, true);
      return;
    }
    await handleOffer(ctx, taskId, payload, admission);
  } finally {
    ctx.sealedOpening.delete(taskId);
  }
}

export async function handleOffer(
  ctx: TaskRunnerContext,
  taskId: string,
  payload: AcceptedOfferPayload,
  admission: OfferAdmissionTiming,
): Promise<void> {
  try {
    await executeOffer(ctx, taskId, payload, admission);
  } finally {
    // Archive non-active offer state once settled without disrupting an in-flight first delivery.
    if (!ctx.tasks.has(taskId) && !ctx.startupOwnership.has(taskId) && !ctx.inFlightOffers.has(taskId)) {
      ctx.host.endOffer(taskId);
    }
  }
}

async function executeOffer(
  ctx: TaskRunnerContext,
  taskId: string,
  payload: AcceptedOfferPayload,
  admission: OfferAdmissionTiming,
): Promise<void> {
  if (offerAlreadyHandled(ctx, taskId)) return;

  const host = ctx.host;
  ctx.inFlightOffers.add(taskId);
  let pendingDecline: Promise<void> | undefined;
  let handled = false;
  try {
    host.beginOffer(taskId, {
      stage: 'receive',
      sendDecline: hostDeclineSender(ctx, taskId, admission),
    });
    const decline = ({ reason, retryable, code, runtimeUnavailable }: OfferDecline): void => {
      const run = async (): Promise<void> => {
        host.setRuntimeUnavailable(taskId, runtimeUnavailable);
        host.setDeclineCode(taskId, code);
        try {
          await host.dispatch(
            taskId,
            { kind: 'fail', reason, retryable },
            { ...(code === undefined ? {} : { declineCode: code }) },
          );
        } finally {
          host.setRuntimeUnavailable(taskId, undefined);
          host.setDeclineCode(taskId, undefined);
        }
      };
      pendingDecline = pendingDecline === undefined ? run() : pendingDecline.then(run);
    };
    const received = await host.dispatch(taskId, {
      kind: 'offer',
      offer: createDeviceOffer(taskId, {
        agent: payload.agentRef?.agentId ?? 'agent',
        sealsInput: ctx.deps.sealedTasks?.sealsInput(taskId) === true,
        sealsOutput: ctx.deps.sealedTasks?.sealsOutput(taskId) === true,
      }),
    });
    if (received.decision.decision !== 'commit' && received.execution === null) {
      host.endOffer(taskId);
      return;
    }

    const request = readOfferRequest(ctx, taskId, payload, admission, decline);
    if (request === undefined) return;
    const {
      agentRef, sessionRef, homeAccess, readerAttempt, homeBusyCode, preparation, agentMemory,
      preparedMemorySelected, ordinaryMemoryMode, ordinaryMemoryMcp,
    } = request;
    const preparationLane = ctx.deps.inputPreparationLane;
    if (preparation !== undefined) {
      if (preparationLane === undefined) {
        decline({ reason: 'this daemon is not configured for input preparation', retryable: false, code: 'preparation_lane_unconfigured' });
        return;
      }
      try {
        await preparationLane.open();
      } catch (error) {
        decline({
          reason: `the preparation store could not be opened: ${outboundErrorMessage(error)}`,
          retryable: false,
          code: 'preparation_store_unavailable',
        });
        return;
      } finally {
        endMemoryStartWait(ctx, taskId);
      }
      if (preparationLane.store.get(preparation.reference) === undefined) {
        decline({ reason: 'no preparation record under this reference on this device', retryable: false, code: 'preparation_not_found' });
        return;
      }
    }
    const messageRequirement = payload.messageEgress;
    const terminalProjection = payload.terminalProjection;
    if (payload.egressPolicy !== undefined) {
      if (ctx.deps.agentEgressPolicy === undefined || !sameEgressPolicy(ctx.deps.agentEgressPolicy, payload.egressPolicy)) {
        decline({ reason: 'Agent egress offer policy is not exactly enabled by this daemon', retryable: false });
        return;
      }
    }
    if (messageRequirement !== undefined && ((preparation === undefined && ctx.deps.agentMessageMcpBin === undefined) || ctx.deps.tenantId === undefined)) {
      decline({ reason: 'required Agent message egress is unavailable on this daemon', retryable: false });
      return;
    }
    let resultContract: ResultContract | undefined;
    if (terminalProjection?.mode === 'result-document') {
      const schema = new ResultSchema(terminalProjection.schema);
      try {
        resultContract = new ResultContract(terminalProjection.contract, schema);
      } catch (error) {
        if (!(error instanceof UnknownContract)) throw error;
        decline({ reason: `offer requires result contract ${terminalProjection.contract}, which this daemon does not implement`,
          retryable: false, code: 'result_contract_unknown' });
        return;
      }
      if (ctx.deps.tenantId === undefined || ctx.deps.agentResultMcpBin === undefined) {
        decline({ reason: 'offer requires a result document but this daemon cannot host the submit_result channel: it needs an Agent offer, an enrolled tenant and the SDK result helper', retryable: false });
        return;
      }
    }

    handled = true;
    const blobAbort = new AbortController();
  blobAbort.signal.addEventListener('abort', () => expectHomeRelease(ctx, taskId, true), { once: true });
  const startupDeadline = Date.now() + (ctx.deps.startupTimeoutMs ?? 30_000);
  const startupTimer = setTimeout(() => blobAbort.abort(new Error('runtime startup deadline exceeded during admission/start')),
    ctx.deps.startupTimeoutMs ?? 30_000);
  startupTimer.unref?.();
  const admissionWithdrawn = (deadlineDecline: OfferDecline = { reason: 'runtime startup deadline exceeded', retryable: true }): boolean => {
    if (!blobAbort.signal.aborted) return false;
    const current = host.current(taskId);
    if (current === undefined || current.phase.phase === 'ending' || current.phase.phase === 'ended') return true;
    if (current.phase.phase === 'claiming' || current.phase.phase === 'starting' || current.phase.phase === 'running') return true;
    decline(ctx.stoppingOffers ? { reason: 'daemon is shutting down', retryable: true } : deadlineDecline);
    return true;
  };
  ctx.inFlightBlobAborts.set(taskId, blobAbort);
  const held: OfferHeld = { owner: 'offer' };
  let executionScratch: ExecutionScratch | undefined;
  let reservedHome: string | undefined;
  const releaseReservation = (): void => {
    if (reservedHome === undefined) return;
    const holder = ctx.homeHolders.get(taskId);
    if (holder !== undefined && !holder.leaseAcquired) {
      releaseHomeHolder(ctx, taskId);
    }
    reservedHome = undefined;
  };
  const reserveHome = (reservationKey: string, canonicalHome: string, homeAccess: AgentHomeAccessMode): void => {
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    reservedHome = reservationKey;
    ctx.homeHolders.set(taskId, {
      taskId,
      reservationKey,
      canonicalHome,
      homeAccess,
      sessionRef,
      leaseAcquired: false,
      expectRelease: undefined,
      settled,
      settle,
    });
  };
  const phase: OfferPhaseContext = {
    taskId, decline, admissionWithdrawn, admissionSignal: blobAbort.signal, startupDeadline, releaseReservation, reserveHome, admission,
  };
  const stage = (name: string): void => {
    host.setStage(taskId, name);
  };
  try {
    // Checkpoint 1: a wire cancel recorded before this offer arrived declines before home/limits.
    const pendingCancel = host.consumePendingCancel(taskId);
    if (pendingCancel !== undefined) {
      stage('checkpoint1');
      decline({ reason: cancelledBeforeClaimReason(pendingCancel.reason), retryable: false });
      return;
    }
    if (host.current(taskId)?.phase.phase !== 'received') return;

    stage('home');
    if (await reserveOfferHome(ctx, phase, agentRef, readerAttempt, sessionRef, homeAccess) === undefined) return;

    stage('limits');
    const offerLimits = admitOfferLimits(ctx, phase, payload, agentRef);
    if (offerLimits === undefined) return;
    const { requiredToolsets, resolvedMcp, requiredSkills, resolvedSkills, localOptions } = offerLimits;

    stage('runtime');
    const runtime = await prepareOfferRuntime(ctx, phase, {
      acquireScratch: async () => {
        const scratch = await ctx.deps.scratchRoot.create();
        executionScratch = scratch;
        return scratch;
      },
      payload, agentRef, preparation, preparedMemorySelected, ordinaryMemoryMode, ordinaryMemoryMcp, messageRequirement, resultContract,
      readerAttempt, requiredToolsets, resolvedMcp, resolvedSkills, localOptions, blobAbort,
    });
    if (runtime === undefined) return;
    const { scratch, offered, pick, env, mcpEnv, mcpToolsetTools, mcpToolApprovals, prepared, projectedSkills, projectedSkillsRoot } = runtime;
    let taskMcpServers = runtime.taskMcpServers;

    stage('workspace');
    const workspace = await bindOfferWorkspace(ctx, phase, held, {
      agentRef, readerAttempt, sessionRef, homeAccess, homeBusyCode, pick, prepared, resourceFolders: runtime.resourceFolders, messageRequirement, resultContract,
      disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking,
    });
    if (workspace === undefined) return;
    const { agentBinding, sessionLease, workspaceDir, appliedAgentHomeProjection, readerMemoryBaseline } = workspace;

    stage('manifest');
    const sealed = await sealOfferManifest(ctx, phase, {
      agentBinding, agentRef, agentMemory, preparation, preparedMemorySelected, readerAttempt, sessionRef, env, mcpEnv,
      mcpToolsetTools, offered, pick, prepared, scratch, requiredToolsets, resolvedMcp, requiredSkills, projectedSkills, projectedSkillsRoot, workspaceDir, blobAbort,
      preparationLane, terminalProjection, disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking,
    });
    if (sealed === undefined) return;
    const { runtimeLaunch, manifest, preparedLaunch, preparedObservation, toolAuthorization } = sealed;

    if (host.current(taskId)?.phase.phase !== 'received') return;

    stage('claim');
    const claimed = await claimOffer(ctx, phase, held, {
      agentBinding, agentRef, pick, scratch, manifest, preparedLaunch, blobAbort, payload, taskMcpServers, startupDeadline,
    });
    if (claimed === undefined) return;
    const { resolvedInstruction, images, cancelBarrier } = claimed;
    ({ taskMcpServers } = claimed);

    stage('start');
    await startOfferRuntime(ctx, phase, held, {
      agentBinding, sessionLease, ordinaryMemoryMode, ordinaryMemoryMcp, readerAttempt, sessionRef, env, mcpEnv, mcpToolsetTools, mcpToolApprovals, pick, prepared, scratch, manifest,
      preparedLaunch, runtimeLaunch, resolvedInstruction, images, taskMcpServers, cancelBarrier, blobAbort, startupDeadline, toolAuthorization,
      disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking, mediatedMcpServers: runtime.mediatedMcpServers,
      bindMcpPermissionContext: runtime.bindMcpPermissionContext, resourceFolders: workspace.resourceFolders,
      nativeArtifacts: localOptions.nativeArtifacts,
      projectedSkills: sealed.projectedSkills, projectedSkillsRoot: sealed.projectedSkillsRoot, scopedReader: sealed.scopedReader,
    }, {
      agentBinding, readerAttempt, pick, scratch, appliedAgentHomeProjection, readerMemoryBaseline, preparedObservation, toolAuthorization,
      workspaceDir, runtimeCwd: workspace.runtimeCwd, handoffWithoutAsking: workspace.handoffWithoutAsking, blobAbort, payload, messageRequirement, terminalProjection, resultContract, resolvedMcp,
    });
  } finally {
    clearTimeout(startupTimer);
    let declineError: unknown;
    let hasDeclineError = false;
    try {
      await pendingDecline;
    } catch (error) {
      declineError = error;
      hasDeclineError = true;
    } finally {
      releaseReservation();
      try {
        if (held.owner === 'startup') {
          revokeAgentMemoryContext(ctx, taskId);
          revokeHostToolsetContexts(ctx, taskId);
          endMemoryStartWait(ctx, taskId);
          await ctx.startupOwnership.dispose(taskId);
        }
        if (held.owner === 'offer') {
          ctx.pendingMessageTasks.delete(taskId);
          revokeAgentMessageContext(ctx, taskId);
          revokeAgentResultContext(ctx, taskId);
          revokeAgentMemoryContext(ctx, taskId);
          deleteHostToolsetContexts(ctx, taskId);
          if (held.agentMemoryCommitCopy === true && held.agentBinding !== undefined) {
            await settleAgentMemoryCommitCopy(ctx, taskId, held.agentBinding.lease);
          }
          await held.agentBinding?.lease.release().catch(() => {});
          releaseHomeHolder(ctx, taskId);
          await releasePreparationPin(ctx, taskId);
        }
        if (held.owner === 'offer' && executionScratch !== undefined) {
          try { await executionScratch.release(); }
          catch (error) {
            ctx.deps.scratchRoot?.abandon(executionScratch.token);
            ctx.deps.onOfferScratchDisposalFailure?.({ taskId, reason: 'offer scratch disposal did not complete' });
            throw error;
          }
        }
      } finally {
        ctx.inFlightBlobAborts.delete(taskId);
        ctx.inFlightOffers.delete(taskId);
        endMemoryStartWait(ctx, taskId);
        ctx.deviceTaskReservations.delete(taskId);
        ctx.claimedExecutorIds.delete(taskId);
      }
    }
    if (hasDeclineError) throw declineError;
  }
  } finally {
    if (!handled) {
      try {
        await pendingDecline;
      } finally {
        ctx.inFlightOffers.delete(taskId);
      }
    }
  }
}

function readOfferRequest(
  ctx: TaskRunnerContext,
  taskId: string,
  payload: AcceptedOfferPayload,
  _admission: OfferAdmissionTiming,
  decline: (decline: OfferDecline) => void,
) {
  let offeredRef: AgentRef | undefined;
  try {
    offeredRef = offeredAgentRef(payload);
  } catch (error) {
    decline({ reason: `invalid AgentRef: ${errorMessage(error)}`, retryable: false });
    return;
  }
  if (offeredRef === undefined) {
    decline({ reason: 'Agent offer requires the SDK-owned agent-home-contract layout and handoff store', retryable: false });
    return;
  }
  const agentRef: AgentRef = offeredRef;
  ctx.host.setAgentRef(taskId, agentRef);
  const homeAccess = offeredHomeAccess(payload);
  const violation = offerSelectionViolation(payload);
  if (violation !== undefined) {
    decline({ reason: violation.message, retryable: false, code: violation.rule });
    return;
  }
  if (payload.nativeSessions !== undefined && (ctx.deps.nativeSessions === undefined
    || !ctx.deps.advertisedCapabilities?.().includes('native-sessions'))) {
    decline({ reason: 'native_sessions_unsupported', retryable: false, code: 'native_sessions_unsupported' });
    return;
  }
  if (ctx.deps.agentHome === undefined || ctx.deps.agentSessionHandoffs === undefined) {
    decline({ reason: 'Agent offer requires the SDK-owned agent-home-contract layout and handoff store', retryable: false });
    return;
  }
  const sessionRef = offeredSessionRef(payload);
  const readerAttempt = homeAccess === 'memory-reader';
  const homeBusyCode = readerAttempt ? 'agent_home_reader_busy' : 'agent_home_writer_busy';
  const preparation = offeredPreparation(payload);
  if (payload.agentMemoryCommit !== undefined && ctx.deps.agentMemoryCommit === undefined) {
    decline({ reason: 'this daemon has no proven strict memory backend', retryable: false, code: 'agent_memory_commit_unavailable' });
    return;
  }
  const offeredMemory = payload.agentMemory;
  const agentMemory = offeredMemory === 'read-if-admitted' || offeredMemory === 'read-write-if-admitted'
    ? undefined
    : offeredMemory;
  const preparedMemorySelected = preparation !== undefined && agentMemory !== 'none';
  const ordinaryMemory = preparation === undefined ? offeredMemory : undefined;
  const memoryAdmitted = agentMemoryMcpAdmitted(ctx);
  if ((ordinaryMemory === 'read' || ordinaryMemory === 'read-write') && !memoryAdmitted) {
    decline({ reason: 'this daemon does not admit the Agent memory MCP', retryable: false, code: 'agent_memory_unavailable' });
    return;
  }
  const ordinaryMemoryMode: PreparedAgentMemoryMode = ordinaryMemory === 'read-if-admitted'
    ? (memoryAdmitted ? 'read' : 'none')
    : ordinaryMemory === 'read-write-if-admitted'
      ? (memoryAdmitted ? 'read-write' : 'none')
      : ordinaryMemory ?? (ctx.deps.agentMemoryMcp === 'off' ? 'none' : readerAttempt ? 'read' : 'read-write');
  const ordinaryMemoryMcp = ordinaryMemoryMode !== 'none' && memoryAdmitted;
  return {
    agentRef, sessionRef, homeAccess, readerAttempt, homeBusyCode, preparation, agentMemory,
    preparedMemorySelected, ordinaryMemoryMode, ordinaryMemoryMcp,
  } as const;
}
