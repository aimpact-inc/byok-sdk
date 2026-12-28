import { z } from 'zod';
import { BlobRefSchema } from './blob.js';
import { RoutineRefSchema, SealedTaskInputSchema, TaskSealingSchema, sealedOfferRule } from './sealed-payload.js';
import { ServiceTierSchema } from './agent-event.js';
import { AgentEgressPolicySchema, AgentMessageEgressRequirementSchema } from './agent-egress.js';
import { InputPreparationOfferBindingSchema, PreparedAgentMemoryModeSchema } from './input-preparation.js';
import { ProviderProfileBindingSchema } from './provider-profile-binding.js';
import { TerminalProjectionSelectionSchema } from './terminal-projection.js';
import {
  AgentRefSchema,
  HarnessIdSchema,
  InputImagesSchema,
  NO_SEALED_MEMBER,
  rejectDuplicateLogicalIds,
  SkillIdSchema,
  ToolsetSelectionSchema,
} from './messages-common.js';
import type { DefaultModelSelectionMode, SelectionMode } from './messages-conn.js';

// ---------------------------------------------------------------------------
// server -> daemon: task.offer
// ---------------------------------------------------------------------------

/**
 * The out-of-band-reference form of an offer's `instruction` (the
 * alternative to an inlined string). `.strict()`: this is control data — it's
 * the task instruction itself,
 * the thing that authorizes what work gets done — so per the freeze rule's
 * observability-vs-control asymmetry (docs/protocol.md "Freeze rule") an
 * unrecognized field here must be REJECTED, not silently stripped the way an
 * ordinary payload's unknown field is. Without `.strict()`, a hypothetical
 * future field riding along next to `blobRef` (e.g. a routing/priority
 * override) would be silently discarded instead of failing the parse —
 * exactly the kind of silent reinterpretation the freeze rule forbids for
 * control/security payloads. Consequence: adding a field to this shape
 * post-freeze is a BREAKING change (version bump required), not the usual
 * non-breaking additive-optional-field case.
 */
const InstructionBlobRefSchema = z.object({ blobRef: BlobRefSchema }).strict();

/** A model-specific reasoning effort reported by a runtime's catalog. */
export const ReasoningEffortSchema = z.string().min(1).max(64).regex(/^[\x21-\x7e]+$/u, 'reasoning effort must be a non-whitespace ASCII token');
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

const DispatchTargetIdSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[^\u0000\r\n]+$/u, 'dispatch target ids must not contain control line breaks');

/** A model and its credential source form one exact selection. */
export const HarnessSelectionSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('device-default') }),
  z.strictObject({ mode: z.literal('adapter-model'), modelId: DispatchTargetIdSchema.optional() }),
  z.strictObject({ mode: z.literal('subscription'), modelId: DispatchTargetIdSchema }),
  z.strictObject({ mode: z.literal('byok'), providerId: HarnessIdSchema, modelId: DispatchTargetIdSchema.optional() }),
  z.strictObject({
    mode: z.literal('byok-profile'),
    providerProfile: ProviderProfileBindingSchema,
    modelId: DispatchTargetIdSchema.optional(),
  }),
]);
export type HarnessSelection = z.infer<typeof HarnessSelectionSchema>;

/**
 * A device-managed sign-in of one harness (ADR-066): its own configuration
 * directory on the device. Unique within the harness; an absent account names
 * the harness's own default sign-in.
 */
export const RuntimeAccountIdSchema = z.uuid();
export type RuntimeAccountId = z.infer<typeof RuntimeAccountIdSchema>;

/** An offer uses device preference or explicitly names one advertised harness. */
export const ExecutionTargetSchema = z.discriminatedUnion('lane', [
  z.strictObject({ lane: z.literal('auto') }),
  z.strictObject({
    lane: z.literal('harness'),
    harnessId: HarnessIdSchema,
    selection: HarnessSelectionSchema,
    effort: ReasoningEffortSchema.optional(),
    serviceTier: ServiceTierSchema.optional(),
    serviceTierFallback: z.literal('default').optional(),
    account: RuntimeAccountIdSchema.optional(),
  }).refine(target => target.serviceTierFallback === undefined || target.serviceTier !== undefined, {
    path: ['serviceTierFallback'], message: 'serviceTierFallback requires serviceTier',
  }),
]);
export type ExecutionTarget = z.infer<typeof ExecutionTargetSchema>;

