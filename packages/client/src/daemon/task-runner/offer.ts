// `TaskRunner.handleOffer`: one offer from redelivery guard to active task
// (see ./support.ts for how a member module runs).
import type { ExecutionScratch } from '../retention/scratch.js';
import { offerSelectionViolation, unknownSdkResultContract, type PreparedAgentMemoryMode } from '@byok-sdk/protocol';
import { type AgentHomeExecutionBinding, type AgentRef } from '../../agent-home.js';
import type { OfferPhaseContext } from './support.js';
import { outboundErrorMessage } from '../outbound-error.js';
import { endMemoryStartWait, settleAgentMemoryCommitCopy } from './agent-memory.js';
import { homeAdmissions, hostDeclineSender, offeredPreparation, sameEgressPolicy, offeredAgentRef, offeredSessionRef, offeredHomeAccess, errorMessage } from './support.js';
import type { TaskRunner } from '../task-runner.js';
import type { AcceptedOfferPayload } from './deps.js';
import type { OfferDecline } from './support.js';
import { offerAlreadyHandled } from './offer-admission.js';
import { bindOfferWorkspace } from './offer-workspace.js';
import { sealOfferManifest, claimOffer, startOfferRuntime } from './offer-launch.js';
import type { OfferAdmissionTiming } from './offer-admission-timing.js';
import { hostFor, type HostOfferContext } from './host.js';
import type { OfferFactsV1 } from './state.js';

/** What the offer's `finally` releases. The stage that acquires a lease records it here at once, so a throw still releases it. */
export interface OfferHeld {
  owner: 'offer' | 'startup' | 'active';
  agentBinding?: AgentHomeExecutionBinding;
  /** This Attempt began a memory commit copy, so its lease release settles it first. */
  agentMemoryCommitCopy?: boolean;
}
export type OfferRequest = NonNullable<ReturnType<typeof readOfferRequest>>;
export type OfferLimits = NonNullable<ReturnType<TaskRunner['admitOfferLimits']>>;
export type OfferRuntime = NonNullable<Awaited<ReturnType<TaskRunner['prepareOfferRuntime']>>>;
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
    // The wire offer carries no digest; taskId is the runner's local idempotency key.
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

