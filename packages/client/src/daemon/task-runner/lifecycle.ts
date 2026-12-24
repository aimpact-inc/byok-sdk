// `TaskRunner` members for shutdown, teardown, limits, cancel and steer
// (see ./support.ts for how a member module runs).
import { createEnvelope, steerRefusalEnvelopeId, type InputImageBlobRef, type SteerRefusalReason } from '@byok-sdk/protocol';
import { INPUT_IMAGES_CAPABILITY } from '@byok-sdk/protocol/constants';
import { BlobIntegrityError } from '../blob-client.js';
import { materializeInputImages } from './input-images.js';
import { isSteerNotDeliveredError } from '../../steer-not-delivered.js';
import { SteerUnsupportedError } from '../../types.js';
import { isRuntimeExecutionFailure } from '../../runtime-failure.js';
import { RuntimeDisposalFailure, isRuntimeDisposalFailure } from '../../platform/disposal-failure.js';
import { DAEMON_TASK_FAILURE } from '../task-failure.js';
import { MAX_TIMER_DELAY_MS } from '../../util/timer-delay.js';
import type { ActiveTask } from './support.js';
import { offerSettlements, raceSettleFirst, taskFinalizing, taskTerminalSelected } from './support.js';
import type { TaskRunner } from '../task-runner.js';
import { DEFAULT_SHUTDOWN_INTERRUPT_TIMEOUT_MS, MAX_DURATION_EXCEEDED_REASON_PREFIX } from './constants.js';
import { hostFor } from './host.js';
import { beginTerminal, drainApprovals, retryTerminalFinalization, terminalEffectsHost } from './finish.js';

export function stopAcceptingOffers(this: TaskRunner): void {
  // #1099 S6: SH1 owns the shutdown gate and its three side effects
  // (revoke all host contexts, stop startup retry, abort in-flight blobs).
  // `stoppingOffers` is now derived from `RunnerStateV1.acceptingOffers`.
  const host = terminalEffectsHost.call(this);
  if (!host.runnerSnapshot().acceptingOffers) return;
  const event = { type: 'shutdown.stop_accepting' as const, atMs: Date.now(), reason: 'shutdown' };
  if (host.isDraining(undefined)) {
    // A shutdown is already in flight on the global mailbox; queue the
    // idempotent gate rather than refusing it.
    void host.dispatch(event).catch(() => undefined);
    return;
  }
  host.dispatchSync(event);
}

export function closeActiveSession(this: TaskRunner, active: ActiveTask): Promise<void> {
  // Store the receipt before close runs. A synchronous throw is a rejected
  // receipt, just like an adapter's asynchronous disposal failure.
  const attempt = active.disposalAttempt ??= Promise.resolve().then(async () => { await active.session.close(); await active.scratch.release(); });
  // Interrupt can start close before finalization waits for it. Observe the
  // rejection here, but retain the receipt until finalization reports it.
  void attempt.catch(() => undefined);
  return attempt;
}

export async function awaitActiveSessionClose(this: TaskRunner, active: ActiveTask): Promise<boolean> {
  const attempt = this['closeActiveSession'](active);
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
    this['deps'].onRuntimeDisposalFailure?.({
      taskId: active.taskId,
      runtimeId: active.adapter.descriptor.id,
      stage: failure.stage,
      reason: failure.message,
    });
    return false;
  }
  this['deps'].runtimeOwnership?.runtimeDisposed(active.taskId);
  return true;
}

