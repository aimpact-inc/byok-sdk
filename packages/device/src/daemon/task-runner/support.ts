// Types and helpers shared by `TaskRunner` (../task-runner.ts) and the member
// modules in this directory. Each member function accepts the explicit typed
// `TaskRunnerContext` (`./context.ts`) instead of binding `this: TaskRunner`.
import type { ToolAuthorizationPolicy } from '@byok-sdk/runtime';
import { servedModelName } from '@byok-sdk/runtime';
import type { RuntimeTaskInput } from '@byok-sdk/runtime';
import { outboundErrorMessage } from '../outbound-error.js';
import type { ResultReplyFailure } from '../result-reply-failure.js';
import { AgentMessageDraftPublisher } from '../agent-message-draft.js';
import type { ExecutionScratch } from '@byok-sdk/platform';
import { randomBytes } from 'node:crypto';
import { promises as fs, constants as fsConstants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  type AgentEgressPolicy,
  type AgentEvent,
  type AgentMessageEgressRequirement,
  type Envelope,
  type ExecutionTarget as WireExecutionTarget,
  type HarnessSelection as WireHarnessSelection,
  type InputPreparationOfferBinding,
  type RuntimeId,
  RuntimeIdSchema,
  type TaskDeclineCode,
  type TaskDeclinePayload,
  type TerminalAgentHomeMemoryChange,
  type TerminalAgentHomeProjection,
  type TerminalInferenceUsageStep,
  type TerminalProjectionSelection,
  type TerminalResidentMemoryOverLimit,
  createEnvelope,
} from '@byok-sdk/wire';
import {
  type PreparedAgentMemoryMode,
  TERMINAL_INFERENCE_USAGE_MAX_STEPS,
  TERMINAL_INFERENCE_USAGE_MAX_TOKENS,
} from '@byok-sdk/wire/internal';
import type { ExecutionTarget, HarnessSelection } from '@byok-sdk/runtime';
import type {
  RuntimeAdapter,
  RuntimeAdapterDescriptor,
  RuntimeDetectResult,
  Session,
} from '@byok-sdk/runtime';
import type { RuntimeUnavailableAdmission } from '@byok-sdk/runtime';
import { type AgentHomeExecutionBinding, type AgentRef, validateAgentRef } from '../../agent-home.js';
import type { AgentHomeAccessMode, AgentHomeMemoryDigest } from '../../agent-home-readers.js';
import type { BlobResolver } from '../blob-client.js';
import { ExecutionRecordAccumulator, type ExecutionRecord } from '../execution-record.js';
import type { DeclaredSessionMembers } from '../session-contract.js';
import { ProgressBatcher } from '../progress-batcher.js';
import { AgentMessageOutbox, type AgentMessageDraftSealer } from '../agent-message-outbox.js';
import type { TaskRunnerContext } from './context.js';
import type { AcceptedOfferPayload } from './deps.js';
import type { ResolvedMcpServers } from './mcp-contexts.js';
import type { admitOfferLimits } from './offer-admission.js';
import { PREPARED_CONTEXT_OVERFLOW_REASON_PREFIX, PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX } from '@byok-sdk/kernel/internal';
import type { HostOfferContext } from './host.js';
import type { OfferAdmissionTiming } from './offer-admission-timing.js';

export const AGENT_TERMINAL_EVIDENCE_RETRY_DELAY_MS = 20;

/** Inline artifact payloads must stay under this many UTF-8 bytes — mirrors the frozen `TaskArtifactPayloadSchema.inline` limit in `packages/protocol` (see docs/protocol.md §7). Anything bigger goes through the blob client. */
export const MAX_INLINE_ARTIFACT_BYTES = 64 * 1024;

export function hostDeclineSender(ctx: TaskRunnerContext, taskId: string, admission: OfferAdmissionTiming): NonNullable<HostOfferContext['sendDecline']> {
  return (decline, context) => {
    const timings = admission.snapshot();
    const agentRef = context.agentRef as AgentRef | undefined;
    const runtimeUnavailable = context.runtimeUnavailable as RuntimeUnavailableAdmission | undefined;
    ctx.deps.send(createEnvelope(
      'task.decline',
      {
        reason: decline.reason,
        retryable: decline.retryable,
        ...(agentRef === undefined ? {} : { agentRef }),
        ...(decline.code === undefined ? {} : { code: decline.code as TaskDeclinePayload['code'] }),
        ...(runtimeUnavailable === undefined ? {} : { runtimeUnavailable }),
        ...(timings === undefined ? {} : { admission: timings }),
      },
      { taskId },
    ));
  };
}

export function pendingCancelBeforeActive(ctx: TaskRunnerContext, taskId: string): { readonly reason: string | undefined } | undefined {
  const execution = ctx.host.current(taskId);
  if (execution?.phase.phase === 'ending' && execution.phase.report.kind === 'cancelled' && !ctx.tasks.has(taskId)) {
    return { reason: ctx.host.offerContext(taskId)?.cancelReason };
  }
  return undefined;
}

/**
 * What one prepared Execution has observed about its provider calls so far.
 *
 * Seeded at admission from the durable record — the frozen artifact's request
 * digest and the context window of the model D was compiled for — and advanced
 * by every runtime `usage` event, each of which is ONE provider call's
 * observation on the prepared lane. `initialPromptTokens` is the first call's
 * prompt, the only call whose request is D; `maxPromptTokens` is the largest
 * prompt of any call.
 */
