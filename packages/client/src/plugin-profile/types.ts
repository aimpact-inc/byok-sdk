import type { Operation } from '@byok-sdk/protocol/extension-preview';
import type {
  HostCapabilityDependency, PluginCredentialBinding, PluginLogicalRuntime, PluginManifestIssue, PluginRequestShape,
  PluginRoutineDeclaration, PluginSlotBinding, PluginStdioPermissions, PluginToolInputSchema, PluginTrustDomain,
} from '@byok-sdk/protocol/plugin-manifest';
import type {
  HostConfirmableActionDeclaration, HostReadOperationDeclaration, HostReportDeclaration, SnapshotSource,
} from '../host-extensions.js';
import type { HostMcpToolRule } from '../tool-authorization.js';
import type { SkillSource } from '../types.js';
import type { PluginBundleSnapshot } from './snapshot.js';

/** Where the Host runs. Phase A compiles stdio toolsets only on the Personal Host desktop. */
export type PluginHostKind = 'personal-desktop' | 'saas';

/**
 * The Host's GenUI checks. It is present exactly when `genUi` is an available
 * capability, so the compiler can check catalogs, surfaces and leaf props
 * without depending on a renderer.
 */
export interface PluginGenUiValidator {
  /** Components each catalog provides on this Host. */
  readonly catalogs: ReadonlyMap<string, ReadonlySet<string>>;
  /** Check an A2UI surfaces document and list the surface IDs it defines. */
  checkSurfaces(document: unknown):
    | { readonly ok: true; readonly surfaceIds: readonly string[] }
    | { readonly ok: false; readonly detail: string };
  /** Check one leaf's props; `undefined` when they are valid, otherwise why not. */
  checkLeafProps(catalogId: string, component: string, props: unknown): string | undefined;
}

/** What this Host can do and has reviewed. Every field is the Host's own fact, never a plugin's claim. */
export interface HostPluginPolicy {
  readonly hostKind: PluginHostKind;
  /** Product and Profile the compiled connections belong to. */
  readonly productId: string;
  readonly profileId: string;
  readonly hostByokVersion: string;
  /** Absent when the Host renders no NSH UI. */
  readonly nshRuntimeVersion?: string;
  readonly availableCapabilities: ReadonlySet<HostCapabilityDependency>;
  /** A runtime capability counts only when the plugin script runner is verified too. */
  readonly verifiedPluginScriptRunner: boolean;
  /** Keys from {@link pluginOperationReviewKey} for read operations the Host verified as read-only. */
  readonly reviewedReadBindings: ReadonlySet<string>;
  /** Keys from {@link pluginOperationReviewKey} for official-index evidence sources. */
  readonly reviewedSnapshotBindings: ReadonlySet<string>;
  readonly reservedHostSkillIds: ReadonlySet<string>;
  readonly reservedToolsetIds: ReadonlySet<string>;
  readonly reservedReportKinds: ReadonlySet<string>;
  /** Absolute folder of the Host's content-addressed snapshot store. */
  readonly snapshotStoreRoot: string;
  readonly genUi?: PluginGenUiValidator;
}

/** A person's approval of one plugin. Keys of the per-toolset records are the plugin's local toolset IDs. */
export interface UserPluginApprovalGrant {
  readonly pluginId: string;
  readonly approvedVersion: string;
  readonly approvedContentDigest: string;
  /** From {@link pluginCapabilityDigest}; survives description, schema and Skill text edits. */
  readonly approvedCapabilityDigest: string;
  readonly authorPublicKeyFingerprint?: string;
  readonly approvedNetworkHosts: readonly string[];
  readonly approvedSecretRefsByToolset: Readonly<Record<string, readonly string[]>>;
  readonly approvedSlotIds: readonly string[];
  /** Changes on every approval; part of each connection ID. */
  readonly approvalRevision: string;
  readonly approvedFilesystem: {
    readonly pluginData: 'none' | 'read' | 'read-write';
    readonly taskWorkspace: 'none' | 'read' | 'read-write';
  };
  readonly approvedBotsByToolset: Readonly<Record<string, readonly string[]>>;
  readonly enabledRoutineIds: readonly string[];
}

export interface PluginBundleInput {
  readonly snapshot: PluginBundleSnapshot;
  readonly approvalGrant?: UserPluginApprovalGrant;
  /** The Profile's explicit order: a higher number wins a slot trigger, equal numbers conflict. */
  readonly priority: number;
}