/** An explicit target is admitted only by the named executor's descriptor. */
export function harnessSupportsTarget(
  harness: { readonly id: string; readonly capabilities: {
    readonly selectionModes: readonly SelectionMode[];
    readonly defaultModelModes?: readonly DefaultModelSelectionMode[];
    readonly effort: boolean;
    readonly serviceTier?: boolean;
    readonly serviceTierFallback?: boolean;
    readonly byokProviderId?: string;
    readonly accounts?: boolean;
  } },
  target: ExecutionTarget,
): boolean {
  const { capabilities } = harness;
  if (target.lane === 'auto') return capabilities.selectionModes.includes('device-default');
  const { selection } = target;
  return harness.id === target.harnessId && capabilities.selectionModes.includes(selection.mode)
    && (target.effort === undefined || capabilities.effort)
    && (target.serviceTier === undefined || capabilities.serviceTier === true)
    && (target.serviceTierFallback === undefined || capabilities.serviceTierFallback === true)
    && (target.account === undefined || (capabilities.accounts === true && selection.mode !== 'byok' && selection.mode !== 'byok-profile'))
    && (selection.mode !== 'byok' || selection.providerId === capabilities.byokProviderId)
    && !harnessSelectionNeedsModel(selection, capabilities.defaultModelModes);
}

/** A model-bearing selection may omit the model only when that mode has a configured default. */
export function harnessSelectionNeedsModel(selection: HarnessSelection, defaults?: readonly DefaultModelSelectionMode[]): boolean {
  if (selection.mode !== 'byok' && selection.mode !== 'adapter-model' && selection.mode !== 'byok-profile') return false;
  if (selection.modelId !== undefined) return selection.modelId.trim() === '';
  return defaults?.includes(selection.mode) !== true;
}

/** Every named toolset is required; duplicates are rejected instead of silently de-duplicated. */
export const RequiredToolsetsSchema = ToolsetSelectionSchema.min(1);

/** Every named skill is required; duplicates are rejected instead of silently de-duplicated. */
export const RequiredSkillsSchema = z
  .array(SkillIdSchema)
  .min(1)
  .max(16)
  .superRefine((ids, ctx) => rejectDuplicateLogicalIds(ids, ctx, 'required skill'));

/**
 * How an Agent Attempt uses its Agent home. `memory-reader` runs the Attempt
 * in its own run directory, `<home>/.byok/runs/<taskId>/`, beside other
 * reader Attempts and at most one writer Attempt. The home stays an ancestor
 * of that cwd, so the runtime still finds the persona and memory. Absent means
 * a writer: the Attempt runs in the canonical home, and one home has at most
 * one writer at a time. The SDK does not make memory read-only; a reader
 * terminal reports memory changes in `agentHomeMemoryChange`. A host sends this
 * field only to a device that advertises `agent-home-readers`: the Agent
 * offers are strict, so a device without the configured reader facility
 * refuses the field.
 */
export const AgentHomeAccessSchema = z.literal('memory-reader');
export type AgentHomeAccess = z.infer<typeof AgentHomeAccessSchema>;

/**
 * The `agentMemory` of an ordinary Agent offer: the prepared modes plus
 * `read-if-admitted` and `read-write-if-admitted`. When the daemon admits the
 * memory MCP they run as `read` and `read-write`; when it does not, both run as
 * `none`. A host sends each only to a device that advertises
 * `agent-memory-read-if-admitted` or `agent-memory-read-write-if-admitted`. A
 * `memory-reader` Attempt cannot select `read-write-if-admitted`. Prepared
 * offers refuse both.
 */
export const AgentMemorySelectionSchema = z.enum([
  ...PreparedAgentMemoryModeSchema.options, 'read-if-admitted', 'read-write-if-admitted',
]);
export type AgentMemorySelection = z.infer<typeof AgentMemorySelectionSchema>;

