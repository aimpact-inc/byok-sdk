// `TaskRunner` members for approval requests and decisions.
//
// #1099 S5: the reducer owns the pending/queue authority
// (`TaskStateV1.approval`); this module is the IO adapter that keeps the
// registry, timers, wire bytes and promise resolvers exactly where they were.
// Every request and every resolution is a host event, so the same strict FIFO
// mailbox that orders claim/start/cancel also orders approvals (#1218).
import { randomUUID } from 'node:crypto';
import { createEnvelope } from '@byok-sdk/protocol';
import { NON_INTERACTIVE_REFUSAL } from '../../tool-authorization.js';
import type { ApprovalDecision, ApprovalKind, ApprovalOrigin } from '../approvals.js';
import { DAEMON_TASK_FAILURE } from '../task-failure.js';
import {
  DEFAULT_APPROVAL_TIMEOUT_MS,
  MAX_PENDING_APPROVALS_PER_TASK,
} from './constants.js';
import type { TaskRunnerContext } from './context.js';
import { beginTerminal, drainApprovals, settleSemanticTerminal } from './finish.js';
import type { HostApprovalRequest, TaskRunnerHost } from './host.js';
import { interruptBounded } from './lifecycle.js';
import type { ApprovalOrigin as ReducerApprovalOrigin } from './state.js';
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
  const host = ctx.host;
  if (ctx.approvalEffectsInstalled) return host;
  ctx.approvalEffectsInstalled = true;

  host.registerHandler('flush.batcher', (_envelope, context) => {
    if (context.taskId === undefined) return;
    // Progress accumulated this turn must reach the server BEFORE the task
    // moves to AwaitApproval.
    ctx.tasks.get(context.taskId)?.batcher.flush();
  });

  host.registerHandler('send.approval_request', (_envelope, context) => {
    const taskId = context.taskId;
    const pending = context.snapshot.task?.approval.pending;
    if (taskId === undefined || pending === undefined) return;
    const request = host.approvalRequest(pending.requestId);
    // `onApprovalDispatched` must fire BEFORE `deps.send` so the
    // observer has already stashed this approvalId when that same synchronous
    // send triggers its own `task.await_approval` handling.
    ctx.deps.onApprovalDispatched?.(taskId, pending.approvalId);
    try {
      // M5 (approval targeting): approvalId is always included — see
      // TaskAwaitApprovalPayloadSchema's own doc comment (@byok-sdk/protocol).
      ctx.deps.send(createEnvelope('task.await_approval', {
        summary: request?.summary ?? '',
        approvalId: pending.approvalId,
      }, { taskId }));
    } catch (error) {
      // Sealed/oversized approval frames can fail locally. Deny this request
      // fail-closed and let the existing A10 withdrawal clear the reducer
      // pending; A1's remaining effects never run, so no registry entry or
      // timeout survives and the turn goes on.
      host.settleApprovalRequest(pending.requestId, {
        approved: false,
        reason: 'approval request could not be sent',
      });
      void host.dispatchOrReject({
        type: 'approval.withdrawn',
        taskId,
        atMs: Date.now(),
        requestId: pending.requestId,
        reason: 'approval request could not be sent',
      });
      throw error;
    }
  });

  host.registerHandler('register.approval', (_envelope, context) => {
    const taskId = context.taskId;
    const pending = context.snapshot.task?.approval.pending;
    if (taskId === undefined || pending === undefined) return;
    const request = host.approvalRequest(pending.requestId);
    host.setApprovalDispatched(pending.requestId, pending.approvalId);
    ctx.deps.approvalRegistry.register(
      {
        approvalId: pending.approvalId,
        taskId,
        kind: pending.kind,
        ...(request === undefined ? {} : { summary: request.summary }),
        createdAt: new Date().toISOString(),
      },
      (decision: ApprovalDecision, reason: string | undefined, origin: ApprovalOrigin) => {
        // Every resolution of this approval lands here: a wire decision, an
        // in-process `Daemon.approve`/`reject`, a control-socket
        // `approvals.resolve`, the timeout, withdrawal, `finish()`'s cleanup
        // and registry eviction. The A5-A7 rows own the state transition.
        const decided = {
          type: 'approval.decided' as const,
          taskId,
          atMs: Date.now(),
          approvalId: pending.approvalId,
          decision,
          ...(reason === undefined ? {} : { reason }),
          origin: reducerOrigin(origin),
        };
        // #1099 S6: an A7 task-terminal reject continues into the reducer's
        // terminal effects (interrupt/evidence/envelope are barriers), so that
        // decision enters through the mailbox: `dispatchSync` would refuse its
        // own barrier. Every other decision stays synchronous on an idle
        // mailbox, exactly as S5 shipped, so a throwing dispatch callback still
        // reaches the registry caller.
        if (decision === 'reject' && pending.kind === 'task-terminal') {
          void host.dispatchOrReject(decided);
          return;
        }
        if (!host.isDraining(taskId)) {
          host.dispatchSync(decided);
          return;
        }
        void host.dispatchOrReject(decided);
      },
    );
  });

  host.registerHandler('arm.approval_timeout', (_envelope, context) => {
    const pending = context.snapshot.task?.approval.pending;
    if (pending === undefined) return;
    const timeoutMs = ctx.deps.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    const timer = setTimeout(() => {
      const reason = `approval timed out after ${timeoutMs}ms with no decision`;
      // A7 (task-terminal reject) needs its terminal plan before the decision
      // resolves; a denied tool authorization (A6) never ends the turn.
      const active = context.taskId === undefined ? undefined : ctx.tasks.get(context.taskId);
      if (active !== undefined && pending.kind === 'task-terminal') {
        beginTerminal(ctx, active, {
          kind: 'failed',
          cause: 'rejected',
          reason,
          retryable: false,
          prepare: async () => {
            await persistAgentTerminalEvidence(ctx, active, 'failed', reason);
            return createEnvelope('task.fail', {
              reason,
              retryable: false,
              failure: DAEMON_TASK_FAILURE,
              ...terminalInferenceUsagePayload(ctx, active),
              ...preparedObservationPayload(active),
              ...agentTerminalPayload(active),
            }, { taskId: active.taskId });
          },
        });
      }
      try {
        ctx.deps.approvalRegistry.resolve(pending.approvalId, 'reject', reason, 'fail-closed');
      } catch {
        // Already resolved by a real decision that raced the timer.
      }
    }, timeoutMs);
    timer.unref?.();
    host.setApprovalTimer(pending.approvalId, timer);
  });

  host.registerHandler('clear.timeout', envelope => {
    host.clearApprovalTimer(envelope.effect.approvalId);
  });

  host.registerHandler('send.approval_resolved', envelope => {
    const { taskId, approvalId, decision } = envelope.effect;
    if (taskId === undefined || approvalId === undefined) return;
    sendApprovalResolved(ctx, taskId, approvalId, decision ?? 'reject');
  });

  host.registerHandler('resolve.approval_promise', envelope => {
    const effect = envelope.effect;
    const request = effect.approvalId !== undefined
      ? host.approvalRequestByApprovalId(effect.approvalId)
      : effect.requestId === undefined ? undefined : host.approvalRequest(effect.requestId);
    if (request === undefined) return;
    host.settleApprovalRequest(request.requestId, {
      approved: effect.approved === true,
      ...(effect.reason === undefined ? {} : { reason: effect.reason }),
    });
  });

  host.registerHandler('resolve.approval', envelope => {
    const effect = envelope.effect;
    if (effect.approvalId === undefined) return;
    try {
      // A dispatched withdrawal is the device's own fail-closed decision.
      ctx.deps.approvalRegistry.resolve(effect.approvalId, effect.decision ?? 'reject', effect.reason, 'fail-closed');
    } catch {
      // Already resolved (finish drain raced a real decision).
    }
  });

  host.registerHandler('dispatch.next_approval', () => ({
    // The reducer stays pure: the executor mints the approvalId the FIFO head
    // is dispatched with, exactly like a direct A1 dispatch.
    completion: { type: 'approval.dispatch_next', approvalId: randomUUID() },
  }));

  return host;
}

