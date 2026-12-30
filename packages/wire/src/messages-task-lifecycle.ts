import { z } from 'zod';
import { boundFailureReason, type UnrecognizedToken } from './protocol-values.js';
import { BlobRefSchema } from './blob.js';
import {
  SEALED_DECLINE_CODES,
  type SealedDeclineCode,
  SealedTaskInputSchema,
  SealedTaskOutputSchema,
} from './sealed-payload.js';
import { AgentEventOrUnknownSchema } from './agent-event.js';
import { InputPreparationRejectionReasonSchema, PREPARED_OFFER_DECLINE_CODES } from './input-preparation.js';
import { openVocabularyToken, unrecognizedToken } from './open-vocabulary.js';
import {
  AgentRefSchema,
  ClaimedExecutorSchema,
  InputImagesSchema,
  isWithinInlineByteLimit,
  NO_SEALED_MEMBER,
  RuntimeCapabilitiesSchema,
  RuntimeUnavailableCauseSchema,
} from './messages-common.js';
import { OFFER_SELECTION_RULES } from './messages-task-offer.js';

// ---------------------------------------------------------------------------
// server -> daemon: task control (approve, reject, cancel, steer)
// ---------------------------------------------------------------------------

/**
 * server -> daemon: approve a pending `task.await_approval` request.
 *
 * Semantics (M1 gap #3): the server's own state is authoritative on its own
 * action — calling the server-side `approve()` API moves the task record
 * `AwaitApproval -> Running` immediately. This wire message is a best-effort
 * *notification* telling the daemon to resume the paused runtime session; the
 * daemon does not send a dedicated ack. Its outcome is observable through the
 * task's existing message stream (e.g. `task.progress` resuming, or
 * `task.fail`/`task.cancelled` if resuming turns out to be impossible) — no
 * new ack message type is introduced. See docs/protocol.md "Approval flow".
 *
 * `approvalId` (required since v4): the SPECIFIC pending approval this
 * decision resolves. The daemon compares it against its own
 * currently-dispatched approval id (`ActiveTask.pendingApprovalId`,
 * `packages/client`'s `task-runner.ts`) and treats a mismatch as a stale,
 * audit-only no-op, so a late decision never lands on the task's next
 * approval — see `TaskRunner.handleApprove`.
 */
export const TaskApprovePayloadSchema = z.object({
  approvalId: z.string().min(1),
});

/**
 * server -> daemon: reject a pending `task.await_approval` request.
 *
 * Same best-effort-notification semantics as `task.approve` (M1 gap #3): the
 * server moves its own record `AwaitApproval -> Failed` immediately; this
 * message just tells the daemon to stop, and the daemon reports the outcome
 * via its existing `task.fail` terminal message.
 *
 * `approvalId` (required since v4): same targeting as
 * `TaskApprovePayloadSchema.approvalId` above, applied to the reject path
 * (`TaskRunner.handleReject`).
 */
export const TaskRejectPayloadSchema = z.object({
  reason: z.string().optional(),
  approvalId: z.string().min(1),
});

/**
 * server -> daemon: cancel a task in any non-terminal state.
 *
 * Same best-effort-notification semantics (M1 gap #3): the server moves its
 * own record to `Cancelled` immediately on its own action and does not wait
 * for a daemon ack; this message just tells the daemon to stop local work.
 * The daemon reports the outcome via the explicit `task.cancelled` terminal
 * message (M1 gap #6) — not `task.fail`.
 */
export const TaskCancelPayloadSchema = z.object({
  reason: z.string().optional(),
});

/**
 * The most UTF-8 bytes a plaintext `task.steer` text carries (wire v7). A
 * sender refuses a longer text before it enqueues the steer. A sealed steer's
 * plaintext is not checked on the device: it is opened after delivery.
 */
export const TASK_STEER_TEXT_MAX_BYTES = 65_536;

/** server -> daemon: inject steering text and optional image refs into a running task. */
const TaskSteerPlainPayloadSchema = z.object({
  ...NO_SEALED_MEMBER,
  text: z.string().refine((text) => new TextEncoder().encode(text).length <= TASK_STEER_TEXT_MAX_BYTES, {
    message: `task.steer text is at most ${TASK_STEER_TEXT_MAX_BYTES} UTF-8 bytes`,
  }),
  images: InputImagesSchema.optional(),
});

/**
 * server -> daemon: sealed steering text. `steerId` names this steer in the
 * AAD and the content MAC, so the Host cannot replay an earlier steer of the
 * same task as a new one.
 */
