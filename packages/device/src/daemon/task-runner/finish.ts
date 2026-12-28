// `TaskRunner` members that fail and finish a task and settle its terminal.
//
// `decideDevice` (`./device-machine.ts`) owns first-terminal-wins (`ReportFixed`),
// `ending` open-work tracking (`worker_and_answer` -> `answer` / `worker` -> `ended`),
// and effect ordering (`persist` -> `revoke_tools` -> `send(settle)` / `stop_worker` ->
// `release_workspace`). This module installs the IO handlers on `TaskRunnerHost`.
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import type { AgentRef } from '../../agent-home.js';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { isRuntimeDisposalFailure } from '@byok-sdk/platform/internal';
import { DAEMON_TASK_FAILURE } from '../task-failure.js';
import { terminalIdentity } from '../terminal-identity.js';
import { quiesceAgentMemory, revokeAgentMemoryContext } from './agent-memory.js';
import { DEFAULT_SHUTDOWN_INTERRUPT_TIMEOUT_MS } from '@byok-sdk/kernel/internal';
import {
  expectHomeRelease,
  releaseHomeHolder,
  revokeAgentMessageContext,
  revokeAgentResultContext,
  waitHomeChange,
  type TaskRunnerContext,
} from './context.js';
import { executionReport } from '@byok-sdk/kernel';
import type { HostTerminalIntent, TaskRunnerHost, TerminalCause, TerminalKind } from './host.js';
import { deleteHostToolsetContexts, revokeHostToolsetContexts } from './mcp-contexts.js';
import {
  closingReply,
  errorMessage,
  executionTerminalOf,
  raceSettleFirst,
  taskTearingDown,
  type ActiveTask,
  type ClaimedAgentFailureContext,
} from './support.js';
import {
  agentTerminalPayload,
  persistAgentTerminalEvidence,
  preparedObservationPayload,
  reportAgentTerminalEvidenceFailure,
  retryAgentTerminalEvidence,
  terminalInferenceUsagePayload,
} from './terminal-evidence.js';

/** The IO half of one terminal decision; `decideDevice` owns the state machine. */
export interface TerminalPlan {
  readonly kind: TerminalKind;
  readonly cause: TerminalCause;
  readonly reason?: string;
  readonly retryable?: boolean;
  /** Optional pre-close interrupt step (used by cancel, shutdown and teardown). */
  readonly interrupt?: () => Promise<void>;
  /** Evidence persistence and exact wire envelope construction. */
  readonly prepare: () => Promise<Envelope>;
}

function markWorkerStoppedFailed(
  ctx: TaskRunnerContext,
  host: TaskRunnerHost,
  taskId: string,
  intent: HostTerminalIntent | undefined,
  error: unknown,
): void {
  expectHomeRelease(ctx, taskId, false);
  if (intent !== undefined) intent.workerStoppedFailed = true;
  host.rejectTerminal(taskId, error);
}

const SEMANTIC_TERMINAL_RETRY_DELAY_MS = 25;

/** Clears any retained `turn_end` semantic terminal and cancels its retry timer. */
export function clearPendingSemanticTerminal(active: ActiveTask | undefined): void {
  const pending = active?.pendingSemanticTerminal;
  if (pending === undefined) return;
  if (pending.retryTimer !== undefined) {
    clearTimeout(pending.retryTimer);
    pending.retryTimer = undefined;
  }
  active!.pendingSemanticTerminal = undefined;
}

/** Shared `task.fail` plan builder for active semantic failures. */
export function semanticFailPlan(
  ctx: TaskRunnerContext,
  active: ActiveTask,
  reason: string,
  retryable: boolean,
  failure = DAEMON_TASK_FAILURE,
): TerminalPlan {
  return {
    kind: 'failed',
    cause: 'failed',
    reason,
    retryable,
    prepare: async () => {
      await persistAgentTerminalEvidence(ctx, active, 'failed', reason);
      return createEnvelope('task.fail', {
        reason,
        retryable,
        failure,
        ...terminalInferenceUsagePayload(ctx, active),
        ...preparedObservationPayload(active),
        ...agentTerminalPayload(active),
      }, { taskId: active.taskId });
    },
  };
}

/** True when a terminal intent stalled on prepare/send, worker interrupt/close, worker_stopped persist, or journal commit. */
export function hasRetryableTerminalFailure(intent: HostTerminalIntent | undefined): boolean {
  return intent?.sendFailed === true
    || intent?.interruptFailed === true
    || intent?.closeFailed === true
    || intent?.workerStoppedFailed === true
    || intent?.commitFailed === true;
}