export async function interruptBounded(this: TaskRunner, active: ActiveTask, drainEvents = true, capMs?: number): Promise<void> {
  const configuredMs = this['deps'].shutdownInterruptTimeoutMs ?? DEFAULT_SHUTDOWN_INTERRUPT_TIMEOUT_MS;
  const timeoutMs = capMs === undefined ? configuredMs : Math.min(configuredMs, capMs);
  const deadline = Date.now() + timeoutMs;
  if (active.memoryLane?.cancellation === 'await-rpc-abort-or-process-exit') await active.session.interrupt();
  else await raceSettleFirst(() => active.session.interrupt(), timeoutMs);
  // Close drains native stdio even if an ACK arrived before final usage, or
  // the adapter never supplies turn_end. Retain this SAME receipt for finish
  // to await/retry; a deadline is never proof of disposal.
  this['closeActiveSession'](active);
  if (drainEvents) {
    // Drain events already delivered by interrupt before publishing usage.
    // A pending close/next() is not metering authority and cannot hold the
    // cancellation ACK hostage. One scheduler turn drains queued microtasks;
    // a close receipt (including a hung one) is still awaited by finish().
    if (Date.now() < deadline) {
      await Promise.race([active.eventPump ?? Promise.resolve(),
        new Promise<void>(resolve => setImmediate(resolve))]);
    }
  }
}

export async function teardownActiveTask(
  this: TaskRunner, active: ActiveTask, reason: string, retryable: boolean, drainEvents = true, interruptTimeoutMs?: number,
): Promise<boolean> {
  return this['settleSemanticTerminal'](active, {
    kind: 'failed',
    cause: 'failed',
    reason,
    retryable,
    prepare: async () => {
      active.blobAbort.abort();
      await this['interruptBounded'](active, drainEvents, interruptTimeoutMs);
      await this['persistAgentTerminalEvidence'](active, 'failed', reason);
      return createEnvelope('task.fail', {
        reason,
        retryable,
        failure: DAEMON_TASK_FAILURE,
        ...this['terminalInferenceUsagePayload'](active),
        ...this['preparedObservationPayload'](active),
        ...this['agentTerminalPayload'](active),
      }, { taskId: active.taskId });
    },
  });
}

export async function shutdownTask(this: TaskRunner, active: ActiveTask, reason: string, interruptTimeoutMs?: number): Promise<void> {
  // X8: shutdown's terminal semantics are `task.fail` (retryable), never
  // `task.cancelled`. The plan is registered before the event so the selecting
  // row's terminal effects can find it.
  const shutdownReason = `daemon shutting down: ${reason}`;
  const host = hostFor(this);
  const needsRetry = host.current(active.taskId)?.terminal !== undefined
    && host.terminalSettled(active.taskId) === true;
  const receipt = beginTerminal.call(this, active, {
    kind: 'failed',
    cause: 'shutdown',
    reason: shutdownReason,
    retryable: true,
    prepare: async () => {
      active.blobAbort.abort();
      await this['interruptBounded'](active, true, interruptTimeoutMs);
      await this['persistAgentTerminalEvidence'](active, 'failed', shutdownReason);
      return createEnvelope('task.fail', {
        reason: shutdownReason,
        retryable: true,
        failure: DAEMON_TASK_FAILURE,
        ...this['terminalInferenceUsagePayload'](active),
        ...this['preparedObservationPayload'](active),
        ...this['agentTerminalPayload'](active),
      }, { taskId: active.taskId });
    },
  });
  const current = host.current(active.taskId);
  if (needsRetry) {
    // A failed attempt (revoke/evidence/close/commit) is retried with the same
    // token and bytes.
    const retried = await retryTerminalFinalization.call(this, active.taskId, true);
    if (!retried) {
      throw new RuntimeDisposalFailure({
        stage: 'quiescence',
        reason: `${active.adapter.descriptor.id} runtime ownership remains active after shutdown disposal failed`,
      });
    }
    return;
  }
  if (current?.terminal === undefined) {
    await host.dispatch({
      type: 'cancel.received',
      taskId: active.taskId,
      atMs: Date.now(),
      source: 'shutdown',
      reason,
    });
  }
  void drainApprovals.call(this, active.taskId);
  const disposed = await receipt;
  if (!disposed) {
    throw new RuntimeDisposalFailure({
      stage: 'quiescence',
      reason: `${active.adapter.descriptor.id} runtime ownership remains active after shutdown disposal failed`,
    });
  }
}

