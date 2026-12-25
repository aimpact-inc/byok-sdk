// `TaskRunner` members for approval requests and decisions.
//
// `decideDevice` (`./device-machine.ts`) owns `phase.approvals` atomically:
// `approvals[0]` is awaiting the Host (`ask_host`), `approvals[1..16]` wait in
// FIFO order, and resolving `approvals[0]` promotes `approvals[1]` in the same
// transition. This module is the IO adapter for `ask_host`, `tell_host` and
// `answer`.
import { randomUUID } from 'node:crypto';
import { createEnvelope } from '@byok-sdk/protocol';
import { NON_INTERACTIVE_REFUSAL } from '../../tool-authorization.js';
import type { ApprovalDecision, ApprovalKind, ApprovalOrigin } from '../approvals.js';
import { DAEMON_TASK_FAILURE } from '../task-failure.js';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from './constants.js';
import type { TaskRunnerContext } from './context.js';
import { DEVICE_MAX_WAITING_APPROVALS, type DeviceVerdict } from './device-machine.js';
import { settleSemanticTerminal, terminalEffectsHost, trackFinalization } from './finish.js';
import type { HostApprovalRequest, TaskRunnerHost } from './host.js';
import { interruptBounded } from './lifecycle.js';
import { taskTearingDown, taskTerminalSelected } from './support.js';
import {
  agentTerminalPayload,
  persistAgentTerminalEvidence,
  preparedObservationPayload,
  terminalInferenceUsagePayload,
} from './terminal-evidence.js';

const WITHDRAWN = 'approval request was withdrawn by its requester';
const NOT_ACTIVE = 'task is not currently active on this device';