export async function interruptBounded(ctx: TaskRunnerContext, active: ActiveTask, drainEvents = true, capMs?: number): Promise<void> {
  const configuredMs = ctx.deps.shutdownInterruptTimeoutMs ?? DEFAULT_SHUTDOWN_INTERRUPT_TIMEOUT_MS;
  const timeoutMs = capMs === undefined ? configuredMs : Math.min(configuredMs, capMs);
  const deadline = Date.now() + timeoutMs;
  if (active.memoryLane?.cancellation === 'await-rpc-abort-or-process-exit') await active.session.interrupt();
  else await raceSettleFirst(() => active.session.interrupt(), timeoutMs);
  // Close drains native stdio even if an ACK arrived before final usage, or
  // the adapter never supplies turn_end. Retain this SAME receipt for finish
  // to await/retry; a deadline is never proof of disposal.
  closeActiveSession(active);
  if (drainEvents) {
    if (Date.now() < deadline) {
      await Promise.race([active.eventPump ?? Promise.resolve(),
        new Promise<void>(resolve => setImmediate(resolve))]);
    }
  }
}

/** Shared cancellation IO plan for active tasks (live cancel and cancel queued behind `worker_started`). */
export function activeCancelPlan(ctx: TaskRunnerContext, active: ActiveTask, reason: string | undefined): TerminalPlan {
  return {
    kind: 'cancelled',
    cause: 'cancelled',
    reason,
    retryable: false,
    interrupt: async () => {
      active.blobAbort.abort();
      await interruptBounded(ctx, active);
    },
    prepare: async () => {
      await persistAgentTerminalEvidence(ctx, active, 'cancelled', reason);
      return createEnvelope('task.cancelled', {
        reason, ...terminalInferenceUsagePayload(ctx, active), ...agentTerminalPayload(active),
      }, { taskId: active.taskId });
    },
  };
}

export function terminalEffectsHost(ctx: TaskRunnerContext): TaskRunnerHost {
  const host = ctx.host;
  if (ctx.terminalEffectsInstalled) return host;
  ctx.terminalEffectsInstalled = true;

  const activeOf = (taskId: string): ActiveTask | undefined => ctx.tasks.get(taskId);

  host.registerHandler('revoke_tools', (_effect, context) => {
    const { taskId } = context;
    revokeHostToolsetContexts(ctx, taskId);
    revokeAgentMessageContext(ctx, taskId);
    host.clearMessageCompletion(taskId);
    expectHomeRelease(ctx, taskId, true);
    const active = activeOf(taskId);
    if (active !== undefined) {
      active.acceptedMessageDisposition = undefined;
      active.pendingRejectedApproval = undefined;
      clearPendingSemanticTerminal(active);
    }
    active?.mcpObservations?.close();
    active?.batcher.stop();
    active?.messageDraft?.stop();
    // A cancel queued while `worker_started` persisted had no active task at
    // enqueue time; once `worker_started` installs `active`, bind the full
    // active cancel plan before `stop_worker` and `send(settle)` execute.
    if (
      active !== undefined
      && host.terminalIntent(taskId) === undefined
      && context.execution !== null
      && executionReport(context.execution)?.kind === 'cancelled'
    ) {
      const cancelReason = context.meta.cancelReason ?? host.offerCancelReason(taskId);
      beginTerminal(ctx, active, activeCancelPlan(ctx, active, cancelReason));
    }
    host.drainTaskApprovals(taskId, (approvalId, reason) => {
      try {
        ctx.deps.approvalRegistry.resolve(approvalId, 'reject', reason, 'fail-closed');
      } catch {
        // Already resolved (for example by the decision that triggered this terminal).
      }
    });
  });

  host.registerHandler('send', (effect, context) => {
    if (effect.kind !== 'send' || effect.message.kind !== 'settle') return undefined;
    const { taskId } = context;
    const intent = host.terminalIntent(taskId);
    if (intent === undefined) return undefined;
    if (intent.envelopeSent === true) return undefined;
    const reportKind = effect.message.report.kind;
    return (async () => {
      try {
        const ready = intent.envelope ?? await intent.plan.prepare();
        intent.envelope = ready;
        ctx.deps.send(ready);
        intent.envelopeSent = true;
        intent.sendFailed = false;
      } catch (error) {
        expectHomeRelease(ctx, taskId, false);
        intent.sendFailed = true;
        host.rejectTerminal(taskId, error);
        return { abortRemainingEffects: true };
      }
      // For `cancelled`, `send(settle)` runs after `worker_stopped` and immediately
      // before `release_workspace`. Hold workspace release until the durable journal
      // commit succeeds; a failed commit keeps ownership for `retryTerminalFinalization`.
      if (reportKind === 'cancelled') {
        try {
          await ctx.deps.awaitTerminalCommit?.(taskId);
          intent.commitFailed = false;
        } catch {
          expectHomeRelease(ctx, taskId, false);
          intent.commitFailed = true;
          host.settleTerminal(taskId, false);
          return { abortRemainingEffects: true };
        }
      }
      return undefined;
    })();
  });

  host.registerHandler('stop_worker', (_effect, context) => {
    const { taskId } = context;
    const active = activeOf(taskId);
    if (active === undefined) return undefined;
    const intent = host.terminalIntent(taskId);
    const report = context.execution === null ? null : executionReport(context.execution);
    return (async () => {
      // On cancel, interrupt runs before close so `task.cancelled` waits for the
      // worker-stopped proof (`device.json`). On close-only retry, interrupt already succeeded.
      if (report?.kind === 'cancelled' && intent?.plan.interrupt !== undefined && (intent.closeFailed !== true || intent.interruptFailed === true)) {
        try {
          await intent.plan.interrupt();
          intent.interruptFailed = false;
        } catch (error) {
          expectHomeRelease(ctx, taskId, false);
          intent.interruptFailed = true;
          host.rejectTerminal(taskId, error);
          return { abortRemainingEffects: true };
        }
      }
      const closed = await awaitActiveSessionClose(ctx, active);
      if (!closed) {
        expectHomeRelease(ctx, taskId, false);
        if (intent !== undefined) intent.closeFailed = true;
        host.settleTerminal(taskId, false);
        return undefined;
      }
      if (intent !== undefined) intent.closeFailed = false;
      if (report?.kind !== 'cancelled') {
        try {
          await ctx.deps.awaitTerminalCommit?.(taskId);
          if (intent !== undefined) intent.commitFailed = false;
        } catch {
          expectHomeRelease(ctx, taskId, false);
          if (intent !== undefined) intent.commitFailed = true;
          host.settleTerminal(taskId, false);
          return undefined;
        }
      }
      return {
        completion: {
          input: { kind: 'worker_stopped' as const },
          onReject: (error) => {
            markWorkerStoppedFailed(ctx, host, taskId, intent, error);
          },
        },
      };
    })();
  });

  host.registerHandler('release_workspace', (_effect, context) => {
    const { taskId } = context;
    const active = activeOf(taskId);
    if (active === undefined) return undefined;
    const intent = host.terminalIntent(taskId);
    if (intent !== undefined) intent.workerStoppedFailed = false;
    return (async () => {
      const ok = await finishOnce(ctx, taskId, intent?.envelope);
      if (intent !== undefined) intent.finishOk = ok;
      host.settleTerminal(taskId, ok);
      host.endTask(taskId, true);
    })();
  });

  return host;
}

