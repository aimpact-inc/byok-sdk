import { z } from 'zod';
import { RUNTIME_IDS, RUNTIME_UNAVAILABLE_CAUSES } from './protocol-values.js';
import { BlobRefSchema } from './blob.js';
import { AgentHomeProjectionProfileRevisionSchema } from './agent-home-projection.js';
import { unrecognizedToken } from './open-vocabulary.js';

/** Max size of an inlined artifact payload, per the delivery-model spec (<=64KB). */
export const MAX_INLINE_BYTES = 64 * 1024;

export function isWithinInlineByteLimit(value: string): boolean {
  return new TextEncoder().encode(value).length <= MAX_INLINE_BYTES;
}

export const RuntimeIdSchema = z.enum(RUNTIME_IDS);
export type RuntimeId = z.infer<typeof RuntimeIdSchema>;

/**
 * The append-only pre-claim runtime-unavailable cause (#1103 D6). An unknown
 * well-formed token is accepted and kept verbatim, so a newer device can add
 * one without a protocol bump. Consumers retain unknown diagnostic tokens.
 */
export const RuntimeUnavailableCauseSchema = z.union([
  z.enum(RUNTIME_UNAVAILABLE_CAUSES),
  unrecognizedToken(RUNTIME_UNAVAILABLE_CAUSES),
]);

/** Wire-safe protocol version number: bounded before JSON reaches a store or comparison. */
export const ProtocolVersionNumberSchema = z
  .number()
  .int()
  .nonnegative()
  .max(2_147_483_647);

/**
 * Per-executor feature flags reported in `conn.hello.harnesses[].capabilities`
 * for one detected runtime. Distinct from the connection-level `CAPABILITY_FLAGS`
 * (`version.ts`) / `conn.hello.capabilities` array: those are protocol-level
 * flags negotiated for the whole connection, while this is what one specific
 * detected runtime (pi/claude/codex) supports. The whole field is optional
 * end-to-end, and each field inside it is optional because detection can
 * be partial.
 *
 * Unrecognized keys inside `capabilities` itself, by contrast, are silently
 * stripped (zod's default object behavior — same as every other payload
 * schema in this file) rather than passed through: this is a closed, typed
 * shape consumers can rely on, and a genuinely new capability flag gets added
 * here explicitly rather than round-tripped opaquely.
 */
export const RuntimeCapabilitiesSchema = z.object({
  steer: z.boolean().optional(),
  images: z.boolean().optional(),
  resume: z.boolean().optional(),
  approvalInteractive: z.boolean().optional(),
  /** Whether this runtime can project a locally configured MCP toolset into one task. */
  mcpToolsets: z.boolean().optional(),
  /** Whether this runtime can project locally configured skills into one task. */
  skills: z.boolean().optional(),
  messageDraft: z.boolean().optional(),
  /** The capability matrix (#1103): what the runtime's adapter descriptor declares. Discovery data, not a gate. */
  toolAuthorizationAuto: z.boolean().optional(),
  /** The durable worker lane (Pi today). */
  durableLane: z.boolean().optional(),
  preparedLane: z.boolean().optional(),
  /** Each bit names one source of user-level context the runtime can keep out (v6). */
  isolation: z.object({
    userInstructions: z.boolean().optional(),
    userOutputStyle: z.boolean().optional(),
    userMemory: z.boolean().optional(),
    userSkills: z.boolean().optional(),
    userHookContext: z.boolean().optional(),
    userMcpServers: z.boolean().optional(),
    sessionPersistence: z.boolean().optional(),
  }).optional(),
});
export type RuntimeCapabilities = z.infer<typeof RuntimeCapabilitiesSchema>;

/** One available executor's identity and data-driven offer capabilities. */
export const HarnessIdSchema = z.string().min(1).max(128).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);

/** The identity recorded by a successful claim and echoed by its terminal. */
export const ClaimedExecutorSchema = z.strictObject({ id: HarnessIdSchema });
export type ClaimedExecutor = z.infer<typeof ClaimedExecutorSchema>;

/** Maximum logical toolsets one daemon may advertise as locally configured. */
export const CONFIGURED_TOOLSETS_MAX_ITEMS = 64;