function reducerOrigin(origin: ApprovalOrigin): ReducerApprovalOrigin {
  return origin === 'control' ? 'control-socket' : origin;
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
  // Teardown may retain ownership solely to retry disposal or terminal commit.
  if (!active || taskTearingDown(ctx, taskId)) {
    return { approved: false, reason: NOT_ACTIVE };
  }
  // ADR-065 D4b: a task that cannot prompt refuses every tool approval instead of queuing one.
  if (kind === 'tool-authorization' && active.toolAuthorization.onAsk === 'refuse') {
    return { approved: false, reason: NON_INTERACTIVE_REFUSAL };
  }
  const host = approvalHost(ctx);
  // A request can only be dispatched or queued for a task whose reducer phase
  // still accepts approvals. Anything else (cancel, terminal, a start that
  // never activated) fails closed as not active.
  const current = host.current(taskId);
  if (current === undefined || (current.phase !== 'running' && current.phase !== 'awaiting_approval')) {
    return { approved: false, reason: NOT_ACTIVE };
  }
  if (current.approval.pending !== undefined
    && current.approval.queue.length >= MAX_PENDING_APPROVALS_PER_TASK) {
    return {
      approved: false,
      reason: `too many approval requests already queued for task ${taskId} (max ${MAX_PENDING_APPROVALS_PER_TASK}) — rejected fail-closed`,
    };
  }

  // Only an idle task dispatches directly (A1); a non-empty queue never lets
  // this request jump the FIFO head (A2 waits for A4). The reducer mints the
  // approvalId again for a queued request when it finally dispatches.
  const approvalId = current.approval.pending === undefined && current.approval.queue.length === 0
    ? randomUUID()
    : undefined;
  const requestId = host.nextApprovalRequestId();

  return new Promise((resolve) => {
    const onAbort = (): void => {
      void host.dispatchOrReject({
        type: 'approval.withdrawn',
        taskId,
        atMs: Date.now(),
        requestId,
      });
    };
    const request: HostApprovalRequest = {
      taskId,
      requestId,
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
      // Aborted after the caller's first check but before the request event.
      host.settleApprovalRequest(requestId, { approved: false, reason: WITHDRAWN });
      return;
    }
    const requested = host.dispatch({
      type: 'approval.requested',
      taskId,
      atMs: Date.now(),
      requestId,
      kind,
      ...(approvalId === undefined ? {} : { approvalId }),
    });
    // The rows own the happy path. This backstop only makes the "never strand
    // a caller" guarantee total if a future phase makes the row inapplicable.
    const failClosed = (): void => {
      host.settleApprovalRequest(requestId, { approved: false, reason: 'approval request rejected fail-closed' });
    };
    void requested.then((result) => {
      if (result.disposition !== 'applied') failClosed();
    }).catch(failClosed);
  });
}