/**
 * Registers the first terminal plan for `active`. Must run BEFORE dispatching
 * the `decideDevice` input that enters `ending`, so `send(settle)` and
 * `stop_worker` find the plan. Returns the shared receipt.
 */
export function beginTerminal(ctx: TaskRunnerContext, active: ActiveTask, plan: TerminalPlan): Promise<boolean> {
  if (ctx.tasks.get(active.taskId) !== active) return Promise.resolve(true);
  active.mcpObservations?.close();
  const host = terminalEffectsHost(ctx);
  host.clearMessageCompletion(active.taskId);
  const receipt = host.beginTerminalIntent(active.taskId, plan).receipt;
  trackFinalization(ctx, active.taskId, receipt);
  return receipt;
}

/** Records the first terminal diagnostic boundary once the attempt settles. */
export function trackFinalization(ctx: TaskRunnerContext, taskId: string, receipt: Promise<boolean>): void {
  ctx.finalizationAttempts.set(taskId, receipt);
  const active = ctx.tasks.get(taskId);
  const settled = (): void => {
    if (ctx.finalizationAttempts.get(taskId) === receipt) ctx.finalizationAttempts.delete(taskId);
    const intent = ctx.host.terminalIntent(taskId);
    if (active !== undefined && intent?.envelope !== undefined) {
      publishExecutionRecord(ctx, active, intent.envelope);
    }
  };
  void receipt.then(settled, settled);
}

/**
 * Entry point for terminal callers (`completed` or `failed`). Dispatches the
 * selecting `DeviceInput` with a commit-bound `TerminalPlan` (`decideDevice`
 * enforces first-terminal-wins via `ReportFixed` only after `persist` commits).
 * Without a plan, joins the in-flight receipt or retries a failed barrier.
 */