export function armMaxDurationTimer(this: TaskRunner, active: ActiveTask, maxDurationMs: number): void {
  // `maxDurationMs` is server-supplied and unbounded above; a limit beyond
  // one timer's range (~24.8 days) is armed in capped steps so it still
  // fires at the real limit instead of immediately. Each step replaces
  // `active.maxDurationTimer`, so `finish()` always clears the live one.
  const limitAt = Date.now() + maxDurationMs;
  const arm = (remainingMs: number): void => {
    const capped = remainingMs > MAX_TIMER_DELAY_MS;
    const timer = setTimeout(() => {
      if (capped) {
        if (!taskFinalizing(this, active.taskId)) arm(Math.max(0, limitAt - Date.now()));
        return;
      }
      void this['failActiveTaskForResourceLimit'](
        active.taskId,
        `${MAX_DURATION_EXCEEDED_REASON_PREFIX}: task exceeded its configured wall-clock limit of ${maxDurationMs}ms`,
      );
    }, capped ? MAX_TIMER_DELAY_MS : remainingMs);
    timer.unref?.();
    active.maxDurationTimer = timer;
  };
  arm(maxDurationMs);
}

export async function handleCancel(this: TaskRunner, taskId: string, reason: string | undefined): Promise<void> {
  // Contract §8.2(1) / AC11: the FIRST statement of this handler, before the
  // active-task lookup and before any `await`. A cancel and a
  // `task_assertion.issue` can arrive as two frames the daemon dispatches on
  // the same tick; revoking anywhere below an await would leave a window in
  // which a task this device has already agreed to cancel can still mint new
  // tool authority. Unconditional, so it covers the not-yet-registered offer
  // window too — a taskId with no nonces is simply a no-op here.
  this['revokeHostToolsetContexts'](taskId);
  const active = this['tasks'].get(taskId);
  const host = hostFor(this);
  if (!active) {
    const current = host.current(taskId);
    if (current === undefined) {
      if (this['startupOwnership'].has(taskId) && !this['inFlightOffers'].has(taskId)) {
        await this['startupOwnership'].dispose(taskId);
        return;
      }
      host.dispatchSync({ type: 'cancel.received', taskId, atMs: Date.now(), source: 'wire', ...(reason === undefined ? {} : { reason }) });
      host.endTask(taskId);
      this['inFlightBlobAborts'].get(taskId)?.abort();
      return;
    }
    if (current.phase === 'claiming' && !current.claim.journaled && !current.claim.sent) {
      this['inFlightBlobAborts'].get(taskId)?.abort();
      host.dispatchSync({ type: 'cancel.received', taskId, atMs: Date.now(), source: 'wire' });
      return;
    }
    if (current.phase === 'claimed') {
      this['inFlightBlobAborts'].get(taskId)?.abort();
      host.dispatchSync({ type: 'cancel.received', taskId, atMs: Date.now(), source: 'wire', ...(reason === undefined ? {} : { reason }) });
      return;
    }
    if (['received', 'admitting', 'claiming', 'declined', 'terminalizing', 'retiring'].includes(current.phase)) {
      host.dispatchSync({ type: 'cancel.received', taskId, atMs: Date.now(), source: 'wire', ...(reason === undefined ? {} : { reason }) });
    }
    if (this['startupOwnership'].has(taskId) && !this['inFlightOffers'].has(taskId)) {
      await this['startupOwnership'].dispose(taskId);
      return;
    }
    this['inFlightBlobAborts'].get(taskId)?.abort();
    return;
  }
  // A previous attempt that settled as failed (revoke/evidence/close/commit)
  // is retried with the SAME token and bytes; a competing control shares it.
  const needsRetry = host.current(taskId)?.terminal !== undefined
    && host.terminalSettled(taskId) === true;
  // X4/X5: the reducer selects `cancelled` (first-terminal-wins) and orders
  // revoke -> abort -> interrupt -> evidence -> envelope. This adapter keeps
  // the exact IO and sends the plan's bytes.
  const receipt = beginTerminal.call(this, active, {
    kind: 'cancelled',
    cause: 'cancelled',
    reason,
    retryable: false,
    prepare: async () => {
      active.blobAbort.abort();
      await this['interruptBounded'](active);
      // Deliberately NOT active.batcher.flush()-ed here (M1-4 e2e finding):
      // §4's "server state is authoritative on its own action" rule means the
      // server already moved this task to `Cancelled` — and already closed
      // this task's ServerTaskEvent queue (hub.ts's onStateChange, called
      // synchronously from cancelTask() before task.cancel is even sent) —
      // before this notification reaches the daemon at all. Any progress
      // still buffered in the batcher at this point can therefore never reach
      // an embedder no matter what: sending it only draws a
      // dropped/illegal-transition warning on the server for a `task.progress`
      // arriving against an already-terminal task (hub.ts's onProgress has no
      // §9 stale-terminal-message idempotency for task.progress the way it
      // does for task.complete/fail/cancelled). `finish()` below already stops
      // the batcher; nothing else needs to happen with its buffer contents.
      // M1 gap #6: the canonical, explicit cancellation message — no longer
      // `task.fail({reason:'cancelled'})`.
      await this['persistAgentTerminalEvidence'](active, 'cancelled', reason);
      return createEnvelope('task.cancelled', {
        reason, ...this['terminalInferenceUsagePayload'](active), ...this['agentTerminalPayload'](active),
      }, { taskId });
    },
  });
  if (needsRetry) {
    await retryTerminalFinalization.call(this, taskId, true);
    return;
  }
  if (host.current(taskId)?.terminal === undefined) {
    await host.dispatchOrReject({
      type: 'cancel.received', taskId, atMs: Date.now(), source: 'wire',
      ...(reason === undefined ? {} : { reason }),
    });
  }
  void drainApprovals.call(this, taskId);
  await receipt;
}

