import { type Envelope, type TerminalInferenceUsage, type TerminalInferenceUsageStep } from '@byok-sdk/wire';
import { readTaskFailure } from '@byok-sdk/wire/internal';
import { inactive } from './team.js';
import type { ExecutionUsageFact } from './sync.js';
import { closeWaitingOn, type Thread, type ThreadsState } from './threads.js';
import type { Rejection, Turn, TurnFailure } from './turn.js';

type TerminalEnvelope = Extract<Envelope, { type: 'task.complete' | 'task.fail' | 'task.cancelled' | 'task.decline' }>;
type AttemptTimes = { readonly claimedAt?: string; readonly terminalAt?: string };
type SessionState = { readonly threads: Readonly<Record<string, Thread>> };
type ResumeState = SessionState & Pick<ThreadsState, 'threadCleanups'> & {
  readonly team: { readonly bots: Readonly<Record<string, Parameters<typeof inactive>[0]>> };
  readonly rejected: readonly Rejection[];
};

function parseIsoMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The evidence that an execution started, independent of its usage or conclusion. */
export function executionStartedAt(attempt: AttemptTimes | undefined): number | undefined {
  return parseIsoMs(attempt?.claimedAt);
}

/** The structured failure and display reason carried by a validated terminal. */
export function failureOfTerminal(envelope: TerminalEnvelope | undefined): TurnFailure | undefined {
  if (envelope?.type !== 'task.fail') return undefined;
  const { payload } = envelope;
  const reason = payload.sealed === undefined ? payload.reason : undefined;
  if (!payload.failure) return reason ? { class: 'unknown', reason } : undefined;
  const reading = readTaskFailure(payload.failure);
  return {
    class: reading.class,
    ...(reason ? { reason } : {}),
    ...(reading.class === 'quota' ? {
      ...(reading.resetsAt === undefined ? {} : { resetsAt: reading.resetsAt }),
      ...(reading.scope === undefined ? {} : { scope: reading.scope }),
    } : {}),
  };
}

function runPayload(envelope: TerminalEnvelope | undefined) {
  return envelope?.type === 'task.complete' || envelope?.type === 'task.fail' || envelope?.type === 'task.cancelled'
    ? envelope.payload : undefined;
}

/** Audit paths attributed to the reader by the device. */
export function memoryWarningOfTerminal(envelope: TerminalEnvelope | undefined): readonly string[] | undefined {
  const change = runPayload(envelope)?.agentHomeMemoryChange;
  return change?.outcome === 'reader-attributed' ? change.paths : undefined;
}

/** Concise terminal result text carried by a `task.complete` or `task.fail` envelope, for render-on-read reports. */
export function terminalSummaryText(envelope: TerminalEnvelope | undefined): string | undefined {
  if (!envelope) return undefined;
  if (envelope.type === 'task.complete') {
    const payload = envelope.payload as { finalMessage?: unknown; summary?: unknown };
    const finalMessage = typeof payload.finalMessage === 'string' && payload.finalMessage.trim() ? payload.finalMessage : undefined;
    if (finalMessage !== undefined) return finalMessage;
    return typeof payload.summary === 'string' && payload.summary.trim() ? payload.summary : undefined;
  }
  if (envelope.type === 'task.fail') {
    const payload = envelope.payload as { reason?: unknown };
    return typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason : undefined;
  }
  return undefined;
}

function stepTokens(step: TerminalInferenceUsageStep, runtime: TerminalInferenceUsage['runtime']): number | undefined {
  if (step.totalTokens !== undefined) return step.totalTokens;
  if (runtime === 'claude') {
    if (step.inputTokens === undefined && step.cachedInputTokens === undefined
      && step.cacheWriteInputTokens === undefined && step.outputTokens === undefined) return undefined;
    return (step.inputTokens ?? 0) + (step.cachedInputTokens ?? 0) + (step.cacheWriteInputTokens ?? 0) + (step.outputTokens ?? 0);
  }
  if (step.inputTokens === undefined && step.outputTokens === undefined) return undefined;
  return (step.inputTokens ?? 0) + (step.outputTokens ?? 0);
}

/**
 * Total token count observed in one terminal usage block, honoring each runtime's native counter semantics
 * (`docs/spec.md`, ADR-0085): Claude reports uncached input separately from cache read/write tokens, Pi emits
 * per-call steps whose `inputTokens` already includes cache counters.
 */
