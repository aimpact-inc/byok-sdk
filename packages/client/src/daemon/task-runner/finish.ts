// `TaskRunner` members that fail and finish a task and settle its terminal.
//
// #1099 S6: the reducer owns the terminal decision (first-terminal-wins),
// its phase progression and the order of the cleanup barriers. This module is
// the IO adapter: it keeps the exact envelope bytes, evidence writes, close /
// commit receipts and lease cleanup where they were, and every terminal entry
// point registers its plan here before the selecting event is reduced.
import { createEnvelope, type Envelope } from '@byok-sdk/protocol';
import type { AgentRef } from '../../agent-home.js';
import type { AgentHomeAccessMode } from '../../agent-home-readers.js';
import { isRuntimeDisposalFailure, RuntimeDisposalFailure } from '../../platform/disposal-failure.js';
import { DAEMON_TASK_FAILURE } from '../task-failure.js';
import { terminalIdentity } from '../terminal-identity.js';
import { quiesceAgentMemory, revokeAgentMemoryContext } from './agent-memory.js';
import { revokeAgentMessageContext, revokeAgentResultContext, type TaskRunnerContext } from './context.js';
import type { TaskRunnerHost } from './host.js';
import { deleteHostToolsetContexts, revokeAllHostToolsetContexts } from './mcp-contexts.js';
import type { TerminalCause, TerminalKind } from './state.js';
import { closingReply, errorMessage, executionTerminalOf, settledOrWithdrawn, type ActiveTask, type ClaimedAgentFailureContext } from './support.js';
import {
  agentTerminalPayload,
  persistAgentTerminalEvidence,
  preparedObservationPayload,
  reportAgentTerminalEvidenceFailure,
  retryAgentTerminalEvidence,
  terminalInferenceUsagePayload,
} from './terminal-evidence.js';

/** The IO half of one terminal decision; the reducer owns the other half. */
export interface TerminalPlan {
  readonly kind: TerminalKind;
  readonly cause: TerminalCause;
  readonly reason?: string;
  readonly retryable?: boolean;
  /** Interrupt (if the path owns one), evidence and exact envelope construction. */
  readonly prepare: () => Promise<Envelope>;
}