export interface PreparedExecutionObservation {
  readonly requestDigest: string;
  readonly contextWindow: number;
  calls: number;
  initialPromptTokens?: number;
  maxPromptTokens?: number;
}

/**
 * Advance one prepared observation by one provider call and classify it.
 *
 * Returns the typed failure reason when the call ends the Execution —
 * {@link PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX} for a call with no positive,
 * representable prompt count, {@link PREPARED_CONTEXT_OVERFLOW_REASON_PREFIX}
 * for a prompt at or above the context window — and `undefined` when it does
 * not. Numbers only.
 */
export function observePreparedCall(
  observation: PreparedExecutionObservation,
  event: Extract<AgentEvent, { type: 'usage' }>,
): string | undefined {
  // Context-only observations are telemetry, not an unreadable provider call.
  // A bare usage event still represents an unreadable call and fails closed.
  if (event.contextSource !== undefined &&
      event.inputTokens === undefined && event.cachedInputTokens === undefined &&
      event.outputTokens === undefined && event.reasoningTokens === undefined &&
      event.totalTokens === undefined) return undefined;
  observation.calls += 1;
  const prompt = event.inputTokens;
  if (prompt === undefined || !Number.isSafeInteger(prompt) || prompt <= 0 || prompt > TERMINAL_INFERENCE_USAGE_MAX_TOKENS) {
    return `${PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX}: provider call ${observation.calls} of this prepared Execution`
      + ' reported no positive, representable prompt token count';
  }
  if (observation.initialPromptTokens === undefined) observation.initialPromptTokens = prompt;
  observation.maxPromptTokens = Math.max(observation.maxPromptTokens ?? 0, prompt);
  if (prompt >= observation.contextWindow) {
    return `${PREPARED_CONTEXT_OVERFLOW_REASON_PREFIX}: provider call ${observation.calls} of this prepared Execution`
      + ` reported ${prompt} prompt tokens, at or above the ${observation.contextWindow}-token context window`
      + ' of the model its request was prepared for';
  }
  return undefined;
}