export const TaskSteerSealedPayloadSchema = z.object({ steerId: z.uuid(), sealed: SealedTaskInputSchema }).strict();
export type TaskSteerSealedPayload = z.infer<typeof TaskSteerSealedPayloadSchema>;

export const TaskSteerPayloadSchema = z.union([
  TaskSteerPlainPayloadSchema as typeof TaskSteerPlainPayloadSchema,
  TaskSteerSealedPayloadSchema as typeof TaskSteerSealedPayloadSchema,
]);

// ---------------------------------------------------------------------------
// daemon -> server: task admission, execution progress, artifacts, approvals,
// and steer refusals
// ---------------------------------------------------------------------------

/** Maximum offer admission duration, and of each phase in it (seven days). */
export const OFFER_ADMISSION_MAX_DURATION_MS = 604_800_000;
const OfferAdmissionDurationSchema = z.number().int().nonnegative().max(OFFER_ADMISSION_MAX_DURATION_MS);
/**
 * #1014: how long this device spent admitting an offer, in milliseconds of its
 * monotonic clock, from receiving the offer to sending the claim or decline
 * that ends admission. A phase is present only when it ran; the time no phase
 * names is `totalMs` minus their sum.
 */
export const OfferAdmissionTimingsSchema = z.object({
  totalMs: OfferAdmissionDurationSchema,
  agentHomeWaitMs: OfferAdmissionDurationSchema.optional(),
  messageHelperPreflightMs: OfferAdmissionDurationSchema.optional(),
  resultHelperPreflightMs: OfferAdmissionDurationSchema.optional(),
  toolsetProbeMs: OfferAdmissionDurationSchema.optional(),
  runtimeLaunchMs: OfferAdmissionDurationSchema.optional(),
}).strict();
export type OfferAdmissionTimings = z.infer<typeof OfferAdmissionTimingsSchema>;

/**
 * daemon -> server: claim an offered task (idempotent CAS on the server
 * side). `taskId` used to be duplicated here; it is now carried only by the
 * envelope's `task_id` (M1 gap #7).
 *
 * Claiming no longer implies the task is `Running` (M1 gap #2) — see
 * `task.started`.
 *
 * `executor` is the advertised harness identity selected for the task. For
 * an `auto` target the device picks among advertised harnesses that support
 * `device-default`, in device preference order. See {@link ClaimedExecutorSchema}.
 *
 * `capabilities` (S0/D-4, additive-minor — docs/protocol.md §2.4): the
 * TASK-level capability authority — what the claiming adapter reported about
 * itself at the moment it took this task, reusing `RuntimeCapabilitiesSchema`
 * rather than introducing a second capability shape. Same source of
 * truth as `conn.hello.harnesses[].capabilities`, different scope: `conn.hello`
 * is CONNECTION-level discovery ("what could this device run"), which no
 * server-side task control decision may read, because it describes a device,
 * not the adapter that claimed this task. This field is task-shaped: it shares a lifecycle with
 * the task↔runtime binding the claim itself establishes, so a control gate
 * (`steerTask()`, `packages/server`'s `hub.ts`) can key off it and stay
 * correct across reconnects, adapter-set changes, and transports. Plain
 * optional property on this `z.object()`. A consumer that gates on it must
 * fail closed on absence.
 */
export const TaskClaimPayloadSchema = z.object({
  deviceId: z.string(),
  agentRef: AgentRefSchema.optional(),
  /** Wire v7: what this device runs the task with; the offer's `target` was only the request. */
  executor: ClaimedExecutorSchema,
  capabilities: RuntimeCapabilitiesSchema.optional(),
  admission: OfferAdmissionTimingsSchema.optional(),
});
export type TaskClaimPayload = z.infer<typeof TaskClaimPayloadSchema>;

/**
 * daemon -> server: explicit `Claimed -> Running` transition (M1 gap #2).
 * A `task.claim` no longer implies the task started running; the daemon
 * sends this once it has actually started the runtime session for the task.
 */
export const TaskStartedPayloadSchema = z.object({});

/**
 * daemon -> server: decline an offer *before* claiming it (M1 gap #5) — e.g.
 * no compatible/available runtime. Fail-closed rejections must use this instead of silently
 * dropping the offer.
 *
 * Decision (see docs/protocol.md "Declined vs. Failed" for the full
 * writeup): declining does *not* introduce a new `Declined` terminal state.
 * It maps onto the existing `Failed` state via a new `Offered -> Failed`
 * transition. `reason`/`retryable` intentionally mirror `TaskFailPayload`
 * semantics, because a pre-claim decline and a post-claim failure are the same
 * outcome from the dispatcher's point of view (this attempt produced no
 * result; here's whether retrying — e.g. offering to a different device —
 * makes sense), and keeping the state machine minimal avoids forking every
 * terminal-state consumer into "Failed or Declined, handle both".
 */
