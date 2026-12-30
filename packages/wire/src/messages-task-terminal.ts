import { z } from 'zod';
import {
  AGENT_MEMORY_START_REFUSALS,
  RUNTIME_FAILURE_CLASSES,
  RUNTIME_QUOTA_SCOPES,
  TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH,
  boundFailureReason,
  type AgentMemoryStartRefusal,
} from './protocol-values.js';
import { BlobRefSchema } from './blob.js';
import { SealedTaskOutputSchema } from './sealed-payload.js';
import {
  AgentHomeProjectionHashSchema,
  AgentHomeProjectionProfileRevisionSchema,
} from './agent-home-projection.js';
import { InputPreparationArtifactSummarySchema } from './input-preparation.js';
import { unrecognizedToken } from './open-vocabulary.js';
import { canonicalizePlainJson, type PlainJsonCheck } from './plain-json.js';
import {
  AgentRefSchema,
  ClaimedExecutorSchema,
  NO_SEALED_MEMBER,
  RuntimeIdSchema,
} from './messages-common.js';

// ---------------------------------------------------------------------------
// daemon -> server: task terminal payloads (task.complete, task.fail,
// task.cancelled) and their shared evidence / failure shapes
// ---------------------------------------------------------------------------

/**
 * Hard cap (1 MiB) on a single `task.complete.document` (see
 * {@link TaskCompletePayloadSchema}), measured as the UTF-8 byte length of
 * its canonical JSON encoding — NOT as a node/key count, since a document is
 * schema-neutral and its object shape is unbounded by design.
 *
 * The cap is a REJECT-AT-BOUNDARY limit on both sides: a daemon that
 * produces an over-cap document reports `task.fail` instead of sending it,
 * and a server rejects an over-cap document at schema validation. It is
 * never truncated — a truncated JSON document is not valid JSON, so
 * "shrinking to fit" can only hand the consumer garbage.
 *
 * 1 MiB is the conservative ceiling measured from early downstream Host
 * consumption (smallest real frame 8.4 KiB, typical 48-96 KiB, 512 KiB
 * comfortable).
 * Producers should stay at or under ~512 KiB (docs/protocol.md); the extra
 * headroom exists because raising a protocol cap later is additive while
 * lowering one is breaking. A result too big for this channel belongs in
 * `artifactRefs` (the multi-file/binary/oversized channel), not here.
 */
export const RESULT_DOCUMENT_MAX_BYTES = 1_048_576;

/**
 * Outcome of {@link checkResultDocument}.
 *
 * `bytes` is the measured canonical JSON UTF-8 byte length, present on both
 * the accept and the over-cap rejection so a caller can name the actual size
 * in a failure reason. `canonical` is the CANONICAL SNAPSHOT — the value a
 * sender must actually put on the wire; see {@link checkResultDocument}.
 */
export type ResultDocumentCheck = PlainJsonCheck;

