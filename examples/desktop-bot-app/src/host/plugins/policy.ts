/**
 * The desktop Host's plugin policy (manifest proposal D3, D5): what this Personal Host desktop can do and has
 * reviewed, as `compilePluginProfile` reads it. Every value is the Host's own fact; nothing comes from a plugin.
 */
import path from 'node:path';
import type { HostPluginPolicy, PluginGenUiValidator } from '@byok-sdk/client/plugin-profile';
import type { HostCapabilityDependency } from '@byok-sdk/protocol/plugin-manifest';

/**
 * What the desktop offers every plugin in Phase A1: its OS key store, the user-connected MCP registry and gateway,
 * per-task Skills and routines. GenUI counts only with a validator. No plugin script runner is verified yet, so no
 * `runtime.*` capability is offered, and dynamic panels wait for Phase B. The desktop has no office editors.
 */
const DESKTOP_CAPABILITIES = ['secretStore', 'mcpHub', 'skillSelection', 'routines'] as const satisfies readonly HostCapabilityDependency[];

/** Where the Host keeps plugin snapshots, one folder per content digest, under its own data folder. */
export function pluginSnapshotStoreRoot(hostStorageRoot: string): string {
  return path.join(hostStorageRoot, 'host', 'plugins', 'snapshots');
}

export interface DesktopPluginPolicyInput {
  readonly productId: string;
  /** The Profile the compiled connections belong to. */
  readonly profileId: string;
  /** The BYOK SDK version this Host runs. */
  readonly hostByokVersion: string;
  /** The NSH runtime version, when the Host renders NSH UI. */
  readonly nshRuntimeVersion?: string;
  /** Absolute Host data folder; the snapshot store lives under it. */
  readonly hostStorageRoot: string;
  /** Keys from `pluginOperationReviewKey` of read operations the Host verified as read-only. */
  readonly reviewedReadBindings: Iterable<string>;
  /** Keys from `pluginOperationReviewKey` of official-index evidence sources. */
  readonly reviewedSnapshotBindings: Iterable<string>;
  /** Skill IDs in the Host's skill library. */
  readonly reservedSkillIds: Iterable<string>;
  /** Toolset IDs and server names the app and the person use (`McpToolsetsController.reservedPluginToolsetNames`). */
  readonly reservedToolsetIds: Iterable<string>;
  /** Report kinds the Host already declares. */
  readonly reservedReportKinds: Iterable<string>;
  /** The Host's GenUI checks; `genUi` is available exactly when this is present. */
  readonly genUi?: PluginGenUiValidator;
}

/** Builds the policy from explicit Host facts only. The sets are copies: a later change needs a new policy. */
export function desktopPluginPolicy(input: DesktopPluginPolicyInput): HostPluginPolicy {
  if (!path.isAbsolute(input.hostStorageRoot)) throw new TypeError('hostStorageRoot must be absolute');
  const capabilities = new Set<HostCapabilityDependency>(DESKTOP_CAPABILITIES);
  if (input.genUi !== undefined) capabilities.add('genUi');
  return Object.freeze({
    hostKind: 'personal-desktop',
    productId: input.productId,
    profileId: input.profileId,
    hostByokVersion: input.hostByokVersion,
    ...(input.nshRuntimeVersion === undefined ? {} : { nshRuntimeVersion: input.nshRuntimeVersion }),
    availableCapabilities: capabilities,
    verifiedPluginScriptRunner: false,
    reviewedReadBindings: new Set(input.reviewedReadBindings),
    reviewedSnapshotBindings: new Set(input.reviewedSnapshotBindings),
    reservedHostSkillIds: new Set(input.reservedSkillIds),
    reservedToolsetIds: new Set(input.reservedToolsetIds),
    reservedReportKinds: new Set(input.reservedReportKinds),
    snapshotStoreRoot: pluginSnapshotStoreRoot(input.hostStorageRoot),
    ...(input.genUi === undefined ? {} : { genUi: input.genUi }),
  });
}