/**
 * `on-success` keeps what a writer Attempt did to `MEMORY.md` and `notes/` only
 * when the task ends in `task.complete`; any other end restores the files as
 * they were at the start of the Attempt (#1440). Absent, writes take effect at
 * once and stay.
 */
export const AgentMemoryCommitSchema = z.literal('on-success');
export type AgentMemoryCommit = z.infer<typeof AgentMemoryCommitSchema>;

/**
 * How a `task.offer` starts its runtime session. `resume` continues the named
 * session; `fresh` lets the selected runtime mint one after start. It is
 * required, so an offer without a resume reference is never read as fresh.
 */
export const SessionSelectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('resume'), sessionRef: z.string().min(1).max(512) }).strict(),
  z.object({ mode: z.literal('fresh') }).strict(),
]);
export type SessionSelection = z.infer<typeof SessionSelectionSchema>;

/**
 * The fields both `task.offer` branches carry. Every offer binds a durable
 * host-owned Agent (`agentRef`). Each optional field is gated on its own
 * device flag (`wire-additions.ts`); the offer is strict, so a daemon that does
 * not know a field stops its cursor instead of stripping it.
 *
 * `agentMemory` selects the Agent memory of this one task (see
 * {@link AgentMemorySelectionSchema}); absent keeps the daemon admission.
 * `preparation` names an already-counted prepared Execution (see
 * {@link offerRule}): every value under it is the Host re-presenting what the
 * device already told it, and the device declines non-retryably on any
 * difference from its own record. `agentMemoryCommit` (see
 * {@link AgentMemoryCommitSchema}) is for a writer: a reader runs beside the
 * writer, so its restore would overwrite that writer's work.
 */
const OFFER_FIELDS = {
  agentRef: AgentRefSchema,
  session: SessionSelectionSchema,
  images: InputImagesSchema.optional(),
  preparation: InputPreparationOfferBindingSchema.optional(),
  agentMemory: AgentMemorySelectionSchema.optional(),
  agentMemoryCommit: AgentMemoryCommitSchema.optional(),
  nativeSessions: z.strictObject({ fromMs: z.number().int(), toMs: z.number().int() })
    .refine(window => window.fromMs <= window.toMs, { message: 'nativeSessions requires fromMs <= toMs' }).optional(),
  homeAccess: AgentHomeAccessSchema.optional(),
  requiredToolsets: RequiredToolsetsSchema.optional(),
  requiredSkills: RequiredSkillsSchema.optional(),
  target: ExecutionTargetSchema,
  terminalProjection: TerminalProjectionSelectionSchema.optional(),
  limits: z
    .object({
      maxDurationMs: z.number().int().positive().optional(),
    })
    .strict()
    .optional(),
  egressPolicy: AgentEgressPolicySchema.optional(),
  messageEgress: AgentMessageEgressRequirementSchema.optional(),
};

type OfferRuleInput = {
  readonly instruction?: unknown;
  readonly images?: unknown;
  readonly coordinator?: true;
  readonly homeAccess?: AgentHomeAccess;
  readonly nativeSessions?: unknown;
  readonly requiredSkills?: unknown;
  readonly session: SessionSelection;
  readonly preparation?: unknown;
  readonly agentMemory?: AgentMemorySelection;
  readonly egressPolicy?: unknown;
  readonly messageEgress?: unknown;
  readonly routineRef?: unknown;
};

/**
 * The cross-field rules of a `task.offer`, for `superRefine`:
 *
 * - A prepared offer (`preparation`) carries neither `instruction`, `images`,
 *   nor `requiredSkills`. The frozen envelope in the prepared record already
 *   owns the request. It never resumes, and it selects a prepared `agentMemory`
 *   mode.
 * - A plaintext offer that is not prepared carries an `instruction`. A sealed
 *   offer's instruction is checked by {@link sealedOfferRule}.
 * - Only an ordinary plaintext writer offer can select coordinator mode.
 * - A fresh or prepared offer carries an `egressPolicy`; `messageEgress` needs one.
 * - A `routineRef` names an execution, so it needs a fresh session.
 *
 * Structural rules live here; a violation stops the receiving cursor. Semantic cross-field rules live only in `offerSelectionViolation`, which the Host offer schemas and the daemon both run.
 */