export function tokensOfTerminalUsage(usage: TerminalInferenceUsage | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.steps?.length) {
    let total = 0;
    let found = false;
    for (const step of usage.steps) {
      const count = stepTokens(step, usage.runtime);
      if (count !== undefined) {
        total += count;
        found = true;
      }
    }
    if (found) return total;
  }
  if (usage.runtime === 'claude') {
    if (usage.promptTokens === undefined && usage.cachedInputTokens === undefined && usage.completionTokens === undefined) return undefined;
    return (usage.promptTokens ?? 0) + (usage.cachedInputTokens ?? 0) + (usage.completionTokens ?? 0);
  }
  if (usage.promptTokens === undefined && usage.completionTokens === undefined) return undefined;
  return (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
}

/** Budget evidence for one execution generation (ADR-0083, ADR-0085). */
export function usageOfExecution(taskId: string, started: boolean, attempt: AttemptTimes | undefined,
  envelope: TerminalEnvelope | undefined): ExecutionUsageFact | undefined {
  const payload = runPayload(envelope);
  if (!started && !payload) return undefined;
  const startedAt = executionStartedAt(attempt), endedAt = parseIsoMs(attempt?.terminalAt);
  const durationMs = payload?.usage?.durationMs
    ?? (startedAt !== undefined && endedAt !== undefined ? Math.max(0, endedAt - startedAt) : undefined);
  const tokens = tokensOfTerminalUsage(payload?.usage);
  return {
    taskId,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(tokens === undefined ? {} : { tokens }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(endedAt === undefined ? {} : { endedAt }),
  };
}

/** ADR-057 D4: the declined offer never ran, so its inputs and rejected actions belong to the fresh attempt. */
export function retryDeclinedResume(state: ResumeState, turn: Turn, conclusion: string | undefined,
  sessionMode: string | undefined, envelope: TerminalEnvelope | undefined): boolean {
  if (turn.conclusion || turn.sessionReset === 'resume_failed' || turn.source === 'routine' || conclusion !== 'declined'
    || sessionMode !== 'resume' || envelope?.type !== 'task.decline' || envelope.payload.code !== 'reader_session_unavailable') return false;
  const bot = state.team.bots[turn.botId];
  const thread = turn.threadId === undefined ? undefined : state.threads[turn.threadId];
  // ADR-057 D7: a Turn that a close waits on concludes, so a reopen never inherits its retry.
  if (!bot || inactive(bot) || thread?.state !== 'open' || closeWaitingOn(state, turn.id)) return false;
  for (const rejection of state.rejected) if (rejection.consumedBy === turn.id) delete rejection.consumedBy;
  turn.sessionReset = 'resume_failed';
  turn.status = 'queued';
  delete thread.session;
  return true;
}

/**
 * ADR-066 D6: resubmit the same Turn on another account of its AI. Main rebuilds its ContextPack.
 * An executor whose session was on the exhausted account starts fresh with its thread digest.
 */
export function retryOnAnotherAccount(state: ResumeState, turn: Turn, conclusion: string | undefined,
  failure: TurnFailure | undefined, anotherAccount: ((turn: Turn) => boolean) | undefined): boolean {
  if (turn.conclusion || turn.source === 'routine' || turn.threadId === undefined
    || conclusion !== 'failed' || failure?.class !== 'quota' || !anotherAccount) return false;
  const bot = state.team.bots[turn.botId];
  const thread = state.threads[turn.threadId];
  if (!bot || inactive(bot) || thread?.state !== 'open' || thread.origin === 'routine'
    || closeWaitingOn(state, turn.id) || !anotherAccount(turn)) return false;
  for (const rejection of state.rejected) if (rejection.consumedBy === turn.id) delete rejection.consumedBy;
  turn.accountRetries = (turn.accountRetries ?? 0) + 1;
  turn.status = 'queued';
  return true;
}

/** Clear the old pin when a fresh reader offer is frozen, even if the offer later fails. */
export function clearFreshReaderSession(state: SessionState, turn: Turn,
  offer: { readonly payload: { readonly homeAccess?: string; readonly session?: { readonly mode: string } } } | undefined): void {
  if (offer?.payload.homeAccess !== 'memory-reader' || offer.payload.session?.mode !== 'fresh' || turn.threadId === undefined) return;
  const thread = state.threads[turn.threadId];
  if (thread) delete thread.session;
}