/**
 * A wire `task.approve` or an in-process `Daemon.approve`: resolves the pending
 * approval it names in the registry, which hands `{ approved: true }` to the
 * session that requested it. A decision for any other id is stale and
 * changes nothing.
 */
export async function handleApprove(ctx: TaskRunnerContext, taskId: string, approvalId: string, decidedBy: ApprovalOrigin): Promise<void> {
  const active = ctx.tasks.get(taskId);
  if (!active) return;
  if (!pendingMatches(ctx, taskId, approvalId, 'approve')) return;
  ctx.deps.approvalRegistry.resolve(approvalId, 'approve', undefined, decidedBy);
}

/**
 * A wire `task.reject` or an in-process `Daemon.reject`: resolves the pending
 * approval it names. Only a task-terminal approval stops the session and
 * reports `task.fail`; tool authorization returns a tool denial and the turn
 * continues. A decision for any other id is stale and changes nothing.
 */
export async function handleReject(ctx: TaskRunnerContext, taskId: string, reason: string | undefined, approvalId: string, decidedBy: ApprovalOrigin): Promise<void> {
  const active = ctx.tasks.get(taskId);
  if (!active) {
    // A decision that names a task already finished is audit-only; report it
    // rather than silently dropping it (the task may have terminalized while
    // this wire frame was in flight).
    const finishedHost = ctx.host;
    if (finishedHost.archivedTask(taskId) !== undefined
      || finishedHost.runnerSnapshot().finished.includes(taskId)) {
      void finishedHost.dispatchOrReject({ type: 'approval.stale', taskId, atMs: Date.now(), approvalId });
      ctx.deps.onStaleApprovalDecision?.(
        taskId,
        'reject',
        `approvalId ${approvalId} arrived after task ${taskId} finished`,
      );
    }
    return;
  }
  const host = ctx.host;
  const current = host.current(taskId);
  if (taskTerminalSelected(ctx, taskId)) {
    // The task already selected its terminal; this reject is audit-only and
    // never interrupts or fails it a second time.
    void host.dispatchOrReject({ type: 'approval.stale', taskId, atMs: Date.now(), approvalId });
    ctx.deps.onStaleApprovalDecision?.(
      taskId,
      'reject',
      `approvalId ${approvalId} arrived after the task's terminal was selected`,
    );
    await settleSemanticTerminal(ctx, active);
    return;
  }
  if (!pendingMatches(ctx, taskId, approvalId, 'reject')) return;
  // Snapshot before resolve: its callback dispatches the A7 terminal.
  const terminatesTask = current?.approval.pending?.kind === 'task-terminal';
  // A7's terminal effects need the plan before the decision resolves.
  const receipt = terminatesTask
    ? beginTerminal(ctx, active, {
        kind: 'failed',
        cause: 'rejected',
        reason: reason ?? 'rejected',
        retryable: false,
        prepare: async () => {
          await interruptBounded(ctx, active);
          // As with cancel, the server has already closed its progress stream.
          await persistAgentTerminalEvidence(ctx, active, 'failed', reason ?? 'rejected');
          return createEnvelope('task.fail', {
            reason: reason ?? 'rejected', retryable: false,
            failure: DAEMON_TASK_FAILURE,
            ...terminalInferenceUsagePayload(ctx, active),
            ...preparedObservationPayload(active),
            ...agentTerminalPayload(active),
          }, { taskId });
        },
      })
    : undefined;
  // Before the terminal: `finish()` rejects whatever is still pending as a
  // local decision, which would echo this decision back to the server.
  ctx.deps.approvalRegistry.resolve(approvalId, 'reject', reason, decidedBy);
  if (receipt === undefined) return;
  // Settle the queued requests behind the one just decided before the
  // terminal bytes are sent.
  void drainApprovals(ctx, taskId);
  await receipt;
}