/**
 * THE single authority for "is this a legal `task.complete.document`", and
 * the one place its canonical form is produced. `TaskCompletePayloadSchema`'s
 * own refinement calls it, and the daemon-side pre-send gate
 * (`packages/client`'s `task-runner.ts`) imports and calls the exact same
 * function rather than re-deriving any part of it: a daemon that measured or
 * judged a document even slightly differently from the server that validates
 * it would either reject documents the wire would have accepted, or hand the
 * server a payload it is about to reject after the runtime session already
 * ended.
 *
 * **The contract is: a document must be PLAIN JSON DATA.** Not "an object
 * that happens to survive `JSON.stringify`" — that bar is far too low, and
 * two concrete attacks/mistakes live under it:
 *
 *   1. `JSON.stringify` succeeding does not mean the value was preserved. An
 *      `undefined`-valued key, a `NaN`, a function-valued property, or a
 *      `Date` all serialize "successfully" while silently becoming something
 *      else (dropped, `null`, or a string). The result is a well-formed,
 *      under-cap document that is not what the producer had — a confidently
 *      wrong terminal result, the worst outcome this channel has.
 *   2. `toJSON(key)` receives the property key it is being serialized under,
 *      so an object can legally answer one way at the root (`key === ''`,
 *      where this function measures it) and a completely different way when
 *      nested inside the envelope payload (`key === 'document'`, where the
 *      codec actually serializes it). A root-only measurement is therefore
 *      not a bound on what goes on the wire at all. The same hole exists for
 *      any getter that answers differently on a second read.
 *
 * Both die together via the same mechanism. The steps:
 *
 *   1. `JSON.stringify` must succeed and not return `undefined`.
 *   2. Its UTF-8 byte length must be within {@link RESULT_DOCUMENT_MAX_BYTES}.
 *   3. `JSON.parse` that string — the CANONICAL SNAPSHOT. It is pure data:
 *      no `toJSON`, no getters, no prototype, nothing left that can answer
 *      differently a second time.
 *   4. The original must be structurally equal to the snapshot
 *      (`isSameJsonData`, `plain-json.ts`). Any mismatch means the value was not plain
 *      JSON data, and it is rejected rather than silently transformed.
 *
 * On success the snapshot is returned as `canonical`, and **every sender
 * must put THAT on the wire, never the original reference** — which is what
 * closes the contextual-`toJSON`/unstable-getter hole for good: pure data
 * serializes identically at the root and nested, so what was measured is
 * necessarily what is sent. The check is idempotent on pure data, so the
 * server re-running it on an already-parsed payload is a no-op that always
 * agrees.
 */
export function checkResultDocument(document: unknown): ResultDocumentCheck {
  return canonicalizePlainJson(document, RESULT_DOCUMENT_MAX_BYTES);
}

/** Maximum provider-reported prompt or completion token count retained in one terminal observation. */
export const TERMINAL_INFERENCE_USAGE_MAX_TOKENS = 1_000_000_000;
/** Maximum usage observations retained in their original order per terminal. */
export const TERMINAL_INFERENCE_USAGE_MAX_STEPS = 256;
/** Maximum device-observed elapsed duration retained in one terminal observation (seven days). */
export const TERMINAL_INFERENCE_USAGE_MAX_DURATION_MS = 604_800_000;
export const TERMINAL_INFERENCE_USAGE_PROVIDER_MAX_LENGTH = 160;
export const TERMINAL_INFERENCE_USAGE_CLIENT_VERSION_MAX_LENGTH = 128;

const TerminalInferenceUsageNumberSchema = z
  .number()
  .int()
  .safe()
  .nonnegative()
  .max(TERMINAL_INFERENCE_USAGE_MAX_TOKENS);

const TerminalInferenceUsageModelSchema = z.string().min(1).max(TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH);

export const TerminalInferenceUsageStepSchema = z.strictObject({
  scope: z.enum(['root', 'subagent']),
  model: TerminalInferenceUsageModelSchema.optional(),
  inputTokens: TerminalInferenceUsageNumberSchema.optional(),
  cachedInputTokens: TerminalInferenceUsageNumberSchema.optional(),
  cacheWriteInputTokens: TerminalInferenceUsageNumberSchema.optional(),
  outputTokens: TerminalInferenceUsageNumberSchema.optional(),
  reasoningTokens: TerminalInferenceUsageNumberSchema.optional(),
  totalTokens: TerminalInferenceUsageNumberSchema.optional(),
});
export type TerminalInferenceUsageStep = z.infer<typeof TerminalInferenceUsageStepSchema>;

const TerminalInferenceUsageDurationSchema = z
  .number()
  .int()
  .safe()
  .nonnegative()
  .max(TERMINAL_INFERENCE_USAGE_MAX_DURATION_MS);