export interface ActiveTask {
  mcpObservations?: import('../task-mcp-observations.js').TaskMcpObservationIndex;
  readonly memoryLane?: typeof import('@byok-sdk/runtime').PI_MEMORY_LANE;
  taskId: string;
  /** Cancels every blob transfer owned by this task before its terminal path runs. */
  blobAbort: AbortController;
  /** True for offers carrying egressPolicy, including prepared execution. */
  egressEnabled: boolean;
  adapter: RuntimeAdapter;
  /** The elected installation can refine its adapter's static steering declaration. */
  readonly steer: boolean;
  session: Session;
  /** What the daemon reads instead of `session.<member>?.()`; see `daemon/session-contract.ts`. */
  sessionMembers: DeclaredSessionMembers;
  scratch: ExecutionScratch;
  /** One consumer; teardown drains its final usage within the existing interrupt deadline. */
  eventPump?: Promise<void>;
  workspaceDir: string;
  /** Host-resolved before claim; `all` tasks get reminders from the event stream. */
  toolAuthorization: ToolAuthorizationPolicy;
  agentBinding: AgentHomeExecutionBinding;
  agentRef: AgentRef;
  agentHandoff: {
    sessionRef: string;
    runtimeId: string;
    /** Canonical Agent home; the handoff ledger lives under it. */
    home: string;
    cwd: string;
    homeAccess?: 'memory-reader';
  };
  /** The task-free projection applied when this Agent Attempt started; see `TerminalAgentHomeProjectionSchema`. */
  appliedAgentHomeProjection?: TerminalAgentHomeProjection;
  /**
   * A `memory-reader` Attempt's memory digest at start; `digest` is
   * `undefined` when it could not be measured. Absent for a writer.
   */
  readerMemoryBaseline?: { readonly digest: AgentHomeMemoryDigest | undefined };
  /** Measured once, at the first terminal decision; see `TerminalAgentHomeMemoryChangeSchema`. */
  agentHomeMemoryChange?: TerminalAgentHomeMemoryChange;
  /** A writer's over-limit `MEMORY.md`, measured at each terminal decision; see `TerminalResidentMemoryOverLimitSchema`. */
  residentMemoryOverLimit?: TerminalResidentMemoryOverLimit;
  /**
   * A writer Attempt's `MEMORY.md` at start, held in memory only (#1439). Absent
   * for a reader and when the file could not be read; nothing is restored then.
   */
  residentMemoryStart?: { readonly content: string; readonly revision: string };
  /** The offer chose `agentMemoryCommit`, so `.byok/` holds this Attempt's start copy (#1440). */
  agentMemoryCommit?: boolean;
  agentTerminalPersisted?: boolean;
  agentTerminalEvidenceFailureReported?: boolean;
  batcher: ProgressBatcher;
  summaryParts: string[];
  /**
   * The FINAL text run only: every `progress` text emitted after the last
   * tool interaction (`tool_use` / `tool_result`), which
   * reset it. `summaryParts` above stays the whole run's concatenation and
   * remains what `task.complete.summary` carries; this narrower slice is
   * what the DAEMON-authored required Agent message publishes, so the
   * user-visible reply is the model's closing answer rather than its
   * intermediate narration ("let me read X first…") glued in front of it.
   *
   * The same slice is `task.complete.finalMessage`, so the host reads the same closing reply
   * the daemon would publish. An adapter whose descriptor declares a
   * `progressMessageBoundary` (Codex and dsh `'event'`, Claude `'session'`)
   * also resets it at each non-blank `progress` event that starts a message,
   * so the slice is that runtime's last whole message.
   *
   * `turn_end` deliberately does not reset (it is what reads this), and
   * neither does `usage`: bundled adapters emit terminal usage IMMEDIATELY
   * BEFORE `turn_end` (see `claude/events.ts` — "Ordering is load-bearing"),
   * so resetting on it would discard every closing reply. `artifact` does
   * not reset either — it is a content side effect, not a tool interaction
   * the model narrates around.
   */
  finalTextParts: string[];
  /**
   * M5 batch-3 (workstream 2): the wall-clock timer enforcing
   * `payload.limits.maxDurationMs` for this task, if the offer set one — see
   * `armMaxDurationTimer`. `undefined` when no `maxDurationMs` was set.
   * Cleared unconditionally at the top of `finish()` so every terminal
   * outcome (success, fail, cancel, or daemon shutdown) leaves no dangling
   * timer and can never fire a stray fail for a task that already ended a
   * different way.
   */
  maxDurationTimer?: ReturnType<typeof setTimeout>;
  /**
   * M5 batch-3 (workstream 2): running total of accumulated agent-event
   * output bytes counted so far for `DaemonConfig.maxTaskOutputBytes`
   * enforcement — see `TaskRunner.pump`'s own per-event counting for exactly
   * what's counted (a serialized-payload-length approximation, not an exact
   * wire-byte accountant).
   */
  outputBytesSoFar: number;
  artifactBytesSoFar?: number;
  /** Device monotonic-ish wall-clock anchor taken only after a Session started. */
  startedAtMs: number;
  /** Fed by `pump` until the terminal decision; published once by `finishOnce`. */
  executionRecord: ExecutionRecordAccumulator;
  executionRecordPublished?: boolean;
  /** The summary follows the last root observation even after the step list fills. */
  lastUsage?: TerminalInferenceUsageStep;
  usageSteps?: TerminalInferenceUsageStep[];
  stepsTruncated?: true;
  /**
   * Present exactly on a prepared Execution. Unlike `lastUsage` it IS advanced
   * per event, because on the prepared lane each `usage` event is one provider
   * call and the observation it feeds is first-call and maximum, not a sum.
   */
  prepared?: PreparedExecutionObservation;
  /** Shared close receipt for concurrent finish/shutdown callers; cleared after a failed attempt so shutdown can retry. */
  disposalAttempt?: Promise<void>;
  messageRequirement?: Readonly<AgentMessageEgressRequirement>;
  messageDraft?: AgentMessageDraftPublisher;
  terminalProjection?: Readonly<TerminalProjectionSelection>;
  /** Frozen result contract built once when the offer is read (T54). */
  resultContract?: ResultContract;
  messageOutbox?: AgentMessageOutbox;
  /** Retained when outbox accepted a disposition before `message_decided` / terminal commit. */
  acceptedMessageDisposition?: string | null;
  /** Retained when a task-terminal approval rejection committed `host_decided` before its follow-up `fail` persisted. */
  pendingRejectedApproval?: {
    readonly approvalId: string;
    readonly reason: string;
    readonly plan: import('./host.js').HostTerminalPlan;
    inFlight?: Promise<boolean>;
  };
  /** Retained when a semantic terminal from `turn_end` failed persistence and awaits retry. */
  pendingSemanticTerminal?: {
    readonly plan: import('./host.js').HostTerminalPlan;
    readonly beforePersist?: () => Promise<void>;
    inFlight?: Promise<boolean>;
    retryTimer?: ReturnType<typeof setTimeout>;
  };
  resultReplyFailure?: ResultReplyFailure;
  messageRetryTimer?: ReturnType<typeof setTimeout>;
}

/** One frozen `(contract, schema)` value constructed when reading a result-document offer. */
export interface ResultContract {
  readonly contract: string;
  readonly schema: unknown;
}

/** One immutable canonical `submit_result` outcome staged in memory for a live execution. */
export interface StagedAgentResult {
  readonly tenantId: string;
  readonly agentRef: AgentRef;
  readonly contract: string;
  readonly schemaDigest: string;
  readonly outcome: unknown;
  readonly contentHash: string;
  readonly byteCount: number;
  readonly receiptId: string;
}

/**
 * One result-document task's `submit_result` binding. The frozen result contract
 * comes from the offer; `agentRef` is bound once the Agent home is initialized,
 * and any staged outcome lives in memory for this live execution only.
 */
export interface AgentResultContext {
  readonly taskId: string;
  readonly token: string;
  readonly resultContract: ResultContract;
  agentRef?: AgentRef;
  staged?: StagedAgentResult;
  /**
   * Set when the Agent called `submit_result` for this task, whatever came of the call: an attempt that staged nothing
   * (rejected, or failed before staging) then fails the task instead of counting as no dispatch.
   */
  submitAttempted?: true;
}

