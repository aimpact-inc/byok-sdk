// `handleOffer` stage: bind the Agent home
// (see ./support.ts for how a member module runs).
import type { TerminalAgentHomeProjection } from '@byok-sdk/protocol';
import { AgentHomeBusyError, AgentHomeReaderRunMissingError, AgentHomeResolutionError, type AgentHomeExecutionBinding, type AgentHomeManager } from '../../agent-home.js';
import { digestAgentHomeMemory } from '../../agent-home-readers.js';
import type { ActiveTask, OfferPhaseContext } from './support.js';
import { outboundErrorMessage } from '../outbound-error.js';
import { errorMessage } from './support.js';
import type { TaskRunner } from '../task-runner.js';
import type { OfferHeld, OfferRequest, OfferRuntime } from './offer.js';
import type { RuntimeSessionLease } from '../../types.js';
import { projectReaderResourceFolders, reclaimReleasedReaderWorktrees } from './resource-worktrees.js';
import { PathMutationGateBusyError } from '../../util/path-mutation-gate.js';
import { AgentSessionHandoffMismatchError, type AgentSessionHandoff } from '../agent-session-handoff-store.js';
import { agyWorkspaceCwd } from '../../adapters/antigravity/workspace-cwd.js';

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
export async function bindOfferWorkspace(this: TaskRunner, phase: OfferPhaseContext, held: OfferHeld, input: OfferWorkspaceInput) {
  const { taskId, decline, releaseReservation } = phase;
  const { agentRef, readerAttempt, sessionRef, homeAccess, homeBusyCode, pick, messageRequirement, terminalProjection } = input;
  // A resumed reader runs again in the run directory its session handoff
  // recorded. The ledger lives in the home, so it is found by sessionRef.
  let readerRunDirectory: string | undefined;
  if (readerAttempt && sessionRef !== undefined) {
    try {
      const resolution = await this['deps'].agentHome!.layout.resolve(agentRef);
      readerRunDirectory = await this['deps'].agentSessionHandoffs!.readerSessionCwd({
        agentRef: resolution.agentRef,
        sessionRef,
        runtimeId: pick.descriptor.id,
        home: resolution.canonicalHome,
      }, this['deps'].adapters.map(adapter => adapter.descriptor.id));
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
    const agentHome: AgentHomeManager = this['deps'].agentHome!;
    agentBinding = await agentHome.acquireExecution(agentRef, {
      taskId,
      sessionRef,
      homeAccess,
      ...(readerRunDirectory === undefined ? {} : { runDirectory: readerRunDirectory }),
    });
    const baseLease = agentBinding.lease;
    const handoffs = this['deps'].agentSessionHandoffs;
    if (handoffs !== undefined) {
      agentBinding = { ...agentBinding, lease: Object.freeze({ ...baseLease, release: async () => {
        await baseLease.release();
        void reclaimReleasedReaderWorktrees(this['deps'].agentHome!, handoffs, agentRef.agentId);
      } }) };
    }
    held.agentBinding = agentBinding;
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
      recorded = await this['deps'].agentSessionHandoffs!.requireMatch({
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
      await this['deps'].agentHome!.prepareReaderRun(agentBinding, { fresh });
    } catch (error) {
      await agentBinding.lease.release().catch(() => {});
      held.agentBinding = undefined;
      // A busy run directory (a redelivered task found a directory it
      // cannot reuse) may clear; every other failure is permanent.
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
  // agy resumes only in the cwd its session saved, and that cwd follows the
  // first Git write folder. A changed one declines before claim, so the Host
  // starts the thread fresh instead of failing every resume at start.
  const runtimeCwd = readerAttempt && pick.descriptor.id === 'agy'
    ? agyWorkspaceCwd(workspaceDir, resourceFolders.filter(folder => folder.access === 'write').map(folder => folder.path))
    : undefined;
  if (recorded?.runtimeCwd !== undefined && recorded.runtimeCwd !== runtimeCwd) {
    decline({ reason: `Agent session ${sessionRef} cannot resume: its first Git write folder changed`, retryable: false, code: 'reader_session_unavailable' });
    return;
  }
  // Before this value was recorded, Codex read the home's AGENTS.md itself. It now withdraws those instructions on a
  // resume, and takes the ones that the SDK passes only when it next compacts the thread.
  if (recorded !== undefined && recorded.withoutAsking === undefined && pick.descriptor.id === 'codex') {
    decline({ reason: `Agent session ${sessionRef} cannot resume: it began before the SDK passed the instructions of the Agent home to Codex`, retryable: false, code: 'reader_session_unavailable' });
    return;
  }
  // A read-only turn sets its own limits again on each resume, and Pi has no permission mode to keep.
  if (recorded !== undefined && !input.disableNativeWriteTools && pick.descriptor.id !== 'pi'
    && (recorded.withoutAsking ?? true) !== input.withoutAsking) {
    decline({ reason: `Agent session ${sessionRef} cannot resume: the user has changed whether agents run without asking`, retryable: false, code: 'reader_session_unavailable' });
    return;
  }
  try {
    await this['deps'].agentHome!.initializeExecution(agentBinding);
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
  appliedAgentHomeProjection = await this['deps'].agentHome!.readAppliedProjection(agentBinding).catch((error: unknown) => {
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
      const outbox = await this['agentMessageOutbox'](agentBinding.resolution.canonicalHome);
      this['pendingMessageTasks'].set(taskId, {
        taskId,
        agentRef: agentBinding.resolution.agentRef,
        requirement: messageRequirement,
        outbox,
      });
    } catch (error) {
      await agentBinding.lease.release().catch(() => {});
      held.agentBinding = undefined;
      decline({ reason: `Agent message outbox initialization failed: ${outboundErrorMessage(error)}`, retryable: true });
      return;
    }
  }
  if (terminalProjection?.mode === 'result-document') {
    try {
      const store = await this['agentResultStore'](agentBinding.resolution.canonicalHome);
      const context = this['resultContextByTask'].get(taskId);
      if (context === undefined) throw new Error('the task result context was revoked before its Agent home was bound');
      context.store = store;
      context.agentRef = agentBinding.resolution.agentRef;
    } catch (error) {
      await agentBinding.lease.release().catch(() => {});
      held.agentBinding = undefined;
      decline({ reason: `Agent result store initialization failed: ${outboundErrorMessage(error)}`, retryable: true });
      return;
    }
  }
  // A read-only turn does not change what the session saved for the next turn that may write.
  const handoffWithoutAsking = recorded !== undefined && input.disableNativeWriteTools ? recorded.withoutAsking : input.withoutAsking;
  return { agentBinding, sessionLease, workspaceDir, runtimeCwd, handoffWithoutAsking, resourceFolders, appliedAgentHomeProjection, readerMemoryBaseline };
}
