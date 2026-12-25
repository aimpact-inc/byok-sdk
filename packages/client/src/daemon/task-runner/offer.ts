// `TaskRunner.handleOffer`: one offer from redelivery guard to active task.
import { offerSelectionViolation, unknownSdkResultContract, type Envelope, type PreparedAgentMemoryMode } from '@byok-sdk/protocol';
import { INPUT_IMAGES_CAPABILITY } from '@byok-sdk/protocol/constants';
import type { AgentHomeExecutionBinding, AgentRef } from '../../agent-home.js';
import { outboundErrorMessage } from '../outbound-error.js';
import type { ExecutionScratch } from '../retention/scratch.js';
import { agentMemoryMcpAdmitted, endMemoryStartWait, revokeAgentMemoryContext, settleAgentMemoryCommitCopy } from './agent-memory.js';
import { revokeAgentMessageContext, revokeAgentResultContext, type TaskRunnerContext } from './context.js';
import type { AcceptedOfferPayload } from './deps.js';
import { releasePreparationPin } from './finish.js';
import type { HostOfferContext } from './host.js';
import { deleteHostToolsetContexts, revokeHostToolsetContexts } from './mcp-contexts.js';
import type { OfferAdmissionTiming } from './offer-admission-timing.js';
import { admitOfferLimits, declineSealedOffer, declineStrict, offerAlreadyHandled, reserveOfferHome } from './offer-admission.js';
import { claimOffer, sealOfferManifest, startOfferRuntime } from './offer-launch.js';
import { prepareOfferRuntime } from './offer-runtime.js';
import { bindOfferWorkspace } from './offer-workspace.js';
import type { OfferFactsV1 } from './state.js';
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

/** The decision-relevant slice of the wire offer; no instruction or schema bytes. */
function offerFactsFor(taskId: string, payload: AcceptedOfferPayload): OfferFactsV1 {
  const homeAccess = offeredHomeAccess(payload);
  const preparation = offeredPreparation(payload);
  const message = payload.messageEgress;
  const terminalProjection = payload.terminalProjection;
  const sessionRef = offeredSessionRef(payload);
  return {
    digest: taskId,
    readerAttempt: homeAccess === 'memory-reader',
    homeAccess: homeAccess === 'memory-reader' ? 'memory-reader' : 'writer',
    egressEnabled: payload.egressPolicy !== undefined,
    requiredToolsets: [...(payload.requiredToolsets ?? [])],
    ...(payload.requiredSkills === undefined ? {} : { requiredSkills: [...payload.requiredSkills] }),
    strict: false,
    sealed: payload.sealing !== undefined,
    ...(sessionRef === undefined ? {} : { sessionRef }),
    ...(payload.limits?.maxDurationMs === undefined ? {} : { maxDurationMs: payload.limits.maxDurationMs }),
    ...(message === undefined ? {} : {
      message: {
        required: true,
        contentType: message.contentType,
        maxBytes: message.maxBytes,
      },
    }),
    ...(terminalProjection === undefined ? {} : {
      terminalProjection: {
        mode: terminalProjection.mode,
        ...(terminalProjection.mode === 'result-document' ? { contract: terminalProjection.contract } : {}),
      },
    }),
    ...(preparation === undefined ? {} : {
      preparation: {
        reference: preparation.reference,
        memoryMode: payload.agentMemory ?? 'none',
      },
    }),
  };
}

