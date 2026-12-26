import { z } from 'zod';
import {
  CONFIGURED_TOOLSETS_MAX_ITEMS,
  HarnessIdSchema,
  ProtocolVersionNumberSchema,
  rejectDuplicateToolsets,
  RuntimeCapabilitiesSchema,
  RuntimeUnavailableCauseSchema,
  ToolsetIdSchema,
} from './messages-common.js';

// ---------------------------------------------------------------------------
// conn.* — connection handshake
// ---------------------------------------------------------------------------

/**
 * The effective version policy's verdict, projected for discovery (#2780).
 * `matched` and the policy's block list stay local. An omitted projection
 * means the policy is unknown.
 */
export const RuntimeVersionPolicyProjectionSchema = z.object({
  state: z.enum(['allow', 'block']),
  minimumVersion: z.string().min(1).max(256),
});
export type RuntimeVersionPolicyProjection = z.infer<typeof RuntimeVersionPolicyProjectionSchema>;

export const SelectionModeSchema = z.enum(['device-default', 'adapter-model', 'subscription', 'byok', 'byok-profile']);
export type SelectionMode = z.infer<typeof SelectionModeSchema>;
const DefaultModelSelectionModeSchema = z.enum(['byok', 'adapter-model', 'byok-profile']);
export type DefaultModelSelectionMode = z.infer<typeof DefaultModelSelectionModeSchema>;

export const HarnessInfoSchema = z.object({
  id: HarnessIdSchema,
  version: z.string().min(1).max(128).optional(),
  authPresent: z.boolean().optional(),
  readerResourceFolders: z.boolean().optional(),
  capabilities: RuntimeCapabilitiesSchema.extend({
    selectionModes: z.array(SelectionModeSchema).max(SelectionModeSchema.options.length)
      .refine(modes => new Set(modes).size === modes.length, 'duplicate selection mode'),
    defaultModelModes: z.array(DefaultModelSelectionModeSchema).max(DefaultModelSelectionModeSchema.options.length).optional(),
    effort: z.boolean(),
    serviceTier: z.boolean().optional(),
    serviceTierFallback: z.boolean().optional(),
    /** Runs device-managed sign-ins named by `target.account` (ADR-066). */
    accounts: z.boolean().optional(),
    byokProviderId: HarnessIdSchema.optional(),
  }).refine(caps => caps.selectionModes.includes('byok') === (caps.byokProviderId !== undefined),
    'byok requires one provider id')
    .refine(caps => caps.defaultModelModes === undefined || (new Set(caps.defaultModelModes).size === caps.defaultModelModes.length
      && caps.defaultModelModes.every(mode => caps.selectionModes.includes(mode))), 'defaults require distinct supported selection modes'),
  versionPolicy: RuntimeVersionPolicyProjectionSchema.optional(),
});
export type HarnessInfo = z.infer<typeof HarnessInfoSchema>;

const EXECUTOR_INVENTORY_MAX_ITEMS = 64;

export const HarnessInventorySchema = z.array(HarnessInfoSchema).max(EXECUTOR_INVENTORY_MAX_ITEMS)
  .refine(values => new Set(values.map(value => value.id)).size === values.length, 'duplicate harness identity');

/**
 * One non-available runtime or harness in `conn.hello.runtimeUnavailable`
 * (#1103 D8). The id stays in the existing identity domain: a built-in
 * runtime id or a custom harness id. The cause is the append-only
 * vocabulary, and `retryable` carries the same per-cause default a
 * `task.decline` reports. Absence of the whole array means unknown, never
 * "everything is available".
 */
export const RuntimeUnavailableEntrySchema = z.object({
  id: HarnessIdSchema,
  cause: RuntimeUnavailableCauseSchema,
  retryable: z.boolean(),
});
export type RuntimeUnavailableEntry = z.infer<typeof RuntimeUnavailableEntrySchema>;

/** A scan can report one unavailable entry for each executor in the inventory. */
export const RuntimeUnavailableListSchema = z.array(RuntimeUnavailableEntrySchema).max(EXECUTOR_INVENTORY_MAX_ITEMS)
  .refine(values => new Set(values.map(value => value.id)).size === values.length, 'duplicate runtime-unavailable identity');

/**
 * Device-local inventory projected for discovery. IDs only: executable MCP
 * definitions, arguments, environment and credentials never enter this shape.
 * Empty means known-none; omission on the containing message means unknown.
 */
export const ConfiguredToolsetsSchema = z
  .array(ToolsetIdSchema)
  .max(CONFIGURED_TOOLSETS_MAX_ITEMS)
  .superRefine((ids, ctx) => rejectDuplicateToolsets(ids, ctx, 'configured'));

/** The most capability flags one `conn.hello` carries (wire v7). */
export const CONN_HELLO_CAPABILITIES_MAX_ITEMS = 64;

/** daemon -> server: opening handshake. */
export const ConnHelloPayloadSchema = z.object({
  protocolVersions: z.array(ProtocolVersionNumberSchema).max(16),
  /** Device capability flags; at most {@link CONN_HELLO_CAPABILITIES_MAX_ITEMS}. An unknown flag is ignored. */
  capabilities: z.array(z.string()).max(CONN_HELLO_CAPABILITIES_MAX_ITEMS),
  deviceId: z.string(),
  productId: z.string(),
  /** U4a Local Agent release identity; this is the sole client-version authority. */
  clientVersion: z.string().min(1).max(128).optional(),
  /** Usable executors from the latest device scan. */
  harnesses: HarnessInventorySchema,
  /** #1103 D8: non-available runtimes and harnesses; absent means unknown. */
  runtimeUnavailable: RuntimeUnavailableListSchema.optional(),
  /** Validated logical IDs configured on this device; definitions and secrets stay local. */
  configuredToolsets: ConfiguredToolsetsSchema.optional(),
  /**
   * Last `seq` this device has seen from the server (M1 redelivery cursor).
   * Omitted on a device's first-ever connection. The server replays any
   * server->daemon envelopes with `seq > cursor` it still holds — see
   * docs/protocol.md "At-least-once delivery".
   */
  cursor: z.number().int().optional(),
});
export type ConnHelloPayload = z.infer<typeof ConnHelloPayloadSchema>;