export interface PendingMessageTask {
  readonly taskId: string;
  readonly agentRef: AgentRef;
  readonly requirement: Readonly<AgentMessageEgressRequirement>;
  readonly outbox: AgentMessageOutbox;
}

export interface ClaimedAgentFailureContext {
  readonly binding: AgentHomeExecutionBinding;
  readonly runtimeId: string;
  readonly sessionRef?: string;
}

export type PickResult =
  | { ok: true; adapter: RuntimeAdapter; descriptor: RuntimeAdapterDescriptor; detected: Extract<RuntimeDetectResult, { kind: 'available' }> }
  | { ok: false; reason: string; retryable: boolean; code?: TaskDeclineCode; runtimeUnavailable?: RuntimeUnavailableAdmission };

/**
 * One pre-claim decline. `code` is a fixed protocol token naming device state,
 * never derived from user content (paths, file names, prompt text, runtime
 * messages); `reason` is display text only.
 */
export interface OfferDecline {
  readonly reason: string;
  readonly retryable: boolean;
  readonly code?: TaskDeclineCode;
  readonly runtimeUnavailable?: RuntimeUnavailableAdmission;
}

/** The closures that handleOffer builds once and gives to its phase methods. */
export interface OfferPhaseContext {
  readonly taskId: string;
  readonly decline: (decline: OfferDecline) => void;
  readonly admissionWithdrawn: (deadlineDecline?: OfferDecline) => boolean;
  /** Aborted exactly when `admissionWithdrawn()` would decline: cancel, shutdown, or the startup deadline. */
  readonly admissionSignal: AbortSignal;
  readonly startupDeadline: number;
  readonly releaseReservation: () => void;
  readonly reserveHome: (reservationKey: string, canonicalHome: string, homeAccess: AgentHomeAccessMode) => void;
  readonly admission: OfferAdmissionTiming;
}

/** The front-phase values that `prepareOfferRuntime` reads. */
export interface OfferRuntimeInput {
  readonly acquireScratch: () => Promise<ExecutionScratch>;
  readonly payload: AcceptedOfferPayload;
  readonly agentRef: AgentRef;
  readonly preparation: InputPreparationOfferBinding | undefined;
  readonly preparedMemorySelected: boolean;
  /** The memory mode of an ordinary Agent offer; the prepared lane does not read it. */
  readonly ordinaryMemoryMode: PreparedAgentMemoryMode;
  /** Whether an ordinary Agent offer binds the memory MCP, decided once at offer time. */
  readonly ordinaryMemoryMcp: boolean;
  readonly messageRequirement: Readonly<AgentMessageEgressRequirement> | undefined;
  readonly terminalProjection: Readonly<TerminalProjectionSelection> | undefined;
  readonly readerAttempt: boolean;
  readonly requiredToolsets: readonly string[] | undefined;
  readonly resolvedMcp: ResolvedMcpServers | undefined;
  readonly resolvedSkills: NonNullable<ReturnType<typeof admitOfferLimits>>['resolvedSkills'];
  readonly localOptions: NonNullable<ReturnType<typeof admitOfferLimits>>['localOptions'];
  readonly blobAbort: AbortController;
}

/**
 * Resolves once every attempt settled or `signal` aborted, whichever is first.
 * Never rejects and leaves no listener behind. See `reserveOfferHome` (#476).
 */