export function terminalEffectsHost(ctx: TaskRunnerContext): TaskRunnerHost {
  const host = ctx.host;
  if (ctx.terminalEffectsInstalled) return host;
  ctx.terminalEffectsInstalled = true;

  const activeOf = (taskId: string | undefined): ActiveTask | undefined =>
    taskId === undefined ? undefined : ctx.tasks.get(taskId);

  host.registerHandler('revoke.allHostContexts', () => {
    revokeAllHostToolsetContexts(ctx);
  });
  host.registerHandler('startup.stopRetry', () => {
    ctx.startupOwnership.stopRetry();
  });
  host.registerHandler('abort.inflightBlobs', () => {
    for (const abort of ctx.inFlightBlobAborts.values()) abort.abort();
  });
  host.registerHandler('revoke.message_context', (_envelope, context) => {
    if (context.taskId !== undefined) revokeAgentMessageContext(ctx, context.taskId);
  });
  host.registerHandler('stop.batcher', (_envelope, context) => {
    activeOf(context.taskId)?.batcher.stop();
  });
  host.registerHandler('stop.draft', (_envelope, context) => {
    activeOf(context.taskId)?.messageDraft?.stop();
  });

  host.registerHandler('persist.evidence', (envelope, context) => {
    const intent = context.taskId === undefined ? undefined : host.terminalIntent(context.taskId);
    // A row like C8 selects its terminal before any plan exists and runs
    // `failClaimedAgent` itself. Returning undefined synchronously (not a
    // Promise) keeps that dispatch atomic.
    if (intent === undefined) return undefined;
    // The plan's prepare closure runs the terminal barrier: interrupt,
    // evidence persistence, and envelope construction, in that order.
    const prepared = intent.envelope !== undefined ? Promise.resolve(intent.envelope) : intent.plan.prepare();
    return prepared.then(
      (ready) => {
        intent.envelope = ready;
        return {
          completion: {
            type: 'terminal.evidence' as const,
            ...(envelope.effect.token === undefined ? {} : { token: envelope.effect.token }),
            ok: true,
          },
        };
      },
      (error: unknown) => {
        if (context.taskId !== undefined) host.rejectTerminal(context.taskId, error);
        throw error;
      },
    );
  });

  host.registerHandler('prepare.envelope', (envelope, context) => {
    const intent = context.taskId === undefined ? undefined : host.terminalIntent(context.taskId);
    if (intent?.envelope === undefined) {
      if (context.taskId !== undefined) {
        host.rejectTerminal(context.taskId, new Error('terminal envelope was not prepared'));
      }
      return undefined;
    }
    return {
      completion: {
        type: 'terminal.envelope_ready' as const,
        ...(envelope.effect.token === undefined ? {} : { token: envelope.effect.token }),
      },
    };
  });

  host.registerHandler('send.terminal', (_envelope, context) => {
    const taskId = context.taskId;
    const intent = taskId === undefined ? undefined : host.terminalIntent(taskId);
    if (taskId === undefined || intent?.envelope === undefined) {
      throw new Error('terminal send has no prepared envelope');
    }
    try {
      ctx.deps.send(intent.envelope);
    } catch (error) {
      host.rejectTerminal(taskId, error);
      throw error;
    }
  });

  host.registerHandler('await.close', async (envelope, context) => {
    const active = activeOf(context.taskId);
    if (active === undefined) return undefined;
    const ok = await awaitActiveSessionClose(ctx, active);
    return {
      completion: {
        type: 'terminal.close' as const,
        ...(envelope.effect.token === undefined ? {} : { token: envelope.effect.token }),
        ok,
      },
    };
  });

  host.registerHandler('await.terminal_commit', async (envelope, context) => {
    if (context.taskId === undefined) return undefined;
    let ok = true;
    try {
      await ctx.deps.awaitTerminalCommit?.(context.taskId);
    } catch {
      ok = false;
    }
    return {
      completion: {
        type: 'terminal.commit' as const,
        ...(envelope.effect.token === undefined ? {} : { token: envelope.effect.token }),
        ok,
      },
    };
  });

  host.registerHandler('retry.close', async (envelope, context) => {
    const active = activeOf(context.taskId);
    if (active === undefined) return undefined;
    const ok = await awaitActiveSessionClose(ctx, active);
    return {
      completion: {
        type: 'terminal.close' as const,
        ...(envelope.effect.token === undefined ? {} : { token: envelope.effect.token }),
        ok,
      },
    };
  });

  host.registerHandler('retry.commit', async (envelope, context) => {
    if (context.taskId === undefined) return undefined;
    let ok = true;
    try {
      await ctx.deps.awaitTerminalCommit?.(context.taskId);
    } catch {
      ok = false;
    }
    return {
      completion: {
        type: 'terminal.commit' as const,
        ...(envelope.effect.token === undefined ? {} : { token: envelope.effect.token }),
        ok,
      },
    };
  });

  host.registerHandler('finish', async (_envelope, context) => {
    const taskId = context.taskId;
    if (taskId === undefined) return undefined;
    const intent = host.terminalIntent(taskId);
    const ok = await finishOnce(ctx, taskId, intent?.envelope);
    if (intent !== undefined) intent.finishOk = ok;
    return { completion: { type: 'finish.completed' as const } };
  });

  return host;
}

/**
 * Registers the first terminal plan for `active`. Must run BEFORE the caller
 * dispatches the event that selects the terminal, so the selecting row's
 * terminal effects can find the plan. Returns the shared receipt.
 */
export function beginTerminal(ctx: TaskRunnerContext, active: ActiveTask, plan: TerminalPlan): Promise<boolean> {
  if (ctx.tasks.get(active.taskId) !== active) return Promise.resolve(true);
  active.mcpObservations?.close();
  const host = terminalEffectsHost(ctx);
  // The gate payload belongs to the message lane only; a terminal decision
  // makes it unreachable.
  host.clearMessageCompletion(active.taskId);
  const receipt = host.beginTerminalIntent(active.taskId, plan).receipt;
  trackFinalization(ctx, active.taskId, receipt);
  return receipt;
}

/** Home admission waits on this receipt; it ends when cleanup or a failed barrier does. */
function trackFinalization(ctx: TaskRunnerContext, taskId: string, receipt: Promise<boolean>): void {
  ctx.finalizationAttempts.set(taskId, receipt);
  const active = ctx.tasks.get(taskId);
  const intent = ctx.host.terminalIntent(taskId);
  const settled = (): void => {
    if (ctx.finalizationAttempts.get(taskId) === receipt) ctx.finalizationAttempts.delete(taskId);
    // The first attempt is the diagnostic boundary even if close/commit failed.
    // Retain its intent: successful cleanup removes it before this callback.
    if (active !== undefined) publishExecutionRecord(ctx, active, intent?.envelope);
  };
  void receipt.then(settled, settled);
}