function offerRule(payload: OfferRuleInput, ctx: z.RefinementCtx, plaintext: boolean): void {
  const { instruction, session, preparation, agentMemory, egressPolicy, messageEgress, routineRef } = payload;
  if (preparation !== undefined) {
    for (const field of ['instruction', 'images', 'requiredSkills'] as const) {
      if (payload[field] !== undefined) ctx.addIssue({ code: 'custom', path: [field], message: `a prepared offer carries no ${field}` });
    }
    if (session.mode !== 'fresh') ctx.addIssue({ code: 'custom', path: ['session'], message: 'a prepared offer never resumes' });
    if (!PreparedAgentMemoryModeSchema.safeParse(agentMemory).success) {
      ctx.addIssue({ code: 'custom', path: ['agentMemory'], message: 'a prepared offer selects a prepared agentMemory mode' });
    }
  } else if (plaintext && instruction === undefined) {
    ctx.addIssue({ code: 'custom', path: ['instruction'], message: 'an offer that is not prepared carries an instruction' });
  }
  if (payload.coordinator && (preparation !== undefined || payload.homeAccess !== undefined || payload.nativeSessions !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['coordinator'], message: 'coordinator requires an ordinary writer offer' });
  }
  if ((preparation !== undefined || session.mode === 'fresh') && egressPolicy === undefined) {
    ctx.addIssue({ code: 'custom', path: ['egressPolicy'], message: 'a fresh or prepared offer carries an egressPolicy' });
  }
  if (messageEgress !== undefined && egressPolicy === undefined) {
    ctx.addIssue({ code: 'custom', path: ['messageEgress'], message: 'messageEgress needs an egressPolicy' });
  }
  if (routineRef !== undefined && session.mode !== 'fresh') {
    ctx.addIssue({ code: 'custom', path: ['routineRef'], message: 'a routine occurrence is an execution, so it needs a fresh session' });
  }
}

export const OFFER_SELECTION_RULES = ['agent_memory_selection_invalid', 'native_sessions_selection_invalid'] as const;
/** A semantic offer selection rule; also the `task.decline` code a device sends when the rule fails. */
export type OfferSelectionRule = (typeof OFFER_SELECTION_RULES)[number];
export type OfferSelectionViolation = { readonly rule: OfferSelectionRule; readonly path: readonly string[]; readonly message: string };

/** Whether an offer target names Pi explicitly: the built-in Pi runtime or a Pi model lane. */
export function targetsPi(target: { readonly lane: string; readonly harnessId?: string } | undefined): boolean {
  return target?.lane === 'harness' && target.harnessId === 'pi';
}

/**
 * The single definition of the offer selection rules. The Host offer schemas
 * report a violation as an issue whose `params.rule` is the rule; the daemon
 * declines with `code` equal to the rule. Only the first violation is
 * returned; the check order is the "Offer selection rules" table in
 * docs/protocol.md §3.2.
 */