/** Canonical device observation time: an ISO-8601 UTC instant with milliseconds. */
const TerminalInferenceReportedAtSchema = z
  .iso
  .datetime({ offset: true, precision: 3 })
  .refine((value) => value.endsWith('Z'), 'reportedAt must be canonical UTC (Z)');

/**
 * A bounded, non-billing observation associated with one terminal runtime
 * outcome. It is optional on every terminal payload because the runtime may
 * produce no usage observation. `promptTokens` and `completionTokens` are values a runtime
 * reported in its last root observation; they are not a storage-accounting or
 * invoice authority.
 */
export const TerminalInferenceUsageSchema = z.object({
  /** The adapter that actually started this task, never a requested fallback. */
  runtime: RuntimeIdSchema,
  /** Omitted unless the adapter itself exposed this provider observation. */
  provider: z.string().min(1).max(TERMINAL_INFERENCE_USAGE_PROVIDER_MAX_LENGTH).optional(),
  /** Omitted unless the adapter itself exposed this model observation. */
  model: TerminalInferenceUsageModelSchema.optional(),
  /** Direct projection of the runtime's final observed input token count. */
  promptTokens: TerminalInferenceUsageNumberSchema.optional(),
  /** Direct projection of the runtime's final observed output token count. */
  completionTokens: TerminalInferenceUsageNumberSchema.optional(),
  /** Cache-read and reasoning counters from the same last root observation. */
  cachedInputTokens: TerminalInferenceUsageNumberSchema.optional(),
  reasoningTokens: TerminalInferenceUsageNumberSchema.optional(),
  stepGranularity: z.enum(['step', 'turn_aggregate']).optional(),
  steps: z.array(TerminalInferenceUsageStepSchema).max(TERMINAL_INFERENCE_USAGE_MAX_STEPS).readonly().optional(),
  stepsTruncated: z.literal(true).optional(),
  /** Device-observed elapsed duration for the started task. */
  durationMs: TerminalInferenceUsageDurationSchema.optional(),
  /** Process-immutable Local Agent release version, owned outside the protocol. */
  clientVersion: z.string().min(1).max(TERMINAL_INFERENCE_USAGE_CLIENT_VERSION_MAX_LENGTH),
  /** Device observation time, never server receipt time. */
  reportedAt: TerminalInferenceReportedAtSchema,
});
export type TerminalInferenceUsage = z.infer<typeof TerminalInferenceUsageSchema>;

/**
 * The prepared-only terminal observation: what the runtime reported about the
 * provider calls of ONE prepared Execution, bound to the frozen request it
 * launched.
 *
 * - `requestDigest` — the frozen artifact's own request digest
 *   (`InputPreparationArtifactSummarySchema.requestDigest`), so the Host
 *   compares these numbers against exactly the D whose `requestBytes` it
 *   ruled on.
 * - `initialPromptTokens` — the prompt tokens of the FIRST provider call. It
 *   is the only call whose request is D; every later call is an ordinary tool
 *   continuation. Prompt tokens are the provider's whole prompt, cache reads
 *   and writes included.
 * - `maxPromptTokens` — the largest prompt of any provider call of the
 *   Execution, so `maxPromptTokens >= initialPromptTokens`.
 *
 * A separate field, deliberately NOT {@link TerminalInferenceUsageSchema}:
 * that one is telemetry and never task-state authority, while this one is the
 * evidence a Host checks its own budget ruling against. The device performs no
 * budget arithmetic over it. Strict, like every other control shape: an
 * unrecognized field is rejected, not stripped.
 */
export const TerminalPreparedObservationSchema = z
  .object({
    requestDigest: InputPreparationArtifactSummarySchema.shape.requestDigest,
    initialPromptTokens: TerminalInferenceUsageNumberSchema,
    maxPromptTokens: TerminalInferenceUsageNumberSchema,
  })
  .strict()
  .refine((value) => value.maxPromptTokens >= value.initialPromptTokens, {
    message: 'maxPromptTokens must not be below initialPromptTokens',
    path: ['maxPromptTokens'],
  });
