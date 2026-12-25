// `handleOffer` stage: bind the Agent home.
import path from 'node:path';
import type { TerminalAgentHomeProjection } from '@byok-sdk/protocol';
import { AgentHomeBusyError, AgentHomeReaderRunMissingError, AgentHomeResolutionError, type AgentHomeExecutionBinding, type AgentHomeManager } from '../../agent-home.js';
import { digestAgentHomeMemory } from '../../agent-home-readers.js';
import { agyWorkspaceCwd } from '../../runtime-contract/workspace-cwd.js';
import type { RuntimeSessionLease } from '../../types.js';
import { PathMutationGateBusyError } from '../../util/path-mutation-gate.js';
import { AgentSessionHandoffMismatchError, type AgentSessionHandoff } from '../agent-session-handoff-store.js';
import { outboundErrorMessage } from '../outbound-error.js';
import { agentMessageOutbox } from './agent-message.js';
import { releaseHomeHolder, type TaskRunnerContext } from './context.js';
import type { OfferHeld, OfferRequest, OfferRuntime } from './offer.js';
import { projectReaderResourceFolders, reclaimReleasedReaderWorktrees } from './resource-worktrees.js';
import { errorMessage, type ActiveTask, type OfferPhaseContext } from './support.js';

export interface OfferWorkspaceInput extends Pick<OfferRequest, 'agentRef' | 'readerAttempt' | 'sessionRef' | 'homeAccess' | 'homeBusyCode'> {
  readonly pick: OfferRuntime['pick'];
  readonly resourceFolders: OfferRuntime['resourceFolders'];
  readonly prepared: OfferRuntime['prepared'];
  readonly disableNativeWriteTools: OfferRuntime['disableNativeWriteTools'];
  readonly withoutAsking: OfferRuntime['withoutAsking'];
  readonly messageRequirement: ActiveTask['messageRequirement'];
  readonly terminalProjection: ActiveTask['terminalProjection'];
}