export async function handleOffer(
  this: TaskRunner,
  taskId: string,
  payload: AcceptedOfferPayload,
  admission: OfferAdmissionTiming,
): Promise<void> {
  // Redelivered offer for an already-active/finished
  // task: checked first, ahead of everything below — a redelivered
  // offer for a taskId this device already claimed/started, or
  // already finished, can never be "the first time" for it, so there is
  // nothing left to decide. Without this, the stalled-cursor long-poll
  // re-pull (see `ConnectionManager.dedupWatermark`) redelivering this
  // same offer while its first prepared operation is still in flight (or
  // well after it already succeeded) would start a SECOND adapter session
  // for the same task, orphaning the first.
  if (offerAlreadyHandled.call(this, taskId)) return;

  // #1099 S3: the reducer owns the offer/admission phase, the decline
  // decision and the per-task lifecycle from here through `admission.claimable`.
  // The IO stages below stay exactly where they were; each success/failure is
  // dispatched at the same boundary. The host keeps the state off TaskRunner's
  // private member surface (WeakMap) and serializes same-task events FIFO.
  const host = hostFor(this);
  const offerContext: HostOfferContext = host.beginOffer(taskId, {
    stage: 'receive',
    sendDecline: hostDeclineSender.call(this, taskId, admission),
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
  // The guard above already applied the reducer's dedup rule and the
  // ownership registries; O1 drops only an offer with no digest, and then
  // the offer ends here.
  if (received.disposition !== 'applied' && received.task === undefined) {
    host.endOffer(taskId);
    return;
  }

  const request = readOfferRequest.call(this, taskId, payload, admission, decline);
  if (request === undefined) return;
  const {
    agentRef, sessionRef, homeAccess, readerAttempt, homeBusyCode, preparation, agentMemory,
    preparedMemorySelected, ordinaryMemoryMode, ordinaryMemoryMcp,
  } = request;
  const preparationLane = this['deps'].inputPreparationLane;
  if (preparation !== undefined) {
    if (preparationLane === undefined) {
      // By name, not by reinterpretation. A daemon with no input-preparation
      // section holds no record this reference could mean, and running the
      // offer some other way would be running an Execution nobody counted.
      decline({ reason: 'this daemon is not configured for input preparation', retryable: false, code: 'preparation_lane_unconfigured' });
      return;
    }
    // BEFORE the first read. A restarted daemon reaches this line with a
    // store that nothing has opened yet, and an unopened store is not an
    // empty one — `get` refuses rather than answering `undefined`, so this
    // await is what turns a durable record back into a visible one.
    //
    // The redelivery guard above must hold across this await too. Without
    // the marker here, a second delivery of this offer under a new seq
    // passes the guard while this one waits, and then acts on a task this
    // delivery claims, starts or declines. The marker is released on both
    // exits and added again below, with no await in between.
    this['inFlightOffers'].add(taskId);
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
      this['inFlightOffers'].delete(taskId);
      endMemoryStartWait.call(this, taskId);
    }
    if (preparationLane.store.get(preparation.reference) === undefined) {
      decline({ reason: 'no preparation record under this reference on this device', retryable: false, code: 'preparation_not_found' });
      return;
    }
  }
  const messageRequirement = payload.messageEgress;
  const terminalProjection = payload.terminalProjection;
  if (payload.egressPolicy !== undefined) {
    if (this['deps'].agentEgressPolicy === undefined || !sameEgressPolicy(this['deps'].agentEgressPolicy, payload.egressPolicy)) {
      decline({ reason: 'Agent egress offer policy is not exactly enabled by this daemon', retryable: false });
      return;
    }
  }
  if (messageRequirement !== undefined && ((preparation === undefined && this['deps'].agentMessageMcpBin === undefined) || this['deps'].tenantId === undefined)) {
    decline({ reason: 'required Agent message egress is unavailable on this daemon', retryable: false });
    return;
  }
  if (terminalProjection?.mode === 'result-document') {
    // Fail closed: a `bot-turn-outcome.*` contract this build does not implement would run without its rules, so the
    // daemon declines it before any claim instead of checking the schema alone.
    if (unknownSdkResultContract(terminalProjection.contract)) {
      decline({ reason: `offer requires result contract ${terminalProjection.contract}, which this daemon does not implement`,
        retryable: false, code: 'result_contract_unknown' });
      return;
    }
    if (this['deps'].tenantId === undefined || this['deps'].agentResultMcpBin === undefined) {
      decline({ reason: 'offer requires a result document but this daemon cannot host the submit_result channel: it needs an Agent offer, an enrolled tenant and the SDK result helper', retryable: false });
      return;
    }
  }

  this['inFlightOffers'].add(taskId);
  const blobAbort = new AbortController();
  const startupDeadline = Date.now() + (this['deps'].startupTimeoutMs ?? 30_000);
  const startupTimer = setTimeout(() => blobAbort.abort(new Error('runtime startup deadline exceeded during admission/start')),
    this['deps'].startupTimeoutMs ?? 30_000);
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
    decline(this['stoppingOffers'] ? { reason: 'daemon is shutting down', retryable: true } : deadlineDecline);
    return true;
  };
  this['inFlightBlobAborts'].set(taskId, blobAbort);
  // The one owner of the offer's leases, pin, and contexts at each moment.
  // Each change of owner happens on the same synchronous path as the
  // startup registration or the active handoff it names.
  const held: OfferHeld = { owner: 'offer' };
  let executionScratch: ExecutionScratch | undefined;
  let reservedHome: string | undefined;
  const releaseReservation = (): void => {
    if (reservedHome === undefined) return;
    const remaining = this['homeReservations'].get(reservedHome)! - 1;
    if (remaining === 0) this['homeReservations'].delete(reservedHome);
    else this['homeReservations'].set(reservedHome, remaining);
    reservedHome = undefined;
  };
  const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
  const reserveHome = (reservationKey: string): void => {
    this['homeReservations'].set(reservationKey, (this['homeReservations'].get(reservationKey) ?? 0) + 1);
    reservedHome = reservationKey;
    const admissions = homeAdmissions.get(this) ?? new Map();
    homeAdmissions.set(this, admissions.set(taskId, { reservationKey, sessionRef, settled }));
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
    // Checkpoint 1 passed. O3 moves received -> admitting; if the reducer
    // already settled the offer while preparation was opening, O3 drops and
    // no later stage runs for a task it has settled.
    const began = host.dispatchSync({ type: 'admission.begin', taskId, atMs: Date.now() });
    if (began.disposition !== 'applied' || began.task?.phase !== 'admitting') return;
    if (preparation !== undefined) stageSucceeded('preparation');

    stage('home');
    if (await this['reserveOfferHome'](phase, agentRef, readerAttempt, sessionRef, homeAccess) === undefined) return;
    stageSucceeded('home');

    stage('limits');
    const offerLimits = this['admitOfferLimits'](phase, payload, agentRef);
    if (offerLimits === undefined) return;
    stageSucceeded('limits');
    const { requiredToolsets, resolvedMcp, requiredSkills, resolvedSkills, localOptions } = offerLimits;

    stage('runtime');
    const runtime = await this['prepareOfferRuntime'](phase, {
      acquireScratch: async () => {
        const scratch = await this['deps'].scratchRoot.create();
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
    const workspace = await bindOfferWorkspace.call(this, phase, held, {
      agentRef, readerAttempt, sessionRef, homeAccess, homeBusyCode, pick, prepared, resourceFolders: runtime.resourceFolders, messageRequirement, terminalProjection,
      disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking,
    });
    if (workspace === undefined) return;
    stageSucceeded('workspace');
    const { agentBinding, sessionLease, workspaceDir, appliedAgentHomeProjection, readerMemoryBaseline } = workspace;

    stage('manifest');
    const sealed = await sealOfferManifest.call(this, phase, {
      agentBinding, agentRef, agentMemory, preparation, preparedMemorySelected, readerAttempt, sessionRef, env, mcpEnv,
      mcpToolsetTools, offered, pick, prepared, scratch, requiredToolsets, resolvedMcp, requiredSkills, projectedSkills, projectedSkillsRoot, workspaceDir, blobAbort,
      preparationLane, terminalProjection, disableNativeWriteTools: runtime.disableNativeWriteTools, withoutAsking: runtime.withoutAsking,
    });
    if (sealed === undefined) return;
    stageSucceeded('manifest');
    const { runtimeLaunch, manifest, preparedLaunch, preparedObservation, toolAuthorization } = sealed;

    // The manifest/pin are done, so the reducer records the claim
    // precondition. A cancel/shutdown/terminal selected while the manifest
    // was in flight drops C1 and the claim path never runs.
    const claimable = host.dispatchSync({ type: 'admission.claimable', taskId, atMs: Date.now() });
    if (claimable.disposition !== 'applied' || claimable.task?.phase !== 'claiming') return;

    stage('claim');
    const claimed = await claimOffer.call(this, phase, {
      agentBinding, agentRef, pick, scratch, manifest, preparedLaunch, blobAbort, payload, taskMcpServers, startupDeadline,
    });
    if (claimed === undefined) return;
    const { resolvedInstruction, images } = claimed;
    ({ taskMcpServers } = claimed);

    stage('start');
    await startOfferRuntime.call(this, phase, held, {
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
        // Startup release must succeed. The startup owner releases the
        // leases and the preparation pin only after the disposal receipt
        // and the terminal commit. A failed release keeps the owner, and
        // StartupOwnership retries it.
        // A startup owner never became active, so its memory calls fail
        // closed. A runtime may drain pending memory calls in close(): revoke
        // and wake them before disposal can await them.
        this['revokeAgentMemoryContext'](taskId);
        this['revokeHostToolsetContexts'](taskId);
        endMemoryStartWait.call(this, taskId);
        await this['startupOwnership'].dispose(taskId);
      }
      if (held.owner === 'offer') {
        // Offer release is best effort. The offer never became an
        // Execution: it declined, failed, threw, or was cancelled before
        // `start()` published a session. Each early exit already released
        // its leases before it declined or failed; these calls only cover
        // a throw, and each release is idempotent. The nonces minted for
        // its would-be children die with it.
        this['pendingMessageTasks'].delete(taskId);
        this['revokeAgentMessageContext'](taskId);
        this['revokeAgentResultContext'](taskId);
        this['revokeAgentMemoryContext'](taskId);
        this['deleteHostToolsetContexts'](taskId);
        if (held.agentMemoryCommitCopy === true && held.agentBinding !== undefined) {
          await settleAgentMemoryCommitCopy.call(this, taskId, held.agentBinding.lease);
        }
        await held.agentBinding?.lease.release().catch(() => {});
        await this['releasePreparationPin'](taskId);
      }
      // An active task's Session owns the runtime launch. The projection
      // holds env or IPC references, not the key, so removing it does not
      // revoke a credential. Its cleanup timing for a retained startup
      // stays unchanged here.
      if (held.owner === 'offer' && executionScratch !== undefined) {
        try { await executionScratch.release(); }
        catch (error) {
          this['deps'].scratchRoot?.abandon(executionScratch.token);
          this['deps'].onOfferScratchDisposalFailure?.({ taskId, reason: 'offer scratch disposal did not complete' });
          throw error;
        }
      }
    } finally {
      this['inFlightBlobAborts'].delete(taskId);
      this['inFlightOffers'].delete(taskId);
      endMemoryStartWait.call(this, taskId);
      this['deviceTaskReservations'].delete(taskId);
      this['claimedExecutorIds'].delete(taskId);
      homeAdmissions.get(this)?.delete(taskId);
      settle();
    }
  }
}

function readOfferRequest(
  this: TaskRunner,
  taskId: string,
  payload: AcceptedOfferPayload,
  admission: OfferAdmissionTiming,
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
  // Every offer past this point is bound to exactly one Agent, so a decline
  // from here carries it on the wire.
  const agentRef: AgentRef = offeredRef;
  hostFor(this).setAgentRef(taskId, agentRef);
  const homeAccess = offeredHomeAccess(payload);
  // The selection rules run before any native-sessions support check, so
  // `native_sessions_unsupported` never hides a selection violation
  // (docs/protocol.md §3.2 "Order on the device"). Rule 3 already declined a
  // native-sessions offer without an explicit Pi target.
  const violation = offerSelectionViolation(payload);
  if (violation !== undefined) {
    decline({ reason: violation.message, retryable: false, code: violation.rule });
    return;
  }
  if (payload.nativeSessions !== undefined && (this['deps'].nativeSessions === undefined
    || !this['deps'].advertisedCapabilities?.().includes('native-sessions'))) {
    decline({ reason: 'native_sessions_unsupported', retryable: false, code: 'native_sessions_unsupported' });
    return;
  }
  if (this['deps'].agentHome === undefined || this['deps'].agentSessionHandoffs === undefined) {
    decline({ reason: 'Agent offer requires the SDK-owned agent-home-contract layout and handoff store', retryable: false });
    return;
  }
  const sessionRef = offeredSessionRef(payload);
  const readerAttempt = homeAccess === 'memory-reader';
  const homeBusyCode = readerAttempt ? 'agent_home_reader_busy' : 'agent_home_writer_busy';
  // The prepared lane is selected by the presence of this value and nothing
  // else. Absent for every ordinary offer, so every branch below that does
  // not mention it behaves exactly as it did before this lane existed.
  const preparation = offeredPreparation(payload);
  if (payload.agentMemoryCommit !== undefined && this['deps'].agentMemoryCommit === undefined) {
    decline({ reason: 'this daemon has no proven strict memory backend', retryable: false, code: 'agent_memory_commit_unavailable' });
    return;
  }
  const offeredMemory = payload.agentMemory;
  // The decoder refuses both `*-if-admitted` values for prepared offers, so this view is exact there.
  const agentMemory = offeredMemory === 'read-if-admitted' || offeredMemory === 'read-write-if-admitted'
    ? undefined
    : offeredMemory;
  const preparedMemorySelected = preparation !== undefined && agentMemory !== 'none';
  // An ordinary Agent offer may select its own memory (#614). Absent keeps the
  // daemon admission: a writer `read-write`, a reader `read`, and `off` none.
  // An explicit selection is never changed to a smaller one, except
  // `read-if-admitted` and `read-write-if-admitted`, which run as `read` and
  // `read-write` when admitted and else `none` (#815, #833). Admission is read
  // once here; the runtime binding uses this answer.
  const ordinaryMemory = preparation === undefined ? offeredMemory : undefined;
  const memoryAdmitted = this['agentMemoryMcpAdmitted']();
  if ((ordinaryMemory === 'read' || ordinaryMemory === 'read-write') && !memoryAdmitted) {
    decline({ reason: 'this daemon does not admit the Agent memory MCP', retryable: false, code: 'agent_memory_unavailable' });
    return;
  }
  const ordinaryMemoryMode: PreparedAgentMemoryMode = ordinaryMemory === 'read-if-admitted'
    ? (memoryAdmitted ? 'read' : 'none')
    : ordinaryMemory === 'read-write-if-admitted'
      ? (memoryAdmitted ? 'read-write' : 'none')
      : ordinaryMemory ?? (this['deps'].agentMemoryMcp === 'off' ? 'none' : readerAttempt ? 'read' : 'read-write');
  const ordinaryMemoryMcp = ordinaryMemoryMode !== 'none' && memoryAdmitted;
  return {
    agentRef, sessionRef, homeAccess, readerAttempt, homeBusyCode, preparation, agentMemory,
    preparedMemorySelected, ordinaryMemoryMode, ordinaryMemoryMcp,
  } as const;
}