const HOME_DECLINE_CODES = ['agent_home_writer_busy', 'agent_home_reader_busy'] as const;
/**
 * Wire v7: the offer admission outcomes that were a `<code>: ` prefix of the
 * decline `reason`, and `runtime_unavailable`, which devices already sent as
 * a code. Each names device state, never user content.
 */
const OFFER_ADMISSION_DECLINE_CODES = [
  'invalid_request',
  'model_unavailable',
  'runtime_unavailable',
  'offer_capability_missing',
  'preparation_store_unavailable',
  'agent_memory_commit_unavailable',
  'agent_memory_unavailable',
  'tool_authorization_unsupported',
  'file_scope_conflicts_with_all',
  'file_scope_unsupported',
  /** The offer names a `bot-turn-outcome.*` result contract that this build does not implement (`UnknownContract`). */
  'result_contract_unknown',
] as const;
/**
 * Every `task.decline` code this version knows (wire v7). The input
 * preparation rejections and the prepared-offer refusals are referenced from
 * their own vocabularies. A code names device state: on a sealed task it
 * stays plaintext while `reason` is sealed, so no code is ever derived from
 * user content.
 *
 * The wire code is open (#1121): a well-formed code this version does not
 * know is accepted and kept verbatim, so the decline is still recorded.
 * {@link readDeclineCode} is the typed reading.
 */
export const DECLINE_CODES = [
  ...HOME_DECLINE_CODES,
  ...SEALED_DECLINE_CODES,
  ...OFFER_SELECTION_RULES,
  ...OFFER_ADMISSION_DECLINE_CODES,
  ...PREPARED_OFFER_DECLINE_CODES,
  ...InputPreparationRejectionReasonSchema.options,
  'reader_session_unavailable',
  'coordinator_unsupported',
] as const;
type KnownDeclineCode = (typeof DECLINE_CODES)[number];
export type TaskDeclineCode = KnownDeclineCode | UnrecognizedToken;
/**
 * The typed reason a runtime was unavailable before claim (#1103 D6).
 * Append-only: an unknown well-formed cause is accepted and kept verbatim
 * (#1121). The login-shell capture code travels only with
 * `environment_unavailable` (#1095); it is an open well-formed token so the
 * protocol never owns the client's closed environment-code list.
 */
const RuntimeUnavailableSchema = z.object({
  cause: RuntimeUnavailableCauseSchema,
  code: openVocabularyToken().optional(),
}).refine((value) => value.code === undefined || value.cause === 'environment_unavailable', {
  message: 'only environment_unavailable carries an environment code',
});

const DeclineFields = z.object({
  ...NO_SEALED_MEMBER,
  /** Display text, bounded like `task.fail.reason` (`boundFailureReason`); the code carries the meaning. */
  reason: z.string().transform(boundFailureReason),
  retryable: z.boolean().optional(),
  agentRef: AgentRefSchema.optional(),
  code: z.union([z.enum(DECLINE_CODES), unrecognizedToken(DECLINE_CODES)]).optional(),
  runtimeUnavailable: RuntimeUnavailableSchema.optional(),
  admission: OfferAdmissionTimingsSchema.optional(),
});

function permanentOfferDecline(payload: { code?: string; retryable?: boolean }, ctx: z.RefinementCtx): void {
  if (payload.retryable === true && (payload.code === 'reader_session_unavailable' || payload.code === 'coordinator_unsupported')) {
    ctx.addIssue({ code: 'custom', message: `${payload.code} is non-retryable` });
  }
}

/** A decline code as this version understands it: one it does not know reads as `unknown`, its raw token kept. */
export type TaskDeclineCodeReading =
  | { readonly code: KnownDeclineCode }
  | { readonly code: 'unknown'; readonly reportedCode: string };

export function readDeclineCode(code: TaskDeclineCode): TaskDeclineCodeReading {
  return (DECLINE_CODES as readonly string[]).includes(code)
    ? { code: code as KnownDeclineCode }
    : { code: 'unknown', reportedCode: code };
}

/**
 * #654: a sealed decline code names a fixed, non-retryable outcome and
 * carries no content, so its `reason` is the code itself. A free-text reason
 * or `retryable: true` never goes with it.
 */