export type TerminalPreparedObservation = z.infer<typeof TerminalPreparedObservationSchema>;

/**
 * The task-free Agent-home projection (`agent.home_projection`) that the
 * device had already applied when an Agent Attempt started. The writer lease
 * keeps a new projection out of the home until the Attempt ends, so this is
 * the persona the Attempt ran with. The SDK does not compare it with the
 * offer's `agentRef.profileRevision`: the host decides whether a mismatch
 * matters. Absent when the task was not Agent-bound, or when the home had no
 * applied projection record.
 */
export const TerminalAgentHomeProjectionSchema = z
  .object({
    profileRevision: AgentHomeProjectionProfileRevisionSchema,
    projectionHash: AgentHomeProjectionHashSchema,
  })
  .strict();
export type TerminalAgentHomeProjection = z.infer<typeof TerminalAgentHomeProjectionSchema>;

/** Maximum memory files one reader digest covers: `MEMORY.md` plus every entry under `notes/`. */
export const AGENT_HOME_MEMORY_DIGEST_MAX_FILES = 256;
/** Maximum bytes of memory files one reader digest reads. */
export const AGENT_HOME_MEMORY_DIGEST_MAX_BYTES = 16 * 1024 * 1024;
/** Maximum length of one changed memory path, relative to the Agent home. */
export const AGENT_HOME_MEMORY_PATH_MAX_LENGTH = 1024;

const AgentHomeMemoryChangedPathsSchema = z
  .array(z.string().min(1).max(AGENT_HOME_MEMORY_PATH_MAX_LENGTH).regex(/^[^\u0000]+$/u))
  .min(1)
  // A path can leave one digest and another can enter the other one.
  .max(AGENT_HOME_MEMORY_DIGEST_MAX_FILES * 2);

/**
 * Memory-change evidence of one `memory-reader` Attempt. The device hashes
 * `MEMORY.md` and every file under `notes/` when the reader starts and again
 * at its terminal, and compares the two digests.
 *
 * - `unchanged`: the digests are equal.
 * - `reader-attributed`: the digests differ and no writer Attempt of the home
 *   overlapped this reader. A reader Attempt changed memory: this one, or
 *   another reader that overlapped it.
 * - `unattributed`: the digests differ and a writer Attempt overlapped this
 *   reader, so the change has no single source.
 * - `unmeasured`: the digest bound was exceeded, or a read failed.
 *
 * `paths` lists the changed files relative to the home, with `/` separators.
 * The device sees only Attempts it runs; a host that writes memory files
 * itself while readers run makes the attribution ambiguous. Absent on writer
 * terminals and on a claimed failure before the Attempt became active.
 */
export const TerminalAgentHomeMemoryChangeSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('unchanged') }).strict(),
  z.object({ outcome: z.literal('reader-attributed'), paths: AgentHomeMemoryChangedPathsSchema }).strict(),
  z.object({ outcome: z.literal('unattributed'), paths: AgentHomeMemoryChangedPathsSchema }).strict(),
  z.object({ outcome: z.literal('unmeasured') }).strict(),
]);
export type TerminalAgentHomeMemoryChange = z.infer<typeof TerminalAgentHomeMemoryChangeSchema>;

/**
 * A writer terminal's resident `MEMORY.md` that a runtime left larger than
 * `RESIDENT_MEMORY_MAX_BYTES` with its own file tools (#1439): `byteCount` is
 * the file size at the terminal decision. The device reports it only for a
 * writer Attempt that became active, only when the file is a regular file over
 * the limit, and only to a server that advertises `resident-memory-over-limit`.
 * Absence does not mean the file is within the limit. The schema does not
 * compare `byteCount` with the limit, so lowering the limit later cannot make
 * an older receiver refuse the terminal. Nothing truncates the file.
 */
