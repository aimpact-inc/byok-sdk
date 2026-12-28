import { z } from 'zod';
import { TerminalProjectionSelectionSchema } from './terminal-projection.js';
import { AgentEgressContentHashSchema } from './agent-egress.js';

/**
 * Remote authenticated runtime input preparation — the wire half of
 * `docs/researches/runtime-input-preparation-contract.md` §19 (channel shape)
 * and the C07 G4 design decision §17 B.
 *
 * This module owns ONLY the leaf shapes. The server -> device payload lives in
 * `messages.ts` beside every other message payload (so the one inline byte
 * bound `MAX_INLINE_BYTES` stays a single module-local authority), and the two
 * authenticated HTTP bodies live in `http-api.ts`.
 *
 * Three structural rules this surface exists to hold:
 *
 * 1. The request carries NO tools, NO tool executors and NO runtime identity.
 *    Those are LOCAL observations: only the device can honestly say which MCP
 *    toolsets it has, what schemas their servers publish, and which native
 *    package closure is installed. A Host that could state them would be
 *    stating an identity it cannot verify.
 * 2. The receipt summary discloses identities, digests, sizes, counter
 *    evidence and readiness — never D, never P(D), never the snapshot. A
 *    digest proves content identity; it is not a disclosure channel and not a
 *    bearer token (§10.3.4).
 * 3. Every shape here is `.strict()`. This is control data: an unrecognized
 *    field must be REJECTED, not silently stripped, per docs/protocol.md's
 *    freeze-rule asymmetry. Adding a field post-freeze is therefore a
 *    breaking change.
 */

import { PREPARED_AGENT_MEMORY_MODES } from './capability-constants.js';

/** The preparation surface uses the package-wide lowercase `sha256:<hex>` transport form. */
export const InputPreparationContentHashSchema = AgentEgressContentHashSchema;

/**
 * Opaque, non-empty, single-line control identifiers (policy revision, profile
 * id, model id, reference, digest, ...). The SDK never interprets these; it
 * only refuses values that could not survive being a key, a log line or a
 * pathname component.
 */
const OPAQUE_ID = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/u, 'control identifiers must not contain control characters');

/** Longer opaque text that is still one line — base URLs, method names, endpoints. */
const OPAQUE_TEXT = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^[^\u0000-\u001f\u007f]+$/u, 'control text must not contain control characters');

/**
 * The operator-assigned limits-policy revision a device must already hold. The
 * SDK compares it for exact equality and never negotiates it: a device whose
 * configured revision differs rejects rather than preparing under a policy the
 * caller believed was in force.
 */
export const InputPreparationPolicyRevisionSchema = OPAQUE_ID;

/**
 * Host-owned Profile identity. It rides beside `agentRef` rather than inside
 * it because `AgentRefSchema` is the frozen generic Agent identity shared by
 * every other message, and widening that would be a breaking change to all of
 * them. The device never trusts this value directly — its configured local
 * authority resolver validates it against trusted local Profile records before
 * anything is compiled.
 */
export const InputPreparationProfileIdSchema = OPAQUE_ID;

/** Explicit prepared SDK memory selection; never defaulted. */
export const PreparedAgentMemoryModeSchema = z.enum(PREPARED_AGENT_MEMORY_MODES);
export type PreparedAgentMemoryMode = z.infer<typeof PreparedAgentMemoryModeSchema>;


// ---------------------------------------------------------------------------
// Source / selection
// ---------------------------------------------------------------------------

/**
 * The canonical Host source snapshot this input was assembled from. Both
 * values are Host authority carried verbatim so the receipt binds the exact
 * revision/digest a later consumer must re-present. The SDK interprets
 * neither.
 */
export const InputPreparationSourceSchema = z
  .object({ revision: OPAQUE_ID, digest: OPAQUE_ID })
  .strict();

export const InputPreparationModelCostSchema = z
  .object({
    input: z.number().finite(),
    output: z.number().finite(),
    cacheRead: z.number().finite(),
    cacheWrite: z.number().finite(),
  })
  .strict();