const TaskDeclinePlainPayloadSchema = DeclineFields.refine(
  (p) => !(SEALED_DECLINE_CODES as readonly unknown[]).includes(p.code) || (p.reason === p.code && p.retryable !== true),
  { message: 'a sealed code needs reason === code, not retryable' },
).superRefine(permanentOfferDecline);

/**
 * daemon -> server: `task.decline` of a sealed task with a sealed `reason`.
 * The sealed decline codes go only on the plaintext branch: a device that
 * cannot open or use the scope key often cannot seal a reply either.
 */
const SEALED_BRANCH_DECLINE_CODES = DECLINE_CODES.filter(
  (code): code is Exclude<KnownDeclineCode, SealedDeclineCode> => !(SEALED_DECLINE_CODES as readonly string[]).includes(code),
) as [Exclude<KnownDeclineCode, SealedDeclineCode>, ...Exclude<KnownDeclineCode, SealedDeclineCode>[]];
export const TaskDeclineSealedPayloadSchema = DeclineFields.omit({ reason: true })
  .extend({
    code: z.union([z.enum(SEALED_BRANCH_DECLINE_CODES), unrecognizedToken(DECLINE_CODES)]).optional(),
    sealed: SealedTaskOutputSchema,
  })
  .strict()
  .superRefine(permanentOfferDecline);

export const TaskDeclinePayloadSchema = z.union([
  TaskDeclinePlainPayloadSchema as typeof TaskDeclinePlainPayloadSchema,
  TaskDeclineSealedPayloadSchema as typeof TaskDeclineSealedPayloadSchema,
]);
export type TaskDeclinePayload = z.infer<typeof TaskDeclinePayloadSchema>;

/**
 * daemon -> server: batch of normalized agent events.
 *
 * `events` elements are known-or-unknown (`AgentEventOrUnknownSchema` —
 * `agent-event.ts`), not bare `AgentEventSchema`: an unrecognized
 * event `type` must not fail the whole batch, since a peer running a newer
 * minor version may have emitted an additive event variant this schema
 * doesn't know about yet. See `agent-event.ts` for the full rationale and
 * `partitionAgentEvents`/`isKnownAgentEvent` for how consumers should skip
 * unknowns instead of choking on them.
 */
const TaskProgressPlainPayloadSchema = z.object({
  ...NO_SEALED_MEMBER,
  seq: z.number().int(),
  events: z.array(AgentEventOrUnknownSchema),
});

/** daemon -> server: `task.progress` of a sealed task. `events` is sealed; `seq` names the batch. */
export const TaskProgressSealedPayloadSchema = TaskProgressPlainPayloadSchema.omit({ events: true })
  .extend({ sealed: SealedTaskOutputSchema })
  .strict();

export const TaskProgressPayloadSchema = z.union([
  TaskProgressPlainPayloadSchema as typeof TaskProgressPlainPayloadSchema,
  TaskProgressSealedPayloadSchema as typeof TaskProgressSealedPayloadSchema,
]);

/** daemon -> server: an artifact produced by the task, inline or by blob ref. */
const TaskArtifactPlainPayloadSchema = z.object({
  ...NO_SEALED_MEMBER,
  name: z.string(),
  contentType: z.string(),
  inline: z
    .string()
    .refine(isWithinInlineByteLimit, {
      message: 'inline artifact payload exceeds 64KB limit',
    })
    .optional(),
  blobRef: BlobRefSchema.optional(),
});

/**
 * daemon -> server: an inline artifact of a sealed task. `inline` is sealed; a
 * blob artifact is not carried in v1. `artifactId` names the write in the AAD
 * and the content MAC, because two artifacts of one task may share a `name`.
 */
export const TaskArtifactSealedPayloadSchema = TaskArtifactPlainPayloadSchema.omit({ inline: true, blobRef: true })
  .extend({ artifactId: z.uuid(), sealed: SealedTaskOutputSchema })
  .strict();

export const TaskArtifactPayloadSchema = z.union([
  TaskArtifactPlainPayloadSchema as typeof TaskArtifactPlainPayloadSchema,
  TaskArtifactSealedPayloadSchema as typeof TaskArtifactSealedPayloadSchema,
]);
export type TaskArtifactPayload = z.infer<typeof TaskArtifactPayloadSchema>;