export function settleSemanticTerminal(
  ctx: TaskRunnerContext,
  active: ActiveTask,
  plan?: TerminalPlan,
): Promise<boolean> {
  if (ctx.tasks.get(active.taskId) !== active) return Promise.resolve(true);
  const host = terminalEffectsHost(ctx);
  const current = host.current(active.taskId);
  if (current === undefined) return finish(ctx, active.taskId);
  const intent = host.terminalIntent(active.taskId);
  const alreadyEnding = current.phase.phase === 'ending' || current.phase.phase === 'ended';
  if (!alreadyEnding && active.pendingRejectedApproval !== undefined) {
    const retained = active.pendingRejectedApproval;
    if (retained.inFlight !== undefined) return retained.inFlight;
    const receipt = host.dispatchTerminal(
      active.taskId,
      { kind: 'fail', reason: retained.reason, retryable: false },
      retained.plan,
    );
    retained.inFlight = receipt;
    trackFinalization(ctx, active.taskId, receipt);
    const clearInFlight = (): void => {
      if (retained.inFlight === receipt) retained.inFlight = undefined;
    };
    void receipt.then(clearInFlight, clearInFlight);
    return receipt;
  }
  if (plan === undefined) {
    const receipt = host.terminalReceipt(active.taskId);
    if (receipt !== undefined && host.terminalSettled(active.taskId) !== true) return receipt;
    if (hasRetryableTerminalFailure(intent)) {
      return retryTerminalFinalization(ctx, active.taskId);
    }
    if (alreadyEnding) return Promise.resolve(true);
    return finish(ctx, active.taskId);
  }
  if (alreadyEnding) {
    if (host.terminalSettled(active.taskId) === true && hasRetryableTerminalFailure(intent)) {
      return retryTerminalFinalization(ctx, active.taskId, true);
    }
    return host.terminalReceipt(active.taskId) ?? Promise.resolve(true);
  }
  if (current.phase.phase === 'running' || current.phase.phase === 'starting') {
    if (active.pendingSemanticTerminal !== undefined) {
      return retryPendingSemanticTerminal(ctx, active);
    }
    return dispatchSemanticPlan(ctx, active, plan);
  }
  return Promise.resolve(false);
}

function dispatchSemanticPlan(
  ctx: TaskRunnerContext,
  active: ActiveTask,
  plan: TerminalPlan,
): Promise<boolean> {
  const host = terminalEffectsHost(ctx);
  const input = plan.kind === 'complete'
    ? ({ kind: 'completed' } as const)
    : ({ kind: 'fail', reason: plan.reason ?? 'failed', retryable: plan.retryable === true } as const);
  const receipt = host.dispatchTerminal(active.taskId, input, plan);
  trackFinalization(ctx, active.taskId, receipt);
  return receipt;
}

/**
 * Retains and drives one semantic terminal plan from `turn_end` (`completed` or
 * semantic refusal `fail`, plus any required durable marker `beforePersist`).
 * If marker persistence or terminal `persist` rejects transiently, retains the
 * exact plan and arms a bounded retry timer instead of leaking into `pump`'s
 * runtime-boundary catch; `revoke_tools` clears both on commit.
 */
export async function commitOrRetrySemanticTerminal(
  ctx: TaskRunnerContext,
  active: ActiveTask,
  plan: TerminalPlan,
  beforePersist?: () => Promise<void>,
): Promise<void> {
  if (ctx.tasks.get(active.taskId) !== active) return;
  if (active.pendingRejectedApproval !== undefined) {
    clearPendingSemanticTerminal(active);
    await settleSemanticTerminal(ctx, active).catch(() => undefined);
    return;
  }
  const host = terminalEffectsHost(ctx);
  const current = host.current(active.taskId);
  if (current === undefined || current.phase.phase === 'ending' || current.phase.phase === 'ended') {
    clearPendingSemanticTerminal(active);
    return;
  }
  if (active.pendingSemanticTerminal === undefined) {
    active.pendingSemanticTerminal = {
      plan,
      ...(beforePersist === undefined ? {} : { beforePersist }),
    };
  }
  try {
    await retryPendingSemanticTerminal(ctx, active);
  } catch (err) {
    if (!taskTearingDown(ctx, active.taskId) && active.pendingSemanticTerminal !== undefined) {
      console.error(`[byok/client] semantic terminal persistence failed for task ${active.taskId}: ${errorMessage(err)}`);
    }
  }
}

/**
 * Drives an uncommitted `turn_end` semantic terminal, coalescing concurrent
 * callers and always rearming the bounded retry timer on rejection (for both
 * automatic retries and explicit `retryTerminalFinalization` / disposition
 * replay calls) unless the task has moved to shutdown, cancel, or commit.
 */