/**
 * One provider-side effort token, or `null` where the model supports no such
 * level.
 *
 * This shape and the `compat` shape below are RESTATED from the device-local
 * authority (`packages/keys/src/pi-model-config.ts`'s `PiModelConfigSchema`)
 * rather than imported: the release graph
 * (`scripts/release/check-package-graph.mjs`) keeps `@byok-sdk/keys` and the
 * dispatch packages disjoint, exactly as `provider-profile.ts`'s
 * `PROVIDER_PROFILE_REF_PATTERN` is restated for the wire. The two definitions
 * are pinned equal by a test that can see both
 * (`packages/client/src/__tests__/input-preparation-model-parity.test.ts`), so
 * a drift is a failing check rather than a silently narrower wire.
 */
const THINKING_EFFORT = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/u)
  .nullable();

/**
 * The complete level -> effort mapping the launched model declares. All seven
 * keys are required and no other key is admitted: a partial map would be a map
 * whose missing levels someone downstream had to invent.
 */
const InputPreparationThinkingLevelMapSchema = z
  .object({
    off: THINKING_EFFORT,
    minimal: THINKING_EFFORT,
    low: THINKING_EFFORT,
    medium: THINKING_EFFORT,
    high: THINKING_EFFORT,
    xhigh: THINKING_EFFORT,
    max: THINKING_EFFORT,
  })
  .strict();

/**
 * The declared request-body compatibility flags of the launched model.
 *
 * Every member is optional and NOTHING here is defaulted: an absent flag means
 * the configuration declared none, which is a different fact from declaring
 * `false`, and the native compiler owns what an absent flag does.
 */
const InputPreparationModelCompatSchema = z
  .object({
    supportsStore: z.boolean().optional(),
    supportsDeveloperRole: z.boolean().optional(),
    supportsReasoningEffort: z.boolean().optional(),
    supportsUsageInStreaming: z.boolean().optional(),
    maxTokensField: z.enum(['max_completion_tokens', 'max_tokens']).optional(),
    thinkingFormat: z
      .enum([
        'openai',
        'openrouter',
        'deepseek',
        'together',
        'baseten',
        'zai',
        'qwen',
        'chat-template',
        'qwen-chat-template',
        'string-thinking',
        'ant-ling',
      ])
      .optional(),
    zaiToolStream: z.boolean().optional(),
  })
  .strict();

/**
 * The exact model identity the request compiles for.
 *
 * `api` is a single literal, not an open enum: `openai-completions` is the one
 * API the frozen B-P1 native validator admits, and widening it is a
 * registration, not a parser relaxation.
 *
 * `thinkingLevelMap` and `compat` are the two body-affecting declarations a
 * locally configured provider profile projects into the model entry the runtime
 * is launched with. They are OPTIONAL because a model configuration may declare
 * neither, and absent stays absent on every carrier: nothing here defaults,
 * coerces or infers one, since a preparation whose model gained a field on the
 * way through would no longer equal the session model it was counted for.
 */
export const InputPreparationModelSchema = z
  .object({
    id: OPAQUE_ID,
    name: OPAQUE_ID,
    api: z.literal('openai-completions'),
    provider: OPAQUE_ID,
    baseUrl: OPAQUE_TEXT,
    reasoning: z.boolean(),
    input: z.array(z.enum(['text', 'image'])).min(1).max(8),
    cost: InputPreparationModelCostSchema,
    contextWindow: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    thinkingLevelMap: InputPreparationThinkingLevelMapSchema.optional(),
    compat: InputPreparationModelCompatSchema.optional(),
  })
  .strict();

/**
 * Body-affecting options only. Transport options are deliberately not on this wire.
 *
 * `toolChoice` admits `auto` and `none` and nothing else: the native prepared
 * boundary compiles through the simple stream path, which cannot express
 * `required`, so a Host stating it would be stating an option no compiler on
 * the other side can produce. It is refused HERE, by the schema, rather than
 * surviving to a native refusal nobody can read.
 *
 * `reasoningEffort` names a requested thinking level. The native compiler maps
 * it through the launched model's own level map and clamps it exactly as the
 * live session does, so the effort token that reaches the body is the model's,
 * never this value verbatim.
 */
export const InputPreparationOptionsSchema = z
  .object({
    cacheRetention: z.enum(['none', 'short', 'long']),
    maxTokens: z.number().int().positive(),
    temperature: z.number().finite().optional(),
    toolChoice: z.enum(['auto', 'none']).optional(),
    reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
  })
  .strict();