export async function settledOrWithdrawn(attempts: readonly Promise<unknown>[], signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let onAbort!: () => void;
  const withdrawn = new Promise<void>((resolve) => { onAbort = resolve; });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([Promise.allSettled(attempts), withdrawn]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** The closing reply (`ActiveTask.finalTextParts`), or `undefined` when it holds only whitespace. */
export function closingReply(active: ActiveTask): string | undefined {
  const text = active.finalTextParts.join('');
  return text.trim() === '' ? undefined : text;
}

/** The execution record's terminal for the semantic terminal envelope this runner sent. */
export function executionTerminalOf(envelope: Envelope | undefined): ExecutionRecord['terminal'] | undefined {
  switch (envelope?.type) {
    case 'task.complete': return 'complete';
    case 'task.fail': return 'failed';
    case 'task.cancelled': return 'cancelled';
    default: return undefined;
  }
}

/** Checks whether the adapter ID can be sent in terminal inference usage. */
export function isKnownRuntimeId(id: string): id is RuntimeId {
  return RuntimeIdSchema.safeParse(id).success;
}

/** Preserve a runtime/device number only when the terminal wire contract can represent it exactly. */
export function terminalUsageNumber(value: number | undefined, maximum: number): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= maximum
    ? value
    : undefined;
}

/**
 * Default auto-select priority order — claude, then codex, then agy, then pi
 * LAST. Product decision: pi is this SDK's FALLBACK runtime (tried only once
 * nothing better is available/capable), not the default it silently was before
 * this change, when the adapters' construction order (`DEFAULT_RUNTIME_IDS`)
 * doubled as the selection order. Overridable per-daemon via
 * `DaemonConfig.runtimePreference` / `TaskRunnerDeps.runtimePreference`; this
 * is only the fallback when that's left unset.
 */
export const DEFAULT_RUNTIME_PREFERENCE: readonly RuntimeId[] = ['claude', 'codex', 'agy', 'pi'];

/**
 * Reorders `candidates` by `preference` (lower index tried first), appending
 * every candidate whose id isn't named in `preference` at all — e.g. a
 * product-supplied adapter for a runtime id outside the frozen
 * `RuntimeIdSchema` enum (`RuntimeAdapter.descriptor.id` is deliberately a plain
 * `string`, wider than `RuntimeId` — see `types.ts`'s own doc comment) —
 * after every ranked one, in their original relative order. Safe because
 * `Array.prototype.sort` has been a stable sort since ES2019: two candidates
 * that tie on rank (both unranked, or the same explicit rank) never get
 * reordered relative to each other. This guarantees a candidate already
 * present in `deps.adapters` is never silently dropped from auto-select just
 * because `preference` doesn't happen to mention its id.
 */
export function orderByPreference(candidates: readonly RuntimeAdapter[], preference: readonly string[]): RuntimeAdapter[] {
  const rank = new Map(preference.map((id, index) => [id, index]));
  return [...candidates].sort((a, b) => (rank.get(a.descriptor.id) ?? preference.length) - (rank.get(b.descriptor.id) ?? preference.length));
}

export type RuntimeRequirements = { readonly mcpToolsets: boolean; readonly skills: boolean; readonly resume: boolean; readonly preparedInput: boolean };

export const requirementPhrases: Record<keyof RuntimeRequirements, string> = {
  mcpToolsets: 'project required MCP toolsets',
  skills: 'project required skills',
  resume: 'resume a session',
  preparedInput: 'run a prepared input',
};

export function unmetRequirements(descriptor: RuntimeAdapterDescriptor, requirements: RuntimeRequirements): (keyof RuntimeRequirements)[] {
  const supported: RuntimeRequirements = {
    mcpToolsets: descriptor.capabilities.mcpToolsets === true,
    skills: descriptor.capabilities.skills === true,
    resume: descriptor.capabilities.resume === true,
    preparedInput: descriptor.capabilities.preparedLane === true,
  };
  return (Object.keys(requirementPhrases) as (keyof RuntimeRequirements)[]).filter((key) => requirements[key] && !supported[key]);
}

function mapHarnessSelection(selection: WireHarnessSelection): HarnessSelection {
  switch (selection.mode) {
    case 'device-default':
      return { mode: 'device-default' };
    case 'adapter-model':
      return {
        mode: 'adapter-model',
        ...(selection.modelId === undefined ? {} : { modelId: selection.modelId }),
      };
    case 'subscription':
      return { mode: 'subscription', modelId: selection.modelId };
    case 'byok':
      return {
        mode: 'byok',
        providerId: selection.providerId,
        ...(selection.modelId === undefined ? {} : { modelId: selection.modelId }),
      };
    case 'byok-profile':
      return {
        mode: 'byok-profile',
        providerProfile: {
          profileRef: selection.providerProfile.profileRef,
          profileRevision: selection.providerProfile.profileRevision,
          profileHash: selection.providerProfile.profileHash,
          requiredCapabilities: [...selection.providerProfile.requiredCapabilities],
        },
        ...(selection.modelId === undefined ? {} : { modelId: selection.modelId }),
      };
  }
}

function mapExecutionTarget(target: WireExecutionTarget): ExecutionTarget {
  if (target.lane === 'auto') return { lane: 'auto' };
  return {
    lane: 'harness',
    harnessId: target.harnessId,
    selection: mapHarnessSelection(target.selection),
    ...(target.effort === undefined ? {} : { effort: target.effort }),
    ...(target.serviceTier === undefined ? {} : { serviceTier: target.serviceTier }),
    ...(target.serviceTierFallback === undefined ? {} : { serviceTierFallback: target.serviceTierFallback }),
    ...(target.account === undefined ? {} : { account: target.account }),
  };
}

/**
 * The single device-layer mapping from a wire offer payload onto the runtime
 * contract's `RuntimeTaskInput`. Wire-only offer fields (egress, skills,
 * toolsets, preparation, sealing, wire image refs) never cross into the
 * runtime contract.
 */
export function runtimeTaskInput(payload: AcceptedOfferPayload): RuntimeTaskInput {
  const { target, limits, instruction, session } = payload;
  const { effort, serviceTier, serviceTierFallback, selection } = target.lane === 'harness' ? target : {};
  const modelId = selection?.mode === 'adapter-model' || selection?.mode === 'byok' ? selection.modelId : undefined;
  return {
    target: mapExecutionTarget(target),
    ...(limits === undefined
      ? {}
      : { limits: { ...(limits.maxDurationMs === undefined ? {} : { maxDurationMs: limits.maxDurationMs }) } }),
    ...(instruction === undefined
      ? {}
      : { instruction: typeof instruction === 'string' ? instruction : { blobRef: { ...instruction.blobRef } } }),
    ...(session.mode === 'resume' ? { sessionRef: session.sessionRef } : {}),
    ...(effort === undefined ? {} : { effort }),
    ...(serviceTier === undefined ? {} : { serviceTier }),
    ...(serviceTierFallback === undefined ? {} : { serviceTierFallback }),
    ...(modelId === undefined ? {} : { modelId }),
  } as RuntimeTaskInput;
}

/**
 * The preparation this offer names, or `undefined` for every ordinary offer.
 * The presence of this value is what selects the prepared lane.
 */
export function offeredPreparation(payload: AcceptedOfferPayload): InputPreparationOfferBinding | undefined {
  return payload.preparation;
}

/**
 * The instruction an ordinary offer carries.
 *
 * A prepared offer has none, and that is not an omission to default around: the
 * user request is already inside the frozen envelope its record retained, and a
 * prepared run that resolved a separate instruction would have two answers to
 * what it is about to send.
 */
export function offeredInstruction(payload: AcceptedOfferPayload): RuntimeTaskInput['instruction'] | undefined {
  return payload.instruction;
}

export function sameEgressPolicy(left: Readonly<AgentEgressPolicy>, right: Readonly<AgentEgressPolicy>): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function offeredAgentRef(payload: AcceptedOfferPayload): AgentRef | undefined {
  if (!Object.prototype.hasOwnProperty.call(payload, 'agentRef')) return undefined;
  return validateAgentRef((payload as unknown as { agentRef?: unknown }).agentRef);
}

/**
 * The session a resume offer names; a fresh offer has none. Preserve that
 * absence through admission and manifest sealing so only a resume offer can
 * take the exact-resume path.
 */
export function offeredSessionRef(payload: AcceptedOfferPayload): string | undefined {
  return payload.session.mode === 'resume' ? payload.session.sessionRef : undefined;
}

/** An Agent offer without `homeAccess` is a writer. */
export function offeredHomeAccess(payload: AcceptedOfferPayload): AgentHomeAccessMode {
  return payload.homeAccess === 'memory-reader' ? 'memory-reader' : 'memory-writer';
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * M5 batch-3 (workstream 2): races `fn()` against `timeoutMs`, resolving
 * `true` once `fn()` itself settles (success OR rejection — a rejection is
 * swallowed here, the same best-effort contract every teardown call in this
 * file already applies to `session.interrupt()`/`session.close()`) and
 * `false` if `timeoutMs` elapses first with `fn()` still pending. Unlike a
 * plain `Promise.race`, the caller can tell WHICH one won —
 * `teardownActiveTask` needs that to decide whether to escalate to a hard
 * kill.
 */
export function raceSettleFirst(fn: () => Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, timeoutMs);
    timer.unref?.();
    void (async () => {
      try {
        await fn();
      } catch {
        // best-effort — the caller only cares whether this settled in time
      }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }
    })();
  });
}