function approvalHost(ctx: TaskRunnerContext): TaskRunnerHost {
  const host = terminalEffectsHost(ctx);
  if (ctx.approvalEffectsInstalled) return host;
  ctx.approvalEffectsInstalled = true;

  host.registerHandler('ask_host', (effect, context) => {
    if (effect.kind !== 'ask_host') return undefined;
    const { taskId } = context;
    const approvalId = effect.approval;
    const request = host.approvalRequest(approvalId);
    if (request === undefined) return undefined;
    request.dispatched = true;
    // Progress accumulated this turn must reach the server BEFORE the task
    // moves to AwaitApproval.
    ctx.tasks.get(taskId)?.batcher.flush();
    // `onApprovalDispatched` must fire BEFORE `deps.send` so the observer has
    // already stashed this approvalId when that synchronous send runs.
    ctx.deps.onApprovalDispatched?.(taskId, approvalId);
    try {
      ctx.deps.send(createEnvelope('task.await_approval', {
        summary: request.summary,
        approvalId,
      }, { taskId }));
    } catch (error) {
      // Sealed/oversized approval frames can fail locally. Deny fail-closed via
      // `host_decided` (Host never received the request so no `tell_host` goes
      // out) and promote any next queued approval.
      const reason = 'approval request could not be sent';
      host.settleApprovalRequest(approvalId, { approved: false, reason });
      context.enqueue({
        kind: 'host_decided',
        approval: approvalId,
        verdict: { kind: 'deny', reason },
      });
      throw error;
    }

    const pendingApproval = {
      approvalId,
      taskId,
      kind: request.kind,
      summary: request.summary,
      createdAt: new Date().toISOString(),
    };
    const restoreIfStillWaiting = (): void => {
      if (host.approvalRequest(approvalId) !== request) return;
      request.terminatesOnDeny = false;
      request.skipInterruptOnReject = false;
      ctx.deps.approvalRegistry.register(pendingApproval, onResolve);
    };
    const onResolve = (decision: ApprovalDecision, reason: string | undefined, origin: ApprovalOrigin): void => {
      if (decision === 'reject' && origin !== 'fail-closed') {
        request.terminatesOnDeny = true;
      }
      const verdict: DeviceVerdict = decision === 'approve'
        ? { kind: 'allow' }
        : { kind: 'deny', reason: reason ?? '' };
      const input = origin === 'wire'
        ? ({ kind: 'host_decided' as const, approval: approvalId, verdict })
        : ({ kind: 'device_decided' as const, approval: approvalId, verdict });
      const trackInFlight = <T>(promise: Promise<T>, label: string): Promise<T> => {
        const tracked = promise.finally(() => {
          if (request.inFlightDecision === tracked) request.inFlightDecision = undefined;
        });
        // Prevent unhandled rejections for fire-and-forget origins (control/timeout)
        // while preserving rejection for callers awaiting `request.inFlightDecision`.
        void tracked.catch((error: unknown) => {
          if (origin !== 'wire') {
            console.error(`[byok/client] ${label}; entry restored for retry`, error);
          }
        });
        request.inFlightDecision = tracked;
        return tracked;
      };

      // A task-terminal reject continues into terminal barrier effects, so it
      // enters through the mailbox; every other decision stays synchronous on
      // an idle mailbox when persist is sync so throwing callbacks reach callers.
      if (decision === 'reject' && request.kind === 'task-terminal' && request.terminatesOnDeny === true) {
        request.failCompletionError = undefined;
        const dispatched = host.dispatch(taskId, input).catch((error: unknown) => {
          restoreIfStillWaiting();
          throw error;
        });
        const receipt = dispatched.then(async () => {
          // Return a wrapper object so `runInMailbox` does not await `terminalReceipt`
          // while holding the mailbox ahead of `worker_stopped` -> `release_workspace`.
          const { terminalReceipt, failCompletionError } = await host.runInMailbox(taskId, async () => ({
            terminalReceipt: host.terminalReceipt(taskId),
            failCompletionError: request.failCompletionError,
          }));
          if (failCompletionError !== undefined) throw failCompletionError;
          if (terminalReceipt !== undefined) return terminalReceipt;
          const phase = host.current(taskId)?.phase.phase;
          if (phase === 'ended' || phase === undefined) return true;
          throw new Error(`task-terminal rejection for ${taskId} did not commit a terminal transition`);
        });
        trackFinalization(ctx, taskId, receipt);
        trackInFlight(receipt, 'approval rejection persistence failed');
        return;
      }
      if (!host.isDraining(taskId) && !host.hasAsyncPersist()) {
        try {
          host.dispatchSync(taskId, input);
        } catch (error) {
          restoreIfStillWaiting();
          throw error;
        }
        return;
      }
      const dispatched = host.dispatch(taskId, input).catch((error: unknown) => {
        restoreIfStillWaiting();
        throw error;
      });
      trackInFlight(dispatched, 'approval decision persistence failed');
    };
    ctx.deps.approvalRegistry.register(pendingApproval, onResolve);

    const timeoutMs = ctx.deps.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    const timer = setTimeout(() => {
      const reason = `approval timed out after ${timeoutMs}ms with no decision`;
      const active = ctx.tasks.get(taskId);
      if (active !== undefined && request.kind === 'task-terminal') {
        request.terminatesOnDeny = true;
        request.skipInterruptOnReject = true;
      }
      try {
        ctx.deps.approvalRegistry.resolve(approvalId, 'reject', reason, 'fail-closed');
      } catch {
        // Already resolved by a real decision that raced the timer.
      }
    }, timeoutMs);
    timer.unref?.();
    host.setApprovalTimer(approvalId, timer);
    return undefined;
  });

  host.registerHandler('tell_host', (effect, context) => {
    if (effect.kind !== 'tell_host') return undefined;
    sendApprovalResolved(ctx, context.taskId, effect.approval, effect.allowed ? 'approve' : 'reject');
    return undefined;
  });

  host.registerHandler('answer', (effect, context) => {
    if (effect.kind !== 'answer') return undefined;
    const { taskId } = context;
    const approvalId = effect.approval;
    const request = host.approvalRequest(approvalId);
    host.clearApprovalTimer(approvalId);
    if (request === undefined) return undefined;
    const approved = effect.verdict.kind === 'allow';
    const reason = effect.verdict.kind === 'deny' && effect.verdict.reason !== ''
      ? effect.verdict.reason
      : undefined;
    host.settleApprovalRequest(approvalId, {
      approved,
      ...(reason === undefined ? {} : { reason }),
    });
    // Ensure a local withdrawal or abort also clears any registry entry.
    try {
      ctx.deps.approvalRegistry.resolve(approvalId, approved ? 'approve' : 'reject', reason, 'fail-closed');
    } catch {
      // Already resolved (normal path via registry callback or not yet registered).
    }
    if (!approved && request.kind === 'task-terminal' && request.terminatesOnDeny === true) {
      const failReason = reason ?? 'rejected';
      const active = ctx.tasks.get(taskId);
      const rejectionPlan = active === undefined
        ? undefined
        : {
            kind: 'failed' as const,
            cause: 'rejected' as const,
            reason: failReason,
            retryable: false,
            prepare: async () => {
              if (request.skipInterruptOnReject !== true) await interruptBounded(ctx, active);
              await persistAgentTerminalEvidence(ctx, active, 'failed', failReason);
              return createEnvelope('task.fail', {
                reason: failReason,
                retryable: false,
                failure: DAEMON_TASK_FAILURE,
                ...terminalInferenceUsagePayload(ctx, active),
                ...preparedObservationPayload(active),
                ...agentTerminalPayload(active),
              }, { taskId });
            },
          };
      if (active !== undefined && rejectionPlan !== undefined) {
        active.pendingRejectedApproval = { approvalId, reason: failReason, plan: rejectionPlan };
      }
      // Suppress any queued `ask_host` in this decision and fail immediately;
      // `fail`'s `revoke_tools` drains any remaining queued requests fail-closed.
      return {
        abortRemainingEffects: true,
        completion: {
          input: { kind: 'fail', reason: failReason, retryable: false },
          ...(rejectionPlan === undefined ? {} : { meta: { terminalPlan: rejectionPlan } }),
          onReject: (error) => {
            request.failCompletionError = error;
          },
        },
      };
    }
    return undefined;
  });

  return host;
}

