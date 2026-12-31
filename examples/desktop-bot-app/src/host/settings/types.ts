import type {
  DeviceStatus,
} from '@byok-sdk/device';
import type {
  McpToolsetConfig,
  McpToolsetLifecycleState,
  McpToolsetObservedTools,
  RuntimeObservation,
  SkillEntryStatus,
} from '@byok-sdk/runtime';
import type { EffectiveModelProfile, ModelClassification, ModelProfileOverlay } from '../keys/model-profiles.ts';
import type { DesktopRuntimeInfo } from '../runtime-view.ts';

export type DaemonLifecycle = DeviceStatus['lifecycle'];
export type McpToolsetRefusalCode = string;
export type SkillRegistryErrorCode =
  | 'invalid_config'
  | 'invalid_skill_id'
  | 'invalid_revision'
  | 'path_not_absolute'
  | 'path_not_found'
  | 'path_unsafe'
  | 'symlink_forbidden'
  | 'hardlink_forbidden'
  | 'unsupported_file_type'
  | 'entry_missing'
  | 'frontmatter_invalid'
  | 'file_count_over_cap'
  | 'file_over_cap'
  | 'pack_over_cap'
  | 'io_error';

export type { EffectiveModelProfile, ModelClassification, ModelProfileOverlay };

/** Which models the Bots of the app can use, and which of them leads a main thread. */
export interface ProviderSettings {
  /** The model of the main threads. */
  readonly coordinator?: string;
  /** What the owner changed about a model, by the id of the model. */
  readonly overlays?: Readonly<Record<string, ModelProfileOverlay>>;
}

/** The model that the owner picked for the new threads of a Bot. It runs in the same runtime as the coordinator of the Bot. */
export interface ThreadModelPick {
  readonly model: string;
  readonly effort?: string;
}

export interface BotProviderSettings extends ProviderSettings {
  /** Without it, the Bot picks a model for each new thread. An open thread keeps the one that it has. */
  readonly threadModel?: ThreadModelPick;
}

/** What Settings, Providers saves. The row area `desktop.providers` of the Host holds it, and nothing else does. */
export interface ProviderConfiguration extends ProviderSettings {
  /** What a Bot has instead of the settings of the app, by the id of the Bot. */
  readonly bots?: Readonly<Record<string, BotProviderSettings>>;
}

/** Optional params for `settings.device`; `checkAuth: true` runs one fresh detection with the login probe. */
export interface DeviceParams {
  readonly checkAuth?: boolean;
}

/** Pure-type runtime status projection for desktop settings views and the bridge contract. */
export interface RuntimeView {
  readonly id: string;
  readonly present: boolean;
  readonly outcome: RuntimeObservation['outcome'];
  readonly reason?: string;
  readonly version?: string;
  /** The effective version policy's verdict; absent when the SDK reported none, never inferred as `allow`. */
  readonly verdict?: 'allow' | 'block';
  /** The effective minimum version from the verdict or version_unsupported refusal; absent when none. */
  readonly minimumVersion?: string;
  /** Installed and required versions when detection refused the runtime as below minimum. */
  readonly unsupportedVersion?: RuntimeObservation['unsupportedVersion'];
  /** Upgrade advice from the SDK's release table, when present. */
  readonly upgrade?: RuntimeObservation['upgrade'];
  /** Native non-secret login-state probe result; absent when not measured, never inferred. */
  readonly authPresent?: boolean;
  /** Local executable path observed during detection; local-only, absent when not reported. */
  readonly executablePath?: string;
  /** Source that selected `executablePath`; absent when not reported. */
  readonly executableSource?: RuntimeObservation['executableSource'];
}

/** Pure bridge-wire projections of `@byok-sdk/cli` doctor shapes (keeps `nsh-app` / `mobile-remote-app` free of `@byok-sdk/cli` -> `@types/node`). */
export type DeviceDiagnosticStatus = 'pass' | 'warn' | 'fail';

export interface DeviceDiagnosticCheck {
  readonly id: 'config' | 'device' | 'runtimes' | 'environment' | 'control' | 'lifecycle' | 'clock-skew' | 'health' | 'journal' | 'quarantine';
  readonly status: DeviceDiagnosticStatus;
  readonly summary: string;
}

export type DeviceClockSkew =
  | { readonly status: 'unknown'; readonly reason: 'daemon-offline' | 'not-observed' }
  | { readonly status: 'measured'; readonly deviceAheadMs: number; readonly uncertaintyMs: number; readonly observedAt: string };