/**
 * Entry point for terminal callers. With a plan it registers that plan and
 * dispatches `terminal.requested` (first-terminal-wins inside the reducer).
 * Without a plan it returns the in-flight receipt, or retries the failed
 * close/commit barrier with the same token.
 */
export function settleSemanticTerminal(
  ctx: TaskRunnerContext, active: ActiveTask, plan?: TerminalPlan,
): Promise<boolean> {
  if (ctx.tasks.get(active.taskId) !== active) return Promise.resolve(true);
  const host = terminalEffectsHost(ctx);
  const current = host.current(active.taskId);
  if (current === undefined) return finish(ctx, active.taskId);
  if (plan === undefined) {
    const receipt = host.terminalReceipt(active.taskId);
    if (receipt !== undefined) return receipt;
    if (current.phase === 'retiring'
      && (current.teardown.close === 'failed' || current.teardown.commit === 'failed')) {
      return retryTerminalFinalization(ctx, active.taskId);
    }
    if (current.phase === 'terminalizing' || current.phase === 'retiring') return Promise.resolve(true);
    return finish(ctx, active.taskId);
  }
  active.mcpObservations?.close();
  const needsRetry = current.terminal !== undefined && host.terminalSettled(active.taskId) === true;
  const { receipt, winner } = host.beginTerminalIntent(active.taskId, plan);
  trackFinalization(ctx, active.taskId, receipt);
  if (needsRetry) return retryTerminalFinalization(ctx, active.taskId, true);
  if (winner) {
    if (current.terminal === undefined
      && (current.phase === 'running' || current.phase === 'awaiting_approval')) {
      void host.dispatchOrReject({
        type: 'terminal.requested',
        taskId: active.taskId,
        atMs: Date.now(),
        kind: plan.kind,
        ...(plan.reason === undefined ? {} : { reason: plan.reason }),
        ...(plan.retryable === undefined ? {} : { retryable: plan.retryable }),
      });
      // Drain after selection, before the terminal bytes: a finishing task never
      // dispatches a queued approval and every caller is settled fail-closed.
      void drainApprovals(ctx, active.taskId);
    } else if (current.terminal === undefined) {
      // No terminal row accepts this phase (a caller raced a finished task).
      // Never strand the awaiting caller.
      host.settleTerminal(active.taskId, false);
    }
  }
  return receipt;
}

/** Re-drives only the failed close/commit barrier; the token and bytes stay. */
export function retryTerminalFinalization(ctx: TaskRunnerContext, taskId: string, force = false): Promise<boolean> {
  const host = terminalEffectsHost(ctx);
  const current = host.current(taskId);
  if (current === undefined) return Promise.resolve(true);
  if (current.terminal === undefined) return Promise.resolve(false);
  const failedBarrier = current.teardown.close === 'failed' || current.teardown.commit === 'failed';
  const terminalizing = current.phase === 'terminalizing';
  if (!failedBarrier && !terminalizing) {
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
  const retry = host.dispatch({ type: 'retry.finalization', taskId, atMs: Date.now() });
  return Promise.all([retry, receipt ?? Promise.resolve(true)]).then(([, ok]) => ok);
}

/**
 * Drains the approval queue FIRST (all queued promises rejected, never
 * dispatched) and then the dispatched one, so a finishing task never sends a
 * fresh `task.await_approval`.
 */
export function drainApprovals(ctx: TaskRunnerContext, taskId: string): Promise<void> {
  const host = ctx.host;
  const drain = async (): Promise<void> => {
    for (;;) {
      const queued = host.current(taskId)?.approval.queue[0];
      if (queued === undefined) break;
      await host.dispatchOrReject({
        type: 'approval.withdrawn',
        taskId,
        atMs: Date.now(),
        requestId: queued.requestId,
        reason: `task ${taskId} finished before this queued approval request could be dispatched`,
      });
    }
    const pending = host.current(taskId)?.approval.pending;
    if (pending === undefined) return;
    await host.dispatchOrReject({
      type: 'approval.withdrawn',
      taskId,
      atMs: Date.now(),
      requestId: pending.requestId,
      reason: `task ${taskId} finished`,
    });
  };
  return drain();
}

export async function fail(ctx: TaskRunnerContext, taskId: string, reason: string, retryable: boolean, failure = DAEMON_TASK_FAILURE): Promise<void> {
  const active = ctx.tasks.get(taskId);
  if (active !== undefined) {
    await settleSemanticTerminal(ctx, active, {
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
        }, { taskId });
      },
    });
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
  // C7/C8 already selected this failed terminal in the reducer before this
  // adapter ran. The exact wire envelope stays here; it is never re-selected.
  ctx.deps.send(createEnvelope(
    'task.fail',
    { reason, retryable, failure, ...terminalIdentity(context.runtimeId, agentRef) },
    { taskId },
  ));
  return result.ok;
}