export function retryPendingSemanticTerminal(ctx: TaskRunnerContext, active: ActiveTask): Promise<boolean> {
  const pending = active.pendingSemanticTerminal;
  if (pending === undefined) return Promise.resolve(false);
  if (pending.retryTimer !== undefined) {
    clearTimeout(pending.retryTimer);
    pending.retryTimer = undefined;
  }
  if (pending.inFlight !== undefined) return pending.inFlight;
  const receipt = (async (): Promise<boolean> => {
    if (pending.beforePersist !== undefined) {
      await pending.beforePersist();
      if (ctx.tasks.get(active.taskId) !== active || active.pendingSemanticTerminal !== pending || taskTearingDown(ctx, active.taskId)) {
        return true;
      }
      if (active.pendingRejectedApproval !== undefined) {
        clearPendingSemanticTerminal(active);
        return settleSemanticTerminal(ctx, active);
      }
    }
    const host = terminalEffectsHost(ctx);
    const current = host.current(active.taskId);
    if (current === undefined) return finish(ctx, active.taskId);
    if (current.phase.phase === 'ending' || current.phase.phase === 'ended') {
      clearPendingSemanticTerminal(active);
      return host.terminalReceipt(active.taskId) ?? true;
    }
    return dispatchSemanticPlan(ctx, active, pending.plan);
  })();
  pending.inFlight = receipt;
  const onFulfilled = (): void => {
    if (pending.inFlight === receipt) pending.inFlight = undefined;
  };
  const onRejected = (): void => {
    if (pending.inFlight === receipt) pending.inFlight = undefined;
    if (
      ctx.tasks.get(active.taskId) === active
      && active.pendingSemanticTerminal === pending
      && !taskTearingDown(ctx, active.taskId)
    ) {
      schedulePendingSemanticTerminalRetry(ctx, active);
    }
  };
  void receipt.then(onFulfilled, onRejected);
  return receipt;
}

function schedulePendingSemanticTerminalRetry(ctx: TaskRunnerContext, active: ActiveTask): void {
  const pending = active.pendingSemanticTerminal;
  if (pending === undefined || pending.retryTimer !== undefined || ctx.stoppingOffers) return;
  if (ctx.tasks.get(active.taskId) !== active || taskTearingDown(ctx, active.taskId)) {
    clearPendingSemanticTerminal(active);
    return;
  }
  const timer = setTimeout(() => {
    if (pending.retryTimer === timer) pending.retryTimer = undefined;
    if (ctx.tasks.get(active.taskId) !== active || active.pendingSemanticTerminal !== pending || taskTearingDown(ctx, active.taskId)) {
      return;
    }
    void retryPendingSemanticTerminal(ctx, active).catch(() => undefined);
  }, SEMANTIC_TERMINAL_RETRY_DELAY_MS);
  timer.unref?.();
  pending.retryTimer = timer;
}