/** What the device page shows: the daemon's own status and the SDK doctor's checks, projected without reinterpretation. */
export interface DeviceView {
  readonly paired: boolean;
  readonly deviceId?: string;
  readonly lifecycle: DaemonLifecycle;
  readonly activeTaskCount: number;
  readonly pendingTerminalCommits: number;
  readonly runtimes: readonly RuntimeView[];
  readonly clockSkew: DeviceClockSkew;
  readonly doctor: { readonly generatedAt: string; readonly worst: DeviceDiagnosticStatus; readonly checks: readonly DeviceDiagnosticCheck[] };
}

/** Which models tidy the memory of the Bots. Whether a Bot does it, and when, is a setting of the Bot: `bot.setDreaming`. */
export interface DreamingSetting {
  /** Model ids, the preferred one first. Empty: each Bot uses its own model. */
  readonly models: readonly string[];
}

/** Whether each Bot ends a reply with the owner's likely next message, which the composer offers (owner 2026-12-18: on by default). */
export interface NextPromptSetting {
  readonly enabled: boolean;
}

export interface HostSettings { readonly dreaming: DreamingSetting; readonly nextPrompt: NextPromptSetting }

/** Identifies the installed plugin that owns a Skill or MCP toolset entry. */
export interface PluginEntrySource {
  readonly plugin: string;
}

export interface DesktopMcpToolsetEntry {
  readonly config: McpToolsetConfig;
  readonly source?: PluginEntrySource;
}

export interface McpToolsetsFile {
  readonly schemaVersion: 2;
  readonly toolsets: Readonly<Record<string, DesktopMcpToolsetEntry>>;
}

export interface ToolsetView {
  /** Reviewed connections can be removed, but cannot be edited as stdio commands. */
  readonly connection?: boolean;
  readonly source?: PluginEntrySource;
  readonly id: string;
  readonly servers: readonly {
    readonly name: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly approveTools: readonly string[];
  }[];
  readonly definitionRevision: string;
  readonly lifecycle: McpToolsetLifecycleState | 'unobserved';
  readonly observedAt?: string;
  readonly version?: string;
  readonly reasonCode?: string;
  /** What the toolset's servers listed the last time a task probed them, for this definition; `null` before that. */
  readonly observedTools: McpToolsetObservedTools | null;
  readonly usedByBots: readonly ToolsetBot[];
}

export interface ToolsetBot { readonly id: string; readonly name: string }

export interface ToolsetRegistryView {
  /** SDK toolset definitions committed to the Host registry. */
  readonly revision: string;
  readonly toolsets: readonly ToolsetView[];
  readonly productToolsets?: readonly { id: string; label: string; description?: string }[];
}

/** Refused before the SDK sees the config: a server that reports itself as an external-effect server (ADR-058 D6). */
export type ExternalEffectRefusalCode = 'mcp_toolset_external_effect_server';

export type DesktopMcpToolsetRefusalCode = McpToolsetRefusalCode | ExternalEffectRefusalCode
  | 'mcp_toolset_server_name_collision' | 'mcp_toolset_in_use' | 'mcp_toolset_owned_by_plugin';

export type ToolsetReferenceRefusal = {
  readonly code: 'mcp_toolset_in_use' | 'mcp_toolset_server_name_collision';
  readonly bots: readonly ToolsetBot[];
};

export type ToolsetMutationRefusal = { readonly ok: false; readonly message: string } & (
  | ToolsetReferenceRefusal
  | { readonly code: McpToolsetRefusalCode | ExternalEffectRefusalCode | 'mcp_toolset_owned_by_plugin' }
);

export type ToolsetMutationResult =
  | { readonly ok: true; readonly registry: ToolsetRegistryView }
  | ToolsetMutationRefusal;

export interface RemoveToolsetParams {
  readonly id: string;
  readonly expectedRevision: string;
}

export interface SaveToolsetParams extends RemoveToolsetParams {
  readonly config: McpToolsetConfig;
  readonly source?: PluginEntrySource;
}

export interface RemoveSkillParams {
  readonly id: string;
  readonly expectedRevision: string;
}

/** A skill folder for an id: a new skill (`settings.addSkillFolder`) or a saved one's new place (`settings.locateSkill`). */
export interface SkillFolderParams extends RemoveSkillParams {
  readonly path: string;
}