export async function requestApproval(
  ctx: TaskRunnerContext,
  taskId: string,
  summary: string,
  signal: AbortSignal | undefined,
  kind: ApprovalKind,
): Promise<{ approved: boolean; reason?: string }> {
  if (signal?.aborted) return { approved: false, reason: WITHDRAWN };
  const active = ctx.tasks.get(taskId);
  if (!active || taskTearingDown(ctx, taskId)) {
    return { approved: false, reason: NOT_ACTIVE };
  }
  // ADR-065 D4b: a task that cannot prompt refuses every tool approval instead of queuing one.
  if (kind === 'tool-authorization' && active.toolAuthorization.onAsk === 'refuse') {
    return { approved: false, reason: NON_INTERACTIVE_REFUSAL };
  }
  const host = approvalHost(ctx);
  const current = host.current(taskId);
  if (current === undefined || current.phase.phase !== 'running') {
    return { approved: false, reason: NOT_ACTIVE };
  }
  if (current.phase.approvals.length > DEVICE_MAX_WAITING_APPROVALS) {
    return {
      approved: false,
      reason: `too many approval requests already queued for task ${taskId} (max ${DEVICE_MAX_WAITING_APPROVALS}) — rejected fail-closed`,
    };
  }

  const approvalId = randomUUID();

  return new Promise((resolve) => {
    const onAbort = (): void => {
      void host.dispatchOrReject(taskId, {
        kind: 'device_decided',
        approval: approvalId,
        verdict: { kind: 'deny', reason: WITHDRAWN },
      });
    };
    const request: HostApprovalRequest = {
      taskId,
      approvalId,
      summary,
      kind,
      resolve,
      ...(signal === undefined
        ? {}
        : { detach: () => signal.removeEventListener('abort', onAbort) }),
    };
    host.beginApprovalRequest(request);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) {
      host.settleApprovalRequest(approvalId, { approved: false, reason: WITHDRAWN });
      return;
    }
    const requested = host.dispatch(taskId, {
      kind: 'approval_requested',
      approval: approvalId,
    });
    const failClosed = (): void => {
      host.settleApprovalRequest(approvalId, { approved: false, reason: 'approval request rejected fail-closed' });
    };
    void requested.then((result) => {
      if (result.decision.decision !== 'commit') failClosed();
    }).catch(failClosed);
  });
}

/**
 * A wire `task.approve` or in-process `Daemon.approve`: resolves `approvals[0]`
 * in the registry, handing `{ approved: true }` to the waiting session.
 */
export async function handleApprove(ctx: TaskRunnerContext, taskId: string, approvalId: string, decidedBy: ApprovalOrigin): Promise<void> {
  const active = ctx.tasks.get(taskId);
  if (!active) return;
  if (!pendingMatches(ctx, taskId, approvalId, 'approve')) return;
  const request = ctx.host.approvalRequest(approvalId);
  if (request?.inFlightDecision !== undefined) {
    await request.inFlightDecision;
    return;
  }
  ctx.deps.approvalRegistry.resolve(approvalId, 'approve', undefined, decidedBy);
  if (request?.inFlightDecision !== undefined) await request.inFlightDecision;
}

/**
 * A wire `task.reject` or in-process `Daemon.reject`: resolves `approvals[0]`.
 * Only a `task-terminal` approval fails the task; tool authorization returns a
 * tool denial and the turn continues.
 */