export function offerSelectionViolation(payload: {
  readonly session?: { readonly mode: string };
  readonly homeAccess?: AgentHomeAccess;
  readonly agentMemory?: AgentMemorySelection;
  readonly agentMemoryCommit?: unknown;
  readonly nativeSessions?: unknown;
  readonly terminalProjection?: { readonly mode: string };
  readonly preparation?: unknown;
  readonly requiredToolsets?: unknown;
  readonly requiredSkills?: unknown;
  readonly messageEgress?: unknown;
  readonly target?: { readonly lane: string; readonly runtimeId?: string };
}): OfferSelectionViolation | undefined {
  const { session, homeAccess, agentMemory, agentMemoryCommit } = payload;
  if (homeAccess === 'memory-reader' && (agentMemory === 'read-write' || agentMemory === 'read-write-if-admitted')) {
    return { rule: 'agent_memory_selection_invalid', path: ['agentMemory'], message: `agentMemory ${agentMemory} requires a writer; a memory-reader Attempt reads memory only` };
  }
  if (agentMemoryCommit !== undefined && homeAccess === 'memory-reader') {
    return { rule: 'agent_memory_selection_invalid', path: ['agentMemoryCommit'], message: 'agentMemoryCommit needs a writer; a memory-reader Attempt reads the live files' };
  }
  if (payload.nativeSessions !== undefined) {
    // nativeSessions runs only a fresh memory-only Pi task, without other tool or output lanes.
    const rule = 'native_sessions_selection_invalid';
    if (!targetsPi(payload.target)) return { rule, path: ['target'], message: 'nativeSessions needs an explicit Pi target' };
    if (session?.mode !== 'fresh') return { rule, path: ['session'], message: 'nativeSessions needs a fresh session' };
    if (agentMemory !== 'none') return { rule, path: ['agentMemory'], message: 'nativeSessions needs agentMemory none' };
    if (payload.terminalProjection !== undefined && payload.terminalProjection.mode !== 'none') {
      return { rule, path: ['terminalProjection'], message: 'nativeSessions forbids terminal projection' };
    }
    for (const field of ['agentMemoryCommit', 'homeAccess', 'preparation', 'requiredToolsets', 'requiredSkills', 'messageEgress'] as const) {
      if (payload[field] !== undefined) return { rule, path: [field], message: `nativeSessions forbids ${field}` };
    }
  }
  return undefined;
}

/** The plaintext branch of `task.offer`, before its cross-field rules. */
const TaskOfferPlainFields = z
  .object({
    ...NO_SEALED_MEMBER,
    routineRef: z.never().optional(),
    instruction: z.union([z.string(), InstructionBlobRefSchema]).optional(),
    coordinator: z.literal(true).optional(),
    ...OFFER_FIELDS,
  })
  .strict();

/**
 * The sealed branch of `task.offer`, before its rules. `sealing` marks it: the
 * task's frozen sealing policy. When the policy includes `task-input`,
 * `instruction` and `images` move into `sealed` (or `sealed` is a routine
 * template named by `routineRef`); otherwise the input stays plaintext and
 * only the output is sealed. A prepared Execution is never sealed (`SEALED_SPLIT_TABLE` forbids
 * `preparation`).
 */
const TaskOfferSealedFields = z
  .object({
    instruction: z.union([z.string(), InstructionBlobRefSchema]).optional(),
    sealing: TaskSealingSchema,
    sealed: SealedTaskInputSchema.optional(),
    routineRef: RoutineRefSchema.optional(),
    ...OFFER_FIELDS,
    preparation: z.never().optional(),
  })
  .strict();

/** server -> daemon: a `task.offer` of a task that is not sealed. */
export const TaskOfferPlainPayloadSchema = TaskOfferPlainFields.superRefine((payload, ctx) => offerRule(payload, ctx, true));
export type TaskOfferPlainPayload = z.infer<typeof TaskOfferPlainPayloadSchema>;

/** server -> daemon: a `task.offer` of a sealed task. */
export const TaskOfferSealedPayloadSchema = TaskOfferSealedFields.superRefine((payload, ctx) => {
  offerRule(payload, ctx, false);
  sealedOfferRule(payload, ctx);
});
export type TaskOfferSealedPayload = z.infer<typeof TaskOfferSealedPayloadSchema>;

/**
 * server -> daemon: the one task-opening offer. Both branches are strict, so a
 * field this decoder does not know stops the daemon's cursor (the long-poll
 * treats it like an unknown type) instead of being stripped. The plaintext
 * branch comes first and refuses `sealing`, so a sealed offer always takes the
 * sealed branch; narrow with `payload.sealing !== undefined`.
 */
export const TaskOfferPayloadSchema = z.union([
  TaskOfferPlainPayloadSchema as typeof TaskOfferPlainPayloadSchema,
  TaskOfferSealedPayloadSchema as typeof TaskOfferSealedPayloadSchema,
]);
export type TaskOfferPayload = z.infer<typeof TaskOfferPayloadSchema>;