export interface SkillBot {
  readonly id: string;
  readonly name: string;
}

export interface BrokenSkill {
  readonly id: string;
  readonly status: 'missing' | 'invalid';
  readonly code: SkillRegistryErrorCode;
  readonly message: string;
}

export interface SkillsLibraryView {
  readonly revision: string;
  readonly skills: readonly ((SkillEntryStatus | BrokenSkill) & {
    readonly source: SkillEntryStatus['source'];
    readonly plugin?: string;
    readonly usedByBots: readonly SkillBot[];
  })[];
}

export type SkillRefusal<Code extends string> = { readonly ok: false; readonly code: Code; readonly message: string };
export type SkillsRevisionConflict = SkillRefusal<'skill_library_revision_conflict'>;
export type SkillsSelectionRefusal = SkillsRevisionConflict
  | (SkillRefusal<'skill_not_verified'> & { readonly ids: readonly string[] });

export type SkillsMutationResult =
  | { readonly ok: true; readonly library: SkillsLibraryView }
  | SkillsRevisionConflict
  | SkillRefusal<'skill_already_saved' | 'skill_not_saved' | 'skill_library_full' | 'skill_owned_by_plugin' | SkillRegistryErrorCode>
  | (SkillRefusal<'skill_in_use'> & { readonly bots: readonly SkillBot[] });

/** The last reading of the quota of a subscription. It never names the account. */
export interface ProviderQuotaSummary {
  readonly kind: 'available' | 'reauth_required' | 'unavailable' | 'unsupported' | 'read_failed';
  readonly readAt: number;
  readonly rateLimited?: boolean;
  readonly windows?: readonly {
    readonly usedRatio: number;
    readonly scope?: { readonly kind: 'account' } | { readonly kind: 'model' | 'models'; readonly name: string };
    readonly resetsAt?: string;
  }[];
}

/** A model that has used up its quota, from the row area `desktop.quota`. It is shown until `until`. */
export interface ProviderExhaustionView {
  readonly deviceId: string;
  readonly provider: string;
  /** When it can work again, epoch ms: what the vendor said, or else the time after which the Host tries it again. */
  readonly until: number;
  /** The turn that found out. */
  readonly turnId: string;
  readonly scope?: 'account' | 'model' | 'unknown';
}

/** One catalog model template with its runtime capabilities, effective App profile, quota and exhaustion state. */
export interface ProviderModelView {
  readonly id: string;
  readonly label: string;
  readonly runtime: string;
  readonly logicalModelId?: string;
  /** Coordinator capability declared by this model's runtime; absent when the runtime cannot coordinate `main`. */
  readonly coordinator?: DesktopRuntimeInfo['coordinator'];
  /** Whether this model's runtime supports executor reader threads (`readerResourceFolders`, `resume`, non-durable). */
  readonly executor: boolean;
  /** Whether this model's runtime takes a per-task reasoning effort (the composer pick's `effort`, ADR-064 D6). */
  readonly effort: boolean;
  /** This row's listed model efforts; absent before reading, when none, for key profiles or runtimes without effort support. */
  readonly effortLevels?: readonly string[];
  /** This row's model display name from the runtime's list; absent before reading or when none is named. */
  readonly modelName?: string;
  /** Listed model's disabled reason, or `not_listed`; absent before reading or when available, and for key profiles. */
  readonly modelUnavailable?: string;
  /** Whether the runtime admits this row's catalog template now; false when there is no template. */
  readonly admitted: boolean;
  readonly keyProfile: boolean;
  /** The profile of the model with what the owner changed for the whole app. */
  readonly effective: EffectiveModelProfile;
  /** Latest sanitized quota read for `(deviceId, runtime)`, when present. */
  readonly quota?: ProviderQuotaSummary;
  /** Active exhaustion mark for `(deviceId, id)`, when present. */
  readonly exhausted?: ProviderExhaustionView;
}

/** Provider settings view for Settings › Providers and Edit Bot › Providers. */
export interface ProvidersView {
  readonly deviceId: string;
  /** What the owner saved. */
  readonly configuration: ProviderConfiguration;
  readonly models: readonly ProviderModelView[];
  readonly exhausted: readonly ProviderExhaustionView[];
}

export interface SetProvidersParams {
  readonly configuration: ProviderConfiguration;
}

export interface ClearProviderExhaustionParams {
  readonly deviceId: string;
  readonly provider: string;
}
