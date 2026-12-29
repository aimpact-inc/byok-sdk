// `TaskRunner` members for terminal payloads, the staged result and Agent terminal evidence.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  type ClaimedExecutor,
  MOST_RESIDENT_BYTES,
  type TerminalAgentHomeMemoryChange,
  type TerminalAgentHomeProjection,
  type TerminalInferenceUsage,
  type TerminalPreparedObservation,
  type TerminalResidentMemoryOverLimit,
} from '@byok-sdk/wire';
import { TERMINAL_INFERENCE_USAGE_MAX_DURATION_MS } from '@byok-sdk/wire/internal';
import type { AgentRef } from '../../agent-home.js';
import { compareAgentHomeMemory, digestAgentHomeMemory } from '../../agent-home-readers.js';
import type { AgentTerminalCause } from '../agent-session-handoff-store.js';
import { claimedExecutorFor } from '../terminal-identity.js';
import { AGENT_TERMINAL_EVIDENCE_MAX_ATTEMPTS } from '@byok-sdk/kernel/internal';
import type { TaskRunnerContext } from './context.js';
import {
  AGENT_TERMINAL_EVIDENCE_RETRY_DELAY_MS,
  errorMessage,
  isKnownRuntimeId,
  taskMessageSendAttempted,
  terminalUsageNumber,
  type ActiveTask,
} from './support.js';