export const InputPreparationSelectionSchema = z
  .object({ model: InputPreparationModelSchema, options: InputPreparationOptionsSchema })
  .strict();
export type InputPreparationSelection = z.infer<typeof InputPreparationSelectionSchema>;

// ---------------------------------------------------------------------------
// Context document — the Host-authorized half of the compiled snapshot
// ---------------------------------------------------------------------------

/** Complete Host-authored prompt. No Pi renderer or device-local input is consulted. */
export const InputPreparationPromptSnapshotSchema = z.object({ systemPrompt: z.string() }).strict();

/**
 * One model-visible user message. Text-only: multimodal content and any extra
 * field are not inferred, they reject.
 */
export const InputPreparationUserMessageSchema = z
  .object({
    role: z.literal('user'),
    content: z.string(),
    timestamp: z.number().int(),
  })
  .strict();

/**
 * One host-canonical assistant text message.
 *
 * A different fact from a provider-generated assistant turn: the host asserts
 * this text was already said, and nothing generated it here. It carries no
 * `api`, `provider`, `model`, `usage` or `stopReason`, and `.strict()` is what
 * keeps one from being fabricated on the way in — an assistant message with
 * provenance fields, or without the `origin` discriminant, is a claim this
 * surface cannot check, so it rejects rather than being narrowed to one it can.
 */
export const InputPreparationHostCanonicalAssistantMessageSchema = z
  .object({
    role: z.literal('assistant'),
    origin: z.literal('host_canonical'),
    content: z.string(),
    timestamp: z.number().int(),
  })
  .strict();

/**
 * The whole support set a caller may state: text-only user history,
 * host-canonical assistant text history, and the current user message.
 *
 * A discriminated union on `role`, so an unsupported kind is refused by name
 * rather than by a shape error on whichever member happened to be tried first.
 * Provider-generated assistant turns, tool-result history and multimodal
 * content are not members and are not inferred; adding one is a registration
 * here AND in the device's hand-written parse, never a relaxation of either.
 */
export const InputPreparationMessageSchema = z.discriminatedUnion('role', [
  InputPreparationUserMessageSchema,
  InputPreparationHostCanonicalAssistantMessageSchema,
]);
export type InputPreparationMessage = z.infer<typeof InputPreparationMessageSchema>;

/**
 * What `context.inline` (or the referenced blob) decodes to.
 *
 * Deliberately NOT the whole compiled snapshot: `tools` is absent because the
 * device adds it from its own MCP observation. A Host that could send `tools`
 * could claim a toolset the device does not have.
 */
export const InputPreparationContextDocumentSchema = z
  .object({
    prompt: InputPreparationPromptSnapshotSchema,
    messages: z.array(InputPreparationMessageSchema).max(4096),
  })
  .strict();
export type InputPreparationContextDocument = z.infer<typeof InputPreparationContextDocumentSchema>;

// ---------------------------------------------------------------------------
// Receipt summary — the only thing a completion discloses about the artifact
// ---------------------------------------------------------------------------

/**
 * Durable lifecycle state of one local preparation record.
 *
 * `prepared` is the one successful terminal state: the artifact is compiled,
 * persisted, and — when the device has an optional counter configured — its
 * counter answered. A device with no counter reaches `prepared` without ever
 * entering `counting`.
 */
export const InputPreparationStateSchema = z.enum([
  'reserved',
  'counting',
  'prepared',
  'cancelled',
  'failed',
  'counter_interrupted',
]);

/**
 * Why a receipt is not ready. An empty list is the only thing that makes
 * `ready` true.
 *
 * `ready` means the preparation CAN BE CONSUMED — the artifact is intact and
 * unexpired, the native compiler's projection is content-complete, every
 * residual key is ruled by an applicable Host accounting policy, D is text
 * only, and — only when the device has an
 * optional counter configured — that count is provider-authoritative and
 * covered. No count is required: the size evidence is
 * `artifact.requestBytes`, the exact byte length of the frozen D. It is
 * deliberately NOT Host budget admission: the device performs no budget
 * arithmetic, so a ready receipt says the evidence holds, never that the
 * spend fits a window.
 */