/** Binds the Agent home for an admitted offer. */
export async function bindOfferWorkspace(ctx: TaskRunnerContext, phase: OfferPhaseContext, held: OfferHeld, input: OfferWorkspaceInput) {
  const { taskId, decline, releaseReservation } = phase;
  const { agentRef, readerAttempt, sessionRef, homeAccess, homeBusyCode, pick, messageRequirement, terminalProjection } = input;
  // A resumed reader runs again in the run directory whose validated run name
  // its session handoff recorded. `AgentHomeManager` derives the path from that
  // run name rather than taking a raw filesystem path override.
  let readerRunName: string | undefined;
  if (readerAttempt && sessionRef !== undefined) {
    try {
      const resolution = await ctx.deps.agentHome!.layout.resolve(agentRef);
      const recordedCwd = await ctx.deps.agentSessionHandoffs!.readerSessionCwd({
        agentRef: resolution.agentRef,
        sessionRef,
        runtimeId: pick.descriptor.id,
        home: resolution.canonicalHome,
      }, ctx.deps.adapters.map(adapter => adapter.descriptor.id));
      readerRunName = path.basename(recordedCwd);
    } catch (error) {
      decline({
        reason: `Agent session handoff mismatch: ${outboundErrorMessage(error)}`,
        retryable: error instanceof AgentHomeBusyError,
        ...(error instanceof AgentHomeBusyError ? { code: homeBusyCode }
          : error instanceof AgentSessionHandoffMismatchError ? { code: 'reader_session_unavailable' } : {}),
      });
      return;
    }
  }
  let agentBinding: AgentHomeExecutionBinding;
  try {
    // Typed so the code-facts index resolves this call (`flow.sdk.offer-home-admission`).
    const agentHome: AgentHomeManager = ctx.deps.agentHome!;
    agentBinding = await agentHome.acquireExecution(agentRef, {
      taskId,
      sessionRef,
      homeAccess,
      ...(readerRunName === undefined ? {} : { readerRunName }),
    });
    const baseLease = agentBinding.lease;
    const handoffs = ctx.deps.agentSessionHandoffs;
    if (handoffs !== undefined) {
      agentBinding = { ...agentBinding, lease: Object.freeze({ ...baseLease, release: async () => {
        await baseLease.release();
        void reclaimReleasedReaderWorktrees(ctx.deps.agentHome!, handoffs, agentRef.agentId);
      } }) };
    }
    held.agentBinding = agentBinding;
    const holder = ctx.homeHolders.get(taskId);
    if (holder !== undefined) holder.leaseAcquired = true;
    releaseReservation();
  } catch (error) {
    decline({
      reason: `Agent home admission failed: ${outboundErrorMessage(error)}`,
      retryable: error instanceof AgentHomeBusyError || !(error instanceof AgentHomeResolutionError),
      ...(error instanceof AgentHomeBusyError ? { code: homeBusyCode } : {}),
    });
    return;
  }

  const workspaceDir = agentBinding.lease.cwd;
  let resourceFolders: OfferWorkspaceInput['resourceFolders'] = [];
  let appliedAgentHomeProjection: TerminalAgentHomeProjection | undefined;
  let readerMemoryBaseline: ActiveTask['readerMemoryBaseline'];
  let sessionLease: RuntimeSessionLease | undefined;
  let recorded: AgentSessionHandoff | undefined;
  if (sessionRef !== undefined) {
    try {
      sessionLease = await input.prepared.operation.acquireSessionLease?.(sessionRef);
      if (sessionLease !== undefined) {
        const baseLease = agentBinding.lease, retainedSession = sessionLease;
        agentBinding = { ...agentBinding, lease: Object.freeze({ ...baseLease, release: async () => {
          await baseLease.release();
          await retainedSession.release();
        } }) };
        held.agentBinding = agentBinding;
      }
      recorded = await ctx.deps.agentSessionHandoffs!.requireMatch({
        agentRef: agentBinding.resolution.agentRef,
        sessionRef,
        runtimeId: pick.descriptor.id,
        home: agentBinding.resolution.canonicalHome,
        cwd: workspaceDir,
        ...(readerAttempt ? { homeAccess: 'memory-reader' as const } : {}),
      });
    } catch (error) {
      await agentBinding.lease.release().catch(() => {});
      held.agentBinding = undefined;
      releaseHomeHolder(ctx, taskId);
      decline({
        reason: `Agent session handoff mismatch: ${outboundErrorMessage(error)}`,
        retryable: error instanceof PathMutationGateBusyError || error instanceof AgentHomeBusyError,
        ...(error instanceof AgentHomeBusyError ? { code: homeBusyCode }
          : readerAttempt && error instanceof AgentSessionHandoffMismatchError ? { code: 'reader_session_unavailable' } : {}),
      });
      return;
    }
  }
  if (readerAttempt) {
    const fresh = sessionRef === undefined;
    try {
      await ctx.deps.agentHome!.prepareReaderRun(agentBinding, { fresh });
    } catch (error) {
      await agentBinding.lease.release().catch(() => {});
      held.agentBinding = undefined;
      releaseHomeHolder(ctx, taskId);
      decline({
        reason: error instanceof AgentHomeReaderRunMissingError
          ? `Agent session ${sessionRef} cannot resume: its reader run directory no longer exists`
          : `Agent reader run directory preparation failed: ${outboundErrorMessage(error)}`,
        retryable: error instanceof AgentHomeBusyError,
        ...(error instanceof AgentHomeBusyError ? { code: homeBusyCode }
          : error instanceof AgentHomeReaderRunMissingError ? { code: 'reader_session_unavailable' } : {}),
      });
      return;
    }
  }
  if (input.resourceFolders.length > 0) {
    try {
      resourceFolders = await projectReaderResourceFolders(workspaceDir, agentBinding.resolution.canonicalHome, input.resourceFolders);
    } catch {
      decline({ reason: 'Host resource folder or reader git worktree could not be prepared', retryable: false, code: 'unsupported_input' });
      return;
    }
  }
  // A runtime that binds resumed reader sessions to the first writable Git folder
  // declines before claim when that folder changes, so the Host starts fresh.
  const runtimeCwd = readerAttempt && pick.descriptor.readerCwdFollowsFirstGitWriteFolder === true
    ? agyWorkspaceCwd(workspaceDir, resourceFolders.filter(folder => folder.access === 'write').map(folder => folder.path))
    : undefined;
  if (recorded?.runtimeCwd !== undefined && recorded.runtimeCwd !== runtimeCwd) {
    decline({ reason: `Agent session ${sessionRef} cannot resume: its first Git write folder changed`, retryable: false, code: 'reader_session_unavailable' });
    return;
  }
  // Legacy handoffs predating explicit `withoutAsking` recording cannot safely resume on
  // runtimes that used to read the home's instructions implicitly.
  if (recorded !== undefined && recorded.withoutAsking === undefined && pick.descriptor.requiresWithoutAskingHandoffForResume === true) {
    decline({ reason: `Agent session ${sessionRef} cannot resume: it began before the SDK passed the instructions of the Agent home to Codex`, retryable: false, code: 'reader_session_unavailable' });
    return;
  }
  // A read-only turn sets its own limits again on each resume, and runtimes with no
  // persisted permission mode (`resumeIgnoresWithoutAsking`) keep resuming cleanly.
  if (recorded !== undefined && !input.disableNativeWriteTools && pick.descriptor.resumeIgnoresWithoutAsking !== true
    && (recorded.withoutAsking ?? true) !== input.withoutAsking) {
    decline({ reason: `Agent session ${sessionRef} cannot resume: the user has changed whether agents run without asking`, retryable: false, code: 'reader_session_unavailable' });
    return;
  }
  try {
    await ctx.deps.agentHome!.initializeExecution(agentBinding);
  } catch (error) {
    await agentBinding.lease.release().catch(() => {});
    held.agentBinding = undefined;
    decline({
      reason: `Agent home initialization failed: ${outboundErrorMessage(error)}`,
      retryable: error instanceof AgentHomeBusyError,
      ...(error instanceof AgentHomeBusyError ? { code: homeBusyCode } : {}),
    });
    return;
  }
  // Terminal evidence only (#318): an unreadable projection record must not
  // block an Attempt that ran before this evidence existed, so omit it.
  appliedAgentHomeProjection = await ctx.deps.agentHome!.readAppliedProjection(agentBinding).catch((error: unknown) => {
    console.warn(`[byok/client] Agent-home projection record is unreadable for ${taskId}; terminal evidence omits it: ${errorMessage(error)}`);
    return undefined;
  });
  // Evidence only (#317): the SDK does not make memory read-only. The
  // reader terminal compares this digest with one taken at the terminal.
  if (readerAttempt) {
    readerMemoryBaseline = { digest: await digestAgentHomeMemory(agentBinding.resolution.canonicalHome) };
  }
  if (messageRequirement !== undefined) {
    try {
      const outbox = await agentMessageOutbox(ctx, agentBinding.resolution.canonicalHome);
      ctx.pendingMessageTasks.set(taskId, {
        taskId,
        agentRef: agentBinding.resolution.agentRef,
        requirement: messageRequirement,
        outbox,
      });
    } catch (error) {
      await agentBinding.lease.release().catch(() => {});
      held.agentBinding = undefined;
      releaseHomeHolder(ctx, taskId);
      decline({ reason: `Agent message outbox initialization failed: ${outboundErrorMessage(error)}`, retryable: true });
      return;
    }
  }
  if (terminalProjection?.mode === 'result-document') {
    const context = ctx.resultContextByTask.get(taskId);
    if (context === undefined) {
      await agentBinding.lease.release().catch(() => {});
      held.agentBinding = undefined;
      releaseHomeHolder(ctx, taskId);
      decline({ reason: 'Agent result context was revoked before its Agent home was bound', retryable: true });
      return;
    }
    context.agentRef = agentBinding.resolution.agentRef;
  }
  // A read-only turn does not change what the session saved for the next turn that may write.
  const handoffWithoutAsking = recorded !== undefined && input.disableNativeWriteTools ? recorded.withoutAsking : input.withoutAsking;
  return { agentBinding, sessionLease, workspaceDir, runtimeCwd, handoffWithoutAsking, resourceFolders, appliedAgentHomeProjection, readerMemoryBaseline };
}