/** One tool exactly as the manifest defines it; the gateway projects and checks only this. */
export interface CompiledPluginTool {
  readonly operationId: string;
  readonly tool: string;
  readonly description: string;
  readonly inputSchema: PluginToolInputSchema;
  readonly effect: 'read' | 'write';
  /** Read operations: the key the Host reviews; see {@link pluginOperationReviewKey}. */
  readonly reviewKey: string;
  readonly requests?: readonly PluginRequestShape[];
}

export interface CompiledUserPluginToolset {
  /** 64 lowercase hex; changes with the product, Profile, author, version, content, toolset, runtime or grant. */
  readonly connectionId: string;
  readonly toolsetId: string;
  /** Always equal to `toolsetId`. */
  readonly serverName: string;
  readonly pluginId: string;
  readonly localToolsetId: string;
  readonly contentDigest: string;
  readonly attachment: 'selectable';
  /** Bots the person selected for this toolset. */
  readonly bots: readonly string[];
  readonly tools: readonly CompiledPluginTool[];
  readonly launchSpec:
    | {
        readonly transport: 'stdio';
        readonly runtime: PluginLogicalRuntime;
        /** The snapshot's content digest. */
        readonly immutableSnapshotId: string;
        readonly entryRelativePath: string;
        readonly sandboxPermissions: PluginStdioPermissions;
        /** References only, never secret values. */
        readonly credentialBindings: readonly PluginCredentialBinding[];
      }
    | {
        readonly transport: 'http';
        readonly url: string;
        readonly auth: { readonly kind: 'none' | 'oauth-dcr' | 'bearer-secret'; readonly secretKey?: string };
      };
}

/** A write and how to recover it. The read-back runs through the same connection: same account, same target. */
export interface CompiledPluginWriteBinding {
  readonly action: string;
  readonly pluginId: string;
  readonly connectionId: string;
  readonly toolsetId: string;
  readonly tool: string;
  readonly recovery: 'confirm' | 'read-back';
  readonly idempotencyKeyField?: string;
  readonly readback?: { readonly operationId: string; readonly tool: string };
}

export interface CompiledPluginRoutine {
  /** `<plugin.id>/<routine.id>` */
  readonly routineId: string;
  readonly pluginId: string;
  readonly title: string;
  readonly schedule: PluginRoutineDeclaration['schedule'];
  readonly prompt: string;
  /** Global Skill IDs: the routine's own plus the plugin's defaults, deduplicated. Absent when none. */
  readonly requiredSkills?: readonly string[];
}

export interface CompiledPluginSlot {
  /** `<plugin.id>/<slot.id>` */
  readonly slotBindingId: string;
  readonly pluginId: string;
  readonly priority: number;
  readonly binding: PluginSlotBinding;
  /** What opens the slot, when something specific does. */
  readonly trigger?:
    | { readonly kind: 'operation'; readonly toolsetId: string; readonly tool: string }
    | { readonly kind: 'mime'; readonly mime: string };
}

export type PluginDegradedNotice =
  | {
      readonly reason: 'capability-unavailable';
      readonly pluginId: string;
      readonly capability: HostCapabilityDependency;
      /** JSON Pointer of the contribution that was left out. */
      readonly skippedTarget: string;
    }
  | {
      readonly reason: 'readback-unreviewed' | 'dependency-skipped';
      readonly pluginId: string;
      readonly skippedTarget: string;
    };

export interface CompiledPluginSummary {
  readonly pluginId: string;
  readonly version: string;
  readonly trustDomain: PluginTrustDomain;
  readonly contentDigest: string;
  readonly capabilityDigest: string;
  readonly priority: number;
}

export interface CompiledPluginProfile {
  readonly plugins: readonly CompiledPluginSummary[];
  /** The bytes behind this profile; the publisher checks them again before switching. */
  readonly snapshots: readonly PluginBundleSnapshot[];
  readonly snapshotStoreRoot: string;
  readonly previewOperations: readonly Operation[];
  readonly hostDeclarations: {
    readonly snapshotSources: readonly SnapshotSource[];
    readonly mcpToolRules: readonly HostMcpToolRule[];
    readonly readOperations: readonly HostReadOperationDeclaration[];
    readonly reportDeclarations: readonly HostReportDeclaration[];
    readonly confirmableActions: readonly HostConfirmableActionDeclaration[];
  };
  readonly connectedToolsets: readonly CompiledUserPluginToolset[];
  readonly writeBindings: readonly CompiledPluginWriteBinding[];
  readonly daemonSkills: Readonly<Record<string, SkillSource>>;
  readonly routines: readonly CompiledPluginRoutine[];
  readonly activeUiSlots: readonly CompiledPluginSlot[];
  readonly degradedNotices: readonly PluginDegradedNotice[];
}