export const InputPreparationReadinessReasonSchema = z.enum([
  /** The record has not reached `prepared` (it is `reserved` or `counting`). */
  'not_prepared',
  'counter_interrupted',
  'cancelled',
  'failed',
  'artifact_expired',
  /** A counter IS present and its authority is not `provider` (a fixture never reaches ready). */
  'counter_authority_not_production',
  /** A counter IS present and it reported its projection as not covered. */
  'counter_coverage_incomplete',
  /**
   * D, the frozen provider request, carries a message content part whose
   * `type` is not `text`. The first release admits text-only D; a multimodal
   * part is not sized by `requestBytes` in any way the Host's ruling covers.
   */
  'request_content_not_text',
  /** The native compiler's projection kind is not `content_complete`. */
  'projection_unknown',
  /** The artifact carries a residual key the accounting policy does not rule on. */
  'residual_not_ruled',
  /** The request named no accounting policy. There is no default. */
  'accounting_policy_missing',
  /** The named policy was ruled for a different runtime, endpoint or model. */
  'accounting_policy_inapplicable',
  /**
   * The record was prepared against a runtime contract this build no longer
   * speaks: its binding declares a prepared-compiler version other than the one
   * this build prepares and consumes against. The artifact is not re-read
   * through the current contract and is not translated — a projection frozen
   * under another compiler's classification table is evidence about a request
   * this build cannot re-derive.
   */
  'runtime_contract_superseded',
]);
export type InputPreparationReadinessReason = z.infer<typeof InputPreparationReadinessReasonSchema>;

/** The identity of a runtime that is an npm package closure. */
const InputPreparationPackageIdentitySchema = z
  .object({
    packageName: OPAQUE_ID,
    packageVersion: OPAQUE_ID,
    tarballIntegrity: z.string().regex(/^sha512-[A-Za-z0-9+/]+={0,2}$/u),
    provenanceDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    closureDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    upstreamCommit: OPAQUE_ID,
    envelopeFormat: OPAQUE_ID,
    requestFormat: OPAQUE_ID,
    compilerVersion: z.number().int().nonnegative(),
  })
  .strict();

/**
 * The identity of a runtime that is one program, such as pi-runtime. It is the
 * same on every platform: the device checks the digest of its own executable
 * before it starts it, and the digest differs per platform.
 */
const InputPreparationProgramIdentitySchema = z
  .object({
    name: OPAQUE_ID,
    version: OPAQUE_ID,
    commit: z.string().regex(/^[0-9a-f]{40}$/u, 'a full lowercase Git commit id'),
  })
  .strict();

/**
 * Runtime/compiler identity derived from the VERIFIED installed runtime on the
 * device. A Host never states it and cannot override it.
 */
export const InputPreparationRuntimeIdentitySchema = z.union([
  InputPreparationPackageIdentitySchema,
  InputPreparationProgramIdentitySchema,
]);

export const InputPreparationCounterTargetSchema = z
  .object({ endpoint: OPAQUE_TEXT, modelId: OPAQUE_ID })
  .strict();

/**
 * The Host's ruling about which residual keys of D its accounting already
 * accounts for.
 *
 * Host authority, carried verbatim. The device performs exactly one check
 * against it — APPLICABILITY — and never any budget arithmetic: every residual
 * key the artifact carries must be named here, and the ruling must have been
 * made for this preparation's own runtime identity and endpoint/model. There
 * is no default: a request that names none produces a receipt carrying
 * `accounting_policy_missing`, because "nobody ruled" and "everything is
 * ruled" are different facts.
 */
export const InputPreparationAccountingPolicyRefSchema = z
  .object({
    revision: OPAQUE_ID,
    /** The runtime identity string this ruling was made for. */
    ruledRuntime: OPAQUE_ID,
    /** The endpoint/model this ruling was made for. */
    ruledTarget: InputPreparationCounterTargetSchema,
    /** Every residual key the Host's accounting already accounts for. */
    ruledResidualKeys: z.array(OPAQUE_ID).max(64),
  })
  .strict();