/**
 * M5 batch-3 (workstream 2): approximate output size of one normalized
 * `AgentEvent`, for `DaemonConfig.maxTaskOutputBytes` enforcement (`pump`
 * below) — the UTF-8 byte length of `JSON.stringify(event)`. This is a
 * serialized-payload-length APPROXIMATION of the event's eventual wire cost,
 * not an exact accountant: `task.progress` batching/envelope framing
 * overhead is not included, and for an `artifact` event this counts only the
 * event's own `{name, contentType}` shape — the artifact's actual file bytes
 * are read/uploaded separately by `sendArtifact` and are NOT counted here
 * (capping that would need a different hook; out of scope for this cap).
 * Good enough to catch a genuinely runaway task without needing an exact
 * wire-byte accountant. An event `JSON.stringify` cannot serialize throws:
 * it has no measurable size and could never reach the wire, so the pump fails
 * the task instead of letting it past the cap.
 */
export function estimateEventBytes(event: AgentEvent): number {
  return Buffer.byteLength(JSON.stringify(event), 'utf8');
}

export type OpenArtifactResult = { ok: true; handle: FileHandle } | { ok: false; reason: string };

/**
 * Artifact path traversal + TOCTOU symlink race: resolve an
 * artifact `name` against `workspaceDir`, then **open it and verify the
 * open file descriptor** — never a path-based check followed by a separate
 * re-open by pathname.
 *
 * The prior version (`resolveArtifactPath`) realpath'd the candidate to
 * verify containment and returned a *path string*; `sendArtifact` then
 * reopened that path via `fs.readFile(path)`. That's a classic
 * check-then-use race: between the realpath check and the later open, the
 * final path component can be swapped for a symlink pointing outside the
 * workspace (a compromised/buggy runtime, or something written by the very
 * agent turn that reported this artifact name), and the reopen would
 * silently follow it. Confirmed pre-fix: swapping the artifact's final
 * component for a symlink to `/etc/hosts` after the containment check
 * passed but before the read caused the daemon to read and upload
 * `/etc/hosts` as the task artifact.
 *
 * Fix: the LEXICAL pathname containment check below (`path.resolve` +
 * string-prefix) is only a fast, well-messaged early reject (defense in
 * depth — rejects absolute `name`s and `../` traversal before touching the
 * filesystem at all). It is followed by a SECOND, filesystem-resolving
 * containment check: `fs.realpath` the full candidate
 * path and re-check containment against the realpath'd workspace root. This
 * exists because the lexical check alone cannot catch an INTERMEDIATE path
 * component that's actually a symlink pointing outside the workspace — e.g.
 * `name = "sublink/secret.txt"` where `<workspace>/sublink` is a symlink to
 * an outside directory: `<workspace>/sublink/secret.txt` lexically starts
 * with `<workspace>/` regardless of what `sublink` points at, and
 * `O_NOFOLLOW` (below) only guards the *final* path component per POSIX
 * `open(2)` semantics — it has nothing to reject when the final component,
 * once the intermediate symlink is followed, is itself a perfectly ordinary
 * regular file. Resolving the realpath of the WHOLE candidate and checking
 * containment against it catches this: the resolved path lands outside the
 * workspace root regardless of which component in the middle was the
 * symlink. After both containment checks pass, the actual TOCTOU security
 * boundary is still `O_NOFOLLOW` on the `open()` call itself, which fails
 * atomically (`ELOOP`) if the FINAL path component is a symlink — there is
 * no window between "check" and "use" for that component specifically,
 * just an open that refuses to follow one — plus an `fstat` on the
 * resulting *file descriptor* (not the path) to confirm it's a regular
 * file. `sendArtifact` reads from that same handle and closes it when done;
 * the bytes it hashes/inlines/uploads are the exact bytes that passed every
 * check, not a re-read of whatever exists at the path afterward.
 *
 * Residual (documented, not fixed here): a *static* intermediate symlink
 * (created ahead of time, no race needed) is now closed by the realpath
 * containment check above. The only gap left is a genuine RACE: an
 * intermediate directory component swapped for a symlink AFTER the
 * candidate's realpath call above resolves but BEFORE the subsequent
 * `open()`. Closing that fully needs Linux's `openat2`/`RESOLVE_BENEATH`
 * (resolve-and-open as one atomic, symlink-constrained operation), which
 * Node's stdlib doesn't expose, and isn't implemented cross-platform here.
 *
 * Windows (M3 TODO): the `O_NOFOLLOW` guard is POSIX-only. On Windows
 * `fs.constants.O_NOFOLLOW` does not exist, so the `?? 0` below no-ops the
 * flag there and the final-component symlink guarantee does NOT hold: a
 * symlinked final component is opened and followed like any other file
 * (reparse-point/symlink handling for that platform isn't implemented yet).
 * It is deliberately NOT papered over with a pre-open `lstat` rejection —
 * `lstat`-then-`open` re-opens the exact check-then-use TOCTOU window
 * `O_NOFOLLOW` exists to close atomically, which would be racy security
 * theater, not a guard. The lexical + realpath containment checks above
 * still run on Windows and remain its floor of protection, but they are
 * defense-in-depth, not an equivalent; until a real Windows-side mechanism
 * exists, workspace confinement there stays a convention, not an enforced
 * boundary (see `docs/security.md`'s "Workspace confinement is a
 * convention, not a sandbox"). For the same reason the symlink/TOCTOU
 * rejection tests in `__tests__/daemon-blob.test.ts` are skipIf-gated to
 * win32 — on Windows they would pass vacuously (a rejected open for the
 * wrong reason, e.g. `ENOENT` on a nonexistent target) and green CI there
 * must never be mistaken for the guard having held.
 */