/**
 * The pending id is set when an approval is dispatched and cleared in the
 * same reducer turn that resolves it, so a match means the registry still
 * holds it. A late, repeated or mistargeted decision is audit-only: it is
 * recorded as `approval.stale` and never revives or re-sends.
 */
function pendingMatches(ctx: TaskRunnerContext, taskId: string, approvalId: string, decision: ApprovalDecision): boolean {
  const host = ctx.host;
  const pending = host.current(taskId)?.approval.pending;
  if (approvalId === pending?.approvalId) return true;
  if (host.current(taskId) !== undefined) {
    void host.dispatchOrReject({
      type: 'approval.stale',
      taskId,
      atMs: Date.now(),
      approvalId,
    });
  }
  ctx.deps.onStaleApprovalDecision?.(
    taskId,
    decision,
    `approvalId ${approvalId} does not match the currently pending approval` +
      (pending ? ` (${pending.approvalId})` : ' (none pending)'),
  );
  return false;
}

/**
 * Report a locally-resolved approval to the server immediately (`task.approval_resolved`).
 * Called synchronously before unblocking the awaiting runtime turn so this envelope is
 * always queued ahead of any resumed-session progress.
 */
export function sendApprovalResolved(ctx: TaskRunnerContext, taskId: string, approvalId: string, decision: ApprovalDecision): void {
  const payload = { approvalId, decision, resolvedBy: 'local', at: new Date().toISOString() } as const;
  ctx.deps.send(createEnvelope('task.approval_resolved', payload, { taskId }));
}

/**
 * `Daemon.approve`/`reject`: decide the pending approval on this device
 * through the same path as a wire decision, then report it to the server
 * as `task.approval_resolved`. A stale `approvalId` changes and reports nothing.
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