/**
 * What the provider side of a count asserted, and which exact projection it
 * was asserted about.
 *
 * Required, fixture included: a number without the identity of the bytes it
 * was taken over is not evidence. The device compares `projectionDigest`
 * against the artifact's own projection digest and `endpoint`/`modelId`
 * against the counted target, and refuses the count outright on a mismatch.
 *
 * `asserted` is the provider's own answer, stored and never second-guessed —
 * re-deriving a usage number locally is the shadow accounting this surface
 * exists to avoid. It carries no output or whole-request field: the Host holds
 * its own request, and `binding.requestDigest` is the check that ties the two.
 */
export const InputPreparationCounterProviderEvidenceSchema = z
  .object({
    projectionDigest: z.string().regex(/^[0-9a-f]{64}$/u, 'a projection digest is lowercase sha-256 hex'),
    endpoint: OPAQUE_TEXT,
    modelId: OPAQUE_ID,
    asserted: z
      .object({
        httpStatus: z.number().int(),
        usageFields: z.record(OPAQUE_ID, z.number().finite()),
        responseDigest: OPAQUE_ID,
      })
      .strict(),
  })
  .strict();

/**
 * Counter evidence exactly as the device's OPTIONAL adapter reported it.
 * Absent when the device has no counter configured, which is a legal, ready-
 * capable state: the size evidence is `artifact.requestBytes`.
 *
 * `authority: 'test_fixture'` is a first-class value, not a debug flag: a
 * fixture result can never produce a ready receipt, which is what keeps an
 * offline suite from ever looking like production accounting evidence.
 */
export const InputPreparationCounterEvidenceSchema = z
  .object({
    method: OPAQUE_ID,
    methodVersion: OPAQUE_ID,
    authority: z.enum(['provider', 'test_fixture']),
    value: z.number().int().nonnegative(),
    coverage: z
      .object({ covered: z.boolean(), reason: z.string().max(512).optional() })
      .strict(),
    providerEvidence: InputPreparationCounterProviderEvidenceSchema,
    target: InputPreparationCounterTargetSchema,
    calledAt: z.iso.datetime({ offset: true }),
    completedAt: z.iso.datetime({ offset: true }),
  })
  .strict();

/**
 * What the native compiler proved about ONE top-level key of D that lies
 * outside P(D).
 *
 * These classes describe STRUCTURE and nothing else. No class states, implies
 * or denies that a key influences a provider's token count — that is an
 * external accounting fact the compiler cannot prove — which is exactly why
 * the device re-derives nothing from them and routes the question to the
 * Host's own {@link InputPreparationAccountingPolicyRefSchema}.
 */
export const InputPreparationResidualValueClassSchema = z.enum([
  'constant',
  'boolean',
  'bounded_integer',
  'bounded_number',
  'finite_number',
  'closed_enum',
  'nonempty_string',
  'object_shape',
]);

export const InputPreparationResidualKeySchema = z
  .object({ key: OPAQUE_ID, valueClass: InputPreparationResidualValueClassSchema })
  .strict();

/**
 * What the native compiler proves about P(D), copied verbatim off the envelope.
 *
 * `content_complete` — every context-derived byte of D is byte-identically
 * inside P(D), and every remaining top-level key was classified. `unknown` —
 * the compiler failed closed, claims nothing, and leaves `residual` empty.
 *
 * `digest` is sha-256 over the exact counted-projection bytes. The device
 * recomputes it and refuses the artifact on a mismatch; it never recomputes
 * the KIND, because the classification table belongs to the compiler and a
 * local copy of it would be a shadow parser for the same semantic fact.
 */
export const InputPreparationProjectionSchema = z
  .object({
    version: z.literal(3),
    kind: z.enum(['content_complete', 'unknown']),
    digest: z.string().regex(/^[0-9a-f]{64}$/u, 'a projection digest is lowercase sha-256 hex'),
  })
  .strict();

/**
 * Identities, sizes and the native compiler's structural projection contract.
 * Never D, never P(D), never the snapshot.
 *
 * The three tool-surface fields are what make drift between preparation and
 * launch checkable rather than assumed:
 *
 * - `observationDigest` binds everything the device OBSERVED — the projected
 *   tools and their executor fingerprints — so a launch whose live
 *   observation differs is a different manifest, whatever the schemas say.
 * - `toolBindingDigest` binds only the facts that can be re-derived WITHOUT
 *   spawning a server: the toolset definition revisions and the configured
 *   argv. It is what a replay of an already-recorded requestId compares
 *   against, because re-probing to detect drift would be the second executor
 *   fact the idempotency key exists to prevent.
 * - `toolNames` lists the counted model-visible tool names, sorted. A launch
 *   that registers a different set can name the tool that appeared or
 *   vanished.
 */