export function homeFinalizations(ctx: TaskRunnerContext, canonicalHome: string, homeAccess: AgentHomeAccessMode): Promise<boolean>[] {
  const attempts: Promise<boolean>[] = [];
  for (const active of ctx.tasks.values()) {
    const phase = ctx.host.current(active.taskId)?.phase;
    if (phase !== 'terminalizing' && phase !== 'retiring') continue;
    const binding = active.agentBinding;
    if (binding === undefined || binding.resolution.canonicalHome !== canonicalHome
      || binding.lease.homeAccess !== homeAccess) continue;
    const attempt = ctx.finalizationAttempts.get(active.taskId);
    if (attempt !== undefined) attempts.push(attempt);
  }
  return attempts;
}

export function sessionFinalizations(ctx: TaskRunnerContext, canonicalHome: string, sessionRef: string): Promise<boolean>[] {
  const attempts: Promise<boolean>[] = [];
  for (const active of ctx.tasks.values()) {
    const phase = ctx.host.current(active.taskId)?.phase;
    if (phase !== 'terminalizing' && phase !== 'retiring') continue;
    const binding = active.agentBinding;
    if (binding === undefined || binding.resolution.canonicalHome !== canonicalHome
      || active.agentHandoff.sessionRef !== sessionRef) continue;
    const attempt = ctx.finalizationAttempts.get(active.taskId);
    if (attempt !== undefined) attempts.push(attempt);
  }
  return attempts;
}

/**
 * Idempotent cleanup entry for the `finish` effect and for direct `fail()`
 * calls on tasks with no reducer state.
 */
export async function finishOnce(ctx: TaskRunnerContext, taskId: string, envelope?: Envelope): Promise<boolean> {
  const active = ctx.tasks.get(taskId);
  if (!active) return true;
  return finishTaskCleanup(ctx, taskId, envelope);
}

/** The T12 `finish` effect: close/commit already succeeded, release ownership. */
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
  active.batcher.stop();
  active.messageDraft?.stop();
  const agentRef = active.agentRef;
  const handoff = active.agentHandoff;
  // Session.close() is the adapter quiescence receipt. Settle the memory only
  // after it, while this exact Agent-home writer lease is still held, so a late
  // file-tool write of the runtime cannot land after the settlement.
  await quiesceAgentMemory(ctx, active);
  if (!active.agentTerminalPersisted) {
    const terminal = ctx.host.current(taskId)?.terminal;
    const cause = terminal === undefined ? 'failed'
      : terminal.kind === 'complete' ? 'complete' : terminal.kind === 'cancelled' ? 'cancelled' : 'failed';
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
        terminal?.reason,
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
        reason: terminal?.reason,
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
  return leaseReleased;
}

export function publishExecutionRecord(ctx: TaskRunnerContext, active: ActiveTask, envelope?: Envelope): void {
  if (active.executionRecordPublished) return;
  active.executionRecordPublished = true;
  const terminal = executionTerminalOf(envelope);
  if (terminal === undefined) return;
  try {
    ctx.deps.onExecutionRecord?.(active.executionRecord.finish(terminal));
  } catch {
    // stderr is a service log: no adapter or listener error text (issue #395).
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

  const finishing: Promise<boolean>[] = [];
  for (const access of ['memory-writer', 'memory-reader'] as const) {
    const attempts = homeFinalizations(ctx, canonicalHome, access);
    if (manager.executionLeaseManager.activeAttemptCount(canonicalHome, access) > attempts.length) return;
    finishing.push(...attempts);
  }
  // The last attempt can leave the registry before its group's base lease releases.
  if (finishing.length > 0) await settledOrWithdrawn(finishing, signal);
}

export function closeActiveSession(active: ActiveTask): Promise<void> {
  // Store the receipt before close runs. A synchronous throw is a rejected
  // receipt, just like an adapter's asynchronous disposal failure.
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
    // stderr is a service log: the stage and the reason's size, never its text (issue #395).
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

/** The exact `task.complete` plan, shared by turn_end and the message gate. */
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