export async function openArtifact(workspaceDir: string, name: string): Promise<OpenArtifactResult> {
  // The workspace is the SDK-owned Agent home cwd and
  // trusted — realpath'd exactly once, not derived from the untrusted
  // `name`, so this step has no TOCTOU exposure of its own.
  const realWorkspaceDir = await fs.realpath(workspaceDir).catch(() => workspaceDir);
  const candidate = path.resolve(realWorkspaceDir, name);

  const prefix = realWorkspaceDir.endsWith(path.sep) ? realWorkspaceDir : realWorkspaceDir + path.sep;
  if (candidate !== realWorkspaceDir && !candidate.startsWith(prefix)) {
    return { ok: false, reason: `artifact name "${name}" resolves outside the task workspace — rejected` };
  }

  // the check above is LEXICAL and does not catch an
  // intermediate path component that's actually a symlink pointing outside
  // the workspace (`O_NOFOLLOW` below only guards the final component).
  // Resolve the full candidate's real path and re-check containment against
  // it — this fails closed whenever any intermediate component resolves
  // outside the workspace root, even though the final component (once
  // resolved) is an ordinary regular file. A realpath failure here (ENOENT,
  // a broken intermediate link, etc.) falls through to the `open()` below
  // unchanged, so that call produces the natural, consistent "could not be
  // opened" error instead of a differently-worded one — it doesn't grant
  // any additional access, since `open()` would fail for the same
  // underlying reason (and still can't follow a symlinked final component
  // either way).
  let realCandidate = candidate;
  try {
    realCandidate = await fs.realpath(candidate);
  } catch {
    // handled by the open() call below
  }
  if (realCandidate !== realWorkspaceDir && !realCandidate.startsWith(prefix)) {
    return { ok: false, reason: `artifact name "${name}" resolves outside the task workspace — rejected` };
  }

  const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
  let handle: FileHandle;
  try {
    handle = await fs.open(candidate, fsConstants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    return { ok: false, reason: `artifact "${name}" could not be opened: ${outboundErrorMessage(err)}` };
  }

  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      await handle.close().catch(() => {});
      return { ok: false, reason: `artifact "${name}" is not a regular file` };
    }
  } catch (err) {
    await handle.close().catch(() => {});
    return { ok: false, reason: `artifact "${name}" could not be verified: ${errorMessage(err)}` };
  }

  return { ok: true, handle };
}