export const InputPreparationArtifactSummarySchema = z
  .object({
    requestDigest: OPAQUE_ID,
    envelopeDigest: OPAQUE_ID,
    toolManifestDigest: OPAQUE_ID,
    /**
     * The exact UTF-8 byte length of the frozen provider request D, measured
     * by the device's own compiler. The ONE size evidence a receipt carries:
     * the Host rules the budget (`requestBytes + C + max_tokens <= window`)
     * against it. Never a token count and never an estimate.
     */
    requestBytes: z.number().int().nonnegative(),
    projectionBytes: z.number().int().nonnegative(),
    projection: InputPreparationProjectionSchema,
    residual: z.array(InputPreparationResidualKeySchema).max(64),
    observationDigest: OPAQUE_ID,
    toolBindingDigest: OPAQUE_ID,
    toolNames: z.array(OPAQUE_ID),
  })
  .strict();

/** The immutable binding a receipt carries and a later consumer must re-present. */
export const InputPreparationBindingSchema = z
  .object({
    terminalProjection: TerminalProjectionSelectionSchema.optional(),
    agentMemory: PreparedAgentMemoryModeSchema,
    scopeId: OPAQUE_ID,
    deviceId: OPAQUE_ID,
    agentRef: OPAQUE_ID,
    profileId: OPAQUE_ID,
    profileRevision: OPAQUE_ID,
    source: InputPreparationSourceSchema,
    target: InputPreparationCounterTargetSchema,
    policyRevision: OPAQUE_ID,
    runtime: InputPreparationRuntimeIdentitySchema,
    requestDigest: OPAQUE_ID,
    /**
     * The Host's accounting ruling this preparation was requested under,
     * copied verbatim. Absent when the request named none — never filled in,
     * and never narrowed to one the device would have chosen.
     */
    accountingPolicyRef: InputPreparationAccountingPolicyRefSchema.optional(),
  })
  .strict();

/**
 * The exact receipt projection a device reports back.
 *
 * `reference` names the record inside the device-local authenticated scope
 * that created it. It is not a capability: local lookup re-resolves authority
 * on every call and derives the record key from the trusted grant.
 */
export const InputPreparationReceiptSummarySchema = z
  .object({
    reference: OPAQUE_ID,
    state: InputPreparationStateSchema,
    binding: InputPreparationBindingSchema,
    artifact: InputPreparationArtifactSummarySchema.optional(),
    counter: InputPreparationCounterEvidenceSchema.optional(),
    ready: z.boolean(),
    readinessReasons: z.array(InputPreparationReadinessReasonSchema).max(16),
    detail: OPAQUE_ID.optional(),
    artifactExpiresAt: z.iso.datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, ctx) => {
    // `ready` is a derived fact, never an independently asserted one. Letting
    // the two disagree on the wire would make a not-ready receipt admissible
    // by simply flipping a boolean.
    if (value.ready !== (value.readinessReasons.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ready'],
        message: 'ready must be true exactly when readinessReasons is empty',
      });
    }
  });
export type InputPreparationReceiptSummary = z.infer<typeof InputPreparationReceiptSummarySchema>;

// ---------------------------------------------------------------------------
// Offer binding — what a prepared Execution names on the offer wire
// ---------------------------------------------------------------------------

/**
 * The device-local reference one receipt answered with
 * ({@link InputPreparationReceiptSummarySchema}'s `reference`).
 *
 * The same opaque identifier, spelled as its own schema so the offer wire and
 * the receipt wire cannot drift into two definitions of one value. It is NOT a
 * capability: the device re-resolves authority on every lookup and derives the
 * record key from its own trusted grant, so presenting another scope's
 * reference finds nothing.
 */
export const InputPreparationReferenceSchema = OPAQUE_ID;