/**
 * daemon -> server: task is blocked on an out-of-band approval.
 *
 * `approvalId` (required since v4): the daemon's own locally-generated
 * identity for THIS SPECIFIC pending approval (`ApprovalRegistry`,
 * `packages/client`'s `approvals.ts`). The server echoes it on the
 * `task.approve`/`task.reject` that decides this approval.
 */
const TaskAwaitApprovalPlainPayloadSchema = z.object({
  ...NO_SEALED_MEMBER,
  summary: z.string(),
  approvalId: z.string().min(1),
});

/** daemon -> server: `task.await_approval` of a sealed task. `summary` is sealed; `approvalId` is required. */
export const TaskAwaitApprovalSealedPayloadSchema = TaskAwaitApprovalPlainPayloadSchema.omit({ summary: true })
  .extend({ approvalId: z.string().min(1), sealed: SealedTaskOutputSchema })
  .strict();

export const TaskAwaitApprovalPayloadSchema = z.union([
  TaskAwaitApprovalPlainPayloadSchema as typeof TaskAwaitApprovalPlainPayloadSchema,
  TaskAwaitApprovalSealedPayloadSchema as typeof TaskAwaitApprovalSealedPayloadSchema,
]);

/** Why a device did not deliver a `task.steer` to the runtime (#2009). Append-only. */
export const STEER_REFUSAL_REASONS = ['input_too_large', 'steer_unsupported', 'task_not_active'] as const;
type KnownSteerRefusalReason = (typeof STEER_REFUSAL_REASONS)[number];
export type SteerRefusalReason = KnownSteerRefusalReason | UnrecognizedToken;

/**
 * daemon -> server (wire v7, #2009): the device received this `task.steer`
 * and did not deliver it to the runtime. It names the refused steer by its
 * envelope id and carries no content, so it is plaintext on a sealed task too.
 * Its envelope id is `steerRefusalEnvelopeId(steerMessageId)`, so every
 * replay of one refusal is the same envelope. The first reason recorded wins.
 *
 * `reason` is open (#1121), like the decline code: a later device may report
 * a reason this version does not know, and {@link readSteerRefusalReason}
 * reads it as `unknown` with the raw token kept.
 */
export const TaskSteerRefusedPayloadSchema = z.object({
  steerMessageId: z.uuid(),
  reason: z.union([z.enum(STEER_REFUSAL_REASONS), unrecognizedToken(STEER_REFUSAL_REASONS)]),
}).strict();
export type TaskSteerRefusedPayload = z.infer<typeof TaskSteerRefusedPayloadSchema>;

/** A steer refusal reason as this version understands it. */
export type SteerRefusalReasonReading =
  | { readonly reason: KnownSteerRefusalReason }
  | { readonly reason: 'unknown'; readonly reportedReason: string };

export function readSteerRefusalReason(reason: string): SteerRefusalReasonReading {
  return (STEER_REFUSAL_REASONS as readonly string[]).includes(reason)
    ? { reason: reason as KnownSteerRefusalReason }
    : { reason: 'unknown', reportedReason: reason };
}

/**
 * daemon -> server: a pending `task.await_approval` was resolved entirely
 * LOCALLY on the device — the local control-socket `approvals.resolve` RPC,
 * a fail-closed `requestApproval` timeout, or a fail-closed eviction/finish
 * rejection (see `packages/client`'s `task-runner.ts`/`approvals.ts`) —
 * *without* a wire `task.approve`/`task.reject` ever having been exchanged
 * for it. Baseline since v4: the daemon reports every local resolution, and
 * this report is the server's only source for one; the server does not infer
 * a resolution from later task activity.
 *
 * Observability-class tolerance applies (not control/security — see the
 * freeze rule's asymmetry, `docs/protocol.md`): this is a daemon reporting
 * what it already did locally, not a payload that grants/denies anything on
 * its own — the receiving server's own state machine (`decide` of
 * `@byok-sdk/kernel/approval`) is still what decides whether the reported resolution is
 * legal to apply. Plain `z.object()` (not `.strict()`), same as every other
 * non-control payload in this file.
 *
 * `resolvedBy` is a single-value enum (`'local'`) rather than a bare string:
 * a later wave could add a DISTINCT value as a gated addition, while the
 * shape stays closed and typed today.
 */
export const TaskApprovalResolvedPayloadSchema = z.object({
  approvalId: z.string(),
  decision: z.enum(['approve', 'reject']),
  resolvedBy: z.enum(['local']),
  at: z.iso.datetime({ offset: true }),
});
export type TaskApprovalResolvedPayload = z.infer<typeof TaskApprovalResolvedPayloadSchema>;