/** Re-drives only the failed send/revoke, close, or commit barrier; token and envelope bytes stay fixed. */
export function retryTerminalFinalization(ctx: TaskRunnerContext, taskId: string, force = false): Promise<boolean> {
  const host = terminalEffectsHost(ctx);
  const current = host.current(taskId);
  if (current === undefined) return Promise.resolve(true);
  const active = ctx.tasks.get(taskId);
  if (active !== undefined && current.phase.phase !== 'ending' && current.phase.phase !== 'ended') {
    if (active.pendingRejectedApproval !== undefined) return settleSemanticTerminal(ctx, active);
    if (active.pendingSemanticTerminal !== undefined) return retryPendingSemanticTerminal(ctx, active);
  }
  const intent = host.terminalIntent(taskId);
  if (intent === undefined) return Promise.resolve(false);
  if (!hasRetryableTerminalFailure(intent)) {
    return host.terminalReceipt(taskId) ?? Promise.resolve(true);
  }
  if (!force && host.terminalSettled(taskId) !== true) {
    return host.terminalReceipt(taskId) ?? Promise.resolve(true);
  }
  const receipt = host.retryTerminal(taskId);
  if (receipt !== undefined) {
    ctx.finalizationAttempts.set(taskId, receipt);
    void receipt.then(
      () => { if (ctx.finalizationAttempts.get(taskId) === receipt) ctx.finalizationAttempts.delete(taskId); },
      () => { if (ctx.finalizationAttempts.get(taskId) === receipt) ctx.finalizationAttempts.delete(taskId); },
    );
  }
  if (intent.sendFailed === true) {
    const retrySend = host.runInMailbox(taskId, async () => {
      try {
        const ready = intent.envelope ?? await intent.plan.prepare();
        intent.envelope = ready;
        ctx.deps.send(ready);
        intent.envelopeSent = true;
        intent.sendFailed = false;
      } catch (error) {
        expectHomeRelease(ctx, taskId, false);
        intent.sendFailed = true;
        host.rejectTerminal(taskId, error);
        return;
      }
      const latest = host.current(taskId);
      if (latest?.phase.phase === 'ending' && (latest.phase.open === 'worker_and_answer' || latest.phase.open === 'worker')) {
        void host.dispatchOrReject(taskId, { kind: 'stop_failed' });
        return;
      }
      try {
        await ctx.deps.awaitTerminalCommit?.(taskId);
        intent.commitFailed = false;
      } catch {
        expectHomeRelease(ctx, taskId, false);
        intent.commitFailed = true;
        host.settleTerminal(taskId, false);
        return;
      }
      const ok = await finishOnce(ctx, taskId, intent.envelope);
      intent.finishOk = ok;
      host.settleTerminal(taskId, ok);
      host.endTask(taskId, true);
    });
    return Promise.all([retrySend, receipt ?? Promise.resolve(true)]).then(([, ok]) => ok);
  }
  if (intent.interruptFailed === true || intent.closeFailed === true) {
    const retry = host.dispatch(taskId, { kind: 'stop_failed' });
    return Promise.all([retry, receipt ?? Promise.resolve(true)]).then(([, ok]) => ok);
  }
  if (intent.workerStoppedFailed === true) {
    // Interrupt and session close already succeeded; retry only `worker_stopped`
    // persistence and its follow-up effects without repeating disposal.
    const retryStopped = host.dispatch(taskId, { kind: 'worker_stopped' }).then(
      () => { intent.workerStoppedFailed = false; },
      (error) => {
        markWorkerStoppedFailed(ctx, host, taskId, intent, error);
      },
    );
    return Promise.all([retryStopped, receipt ?? Promise.resolve(true)]).then(([, ok]) => ok);
  }
  // Close already succeeded and the terminal envelope was already sent once; retry only commit + release.
  const retryCommit = host.runInMailbox(taskId, async () => {
    try {
      await ctx.deps.awaitTerminalCommit?.(taskId);
      intent.commitFailed = false;
    } catch {
      expectHomeRelease(ctx, taskId, false);
      intent.commitFailed = true;
      host.settleTerminal(taskId, false);
      return;
    }
    const latest = host.current(taskId);
    if (latest?.phase.phase === 'ending' && (latest.phase.open === 'worker_and_answer' || latest.phase.open === 'worker')) {
      void host.dispatch(taskId, { kind: 'worker_stopped' }).then(
        () => { intent.workerStoppedFailed = false; },
        (error) => { markWorkerStoppedFailed(ctx, host, taskId, intent, error); },
      );
      return;
    }
    const ok = await finishOnce(ctx, taskId, intent.envelope);
    intent.finishOk = ok;
    host.settleTerminal(taskId, ok);
    host.endTask(taskId, true);
  });
  return Promise.all([retryCommit, receipt ?? Promise.resolve(true)]).then(([, ok]) => ok);
}

/**
 * Drains waiting approvals for a finishing task. Kept as a direct helper for
 * callers that settle a terminal before the mailbox runs `revoke_tools`.
 */
export function drainApprovals(ctx: TaskRunnerContext, taskId: string): Promise<void> {
  ctx.host.drainTaskApprovals(taskId, (approvalId, reason) => {
    try {
      ctx.deps.approvalRegistry.resolve(approvalId, 'reject', reason, 'fail-closed');
    } catch {
      // Already resolved.
    }
  });
  return Promise.resolve();
}

export async function fail(ctx: TaskRunnerContext, taskId: string, reason: string, retryable: boolean, failure = DAEMON_TASK_FAILURE): Promise<void> {
  const active = ctx.tasks.get(taskId);
  if (active !== undefined) {
    await settleSemanticTerminal(ctx, active, semanticFailPlan(ctx, active, reason, retryable, failure));
    return;
  }
  ctx.deps.send(createEnvelope('task.fail', {
    reason, retryable, failure, ...terminalIdentity(ctx.claimedExecutorIds.get(taskId)),
  }, { taskId }));
  await finish(ctx, taskId);
}