/**
 * The preparation a prepared `task.offer` names, re-presented by the Host from
 * the receipt it was given.
 *
 * Nothing here is authority. Every value is COMPARED against the device's own
 * durable record before an Execution is admitted, and a difference declines the
 * offer non-retryably — a Host that could state a binding would be stating what
 * this device counted.
 *
 * `artifactDigest` is optional for one structural reason, not as a compatibility
 * seam: a receipt discloses `artifact` only once there is one
 * ({@link InputPreparationArtifactSummarySchema} is optional on the receipt), so
 * a Host holding a not-yet-prepared receipt has no envelope digest to re-present.
 * When it is present it is compared like everything else.
 */
export const InputPreparationOfferBindingSchema = z
  .object({
    reference: InputPreparationReferenceSchema,
    /** `InputPreparationBindingSchema.requestDigest`, as the receipt reported it. */
    requestDigest: OPAQUE_ID,
    /** `InputPreparationArtifactSummarySchema.envelopeDigest`, when the receipt carried one. */
    artifactDigest: OPAQUE_ID.optional(),
  })
  .strict();
export type InputPreparationOfferBinding = z.infer<typeof InputPreparationOfferBindingSchema>;

/**
 * Why a device refused to prepare at all. These are the device-owned typed
 * rejections; none of them ever accompanies an artifact.
 *
 * `input_preparation_unconfigured` is the answer from a device that advertised
 * nothing: the whole surface is off there. It is reported rather than thrown so
 * one mis-targeted request cannot freeze the device's mailbox cursor behind it.
 */
export const InputPreparationRejectionReasonSchema = z.enum([
  'input_preparation_unconfigured',
  'bad_request',
  'authority_unavailable',
  'scope_denied',
  'policy_revision_mismatch',
  'runtime_identity_unavailable',
  'unsupported_input',
  'limit_exceeded',
  'request_conflict',
  'not_found',
  'counter_unavailable',
  'counter_interrupted',
  'durable_write_failed',
  'cancelled',
  'context_unresolvable',
  'context_hash_mismatch',
  'toolsets_unobservable',
  'deadline_elapsed',
  /**
   * A repeat of an already-recorded `requestId` arrived after the facts its
   * executor fingerprints were frozen against changed — a toolset definition
   * revision or a configured server argv. The recorded receipt is not re-derived and no
   * server is re-probed; the repeat is refused so the caller mints a new
   * preparation instead of silently receiving one bound to stale evidence.
   */
  'observation_drift',
  /**
   * The device compiled the input, then found that the `prompt_prepared` frame
   * the runtime would have to be handed exceeds the single-frame byte cap that
   * runtime enforces. The bound belongs to the runtime, not to the operator's
   * retention policy, so it is decided first and nothing is retained: a
   * preparation that could never be delivered is not a smaller preparation.
   */
  'rpc_frame_too_large',
  /**
   * The device's input-preparation lane is off because its durable record log
   * holds a record from an older record schema version. The rest of the
   * device runs; this lane refuses until an operator archives that log. No
   * record is migrated, read forward or deleted.
   */
  'input_preparation_record_log_unsupported',
]);
export type InputPreparationRejectionReason = z.infer<typeof InputPreparationRejectionReasonSchema>;

/**
 * Why a device refused a prepared `task.offer` (wire v7): the `task.decline`
 * code of each refusal. All are terminal for the offer: re-offering the same
 * reference against the same device state reaches the same answer.
 */
export const PREPARED_OFFER_DECLINE_CODES = [
  'preparation_lane_unconfigured',
  'preparation_result_schema_mismatch',
  'preparation_not_found',
  'preparation_not_ready',
  'preparation_device_mismatch',
  'preparation_agent_mismatch',
  'preparation_profile_revision_mismatch',
  'preparation_policy_revision_mismatch',
  'preparation_request_digest_mismatch',
  'preparation_artifact_digest_mismatch',
  'agent_memory_mismatch',
  'preparation_runtime_identity_mismatch',
  'preparation_tool_set_mismatch',
  'preparation_tool_binding_digest_mismatch',
  'preparation_observation_digest_mismatch',
  'preparation_tool_surface_unfingerprintable',
  'preparation_already_pinned',
] as const;
export type PreparedOfferDeclineCode = (typeof PREPARED_OFFER_DECLINE_CODES)[number];