export function terminalInferenceUsagePayload(ctx: TaskRunnerContext, active: ActiveTask): { usage?: TerminalInferenceUsage } {
  const release = ctx.deps.localAgentRelease;
  const runtimeId = active.adapter.descriptor.id;
  if (!isKnownRuntimeId(runtimeId)) return {};
  const { usageSteps: steps, stepsTruncated } = active;
  if (release === undefined || steps === undefined) return {};
  const { model, inputTokens: promptTokens, outputTokens: completionTokens, cachedInputTokens, reasoningTokens } = active.lastUsage ?? {};

  const nowMs = Date.now();
  const durationMs = terminalUsageNumber(nowMs - active.startedAtMs, TERMINAL_INFERENCE_USAGE_MAX_DURATION_MS);

  return {
    usage: {
      runtime: runtimeId,
      clientVersion: release.version,
      reportedAt: new Date(nowMs).toISOString(),
      ...(promptTokens === undefined ? {} : { promptTokens }),
      ...(completionTokens === undefined ? {} : { completionTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
      ...(model === undefined ? {} : { model }),
      ...(durationMs === undefined ? {} : { durationMs }),
      stepGranularity: active.adapter.descriptor.usageStepGranularity ?? 'turn_aggregate',
      steps,
      ...(stepsTruncated === undefined ? {} : { stepsTruncated }),
    },
  };
}

export function preparedObservationPayload(active: ActiveTask): { preparedObservation?: TerminalPreparedObservation } {
  const observed = active.prepared;
  if (observed?.initialPromptTokens === undefined || observed.maxPromptTokens === undefined) return {};
  return {
    preparedObservation: {
      requestDigest: observed.requestDigest,
      initialPromptTokens: observed.initialPromptTokens,
      maxPromptTokens: observed.maxPromptTokens,
    },
  };
}

export function agentTerminalPayload(
  active: ActiveTask,
): {
  executor: ClaimedExecutor;
  agentRef?: AgentRef;
  agentHomeProjection?: TerminalAgentHomeProjection;
  agentHomeMemoryChange?: TerminalAgentHomeMemoryChange;
  residentMemoryOverLimit?: TerminalResidentMemoryOverLimit;
} {
  // An active task was claimed, so its terminal always echoes the executor.
  return {
    executor: claimedExecutorFor(active.adapter.descriptor.id),
    ...(active.agentRef === undefined ? {} : { agentRef: active.agentRef }),
    ...(active.appliedAgentHomeProjection === undefined ? {} : { agentHomeProjection: active.appliedAgentHomeProjection }),
    ...(active.agentHomeMemoryChange === undefined ? {} : { agentHomeMemoryChange: active.agentHomeMemoryChange }),
    ...(active.residentMemoryOverLimit === undefined ? {} : { residentMemoryOverLimit: active.residentMemoryOverLimit }),
  };
}

export async function persistAgentTerminalEvidence(
  ctx: TaskRunnerContext,
  active: ActiveTask,
  cause: AgentTerminalCause,
  reason?: string,
): Promise<boolean> {
  // Cancellation revokes publication. Ordinary failure preserves a message that
  // may already be in transport, including its existing admission recovery gate.
  // For unsent messages, join activation and revoke before terminal truth.
  if (cause === 'cancelled' || (cause === 'failed' && !taskMessageSendAttempted(ctx, active.taskId))) {
    await active.messageOutbox?.revoke(active.taskId);
  }
  await measureReaderMemoryChange(active);
  await measureResidentMemorySize(active);
  const agentRef = active.agentRef;
  const handoff = active.agentHandoff;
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
    return true;
  }
  console.warn(
    `[byok/client] Agent terminal evidence for ${active.taskId} remained unavailable after ` +
      `${AGENT_TERMINAL_EVIDENCE_MAX_ATTEMPTS} attempts; publishing the exact terminal and retrying during cleanup: ${errorMessage(result.error)}`,
  );
  return false;
}

export async function measureReaderMemoryChange(active: ActiveTask): Promise<void> {
  if (active.readerMemoryBaseline === undefined || active.agentHomeMemoryChange !== undefined) return;
  const after = await digestAgentHomeMemory(active.agentBinding.resolution.canonicalHome);
  active.agentHomeMemoryChange ??= compareAgentHomeMemory(
    active.readerMemoryBaseline.digest,
    after,
    active.agentBinding.lease.writerOverlapped(),
  );
}

/**
 * A writer Attempt's `MEMORY.md` over `RESIDENT_MEMORY_MAX_BYTES` (#1439):
 * one `lstat` of the canonical home's file, a regular file only, its size from
 * the stat as `digestAgentHomeMemory` does. Content is not read, truncated or
 * repaired. A failed `lstat` leaves the evidence absent.
 */
async function measureResidentMemorySize(active: ActiveTask): Promise<void> {
  if (active.agentHandoff.homeAccess !== undefined) return;
  const stat = await fs.lstat(path.join(active.agentBinding.resolution.canonicalHome, 'MEMORY.md')).catch(() => undefined);
  active.residentMemoryOverLimit = stat?.isFile() === true && stat.size > MOST_RESIDENT_BYTES ? { byteCount: stat.size } : undefined;
}

export async function retryAgentTerminalEvidence(
  write: () => Promise<unknown>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown }> {
  let lastError: unknown = new Error('Agent terminal evidence write did not run');
  for (let attempt = 1; attempt <= AGENT_TERMINAL_EVIDENCE_MAX_ATTEMPTS; attempt++) {
    try {
      await write();
      return { ok: true };
    } catch (error) {
      lastError = error;
      if (attempt < AGENT_TERMINAL_EVIDENCE_MAX_ATTEMPTS) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, AGENT_TERMINAL_EVIDENCE_RETRY_DELAY_MS);
          timer.unref?.();
        });
      }
    }
  }
  return { ok: false, error: lastError };
}

export function reportAgentTerminalEvidenceFailure(ctx: TaskRunnerContext, input: {
  taskId: string;
  agentRef: AgentRef;
  runtimeId: string;
  cwd: string;
  cause: AgentTerminalCause;
  reason?: string;
  error: unknown;
}): void {
  const error = errorMessage(input.error);
  console.error(
    `[byok/client] Agent terminal evidence permanently unavailable for ${input.taskId} after ` +
      `${AGENT_TERMINAL_EVIDENCE_MAX_ATTEMPTS} attempts; terminal publication continued to avoid a stuck cloud task: ${error}`,
  );
  ctx.deps.onAgentTerminalEvidenceFailure?.({
    taskId: input.taskId,
    agentRef: input.agentRef,
    runtimeId: input.runtimeId,
    cwd: input.cwd,
    cause: input.cause,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    attempts: AGENT_TERMINAL_EVIDENCE_MAX_ATTEMPTS,
    error,
  });
}