export async function failClaimedAgent(
  ctx: TaskRunnerContext,
  taskId: string,
  reason: string,
  retryable: boolean,
  context: ClaimedAgentFailureContext,
  failure = DAEMON_TASK_FAILURE,
): Promise<boolean> {
  await ctx.pendingMessageTasks.get(taskId)?.outbox.revoke(taskId);
  const agentRef = context.binding.resolution.agentRef;
  const result = await retryAgentTerminalEvidence(() =>
    ctx.deps.agentHome!.mutateExecution(context.binding, () =>
      ctx.deps.agentSessionHandoffs!.recordTaskTerminal({
        agentRef,
        taskId,
        runtimeId: context.runtimeId,
        home: context.binding.resolution.canonicalHome,
        cwd: context.binding.lease.cwd,
        ...(context.binding.lease.homeAccess === 'memory-reader' ? { homeAccess: 'memory-reader' as const } : {}),
        leaseId: context.binding.lease.leaseId,
        ...(context.sessionRef === undefined ? {} : { sessionRef: context.sessionRef }),
        terminalReason: reason,
      })),
  );
  if (!result.ok) {
    reportAgentTerminalEvidenceFailure(ctx, {
      taskId,
      agentRef,
      runtimeId: context.runtimeId,
      cwd: context.binding.lease.cwd,
      cause: 'failed',
      reason,
      error: result.error,
    });
  }
  ctx.deps.send(createEnvelope(
    'task.fail',
    { reason, retryable, failure, ...terminalIdentity(context.runtimeId, agentRef) },
    { taskId },
  ));
  return result.ok;
}

/**
 * Idempotent cleanup entry for `release_workspace` and direct `fail()` calls
 * on tasks with no active execution entry.
 */
export async function finishOnce(ctx: TaskRunnerContext, taskId: string, envelope?: Envelope): Promise<boolean> {
  const active = ctx.tasks.get(taskId);
  if (!active) return true;
  try {
    return await finishTaskCleanup(ctx, taskId, envelope);
  } finally {
    if (envelope !== undefined) publishExecutionRecord(ctx, active, envelope);
  }
}

/** Releases session resources, quiesces Agent memory and releases the home lease. */
async function finishTaskCleanup(ctx: TaskRunnerContext, taskId: string, _envelope: Envelope | undefined): Promise<boolean> {
  const active = ctx.tasks.get(taskId);
  if (active === undefined) return true;
  active.mcpObservations?.close();
  if (active.maxDurationTimer) {
    clearTimeout(active.maxDurationTimer);
    active.maxDurationTimer = undefined;
  }
  if (active.messageRetryTimer) {
    clearTimeout(active.messageRetryTimer);
    active.messageRetryTimer = undefined;
  }
  clearPendingSemanticTerminal(active);
  active.batcher.stop();
  active.messageDraft?.stop();
  const agentRef = active.agentRef;
  const handoff = active.agentHandoff;
  // Session.close() is the adapter quiescence receipt. Settle memory only after
  // it, while this exact Agent-home writer lease is still held.
  await quiesceAgentMemory(ctx, active);
  if (!active.agentTerminalPersisted) {
    const execution = ctx.host.current(taskId);
    const report = execution === undefined ? null : executionReport(execution);
    const cause = report === null ? 'failed'
      : report.kind === 'completed' ? 'complete' : report.kind === 'cancelled' ? 'cancelled' : 'failed';
    const reason = report !== null && 'reason' in report ? report.reason : ctx.host.terminalIntent(taskId)?.plan.reason;
    const result = await retryAgentTerminalEvidence(() =>
      ctx.deps.agentSessionHandoffs!.recordTerminal(
        {
          agentRef,
          sessionRef: handoff.sessionRef,
          runtimeId: handoff.runtimeId,
          home: handoff.home,
          cwd: handoff.cwd,
          ...(handoff.homeAccess === undefined ? {} : { homeAccess: handoff.homeAccess }),
        },
        cause,
        reason,
      ),
    );
    if (result.ok) {
      active.agentTerminalPersisted = true;
    } else if (!active.agentTerminalEvidenceFailureReported) {
      active.agentTerminalEvidenceFailureReported = true;
      reportAgentTerminalEvidenceFailure(ctx, {
        taskId,
        agentRef,
        runtimeId: handoff.runtimeId,
        cwd: handoff.cwd,
        cause,
        reason,
        error: result.error,
      });
    }
  }
  let leaseReleased = true;
  try {
    await active.agentBinding.lease.release();
  } catch (error) {
    console.error(`[byok/client] Agent home lease could not be released for ${taskId}: ${errorMessage(error)}`);
    leaseReleased = false;
  }
  await releasePreparationPin(ctx, taskId);
  ctx.tasks.delete(taskId);
  revokeAgentMessageContext(ctx, taskId);
  revokeAgentResultContext(ctx, taskId);
  revokeAgentMemoryContext(ctx, taskId);
  deleteHostToolsetContexts(ctx, taskId);
  releaseHomeHolder(ctx, taskId);
  return leaseReleased;
}

export function publishExecutionRecord(ctx: TaskRunnerContext, active: ActiveTask, envelope?: Envelope): void {
  if (active.executionRecordPublished) return;
  const terminal = executionTerminalOf(envelope);
  if (terminal === undefined) return;
  active.executionRecordPublished = true;
  try {
    ctx.deps.onExecutionRecord?.(active.executionRecord.finish(terminal));
  } catch {
    console.error(`[byok/client] execution record for task ${active.taskId} was not published`);
  }
}