export const TerminalResidentMemoryOverLimitSchema = z.object({ byteCount: z.number().int().nonnegative() }).strict();
export type TerminalResidentMemoryOverLimit = z.infer<typeof TerminalResidentMemoryOverLimitSchema>;

/**
 * daemon -> server: task finished successfully.
 *
 * `document` (docs/protocol.md §7.2): the OPTIONAL
 * structured terminal result of the task — one JSON value the product on the
 * other side consumes as the task's actual output, as opposed to `summary`
 * (human-readable prose) or `artifactRefs` (files). Deliberately
 * `z.unknown()`: this SDK never understands, validates, or transforms the
 * product's own document schema — that validation belongs to the consumer.
 * The only constraints the wire imposes are the ones
 * {@link checkResultDocument} enforces: it must be PLAIN JSON DATA (equal to
 * its own JSON round trip — see that function for why "stringify succeeded"
 * is not enough), and its canonical JSON UTF-8 encoding must be at most
 * {@link RESULT_DOCUMENT_MAX_BYTES}. An over-cap document is REJECTED here,
 * never truncated (see that constant's own doc comment). A sender puts the
 * check's `canonical` snapshot on the wire, never the original object.
 *
 * Wire v3: every v3 server keeps this field, so no capability flag gates it
 * (the v2 `result-document` flag is gone). For a
 * `terminalProjection.mode: 'result-document'` offer it carries the outcome
 * the daemon validated against the offer's frozen schema
 * (`ResultContract.admit`, `result-schema.ts`, at most
 * `RESULT_OUTCOME_MAX_BYTES`).
 */
const TaskCompletePlainPayloadSchema = z.object({
  ...NO_SEALED_MEMBER,
  /**
   * Wire v7: the claimed executor, echoed. Required: a task completes only
   * from `Running`, so every completion follows a claim.
   */
  executor: ClaimedExecutorSchema,
  summary: z.string(),
  /**
   * The runtime's closing reply: the assistant text after the last tool
   * interaction, or the last whole message for a runtime whose `progress`
   * events are whole messages (Codex). `summary` keeps the whole run's text,
   * so a host reads the final answer here without parsing commentary out of
   * it. Absent when the run ended with no closing text. An older server strips
   * this optional field; the host then sees it absent and keeps `summary`.
   */
  finalMessage: z.string().optional(),
  sessionRef: z.string(),
  artifactRefs: z.array(BlobRefSchema).optional(),
  document: z
    .unknown()
    .optional()
    .refine((value) => value === undefined || checkResultDocument(value).ok, {
      message: `task.complete.document must be plain JSON data (equal to its own JSON round trip) and at most ${RESULT_DOCUMENT_MAX_BYTES} bytes as canonical JSON (UTF-8)`,
    }),
  usage: TerminalInferenceUsageSchema.optional(),
  /** Present on a prepared Execution only — see {@link TerminalPreparedObservationSchema}. */
  preparedObservation: TerminalPreparedObservationSchema.optional(),
  agentRef: AgentRefSchema.optional(),
  agentHomeProjection: TerminalAgentHomeProjectionSchema.optional(),
  agentHomeMemoryChange: TerminalAgentHomeMemoryChangeSchema.optional(),
  residentMemoryOverLimit: TerminalResidentMemoryOverLimitSchema.optional(),
});

/**
 * daemon -> server: `task.complete` of a sealed task. `summary`,
 * `finalMessage` and `document` are sealed. `artifactRefs` and
 * `preparedObservation` are not carried in v1.
 */
export const TaskCompleteSealedPayloadSchema = TaskCompletePlainPayloadSchema.omit({
  summary: true,
  finalMessage: true,
  document: true,
  artifactRefs: true,
  preparedObservation: true,
})
  .extend({ sealed: SealedTaskOutputSchema })
  .strict();

