// `TaskRunner` members for shutdown, teardown, limits, cancel and steer.
import { type InputImageBlobRef, type SteerRefusalReason, type UnrecognizedToken, createEnvelope } from '@byok-sdk/wire';
import { steerRefusalEnvelopeId } from '@byok-sdk/wire/internal';
import { INPUT_IMAGES_CAPABILITY } from '@byok-sdk/wire/internal';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { isRuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { isSteerNotDeliveredError } from '@byok-sdk/runtime/internal';
import { SteerUnsupportedError } from '@byok-sdk/runtime/internal';
import { MAX_TIMER_DELAY_MS } from '@byok-sdk/platform/internal';
import { BlobIntegrityError } from '../blob-client.js';
import { DAEMON_TASK_FAILURE } from '../task-failure.js';
import { MAX_DURATION_EXCEEDED_REASON_PREFIX } from '@byok-sdk/kernel/internal';
import { notifyHomeChanged, type TaskRunnerContext } from './context.js';
import { type DeviceNotSteered, decideDevice } from '@byok-sdk/kernel';
import {
  activeCancelPlan,
  hasRetryableTerminalFailure,
  interruptBounded,
  retryPendingSemanticTerminal,
  retryTerminalFinalization,
  settleSemanticTerminal,
  terminalEffectsHost,
  trackFinalization,
} from './finish.js';
import type { HostDispatchResult } from './host.js';
import { materializeInputImages } from './input-images.js';
import { revokeAllHostToolsetContexts, revokeHostToolsetContexts } from './mcp-contexts.js';
import { taskFinalizing, taskTerminalSelected, type ActiveTask } from './support.js';
import {
  agentTerminalPayload,
  persistAgentTerminalEvidence,
  preparedObservationPayload,
  terminalInferenceUsagePayload,
} from './terminal-evidence.js';

export { interruptBounded };

export function stopAcceptingOffers(ctx: TaskRunnerContext): void {
  const host = terminalEffectsHost(ctx);
  if (!host.stopAcceptingOffers()) return;
  revokeAllHostToolsetContexts(ctx);
  ctx.startupOwnership.stopRetry();
  for (const active of ctx.tasks.values()) {
    const pending = active.pendingSemanticTerminal;
    if (pending?.retryTimer !== undefined) {
      clearTimeout(pending.retryTimer);
      pending.retryTimer = undefined;
    }
  }
  for (const abort of ctx.inFlightBlobAborts.values()) abort.abort();
  notifyHomeChanged(ctx);
}

export async function teardownActiveTask(
  ctx: TaskRunnerContext, active: ActiveTask, reason: string, retryable: boolean, drainEvents = true, interruptTimeoutMs?: number,
): Promise<boolean> {
  return settleSemanticTerminal(ctx, active, {
    kind: 'failed',
    cause: 'failed',
    reason,
    retryable,
    prepare: async () => {
      active.blobAbort.abort();
      await interruptBounded(ctx, active, drainEvents, interruptTimeoutMs);
      await persistAgentTerminalEvidence(ctx, active, 'failed', reason);
      return createEnvelope('task.fail', {
        reason,
        retryable,
        failure: DAEMON_TASK_FAILURE,
        ...terminalInferenceUsagePayload(ctx, active),
        ...preparedObservationPayload(active),
        ...agentTerminalPayload(active),
      }, { taskId: active.taskId });
    },
  });
}

export async function shutdownTask(ctx: TaskRunnerContext, active: ActiveTask, reason: string, interruptTimeoutMs?: number): Promise<void> {
  const shutdownReason = `daemon shutting down: ${reason}`;
  const host = terminalEffectsHost(ctx);
  const current = host.current(active.taskId);
  if (current === undefined) return;
  const intent = host.terminalIntent(active.taskId);
  const alreadyEnding = current.phase.phase === 'ending' || current.phase.phase === 'ended';
  if (alreadyEnding) {
    if (host.terminalSettled(active.taskId) === true && hasRetryableTerminalFailure(intent)) {
      const retried = await retryTerminalFinalization(ctx, active.taskId, true);
      if (!retried) {
        throw new RuntimeDisposalFailure({
          stage: 'quiescence',
          reason: `${active.adapter.descriptor.id} runtime ownership remains active after shutdown disposal failed`,
        });
      }
      return;
    }
    const disposed = await (host.terminalReceipt(active.taskId) ?? Promise.resolve(true));
    if (!disposed) {
      throw new RuntimeDisposalFailure({
        stage: 'quiescence',
        reason: `${active.adapter.descriptor.id} runtime ownership remains active after shutdown disposal failed`,
      });
    }
    return;
  }
  if (current.phase.phase === 'running' || current.phase.phase === 'starting') {
    if (active.pendingRejectedApproval !== undefined) {
      const disposed = await settleSemanticTerminal(ctx, active);
      if (!disposed) {
        throw new RuntimeDisposalFailure({
          stage: 'quiescence',
          reason: `${active.adapter.descriptor.id} runtime ownership remains active after shutdown disposal failed`,
        });
      }
      return;
    }
    if (active.pendingSemanticTerminal !== undefined) {
      const disposed = await retryPendingSemanticTerminal(ctx, active);
      if (!disposed) {
        throw new RuntimeDisposalFailure({
          stage: 'quiescence',
          reason: `${active.adapter.descriptor.id} runtime ownership remains active after shutdown disposal failed`,
        });
      }
      return;
    }
    const receipt = host.dispatchTerminal(
      active.taskId,
      { kind: 'fail', reason: shutdownReason, retryable: true },
      {
        kind: 'failed',
        cause: 'shutdown',
        reason: shutdownReason,
        retryable: true,
        prepare: async () => {
          active.blobAbort.abort();
          await interruptBounded(ctx, active, true, interruptTimeoutMs);
          await persistAgentTerminalEvidence(ctx, active, 'failed', shutdownReason);
          return createEnvelope('task.fail', {
            reason: shutdownReason,
            retryable: true,
            failure: DAEMON_TASK_FAILURE,
            ...terminalInferenceUsagePayload(ctx, active),
            ...preparedObservationPayload(active),
            ...agentTerminalPayload(active),
          }, { taskId: active.taskId });
        },
      },
    );
    trackFinalization(ctx, active.taskId, receipt);
    const disposed = await receipt;
    if (!disposed) {
      throw new RuntimeDisposalFailure({
        stage: 'quiescence',
        reason: `${active.adapter.descriptor.id} runtime ownership remains active after shutdown disposal failed`,
      });
    }
  }
}

export function armMaxDurationTimer(ctx: TaskRunnerContext, active: ActiveTask, maxDurationMs: number): void {
  const limitAt = Date.now() + maxDurationMs;
  const arm = (remainingMs: number): void => {
    const capped = remainingMs > MAX_TIMER_DELAY_MS;
    const timer = setTimeout(() => {
      if (capped) {
        if (!taskFinalizing(ctx, active.taskId)) arm(Math.max(0, limitAt - Date.now()));
        return;
      }
      void failActiveTaskForResourceLimit(
        ctx,
        active.taskId,
        `${MAX_DURATION_EXCEEDED_REASON_PREFIX}: task exceeded its configured wall-clock limit of ${maxDurationMs}ms`,
      );
    }, capped ? MAX_TIMER_DELAY_MS : remainingMs);
    timer.unref?.();
    active.maxDurationTimer = timer;
  };
  arm(maxDurationMs);
}

export async function handleCancel(ctx: TaskRunnerContext, taskId: string, reason: string | undefined): Promise<void> {
  // Contract §8.2(1) / AC11: the FIRST statement of this handler, before the
  // active-task lookup and before any `await`.
  revokeHostToolsetContexts(ctx, taskId);
  const active = ctx.tasks.get(taskId);
  const host = terminalEffectsHost(ctx);
  if (!active) {
    const current = host.current(taskId);
    if (current === undefined) {
      if (ctx.startupOwnership.has(taskId) && !ctx.inFlightOffers.has(taskId)) {
        await ctx.startupOwnership.dispose(taskId);
        return;
      }
      // `decideDevice(null, { kind: 'cancel' })` refuses Unknown and records bounded pendingCancelled.
      await host.dispatch(taskId, { kind: 'cancel' }, { ...(reason === undefined ? {} : { cancelReason: reason }) });
      ctx.inFlightBlobAborts.get(taskId)?.abort();
      return;
    }
    const phase = current.phase.phase;
    if (phase === 'received') {
      // Pre-claim cancel: once committed, record in pendingCancelled so a redelivered
      // offer after `endOffer` is also declined, and abort any in-flight admission I/O.
      try {
        await host.dispatch(taskId, { kind: 'cancel' }, { ...(reason === undefined ? {} : { cancelReason: reason }) });
      } finally {
        const nextPhase = host.current(taskId)?.phase.phase;
        if (nextPhase === 'ending' || nextPhase === 'ended') {
          host.recordPendingCancel(taskId, reason);
          ctx.inFlightBlobAborts.get(taskId)?.abort();
        }
      }
      return;
    }
    if (phase === 'claiming' || phase === 'starting') {
      let dispatchResult: HostDispatchResult | undefined;
      try {
        dispatchResult = await host.dispatch(taskId, { kind: 'cancel' }, { ...(reason === undefined ? {} : { cancelReason: reason }) });
      } finally {
        const nextPhase = host.current(taskId)?.phase.phase;
        if (nextPhase === 'ending' || nextPhase === 'ended') {
          ctx.inFlightBlobAborts.get(taskId)?.abort();
        }
      }
      // If `worker_started` committed ahead of this queued cancel and installed
      // an active terminal intent, await that active cancellation receipt.
      const activeReceipt = dispatchResult?.terminalReceipt ?? host.terminalReceipt(taskId);
      if (activeReceipt !== undefined) {
        await activeReceipt;
        return;
      }
      if (ctx.startupOwnership.has(taskId) && !ctx.inFlightOffers.has(taskId)) {
        await ctx.startupOwnership.dispose(taskId);
      }
      return;
    }
    if (ctx.startupOwnership.has(taskId) && !ctx.inFlightOffers.has(taskId)) {
      await ctx.startupOwnership.dispose(taskId);
      return;
    }
    ctx.inFlightBlobAborts.get(taskId)?.abort();
    return;
  }
  const current = host.current(taskId);
  if (current === undefined) return;
  const intent = host.terminalIntent(taskId);
  const alreadyEnding = current.phase.phase === 'ending' || current.phase.phase === 'ended';
  if (alreadyEnding) {
    if (host.terminalSettled(taskId) === true && hasRetryableTerminalFailure(intent)) {
      await retryTerminalFinalization(ctx, taskId, true);
      return;
    }
    await (host.terminalReceipt(taskId) ?? Promise.resolve(true));
    return;
  }
  if (current.phase.phase === 'running' || current.phase.phase === 'starting') {
    const receipt = host.dispatchTerminal(
      taskId,
      { kind: 'cancel' },
      activeCancelPlan(ctx, active, reason),
      { ...(reason === undefined ? {} : { cancelReason: reason }) },
    );
    trackFinalization(ctx, taskId, receipt);
    await receipt;
  }
}

/** Wire v9 has no known reason for a steer whose content is invalid, so a Host reads this one as `unknown` and keeps the token. */
const STEER_INVALID = 'invalid_request' as UnrecognizedToken;

function wireSteerRefusal(reason: DeviceNotSteered): SteerRefusalReason {
  switch (reason) {
    case 'unsupported':
      return 'steer_unsupported';
    case 'not_active':
      return 'task_not_active';
    case 'too_long':
      return 'input_too_large';
    case 'invalid':
      return STEER_INVALID;
  }
}

/**
 * Reports a steer this device received and did not deliver to the runtime
 * (wire v7, #2009).
 */
export async function refuseSteer(ctx: TaskRunnerContext, taskId: string, steerMessageId: string, reason: SteerRefusalReason): Promise<void> {
  ctx.deps.send(createEnvelope('task.steer_refused', { steerMessageId, reason }, { taskId, id: await steerRefusalEnvelopeId(steerMessageId) }));
}

export async function handleSteer(ctx: TaskRunnerContext, taskId: string, steerMessageId: string, text: string, images?: readonly InputImageBlobRef[]): Promise<void> {
  const active = ctx.tasks.get(taskId);
  const execution = ctx.host.current(taskId) ?? null;
  const sealed = execution?.offer.sealsInput === true;
  const decision = decideDevice(execution, { kind: 'steer', sealed });
  const refused = decision.effects.find((effect): effect is { readonly kind: 'refuse_steer'; readonly reason: DeviceNotSteered } => effect.kind === 'refuse_steer');
  if (refused !== undefined || !active) {
    const wireReason = refused !== undefined ? wireSteerRefusal(refused.reason) : 'task_not_active';
    if (wireReason === 'steer_unsupported' && active !== undefined) {
      console.error(
        `[byok/client] inbound task.steer for task ${taskId} rejected: runtime "${active.adapter.descriptor.id}" declares no steering channel — acked without retry; this envelope should have been gated server-side`,
      );
    }
    await refuseSteer(ctx, taskId, steerMessageId, wireReason);
    return;
  }
  if (!active.steer || !active.adapter.descriptor.capabilities.steer) {
    console.error(
      `[byok/client] inbound task.steer for task ${taskId} rejected: runtime "${active.adapter.descriptor.id}" declares no steering channel — acked without retry; this envelope should have been gated server-side`,
    );
    await refuseSteer(ctx, taskId, steerMessageId, 'steer_unsupported');
    return;
  }
  try {
    if (images === undefined) {
      await active.session.steer(text);
      return;
    }
    const { inputImages, advertisedCapabilities } = ctx.deps;
    if (inputImages === undefined || !advertisedCapabilities().includes(INPUT_IMAGES_CAPABILITY) || active.session.capabilities?.images !== true) {
      await refuseSteer(ctx, taskId, steerMessageId, 'steer_unsupported');
      return;
    }
    if (taskTerminalSelected(ctx, taskId)) {
      await refuseSteer(ctx, taskId, steerMessageId, 'task_not_active');
      return;
    }
    const files = await materializeInputImages(images, inputImages, active.scratch, active.blobAbort.signal);
    if (ctx.tasks.get(taskId) !== active || taskTerminalSelected(ctx, taskId)) {
      await refuseSteer(ctx, taskId, steerMessageId, 'task_not_active');
      return;
    }
    await active.session.steer(text, { images: files });
  } catch (err) {
    if (ctx.tasks.get(taskId) !== active || taskTerminalSelected(ctx, taskId) || isSteerNotDeliveredError(err)) {
      await refuseSteer(ctx, taskId, steerMessageId, 'task_not_active');
      return;
    }
    if (err instanceof BlobIntegrityError) {
      await refuseSteer(ctx, taskId, steerMessageId, STEER_INVALID);
      return;
    }
    if (err instanceof SteerUnsupportedError) {
      console.error(
        `[byok/client] inbound task.steer for task ${taskId} rejected: runtime "${err.runtimeId}" has no steering channel (${err.message}) — acked without retry; this envelope should have been gated server-side`,
      );
      await refuseSteer(ctx, taskId, steerMessageId, 'steer_unsupported');
      return;
    }
    if (isRuntimeExecutionFailure(err) && err.failure.class === 'input_too_large') {
      console.error(
        `[byok/client] inbound task.steer for task ${taskId} dropped: runtime "${active.adapter.descriptor.id}" refused it before delivery (${err.message}) — acked without retry`,
      );
      await refuseSteer(ctx, taskId, steerMessageId, 'input_too_large');
      return;
    }
    throw err;
  }
}

/**
 * Shutdown of every currently active task for the control socket's `shutdown` RPC.
 */
export async function shutdownActiveTasks(ctx: TaskRunnerContext, reason: string, interruptTimeoutMs?: number): Promise<void> {
  for (const task of ctx.tasks.values()) task.mcpObservations?.close();
  const host = ctx.host;
  if (ctx.offerSettlements.size > 0) await Promise.all(ctx.offerSettlements);
  const announce = !host.runnerSnapshot().acceptingOffers;
  const active = [...ctx.tasks.values()];
  const terminations = active.map((task) => shutdownTask(ctx, task, reason, interruptTimeoutMs));
  if (announce) host.beginShutdownDrain(reason);
  await Promise.all(terminations);
  await ctx.startupOwnership.disposeAll();
  if (announce) host.completeShutdown();
}

/**
 * Shared entry point for resource-limit enforcers (wall-clock `maxDurationMs`
 * and output-cap `maxTaskOutputBytes`).
 */
export async function failActiveTaskForResourceLimit(
  ctx: TaskRunnerContext,
  taskId: string,
  reason: string,
  drainEvents = true,
): Promise<void> {
  const active = ctx.tasks.get(taskId);
  if (!active) return;
  await teardownActiveTask(ctx, active, reason, false, drainEvents);
}