export async function releasePreparationPin(ctx: TaskRunnerContext, taskId: string): Promise<void> {
  const recordId = ctx.preparationPinsByTask.get(taskId);
  if (recordId === undefined) return;
  ctx.preparationPinsByTask.delete(taskId);
  try {
    await ctx.deps.inputPreparationLane?.store.unpin(recordId, taskId);
  } catch (error) {
    console.error(
      `[byok/client] preparation pin for task ${taskId} could not be released: ${errorMessage(error)}`,
    );
  }
}

export async function waitForHomeProjectionFinalizations(
  ctx: TaskRunnerContext,
  agentRef: AgentRef,
  signal: AbortSignal,
): Promise<void> {
  const manager = ctx.deps.agentHome;
  if (manager === undefined) return;
  const canonicalHome = await manager.layout.canonicalHomePath(agentRef);
  if (ctx.stoppingOffers) return;

  const shouldWait = (): boolean => {
    if (ctx.stoppingOffers) return false;
    let totalReleasing = 0;
    for (const access of ['memory-writer', 'memory-reader'] as const) {
      let releasing = 0;
      for (const holder of ctx.homeHolders.values()) {
        if (holder.canonicalHome === canonicalHome && holder.homeAccess === access && holder.leaseAcquired && holder.expectRelease === true) {
          releasing += 1;
        }
      }
      if (manager.executionLeaseManager.activeAttemptCount(canonicalHome, access) > releasing) return false;
      totalReleasing += releasing;
    }
    return totalReleasing > 0;
  };
  while (shouldWait() && !signal.aborted) {
    await waitHomeChange(ctx, signal);
  }
}

export function closeActiveSession(active: ActiveTask): Promise<void> {
  const attempt = active.disposalAttempt ??= Promise.resolve().then(async () => {
    await active.session.close();
    await active.scratch.release();
  });
  void attempt.catch(() => undefined);
  return attempt;
}

export async function awaitActiveSessionClose(ctx: TaskRunnerContext, active: ActiveTask): Promise<boolean> {
  const attempt = closeActiveSession(active);
  try {
    await attempt;
  } catch (caught) {
    if (active.disposalAttempt === attempt) active.disposalAttempt = undefined;
    const failure = isRuntimeDisposalFailure(caught)
      ? caught
      : new RuntimeDisposalFailure({
          stage: 'quiescence',
          reason: `${active.adapter.descriptor.id} session.close() returned an untyped disposal failure`,
        }, { cause: caught });
    console.error(
      `[byok/client] runtime disposal failed for task ${active.taskId}: runtime=${active.adapter.descriptor.id} stage=${failure.stage} reasonBytes=${Buffer.byteLength(failure.message, 'utf8')}`,
    );
    ctx.deps.onRuntimeDisposalFailure?.({
      taskId: active.taskId,
      runtimeId: active.adapter.descriptor.id,
      stage: failure.stage,
      reason: failure.message,
    });
    return false;
  }
  ctx.deps.runtimeOwnership?.runtimeDisposed(active.taskId);
  return true;
}

/** The exact `task.complete` plan, shared by `turn_end` and the message gate. */
export function successfulCompletionPlan(
  ctx: TaskRunnerContext, active: ActiveTask, finalOutput: string, document?: unknown,
): TerminalPlan {
  return {
    kind: 'complete',
    cause: 'complete',
    retryable: false,
    prepare: async () => {
      await persistAgentTerminalEvidence(ctx, active, 'complete');
      const finalMessage = active.memoryLane?.egress.finalMessage === false ? undefined : closingReply(active);
      return createEnvelope('task.complete', {
        summary: active.memoryLane?.egress.summary ?? finalOutput,
        ...(finalMessage === undefined ? {} : { finalMessage }),
        sessionRef: active.session.sessionRef,
        ...(active.memoryLane?.egress.resultDocument !== false && document !== undefined ? { document } : {}),
        ...terminalInferenceUsagePayload(ctx, active),
        ...preparedObservationPayload(active),
        ...agentTerminalPayload(active),
      }, { taskId: active.taskId, sessionRef: active.session.sessionRef });
    },
  };
}

export function finish(ctx: TaskRunnerContext, taskId: string): Promise<boolean> {
  const existing = ctx.finalizationAttempts.get(taskId);
  if (existing) return existing;
  const attempt = finishOnce(ctx, taskId).finally(() => ctx.finalizationAttempts.delete(taskId));
  ctx.finalizationAttempts.set(taskId, attempt);
  return attempt;
}