export async function handleSealedOffer(ctx: TaskRunnerContext, envelope: Envelope, admission: OfferAdmissionTiming): Promise<void> {
  const taskId = envelope.task_id!;
  if (offerAlreadyHandled(ctx, taskId) || ctx.sealedOpening.has(taskId)) return;
  const agentRef = (envelope.payload as { agentRef?: AgentRef }).agentRef;
  const sealedTasks = ctx.deps.sealedTasks;
  if (sealedTasks === undefined) {
    declineSealedOffer(ctx, taskId, admission, agentRef, 'sealed_key_unavailable');
    return;
  }
  ctx.sealedOpening.add(taskId);
  try {
    const opened = await sealedTasks.openOffer(envelope);
    if (!opened.ok) {
      declineSealedOffer(ctx, taskId, admission, agentRef, opened.code);
      return;
    }
    const payload = opened.offer.payload as AcceptedOfferPayload;
    if (payload.images !== undefined && !ctx.deps.advertisedCapabilities().includes(INPUT_IMAGES_CAPABILITY)) {
      declineStrict(ctx, taskId, admission, agentRef, { reason: 'this daemon does not advertise input-images', code: 'offer_capability_missing' }, true);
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
  const offerContext: HostOfferContext = host.beginOffer(taskId, {
    stage: 'receive',
    sendDecline: hostDeclineSender(ctx, taskId, admission),
  });
  const decline = ({ reason, retryable, code, runtimeUnavailable }: OfferDecline): void => {
    host.setRuntimeUnavailable(taskId, runtimeUnavailable);
    try {
      host.dispatchSync({
        type: 'admission.declined',
        taskId,
        atMs: Date.now(),
        stage: offerContext.stage,
        reason,
        retryable,
        ...(code === undefined ? {} : { code }),
      });
    } finally {
      host.setRuntimeUnavailable(taskId, undefined);
    }
  };
  const received = host.dispatchSync({
    type: 'offer.received',
    taskId,
    atMs: Date.now(),
    generation: offerContext.generation,
    offer: offerFactsFor(taskId, payload),
  });
  if (received.disposition !== 'applied' && received.task === undefined) {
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
    ctx.inFlightOffers.add(taskId);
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
      ctx.inFlightOffers.delete(taskId);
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
  if (terminalProjection?.mode === 'result-document') {
    if (unknownSdkResultContract(terminalProjection.contract)) {
      decline({ reason: `offer requires result contract ${terminalProjection.contract}, which this daemon does not implement`,
        retryable: false, code: 'result_contract_unknown' });
      return;
    }
    if (ctx.deps.tenantId === undefined || ctx.deps.agentResultMcpBin === undefined) {
      decline({ reason: 'offer requires a result document but this daemon cannot host the submit_result channel: it needs an Agent offer, an enrolled tenant and the SDK result helper', retryable: false });
      return;
    }
  }

  ctx.inFlightOffers.add(taskId);
  const blobAbort = new AbortController();
  const startupDeadline = Date.now() + (ctx.deps.startupTimeoutMs ?? 30_000);
  const startupTimer = setTimeout(() => blobAbort.abort(new Error('runtime startup deadline exceeded during admission/start')),
    ctx.deps.startupTimeoutMs ?? 30_000);
  startupTimer.unref?.();
  const admissionWithdrawn = (deadlineDecline: OfferDecline = { reason: 'runtime startup deadline exceeded', retryable: true }): boolean => {
    if (!blobAbort.signal.aborted) return false;
    const current = host.current(taskId);
    if (current?.phase === 'declined' || current?.terminal !== undefined) return true;
    if (current?.cancel.requested === true) {
      if (current.phase === 'claimed' || current.claim.journaled || current.claim.sent) return true;
      decline({ reason: 'cancelled before claim', retryable: false });
      return true;
    }
    decline(ctx.stoppingOffers ? { reason: 'daemon is shutting down', retryable: true } : deadlineDecline);
    return true;
  };
  ctx.inFlightBlobAborts.set(taskId, blobAbort);
  const held: OfferHeld = { owner: 'offer' };
  let executionScratch: ExecutionScratch | undefined;
  let reservedHome: string | undefined;
  const releaseReservation = (): void => {
    if (reservedHome === undefined) return;
    const remaining = ctx.homeReservations.get(reservedHome)! - 1;
    if (remaining === 0) ctx.homeReservations.delete(reservedHome);
    else ctx.homeReservations.set(reservedHome, remaining);
    reservedHome = undefined;
  };
  const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
  const reserveHome = (reservationKey: string): void => {
    ctx.homeReservations.set(reservationKey, (ctx.homeReservations.get(reservationKey) ?? 0) + 1);
    reservedHome = reservationKey;
    ctx.homeAdmissions.set(taskId, { reservationKey, sessionRef, settled });
  };
  const phase: OfferPhaseContext = {
    taskId, decline, admissionWithdrawn, admissionSignal: blobAbort.signal, startupDeadline, releaseReservation, reserveHome, admission,
  };
  const stage = (name: string): void => {
    host.setStage(taskId, name);
  };
  const stageSucceeded = (name: string): void => {
    host.dispatchSync({
      type: 'admission.stage',
      taskId,
      atMs: Date.now(),
      stage: name,
    });
  };
  try {
    const began = host.dispatchSync({ type: 'admission.begin', taskId, atMs: Date.now() });
    if (began.disposition !== 'applied' || began.task?.phase !== 'admitting') return;
    if (preparation !== undefined) stageSucceeded('preparation');

    stage('home');
    if (await reserveOfferHome(ctx, phase, agentRef, readerAttempt, sessionRef, homeAccess) === undefined) return;
    stageSucceeded('home');

    stage('limits');
    const offerLimits = admitOfferLimits(ctx, phase, payload, agentRef);
    if (offerLimits === undefined) return;
    stageSucceeded('limits');
    const { requiredToolsets, resolvedMcp, requiredSkills, resolvedSkills, localOptions } = offerLimits;

    stage('runtime');
    const runtime = await prepareOfferRuntime(ctx, phase, {
      acquireScratch: async () => {
        const scratch = await ctx.deps.scratchRoot.create();
        executionScratch = scratch;
        return scratch;
      },
      payload, agentRef, preparation, preparedMemorySelected, ordinaryMemoryMode, ordinaryMemoryMcp, messageRequirement, terminalProjection,
      readerAttempt, requiredToolsets, resolvedMcp, resolvedSkills, localOptions, blobAbort,
    });
    if (runtime === undefined) return;
    stageSucceeded('runtime');
    const { scratch, offered, pick, env, mcpEnv, mcpToolsetTools, mcpToolApprovals, prepared, projectedSkills, projectedSkillsRoot } = runtime;
    let taskMcpServers = runtime.taskMcpServers;

    stage('workspace');
    const workspace = await bindOfferWorkspace(ctx, phase, held, {
      agentRef, readerAttempt, sessionRef, homeAccess, homeBusyCode, pick, prepared, resourceFolders: runtime.resourceFolders, messageRequirement, terminalProjection,
      disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking,
    });
    if (workspace === undefined) return;
    stageSucceeded('workspace');
    const { agentBinding, sessionLease, workspaceDir, appliedAgentHomeProjection, readerMemoryBaseline } = workspace;

    stage('manifest');
    const sealed = await sealOfferManifest(ctx, phase, {
      agentBinding, agentRef, agentMemory, preparation, preparedMemorySelected, readerAttempt, sessionRef, env, mcpEnv,
      mcpToolsetTools, offered, pick, prepared, scratch, requiredToolsets, resolvedMcp, requiredSkills, projectedSkills, projectedSkillsRoot, workspaceDir, blobAbort,
      preparationLane, terminalProjection, disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking,
    });
    if (sealed === undefined) return;
    stageSucceeded('manifest');
    const { runtimeLaunch, manifest, preparedLaunch, preparedObservation, toolAuthorization } = sealed;

    const claimable = host.dispatchSync({ type: 'admission.claimable', taskId, atMs: Date.now() });
    if (claimable.disposition !== 'applied' || claimable.task?.phase !== 'claiming') return;

    stage('claim');
    const claimed = await claimOffer(ctx, phase, {
      agentBinding, agentRef, pick, scratch, manifest, preparedLaunch, blobAbort, payload, taskMcpServers, startupDeadline,
    });
    if (claimed === undefined) return;
    const { resolvedInstruction, images } = claimed;
    ({ taskMcpServers } = claimed);

    stage('start');
    await startOfferRuntime(ctx, phase, held, {
      agentBinding, sessionLease, ordinaryMemoryMode, ordinaryMemoryMcp, readerAttempt, sessionRef, env, mcpEnv, mcpToolsetTools, mcpToolApprovals, pick, prepared, scratch, manifest,
      preparedLaunch, runtimeLaunch, resolvedInstruction, images, taskMcpServers, blobAbort, startupDeadline, toolAuthorization,
      disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking, mediatedMcpServers: runtime.mediatedMcpServers,
      bindMcpPermissionContext: runtime.bindMcpPermissionContext, resourceFolders: workspace.resourceFolders,
      nativeArtifacts: localOptions.nativeArtifacts,
      projectedSkills: sealed.projectedSkills, projectedSkillsRoot: sealed.projectedSkillsRoot, scopedReader: sealed.scopedReader,
    }, {
      agentBinding, readerAttempt, pick, scratch, appliedAgentHomeProjection, readerMemoryBaseline, preparedObservation, toolAuthorization,
      workspaceDir, runtimeCwd: workspace.runtimeCwd, handoffWithoutAsking: workspace.handoffWithoutAsking, blobAbort, payload, messageRequirement, terminalProjection, resolvedMcp,
    });
  } finally {
    clearTimeout(startupTimer);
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
      ctx.homeAdmissions.delete(taskId);
      settle();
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