export const TaskCompletePayloadSchema = z.union([
  TaskCompletePlainPayloadSchema as typeof TaskCompletePlainPayloadSchema,
  TaskCompleteSealedPayloadSchema as typeof TaskCompleteSealedPayloadSchema,
]);

/** A runtime failure class this version knows (#869), except `quota`, which has details. `unknown` means the runtime gave no structured evidence. */
const RuntimeFailureClassSchema = z.enum(RUNTIME_FAILURE_CLASSES).exclude(['quota']);
export type RuntimeFailureClass = z.infer<typeof RuntimeFailureClassSchema>;

/** Whether a `quota` limit covers the whole account or one model (#1271). */
export const RuntimeQuotaScopeSchema = z.enum(RUNTIME_QUOTA_SCOPES);
export type RuntimeQuotaScope = z.infer<typeof RuntimeQuotaScopeSchema>;

const KNOWN_FAILURE_CLASSES: readonly string[] = [...RUNTIME_FAILURE_CLASSES, ...AGENT_MEMORY_START_REFUSALS];

/**
 * The machine-readable failure of a `task.fail` (#869); `reason` stays display
 * text. `resetsAt` (ISO 8601 UTC) and `scope` exist only on `quota`, and only
 * when the runtime reported them. `scope` is gated on the server's
 * `runtime-quota-scope` flag (#1271).
 *
 * A device-made Agent-memory start refusal carries one of
 * {@link AGENT_MEMORY_START_REFUSALS} (#1843).
 *
 * The class is open (#1121): a well-formed class this version does not know,
 * with whatever fields a newer device put beside it, is accepted and kept
 * verbatim, so the terminal is still recorded. {@link readTaskFailure} is the
 * typed reading.
 */
export const TaskFailureSchema = z.union([
  z.object({ class: z.literal('quota'), resetsAt: z.iso.datetime().optional(), scope: RuntimeQuotaScopeSchema.optional() }).strict(),
  z.object({ class: RuntimeFailureClassSchema }).strict(),
  z.object({ class: z.enum(AGENT_MEMORY_START_REFUSALS) }).strict(),
  z.looseObject({ class: unrecognizedToken(KNOWN_FAILURE_CLASSES) }),
]);
export type TaskFailure = z.infer<typeof TaskFailureSchema>;

/** A {@link TaskFailure} as this version understands it: a class it does not know reads as `unknown`, its raw token kept. */
export type TaskFailureReading =
  | { readonly class: 'quota'; readonly resetsAt?: string; readonly scope?: RuntimeQuotaScope }
  | { readonly class: Exclude<RuntimeFailureClass, 'unknown'> }
  | { readonly class: AgentMemoryStartRefusal }
  | { readonly class: 'unknown'; readonly reportedClass?: string };

export function readTaskFailure(failure: TaskFailure): TaskFailureReading {
  if (KNOWN_FAILURE_CLASSES.includes(failure.class)) return failure as TaskFailureReading;
  return { class: 'unknown', reportedClass: failure.class };
}

/** daemon -> server: task failed. */
const TaskFailPlainPayloadSchema = z.object({
  ...NO_SEALED_MEMBER,
  /** Local interruption observation bound to the immutable offer; does not assert a cloud claim. */
  recovery: z.object({ kind: z.literal('daemon_interrupted'), offerId: z.uuid() }).strict().optional(),
  /**
   * Wire v7: the claimed executor, echoed. Optional on the wire. The server
   * requires it, equal to the claimed executor, on a failure after a claim. A
   * `recovery` report may name the executor its device admitted before a claim
   * the cloud never recorded; the server then only checks it against the
   * offer's target and records no claim (docs/protocol.md §3.1).
   */
  executor: ClaimedExecutorSchema.optional(),
  /**
   * Display text, bounded by `boundFailureReason` on every parse (#1124):
   * credentials redacted, at most `TASK_FAIL_REASON_MAX_BYTES` UTF-8 bytes.
   * `createEnvelope` and every decode apply it, so one place bounds every
   * sender and receiver. A longer reason is truncated, never refused.
   */
  reason: z.string().transform(boundFailureReason),
  retryable: z.boolean().optional(),
  /** Typed runtime failure evidence, plaintext on the sealed branch too. */
  failure: TaskFailureSchema.optional(),
  usage: TerminalInferenceUsageSchema.optional(),
  /** Present on a prepared Execution that observed provider usage before failing. */
  preparedObservation: TerminalPreparedObservationSchema.optional(),
  agentRef: AgentRefSchema.optional(),
  agentHomeProjection: TerminalAgentHomeProjectionSchema.optional(),
  agentHomeMemoryChange: TerminalAgentHomeMemoryChangeSchema.optional(),
  residentMemoryOverLimit: TerminalResidentMemoryOverLimitSchema.optional(),
});