/**
 * Logical, host-owned MCP toolset identifier. A task may request this name,
 * but the executable/server definition behind it exists only in the daemon's
 * local configuration and never crosses the SaaS wire.
 */
export const ToolsetIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u, 'toolset ids must be lowercase logical identifiers');
export type ToolsetId = z.infer<typeof ToolsetIdSchema>;

/** Maximum logical skills one daemon may configure in its local skill registry. */
export const CONFIGURED_SKILLS_MAX_ITEMS = 64;

/**
 * Logical, host-owned skill identifier. A task may request this name, but the
 * local path behind it exists only in the daemon's local configuration and
 * never crosses the SaaS wire.
 */
export const SkillIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u, 'skill ids must be lowercase logical identifiers');
export type SkillId = z.infer<typeof SkillIdSchema>;

/** Stable Agent identity carried across transport and storage. */
export const AGENT_REF_MAX_BYTES = 160;
const AGENT_REF_VALUE = z
  .string()
  .min(1)
  .max(AGENT_REF_MAX_BYTES)
  .refine((value) => new TextEncoder().encode(value).byteLength <= AGENT_REF_MAX_BYTES, {
    message: `AgentRef values must not exceed ${AGENT_REF_MAX_BYTES} UTF-8 bytes`,
  })
  .regex(/^[^\u0000-\u001f\u007f\r\n]+$/u, 'AgentRef values must not contain control characters');

const WINDOWS_RESERVED_AGENT_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

/**
 * Agent ids are opaque to the SDK but must remain one safe pathname segment;
 * the SDK owns the deterministic `<hostStorageRoot>/agents/<agentId>` mapping.
 */
export const AgentRefSchema = z
  .object({
    agentId: AGENT_REF_VALUE.regex(/^[^\\/:<>"|?*]+$/u, 'agentId must be one portable pathname segment').refine(
      (value) => value !== '.' && value !== '..',
      'agentId must not be a dot segment',
    ).refine(
      (value) => !/[. ]$/u.test(value) && !WINDOWS_RESERVED_AGENT_SEGMENT.test(value),
      'agentId must be a portable Windows-safe pathname segment',
    ),
    profileRevision: AGENT_REF_VALUE,
  })
  .strict();
export type AgentRef = z.infer<typeof AgentRefSchema>;

/** AgentRef constrained to the canonical Profile revision required by projection control. */
export const AgentHomeProjectionAgentRefSchema = AgentRefSchema.extend({
  profileRevision: AgentHomeProjectionProfileRevisionSchema,
}).strict();

export function rejectDuplicateLogicalIds(
  ids: readonly string[],
  ctx: z.RefinementCtx,
  label: string,
): void {
  const seen = new Set<string>();
  for (const [index, id] of ids.entries()) {
    if (seen.has(id)) {
      ctx.addIssue({ code: 'custom', path: [index], message: `duplicate ${label}: ${id}` });
    }
    seen.add(id);
  }
}

export function rejectDuplicateToolsets(
  ids: readonly string[],
  ctx: z.RefinementCtx,
  label: 'configured' | 'required',
): void {
  rejectDuplicateLogicalIds(ids, ctx, `${label} toolset`);
}

export const ToolsetSelectionSchema = z
  .array(ToolsetIdSchema)
  .max(17)
  .superRefine((ids, ctx) => rejectDuplicateToolsets(ids, ctx, 'required'));

/** Maximum bytes in one input image, independent of the deployment blob limit. */
export const MOST_IMAGE_BYTES = 20 * 1024 * 1024;

export const InputImageBlobRefSchema = z.strictObject({
  blob: BlobRefSchema,
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
});
export type InputImageBlobRef = z.infer<typeof InputImageBlobRefSchema>;
export const InputImagesSchema = z.array(InputImageBlobRefSchema).min(1).max(16);

/**
 * #654: the plaintext branch of a sealable type refuses the sealed members.
 * Without this, a loose schema would strip them, and sealed content or a
 * sealing policy would pass as plaintext. A strict schema needs it too: its
 * unknown-key check sees only enumerable keys, so a non-enumerable `sealed` or
 * `sealing` would be dropped. A sealed message takes the type's sealed branch.
 */
export const NO_SEALED_MEMBER = { sealed: z.never().optional(), sealing: z.never().optional() };