export async function handleReject(ctx: TaskRunnerContext, taskId: string, reason: string | undefined, approvalId: string, decidedBy: ApprovalOrigin): Promise<void> {
  const active = ctx.tasks.get(taskId);
  if (!active) {
    const host = ctx.host;
    if (host.archivedTask(taskId) !== undefined || host.offerSettled(taskId)) {
      void host.dispatchOrReject(taskId, {
        kind: 'host_decided',
        approval: approvalId,
        verdict: { kind: 'deny', reason: reason ?? '' },
      });
      ctx.deps.onStaleApprovalDecision?.(
        taskId,
        'reject',
        `approvalId ${approvalId} arrived after task ${taskId} finished`,
      );
    }
    return;
  }
  const host = ctx.host;
  if (taskTerminalSelected(ctx, taskId)) {
    void host.dispatchOrReject(taskId, {
      kind: 'host_decided',
      approval: approvalId,
      verdict: { kind: 'deny', reason: reason ?? '' },
    });
    ctx.deps.onStaleApprovalDecision?.(
      taskId,
      'reject',
      `approvalId ${approvalId} arrived after the task's terminal was selected`,
    );
    await settleSemanticTerminal(ctx, active);
    return;
  }
  const retained = active.pendingRejectedApproval;
  if (retained !== undefined && retained.approvalId === approvalId) {
    // A prior `task.reject` committed `host_decided` (resolving the approval
    // once) before its follow-up `fail` persist failed; retry only `fail`.
    if (retained.inFlight !== undefined) {
      await retained.inFlight;
      return;
    }
    terminalEffectsHost(ctx);
    const receipt = host.dispatchTerminal(
      taskId,
      { kind: 'fail', reason: retained.reason, retryable: false },
      retained.plan,
    );
    retained.inFlight = receipt;
    trackFinalization(ctx, taskId, receipt);
    try {
      await receipt;
    } finally {
      if (retained.inFlight === receipt) retained.inFlight = undefined;
    }
    return;
  }
  if (!pendingMatches(ctx, taskId, approvalId, 'reject')) return;
  terminalEffectsHost(ctx);
  const request = host.approvalRequest(approvalId);
  if (request?.inFlightDecision !== undefined) {
    await request.inFlightDecision;
    return;
  }
  ctx.deps.approvalRegistry.resolve(approvalId, 'reject', reason, decidedBy);
  if (request?.inFlightDecision !== undefined) await request.inFlightDecision;
}

function pendingMatches(ctx: TaskRunnerContext, taskId: string, approvalId: string, decision: ApprovalDecision): boolean {
  const host = ctx.host;
  const current = host.current(taskId);
  const pendingId = current?.phase.phase === 'running' ? current.phase.approvals[0] : undefined;
  if (approvalId === pendingId) return true;
  if (current !== undefined) {
    void host.dispatchOrReject(taskId, {
      kind: 'host_decided',
      approval: approvalId,
      verdict: decision === 'approve' ? { kind: 'allow' } : { kind: 'deny', reason: '' },
    });
  }
  ctx.deps.onStaleApprovalDecision?.(
    taskId,
    decision,
    `approvalId ${approvalId} does not match the currently pending approval` +
      (pendingId !== undefined ? ` (${pendingId})` : ' (none pending)'),
  );
  return false;
}

/**
 * Report a locally-resolved approval to the server (`task.approval_resolved`)
 * before unblocking the awaiting runtime turn.
 */
export function sendApprovalResolved(ctx: TaskRunnerContext, taskId: string, approvalId: string, decision: ApprovalDecision): void {
  const payload = { approvalId, decision, resolvedBy: 'local', at: new Date().toISOString() } as const;
  ctx.deps.send(createEnvelope('task.approval_resolved', payload, { taskId }));
}

/**
 * `Daemon.approve`/`reject`: decide `approvals[0]` locally through the same
 * registry path as a wire decision; `decideDevice`'s `device_decided` emits
 * `tell_host` (`task.approval_resolved`) atomically before `answer`.
 */
export function resolveApprovalLocally(
  ctx: TaskRunnerContext,
  taskId: string,
  approvalId: string,
  decision: ApprovalDecision,
  reason?: string,
): Promise<void> {
  return decision === 'approve'
    ? handleApprove(ctx, taskId, approvalId, 'in-process')
    : handleReject(ctx, taskId, reason, approvalId, 'in-process');
}