/** daemon -> server: `task.fail` of a sealed task. `reason` is sealed; `preparedObservation` is not carried in v1. */
export const TaskFailSealedPayloadSchema = TaskFailPlainPayloadSchema.omit({ reason: true, preparedObservation: true })
  .extend({ sealed: SealedTaskOutputSchema })
  .strict();

export const TaskFailPayloadSchema = z.union([
  TaskFailPlainPayloadSchema as typeof TaskFailPlainPayloadSchema,
  TaskFailSealedPayloadSchema as typeof TaskFailSealedPayloadSchema,
]);
export type TaskFailPayload = z.infer<typeof TaskFailPayloadSchema>;

/**
 * daemon -> server: task ended in the `Cancelled` state (M1 gap #6) — either
 * in response to a server-sent `task.cancel`, or a cancellation the daemon
 * observed/decided locally (e.g. a local stop action) that the server didn't
 * initiate. This is the canonical way to report a `Cancelled` outcome; it
 * supersedes the M0 convention of `task.fail({ reason: 'cancelled' })`.
 *
 * This is deliberately its own message rather than folded into `task.fail`
 * (decision: prefer the explicit message — see docs/protocol.md) because
 * `Cancelled` is semantically distinct from `Failed`: one is an intentional
 * stop, the other an error. Overloading `task.fail` with a magic
 * `reason: 'cancelled'` string convention hid that distinction on the wire.
 *
 * Dual-purpose on receipt: if the server already moved its own record to
 * `Cancelled` (it initiated the cancel — M1 gap #3's "server state is
 * authoritative" rule), this is an idempotent no-op ack. If the server
 * hasn't yet (a locally-observed cancellation), this is the authoritative
 * trigger that moves `Claimed`/`Running`/`AwaitApproval -> Cancelled`.
 */
const TaskCancelledPlainPayloadSchema = z.object({
  ...NO_SEALED_MEMBER,
  /** Wire v7: the claimed executor, echoed after a claim; a cancel before any claim omits it. */
  executor: ClaimedExecutorSchema.optional(),
  reason: z.string().optional(),
  usage: TerminalInferenceUsageSchema.optional(),
  agentRef: AgentRefSchema.optional(),
  agentHomeProjection: TerminalAgentHomeProjectionSchema.optional(),
  agentHomeMemoryChange: TerminalAgentHomeMemoryChangeSchema.optional(),
  residentMemoryOverLimit: TerminalResidentMemoryOverLimitSchema.optional(),
});

/** daemon -> server: `task.cancelled` of a sealed task. `reason` is sealed. */
export const TaskCancelledSealedPayloadSchema = TaskCancelledPlainPayloadSchema.omit({ reason: true })
  .extend({ sealed: SealedTaskOutputSchema })
  .strict();

export const TaskCancelledPayloadSchema = z.union([
  TaskCancelledPlainPayloadSchema as typeof TaskCancelledPlainPayloadSchema,
  TaskCancelledSealedPayloadSchema as typeof TaskCancelledSealedPayloadSchema,
]);