/** 32 bytes of CSPRNG, base64url unpadded — one per `(task, server)`, never reused, never derived. */
export function freshHostToolsetContextToken(): string {
  return randomBytes(32).toString('base64url');
}

/** One `(task, host toolset server)` nonce and everything the task signer may claim about it. */
export interface HostToolsetContextEntry {
  readonly taskId: string;
  /** The FROZEN offer's Agent identity (§8.1) — captured at injection, never re-read from a profile later. */
  readonly agentRef: AgentRef;
  /** The logical toolset id from the frozen offer's `requiredToolsets` — the wire's `toolset` field (§8.2 AR-2). */
  readonly toolsetId: string;
  /** The MCP server the nonce was injected into; the `(task, server)` half of the binding §8.1 requires. */
  readonly serverName: string;
  state: 'active' | 'revoked';
}

export const NO_SEALED_SPILL: Pick<BlobResolver, 'uploadArtifact'> = {
  uploadArtifact: async () => { throw new Error('a sealed task stores no plaintext spill blob'); },
};

// Keep internal lifecycle bookkeeping out of the exported class declaration.
export async function trackOffer(ctx: TaskRunnerContext, operation: Promise<void>): Promise<void> {
  ctx.offerSettlements.add(operation);
  try { await operation; }
  finally { ctx.offerSettlements.delete(operation); }
}

/**
 * One execution's hold on an Agent home, from reservation through workspace
 * release (T38). Incoming offers wait ONLY on holders whose `expectRelease` is
 * `true`; once set to `false` (failed disposal/commit), it stays `false` so
 * waiters wake and decline busy immediately.
 */
export interface HomeHolder {
  readonly taskId: string;
  readonly reservationKey: string;
  readonly canonicalHome: string;
  readonly homeAccess: AgentHomeAccessMode;
  sessionRef: string | undefined;
  /** True once `AgentHomeManager` owns the execution lease (so it is counted by `activeAttemptCount`). */
  leaseAcquired: boolean;
  /** `undefined` while active; `true` once ending & expected to release soon; permanently `false` if stuck. */
  expectRelease: boolean | undefined;
  readonly settled: Promise<void>;
  readonly settle: () => void;
}

/** True once the task has left the active phases (or has no execution entry). */
export function taskTearingDown(ctx: TaskRunnerContext, taskId: string): boolean {
  const phase = ctx.host.current(taskId)?.phase.phase;
  return phase === undefined || phase === 'ending' || phase === 'ended';
}

/** The task selected its terminal: from that selection until it ends, its teardown owns the session. */
export function taskTerminalSelected(ctx: TaskRunnerContext, taskId: string): boolean {
  const phase = ctx.host.current(taskId)?.phase.phase;
  return phase === 'ending' || phase === 'ended';
}

/** True once the terminal envelope is sent (or the worker stopped) and cleanup owns the task. */
export function taskFinalizing(ctx: TaskRunnerContext, taskId: string): boolean {
  const execution = ctx.host.current(taskId);
  if (execution === undefined) return false;
  if (execution.phase.phase === 'ended') return true;
  return execution.phase.phase === 'ending'
    && (execution.phase.open === 'answer' || ctx.host.terminalIntent(taskId)?.envelopeSent === true);
}

export function taskMessageAccepted(ctx: TaskRunnerContext, taskId: string): boolean {
  return ctx.host.current(taskId)?.said?.accepted === true;
}

/** The draft sealer of a task that seals its Agent messages (#1045 C2); nothing for any other task. */
export function agentMessageSealing(ctx: TaskRunnerContext, taskId: string): { readonly seal?: AgentMessageDraftSealer } {
  const sealedTasks = ctx.deps.sealedTasks;
  return sealedTasks?.sealsMessages(taskId) === true ? { seal: (draft) => sealedTasks.sealPublish(taskId, draft) } : {};
}

export function taskMessageSendAttempted(ctx: TaskRunnerContext, taskId: string): boolean {
  return ctx.host.current(taskId)?.said !== null && ctx.host.current(taskId)?.said !== undefined;
}

export function observeTerminalUsage(active: ActiveTask, event: Extract<AgentEvent, { type: 'usage' }>): void {
  const scope = event.agentPath === undefined ? 'root' : 'subagent';
  const step: TerminalInferenceUsageStep = { scope };
  const model = servedModelName(event.model);
  if (model !== undefined) step.model = model;
  for (const key of ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'] as const) {
    const value = terminalUsageNumber(event[key], TERMINAL_INFERENCE_USAGE_MAX_TOKENS);
    if (value !== undefined) step[key] = value;
  }
  if (Object.keys(step).length === 1 &&
      (event.contextSource !== undefined || event.contextTokens !== undefined || event.contextWindow !== undefined)) return;

  if (scope === 'root') active.lastUsage = step;
  const steps = active.usageSteps ??= [];
  if (steps.length < TERMINAL_INFERENCE_USAGE_MAX_STEPS) steps.push(step);
  else active.stepsTruncated = true;
}