export type PluginActivationStatus =
  | 'ready' | 'degraded' | 'needs_approval' | 'needs_reapproval'
  | 'blocked' | 'incompatible' | 'invalid';

export type CompilePluginProfileResult =
  | { readonly ok: true; readonly status: 'ready' | 'degraded'; readonly profile: CompiledPluginProfile }
  | {
      readonly ok: false;
      readonly status: Exclude<PluginActivationStatus, 'ready' | 'degraded'>;
      readonly failedPluginId?: string;
      readonly issues: readonly PluginManifestIssue[];
    };

/**
 * A temporary, session-only preview of one draft (manifest proposal §4 item 6). The Host issues it; nothing here is a
 * persistent approval, and {@link compileSessionPreview} never reads one. The approved lists are what the person allowed
 * for live reads for now: each toolset gets only their intersection with its own declaration, never another toolset's.
 */
export interface PluginPreviewPolicy {
  /** The conversation the preview belongs to; nothing outside it sees the overlay. */
  readonly sessionId: string;
  /** The draft's lineage, kept across its edits. */
  readonly draftLineageId: string;
  /** From {@link pluginCapabilityDigest}: the preview stands while the draft asks for the same access. */
  readonly capabilityDigest: string;
  /** The snapshot this preview was built from. */
  readonly contentDigest: string;
  /** Unix ms. The Host stops using the overlay at this time. */
  readonly expiresAt: number;
  readonly approvedReadOperationIds: readonly string[];
  readonly approvedNetworkHosts: readonly string[];
  readonly approvedSecretRefs: readonly string[];
  readonly allowExternalWrites: false;
  readonly allowRoutines: false;
}

/** A tool result as an MCP server returns it: what a fixture case answers with. */
export interface PluginPreviewToolResult {
  readonly content: readonly Readonly<Record<string, unknown>>[];
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError?: boolean;
}

/** One case of a tool fixture: a call with exactly this input gets this result. */
export interface PluginPreviewFixtureCase {
  readonly input: Readonly<Record<string, unknown>>;
  readonly result: PluginPreviewToolResult;
}

/** One read tool of a previewed toolset, answered from its fixture cases unless a live read covers it. */
export interface PluginPreviewTool {
  readonly operationId: string;
  readonly tool: string;
  readonly description: string;
  readonly label?: string;
  readonly inputSchema: PluginToolInputSchema;
  /** In file order; empty when the snapshot has no fixture for this tool. */
  readonly fixtures: readonly PluginPreviewFixtureCase[];
}

/** What a temporary grant lets one toolset do: its own declaration, intersected with the grant. */
export interface PluginPreviewLiveReads {
  readonly operationIds: readonly string[];
  readonly origins: readonly string[];
  readonly secretRefs: readonly string[];
  /**
   * The toolset as a connection holding only these reads, for the same gateway installed toolsets go through. Its
   * connection ID names this preview; no Bot holds it.
   */
  readonly toolset: CompiledUserPluginToolset;
}

export interface PluginPreviewToolset {
  readonly toolsetId: string;
  /** Always equal to `toolsetId`. */
  readonly serverName: string;
  readonly localToolsetId: string;
  /** Every read replays its fixtures unless `live` covers it. */
  readonly mode: 'fixture';
  /** The toolset's read operations; a preview has no write. */
  readonly tools: readonly PluginPreviewTool[];
  /** Absent when no grant covers any of this toolset's reads. */
  readonly live?: PluginPreviewLiveReads;
}

/** The session overlay of one draft: visible only to its session, gone when the Host drops it. */
export interface PluginPreviewOverlay {
  readonly sessionId: string;
  readonly draftLineageId: string;
  readonly pluginId: string;
  readonly version: string;
  readonly contentDigest: string;
  readonly capabilityDigest: string;
  readonly expiresAt: number;
  /** The bytes the overlay answers from, including the fixtures. */
  readonly snapshot: PluginBundleSnapshot;
  readonly toolsets: readonly PluginPreviewToolset[];
  /** What a preview never runs: write operations and routines, by their local IDs. */
  readonly withheld: { readonly writes: readonly string[]; readonly routines: readonly string[] };
  readonly degradedNotices: readonly PluginDegradedNotice[];
}

export type CompileSessionPreviewResult =
  | { readonly ok: true; readonly status: 'ready' | 'degraded'; readonly overlay: PluginPreviewOverlay }
  | Extract<CompilePluginProfileResult, { readonly ok: false }>;