/**
 * Reports a steer this device received and did not deliver to the runtime
 * (wire v7, #2009). The envelope id derives from the steer's id, so every
 * replay of one refusal is the same envelope; it carries no content, so it is
 * plaintext on a sealed task too.
 */
export async function refuseSteer(this: TaskRunner, taskId: string, steerMessageId: string, reason: SteerRefusalReason | 'invalid_request'): Promise<void> {
  this['deps'].send(createEnvelope('task.steer_refused', { steerMessageId, reason }, { taskId, id: await steerRefusalEnvelopeId(steerMessageId) }));
}

export async function handleSteer(this: TaskRunner, taskId: string, steerMessageId: string, text: string, images?: readonly InputImageBlobRef[]): Promise<void> {
  const active = this['tasks'].get(taskId);
  if (!active) {
    await refuseSteer.call(this, taskId, steerMessageId, 'task_not_active');
    return;
  }
  // A stale relay can still send a steer after the runtime disables its channel.
  if (!active.steer || !active.adapter.descriptor.capabilities.steer) {
    console.error(
      `[byok/client] inbound task.steer for task ${taskId} rejected: runtime "${active.adapter.descriptor.id}" declares no steering channel — acked without retry; this envelope should have been gated server-side`,
    );
    await refuseSteer.call(this, taskId, steerMessageId, 'steer_unsupported');
    return;
  }
  try {
    if (images === undefined) {
      await active.session.steer(text);
      return;
    }
    const { inputImages, advertisedCapabilities } = this['deps'];
    if (inputImages === undefined || !advertisedCapabilities().includes(INPUT_IMAGES_CAPABILITY) || active.session.capabilities?.images !== true) {
      await refuseSteer.call(this, taskId, steerMessageId, 'steer_unsupported');
      return;
    }
    if (taskTerminalSelected(this, taskId)) {
      await refuseSteer.call(this, taskId, steerMessageId, 'task_not_active');
      return;
    }
    const files = await materializeInputImages(images, inputImages, active.scratch, active.blobAbort.signal);
    if (this['tasks'].get(taskId) !== active || taskTerminalSelected(this, taskId)) {
      await refuseSteer.call(this, taskId, steerMessageId, 'task_not_active');
      return;
    }
    await active.session.steer(text, { images: files });
  } catch (err) {
    // A cancel runs ahead of this steer (#2304). Its teardown, from the
    // terminal it selects to retirement, closed the session under the steer,
    // so the steer never reached the runtime. A turn that ends on its own says so
    // itself: the pump has not selected the terminal yet.
    if (this['tasks'].get(taskId) !== active || taskTerminalSelected(this, taskId) || isSteerNotDeliveredError(err)) {
      await refuseSteer.call(this, taskId, steerMessageId, 'task_not_active');
      return;
    }
    if (err instanceof BlobIntegrityError) {
      await refuseSteer.call(this, taskId, steerMessageId, 'invalid_request');
      return;
    }
    if (err instanceof SteerUnsupportedError) {
      console.error(
        `[byok/client] inbound task.steer for task ${taskId} rejected: runtime "${err.runtimeId}" has no steering channel (${err.message}) — acked without retry; this envelope should have been gated server-side`,
      );
      await refuseSteer.call(this, taskId, steerMessageId, 'steer_unsupported');
      return;
    }
    // OAR refuses an input over the runtime's byte bound (agy) before sending it; a redelivery would be refused the same way.
    if (isRuntimeExecutionFailure(err) && err.failure.class === 'input_too_large') {
      console.error(
        `[byok/client] inbound task.steer for task ${taskId} dropped: runtime "${active.adapter.descriptor.id}" refused it before delivery (${err.message}) — acked without retry`,
      );
      await refuseSteer.call(this, taskId, steerMessageId, 'input_too_large');
      return;
    }
    throw err;
  }
}

/**
 * Shutdown of every currently active task for the control socket's `shutdown` RPC.
 * Soft interrupt remains bounded, while each task's authoritative close receipt must
 * settle. Reports `task.fail` with `retryable: true` rather than `task.cancelled`.
 * Must be called after `stopAcceptingOffers` and before the connection closes.
 */
export async function shutdownActiveTasks(this: TaskRunner, reason: string, interruptTimeoutMs?: number): Promise<void> {
  this.closeTaskMcpObservations();
  // S6: SH3 records the drain and SH6 the completion. The task-level work
  // stays here so each `shutdownTask` keeps its own X8 terminal receipt.
  const host = hostFor(this);
  const offers = offerSettlements.get(this);
  if (offers?.size) await Promise.all(offers);
  // `shutdownActiveTasks` is also used as a per-runner task cleanup by
  // embedders/tests. Only a real shutdown (stopAcceptingOffers already
  // reduced SH1) records the global shutdown state; otherwise a later offer
  // on the same runner would be declined as "daemon is shutting down".
  const announce = !host.runnerSnapshot().acceptingOffers;
  // Start every shutdown terminal synchronously, before any dispatch can
  // yield: a concurrent `task.cancel` must lose first-terminal-wins to the
  // device's own shutdown fail (task-runner-cancel-native oracle).
  const active = [...this['tasks'].values()];
  const terminations = active.map((task) => this['shutdownTask'](task, reason, interruptTimeoutMs));
  if (announce) await host.dispatch({ type: 'shutdown.drain', atMs: Date.now(), reason: reason });
  await Promise.all(terminations);
  await this['startupOwnership'].disposeAll();
  if (announce) await host.dispatch({ type: 'shutdown.completed', atMs: Date.now() });
}

/**
 * Shared entry point for resource-limit enforcers (wall-clock `maxDurationMs`
 * and output-cap `maxTaskOutputBytes`). Looks the task up fresh by id, no-ops
 * if already gone, and tears it down with `retryable: false`.
 */
export async function failActiveTaskForResourceLimit(
  this: TaskRunner,
  taskId: string,
  reason: string,
  drainEvents = true,
): Promise<void> {
  const active = this['tasks'].get(taskId);
  if (!active) return;
  await this['teardownActiveTask'](active, reason, false, drainEvents);
}
