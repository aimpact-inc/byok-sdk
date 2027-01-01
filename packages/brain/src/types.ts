import type { ServiceEnvironmentUnavailableCode } from './service-environment-unavailable.js';
import type { BrainEnvironment } from './runtime-contract/environment.js';
import type { BrainAccountUsage, BrainAccountUsageOptions, BrainListModelsOptions, BrainModelCatalog, BrainReadOptions, BrainUnsupportedVersion } from './runtime/runtime-reader-types.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/client';
import type { ExecutionScratch } from './runtime-contract/types.js';
import type { NativeInteractionCapabilities, NativeInteractionChannel } from './native-interactions.js';
import type { ToolAuthorizationGate } from './tool-authorization.js';
import type { PreparedAgentMemoryState } from './agent-memory/prepared-agent-memory.js';
import type { ContentHash } from '@byok-sdk/kernel';
import type {
  AgentEvent,
  AgentRef,
  DefaultModelSelectionMode,
  ExecutionTarget,
  HarnessSelection,
  PreparedAgentMemoryMode,
  BrainTaskInstruction,
  BrainTaskLimits,
  SelectionMode,
  SkillId,
  TaskDeclineCode,
  TerminalProjectionSelection,
} from './runtime-contract/types.js';
import type { InputPreparationModelV1 } from './input-preparation.js';
import type { McpToolsetServerObservation } from './mcp/observation.js';
import { freezeBrainVersionPolicy } from './runtime-version-policy.js';

export type { AgentRef } from './runtime-contract/types.js';

export interface BrainInputImage {
  readonly path: string;
  readonly mediaType?: string;
}

export interface BrainInputOptions {
  readonly inputId?: string;
  readonly images?: readonly BrainInputImage[];
}

/**
 * The offer fields a brain adapter receives. The client owns this shape;
 * the daemon projects each wire offer onto it.
 */
export interface BrainTaskInput {
  target: ExecutionTarget;
  limits?: BrainTaskLimits;
  instruction: BrainTaskInstruction;
  images?: readonly BrainInputImage[];
  /** Exact per-task reasoning effort, interpreted by the selected brain. */
  effort?: string;
  /** Exact service tier requested for the brain session. */
  serviceTier?: string;
  /** Explicit permission to accept a brain-reported default tier. */
  serviceTierFallback?: 'default';
  /** Exact per-task model selector for the harness lane. */
  modelId?: string;
  /** The brain session to resume (`session.mode: 'resume'` on the offer); absent for a fresh session. */
  sessionRef?: string;
}

/** The selection carried to adapter prepare and start. */
export function offerSelection(target: ExecutionTarget): HarnessSelection | undefined {
  return target.lane === 'harness' ? target.selection : undefined;
}
export type {
  McpServerObservation,
  McpToolDescriptor,
  McpToolsetServerObservation,
} from './mcp/observation.js';

/**
 * Failure vocabulary shared by the detection contract and local diagnostics.
 */
export const BRAIN_DETECTION_FAILURE_KINDS = ['not-found', 'not-executable', 'timeout', 'probe-failed', 'refused'] as const;

/**
 * One version predicate (#1103, #2772) for Host-configured known-bad release
 * blocks. Exact token or component-boundary prefix only.
 */
export type BrainVersionSpec =
  | { readonly kind: 'exact'; readonly version: string }
  | { readonly kind: 'prefix'; readonly prefix: string };

/**
 * Pure, serializable version policy (#2772). The descriptor default and the
 * Host policy (the adapter option; `createDaemon` passes
 * `DaemonConfig.brains.<id>.versionPolicy` as that option) are complete
 * objects that replace one another wholesale through
 * `resolveBrainVersionPolicy`; a field is never merged across them.
 */
export interface BrainVersionPolicy {
  /** The lowest normalized semver token accepted, for example `0.175.0`; any token >= this is accepted unless listed in `block`. */
  readonly minimumVersion: string;
  /** Known-bad releases this Host refuses before claim. Host layer only. */
  readonly block?: readonly BrainVersionSpec[];
}

/** The one policy verdict for an installed brain token (#2772). `matched` names the block spec, `<${minimumVersion}`, or `'unreadable'`. */
export type BrainVersionVerdict =
  | { readonly state: 'allow'; readonly minimumVersion: string }
  | { readonly state: 'block'; readonly minimumVersion: string; readonly matched: string };

/**
 * Who chose the brain executable (#1103 O10): `config` the adapter's Host
 * `resolveBin` option, `env` a `BYOK_<BRAIN>_BIN` variable, `path` a bare
 * name found on the brain environment's PATH.
 */
export type BrainExecutableSource = 'config' | 'path' | 'env' | 'managed';

/**
 * One probe outcome, never a separately authored presence boolean. Authentication
 * observation is each adapter's native non-secret login-state probe (a status
 * command, credential env-var names, or Pi's shape-only agent-dir login check)
 * and never returns, logs, or retains a credential value. Failure variants
 * contain no arbitrary diagnostics.
 */
export type BrainDetectResult =
  | {
    readonly kind: 'available'; readonly version?: string;
    /** Pure pre-open facts for this installation. Omitted facts are unmeasured. */
    readonly sessionCapabilities?: { readonly steer?: boolean; readonly images?: boolean };
    /** Verbatim local version probe output; never an admission token. */
    readonly rawVersion?: string; readonly authPresent?: boolean; readonly versionVerdict?: BrainVersionVerdict;
    /** Whether the confirmed native sign-in supports subscription selection. Unset when unmeasured. */
    readonly subscriptionAuth?: boolean;
    /** The absolute executable this probe ran (#1103 O10). Local-only and user-path sensitive: never on the wire, in audit or in a support bundle. */
    readonly executablePath?: string;
    /** Who chose that executable; present whenever `executablePath` is. */
    readonly executableSource?: BrainExecutableSource;
  }
  | { readonly kind: Exclude<typeof BRAIN_DETECTION_FAILURE_KINDS[number], 'refused'> }
  | { readonly kind: 'refused'; readonly reason: Exclude<BrainDetectionRefusalReason, 'brain_environment_unavailable' | 'version_unsupported'> }
  | { readonly kind: 'refused'; readonly reason: 'version_unsupported'; readonly unsupportedVersion?: BrainUnsupportedVersion }
  | { readonly kind: 'refused'; readonly reason: 'brain_environment_unavailable'; readonly code: ServiceEnvironmentUnavailableCode };

/**
 * `app_server_unavailable`: Codex has no `app-server`. `acp_unavailable`: an ACP brain has no stdio ACP mode.
 * `platform_unsupported`: the host platform is not in {@link BrainAdapterDescriptor.platforms}; no probe ran.
 * `brain_environment_unavailable`: the login-shell capture or, on win32, the logon registry read failed (`code`), so the brain has no environment to start in (#1095, #1317).
 * `agent_user_context_unavailable`: the adapter has `agentUserContext: 'excluded'` and this account may not create the symbolic links its SDK-owned brain home needs (win32 without Developer Mode or an administrator daemon, #2241). Every task of the brain is refused on this device, Agent task or not.
 * `version_unsupported`: the installed brain is below the effective minimum version (#2772).
 */
export type BrainDetectionRefusalReason = 'app_server_unavailable' | 'acp_unavailable' | 'platform_unsupported' | 'brain_environment_unavailable' | 'agent_user_context_unavailable' | 'version_unsupported';

/**
 * Each `true` is a guarantee the brain contract suite checks; `false` means
 * the SDK makes no such guarantee for this brain (#1103).
 */
export interface BrainIsolationCapabilities {
  /** User-level instruction files (a user `CLAUDE.md`, `AGENTS.md` or rules) can be kept out. */
  readonly userInstructions: boolean;
  /** The output style the user configured for the brain can be kept out. */
  readonly userOutputStyle: boolean;
  /** The brain's user-level memory store can be kept out. */
  readonly userMemory: boolean;
  /** Skills the user installed for the brain, including their names and descriptions, can be kept out. */
  readonly userSkills: boolean;
  /** Context that user-configured hooks add to the model (for example SessionStart output) can be kept out. */
  readonly userHookContext: boolean;
  /** MCP servers the user configured for the brain can be kept out. */
  readonly userMcpServers: boolean;
  /** The brain's own transcript store can be turned off. */
  readonly sessionPersistence: boolean;
}

/** The isolation bits that name one source of user-level context. */
export type BrainIsolationSource = 'userInstructions' | 'userOutputStyle' | 'userMemory' | 'userSkills' | 'userHookContext';

/**
 * An adapter's evidence-backed absent declarations: for each source the
 * qualified brain does not have, the qualified source location or official
 * docs link that shows it. Such a bit may be `true` without a contract check;
 * the contract plan marks the case `absent` with the same evidence.
 */
export type BrainIsolationAbsentSources = Readonly<Partial<Record<BrainIsolationSource, string>>>;

/** What a brain adapter can do, advertised so the daemon can pick/validate adapters. */
export interface BrainCapabilities {
  /** Static image input support. Omission defers to detection and the opened session. */
  readonly images?: boolean;
  /**
   * Enforces the `auto` tool authorization gate before every tool call on each
   * lane the adapter runs. Omission means `auto` tasks are declined for this
   * adapter before claim; `all` needs no adapter support.
   */
  readonly toolAuthorizationAuto?: boolean;
  /** Supports display-only Agent message drafts. Omission means unsupported. */
  readonly messageDraft?: boolean;
  /** Local native interaction support only; omission is unsupported. Not the approval channel. */
  readonly nativeInteractions?: NativeInteractionCapabilities;
  /** The durable worker lane (Pi today). Omission means an ordinary adapter. */
  readonly durableLane?: boolean;
  /** Accepts a prepared offer (the prepared lane). Omission means unsupported. */
  readonly preparedLane?: boolean;
  /** Which user-level sources the adapter keeps out of a Bot session. Omission means none. */
  readonly isolation?: BrainIsolationCapabilities;
  readonly steer: boolean;
  readonly resume: boolean;
  /**
   * Whether this adapter can project task-scoped, locally configured MCP
   * servers into the brain without accepting executable definitions from
   * the remote task. Omission is fail-closed and means unsupported.
   */
  readonly mcpToolsets?: boolean;
  readonly skills?: boolean;
  /**
   * Whether this adapter's sessions call
   * {@link BrainOperationStartInput.approvalChannel}'s `request` and wait
   * for the decision. Only such an adapter is handed the channel. It is also
   * the sole source of the wire's `BrainInfo.capabilities.approvalInteractive`.
   *
   * Required, deliberately: a new adapter (or a test fake) that forgets to
   * declare it fails to compile rather than silently defaulting to a claim
   * it cannot back.
   */
  readonly approvalInteractive: boolean;
}

/** One local stdio MCP server definition. Remote task payloads can never supply this shape. */
export interface McpStdioServerConfig {
  command: string;
  args?: readonly string[];
  /** SDK-reserved task-scoped servers may receive child-only context. Host toolset configuration rejects this field. */
  env?: Readonly<Record<string, string>>;
}

/** One Streamable HTTP MCP server definition (loopback capability URL or Host-reserved upstream). */
export interface McpHttpServerConfig {
  readonly type?: 'http';
  readonly url: string;
  /** Upstream request headers; never forwarded to credential-refusing CLIs (injected only by McpLoopbackGateway). */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Any locally projected MCP server definition. */
export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export function isMcpHttpServerConfig(value: unknown): value is McpHttpServerConfig {
  return value !== null && typeof value === 'object' && typeof (value as { url?: unknown }).url === 'string';
}

export interface McpRemoteClient {
  serverInfo(): { readonly name: string; readonly version: string };
  listTools(signal?: AbortSignal): Promise<readonly Tool[]>;
  callTool(name: string, args: Readonly<Record<string, unknown>> | undefined, options?: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly toolDefinition?: Tool;
  }): Promise<CallToolResult>;
  close(): Promise<void>;
}

/** Local, non-secret binding. Issue a fresh id whenever the approved target changes. */
export interface McpToolsetConnectionRef {
  readonly connectionId: string;
}

/** A Host-managed connection. Abort the signal to revoke all routes using this binding. */
export interface McpToolsetConnection {
  readonly signal: AbortSignal;
  /** Open an independent client without interactive sign-in. The task gateway owns its lifetime. */
  connect(signal: AbortSignal): Promise<McpRemoteClient>;
}

/** Validate the exact local binding at registry load and task admission. Return undefined for an unknown binding. */
export type McpToolsetConnectionResolver = (
  input: McpToolsetConnectionRef & { readonly toolsetId: string; readonly serverName: string },
) => McpToolsetConnection | undefined;

/** A logical group of local MCP servers selectable by a wire-level toolset id. */
export interface McpToolsetConfig {
  mcpServers: Readonly<Record<string, McpToolsetConnectionRef | (McpStdioServerConfig & {
    /** Exact Host-approved tool names, granted only to a brain that declares `mcpToolApprovals`; never an admission requirement. Omitted or empty grants nothing. Local configuration only. */
    readonly approveTools?: readonly string[];
    /** Append a task-context path when this server runs for a task that selected the toolset. Required for requestTaskAssertion. */
    readonly taskContext?: true;
  })>>;
}

/** Embedded-only Host-reserved toolset server (may carry upstream `env` or Streamable HTTP `url`/`headers` mediated via loopback gateway). */
export type HostReservedToolsetServerConfig =
  | (McpStdioServerConfig & { readonly approveTools?: readonly string[]; readonly taskContext?: true })
  | (McpHttpServerConfig & { readonly approveTools?: readonly string[] });

/** Embedded-only Host-reserved toolset definition (`DaemonConfig.hostReservedToolsets`). */
export interface HostReservedToolsetConfig {
  mcpServers: Readonly<Record<string, HostReservedToolsetServerConfig>>;
}

/** Lifecycle facts a device host may explicitly report for one configured toolset. */
export type McpToolsetLifecycleState =
  | 'installed'
  | 'unauthorized'
  | 'starting'
  | 'ready'
  | 'degraded'
  | 'crashed'
  | 'incompatible';

/**
 * One host-owned lifecycle observation. The SDK validates and projects this
 * evidence but never derives it from executable configuration or command
 * presence. `reasonCode` is a bounded machine code, not arbitrary log text.
 */
export interface McpToolsetObservation {
  state: McpToolsetLifecycleState;
  observedAt: string;
  version?: string;
  reasonCode?: string;
}

/** Redacted status for one configured toolset; executable definitions are absent by construction. */
/**
 * The tool names that the servers of a toolset last listed, sorted by code unit
 * per configured server name; a server that listed none yet is absent. SDK-owned and
 * separate from the Host's lifecycle observation: it says what the servers
 * listed, not whether the toolset is ready.
 */
export interface McpToolsetObservedTools {
  readonly observedAt: string;
  readonly servers: Readonly<Record<string, readonly string[]>>;
}

export interface McpToolsetStatus {
  id: string;
  serverCount: number;
  definitionRevision: string;
  observation?: Readonly<McpToolsetObservation>;
  /**
   * Bound to `definitionRevision`: cleared when the definition changes, and
   * absent until one of its servers first lists its tools for a task or a
   * prepared input.
   */
  observedTools?: Readonly<McpToolsetObservedTools>;
}

/** Content-addressed status of the daemon's complete device-local toolset registry. */
export interface McpToolsetRegistryStatus {
  revision: string;
  toolsets: readonly Readonly<McpToolsetStatus>[];
}

/** Receipt returned after an atomic, expected-revision registry reload. */
export interface McpToolsetReloadReceipt {
  previousRevision: string;
  revision: string;
  changed: boolean;
  toolsets: readonly Readonly<McpToolsetStatus>[];
}

/** One configured local skill behind a logical `SkillId`: the absolute path of a `SKILL.md` file or skill directory. */
export type SkillSource = { readonly path: string };

/** Content-addressed status for one verified skill in the local registry. */
export interface SkillEntryStatus {
  readonly id: SkillId;
  readonly source: SkillSource;
  readonly name: string;
  readonly description: string;
  readonly contentHash: ContentHash;
  readonly status: 'verified';
}

/** Content-addressed status of the daemon's local skill registry (in-process; carries configured sources and descriptions). */
export interface SkillRegistryStatus {
  readonly revision: string;
  readonly configuredSkills: readonly SkillId[];
  readonly skills: readonly Readonly<SkillEntryStatus>[];
}

/** Receipt returned after an atomic, expected-revision skill registry reload (in-process). */
export interface SkillReloadReceipt {
  readonly previousRevision: string;
  readonly revision: string;
  readonly changed: boolean;
  readonly configuredSkills: readonly SkillId[];
  readonly skills: readonly Readonly<SkillEntryStatus>[];
}

/** Compact, redacted status for one verified skill carried over local control IPC. */
export interface ControlSkillEntryStatus {
  readonly id: SkillId;
  readonly sourceKind: 'path';
  readonly name: string;
  readonly contentHash: ContentHash;
  readonly status: 'verified';
}

/** Compact, redacted, content-addressed status of the daemon's local skill registry for control IPC. */
export interface ControlSkillRegistryStatus {
  readonly revision: string;
  readonly configuredSkills: readonly SkillId[];
  readonly skills: readonly Readonly<ControlSkillEntryStatus>[];
}

/** Compact, redacted receipt returned after a control-socket `skills.reload`. */
export interface ControlSkillReloadReceipt {
  readonly previousRevision: string;
  readonly revision: string;
  readonly changed: boolean;
  readonly configuredSkills: readonly SkillId[];
  readonly skills: readonly Readonly<ControlSkillEntryStatus>[];
}

/** One skill projected by copy into a task-scoped directory before claim. */
export interface ProjectedSkill {
  readonly id: SkillId;
  readonly name: string;
  readonly description: string;
  readonly dir: string;
}

/**
 * The one way a session asks for approval. TaskRunner hands it only to an
 * adapter that declares `approvalInteractive: true`.
 */
export interface ApprovalChannel {
  /**
   * Sends `task.await_approval` for this task and waits for the decision: a
   * wire `task.approve`/`task.reject`, a local `Daemon.approve`/`reject` or
   * `approvals.resolve`, or a fail-closed rejection on timeout, task finish or
   * eviction. The session resumes or stops its brain from the result.
   */
  request(summary: string): Promise<{ approved: boolean; reason?: string }>;
}

/**
 * Display-only text for the daemon's Agent message draft lane. It is not an
 * `AgentEvent`: the daemon never batches, records or replies with it. The
 * adapter's own message tracker sets `startsMessage` on the first non-blank
 * delta of a new message, and each later `progress` event reconciles the draft.
 */
export interface MessageDraftDelta {
  type: 'message_draft_delta';
  text: string;
  startsMessage: boolean;
}

/**
 * A running (or resumable) unit of work on a brain. One `Session` maps to
 * one underlying brain process/session for the lifetime of a task.
 */
export interface DriverSession {
  /** Process-generation-bound native requests. Never reconstructed from a resumed transcript. */
  readonly interactions?: NativeInteractionChannel;
  /** Opaque brain session id, reported back to the server via `task.complete.sessionRef`. */
  sessionRef: string;
  /** Normalized events for this session; the daemon batches these into `task.progress`. A `MessageDraftDelta` only feeds the display-only draft. */
  events: AsyncIterable<AgentEvent | MessageDraftDelta>;
  /**
   * Required when the descriptor declares `progressMessageBoundary:
   * 'session'`; the daemon closes and refuses a started session without it
   * (`brain_session_incomplete`). Return false when `event`, an object this
   * session's `events` yielded, continues the message of an earlier event:
   * the daemon then keeps both in the same closing reply. Never read for any
   * other boundary.
   */
  progressStartsMessage?(event: Extract<AgentEvent, { type: 'progress' }>): boolean;
  /** Inject steering text into a running turn (mid-stream). */
  steer(text: string, options?: BrainInputOptions): Promise<void>;
  /** Opened-session image support. An image-bearing steer requires explicit support. */
  readonly capabilities?: { readonly images: boolean };
  /** Send a new instruction on the same session after it has gone idle. */
  followUp(task: BrainTaskInput): Promise<void>;
  /** Best-effort abort of the current turn (used for `task.cancel`). */
  interrupt(): Promise<void>;
  /**
   * Bounded, idempotent disposal receipt. Resolution proves every
   * adapter-owned process and task-scoped resource is quiescent. Expected
   * failure rejects with `BrainDisposalFailure` and never changes task
   * semantics.
   */
  close(): Promise<void>;
  /**
   * Brain output this session could not turn into `events`, as counts for
   * the whole session up to `close()`. Required when the descriptor declares
   * `trajectoryEvidence`; return zero counts when nothing was dropped. The
   * daemon reads it once, after `close()` resolved. A declaring session
   * without it makes the execution record `unknown` (`evidence_missing`).
   */
  evidence?(): SessionEvidence;
}

/** Counts behind one session's event stream; see {@link Session.evidence}. Never a frame, a line or a tool payload. */
export interface SessionEvidence {
  /** Brain output frames that could not be decoded, including a truncated frame left at the end of the stream. */
  readonly decodeDropped: number;
  /** Decoded frames of a type the adapter neither maps to an event nor expects as bookkeeping. */
  readonly unmappedFrames: number;
  /** Tool results the adapter produced itself instead of observing them from the brain. */
  readonly syntheticToolResults: number;
}

/**
 * Immutable brain facts shared by discovery and one prepared operation.
 *
 * The SDK snapshots this value before each offer and never consults adapter
 * capability authority again during admission, claim or start.
 */
export interface BrainAdapterDescriptor {
  /** Pi RPC memory-only execution contract; omission means unsupported. */
  readonly memoryLane?: typeof import('./adapters/pi/memory-lane-contract.js').PI_MEMORY_LANE;
  readonly id: string;
  readonly capabilities: BrainCapabilities;
  /**
   * The effective version policy (#1103), already resolved and frozen by the
   * adapter constructor. Absent for a custom adapter with no policy.
   */
  readonly versionPolicy?: BrainVersionPolicy;
  /** Selection modes this adapter can honor. */
  readonly selectionModes: readonly SelectionMode[];
  /** Model-bearing modes that can use a configured default when the offer omits modelId. */
  readonly defaultModelModes?: readonly DefaultModelSelectionMode[];
  /** pi-ai catalog provider id for this adapter's configured BYOK resolver. */
  readonly byokProviderId?: string;
  /** Consumes explicit per-task reasoning effort. */
  readonly supportsEffort?: boolean;
  /** Consumes explicit per-task service-tier selection. */
  readonly supportsServiceTier?: boolean;
  /** Honors an explicit default-tier fallback. */
  readonly supportsServiceTierFallback?: boolean;
  /**
   * Whether this adapter actually CONSUMES
   * {@link BrainAdapterPrepareInput.mcpToolsetTools} — i.e. whether it
   * needs the daemon to observe each projected toolset server before
   * admission, because it registers those tools itself: pi registers one tool
   * per observed MCP tool with the server's own schema. Claude and Codex
   * attach the MCP servers and let the brain list the tools itself, so they
   * declare nothing.
   *
   * The daemon uses this, and only this, to decide whether to pay for the
   * pre-admission `tools/list` observation of every projected server
   * (`daemon/mcp-tools-probe.ts`). An adapter that consumes no observation
   * never makes an offer wait on one it has no use for.
   */
  readonly requiresMcpToolsetToolObservation?: boolean;
  /** Receives the local Host's exact per-tool MCP approvals; projects grants; absent = the brain receives none; never an admission requirement. */
  readonly mcpToolApprovals?: boolean;
  /** Coordinator mode: native tool denial or a read-only sandbox (`tools-off`), or Host prompt, skill and audit (`prompt-only`), which takes no coordinator that may change nothing. Omission means ineligible. */
  readonly coordinator?: 'tools-off' | 'prompt-only';
  /** Supports Host-local resource folders on ordinary reader offers. */
  readonly readerResourceFolders?: boolean;
  /** May run a tool call that the user's own rules do not allow, so the daemon uses it only while the user lets agents run without asking, or for a `tools-off` coordinator. */
  readonly onlyWithoutAsking?: boolean;
  /**
   * Runs several sign-ins side by side (ADR-066): the environment variable
   * that moves the brain's whole configuration and login state to another
   * directory. The daemon sets it to a device-managed account's directory
   * for an offer's `target.account`. Absent: one sign-in only.
   */
  readonly accounts?: { readonly configDirEnv: string };
  /** Supports per-task zero-secret loopback Streamable HTTP MCP gateway URLs (credential/approveTools mediation). */
  readonly mcpLoopbackGateway?: boolean;
  /**
   * Where one assistant message ends among `progress` events. The closing
   * reply (`task.complete.finalMessage`) is the last message.
   *
   * - Absent: `progress` events are streaming deltas; consecutive ones form
   *   one reply until a tool interaction.
   * - `'event'`: each non-blank `progress` event is one complete message and
   *   starts a new reply. Codex (one event per `agentMessage`) and dsh.
   * - `'session'`: `Session.progressStartsMessage` decides for each non-blank
   *   `progress` event, and the Session must implement it. Claude, whose
   *   events are text blocks and one message can span several.
   */
  readonly progressMessageBoundary?: 'event' | 'session';
  /**
   * Declares `Session.events` as the evidence source of the daemon's local
   * execution record (`daemon/execution-record.ts`): every tool call and
   * result carries its `toolCallId`, and `turn_end` means the brain
   * completed. The Session must implement `evidence()`. Absent: every record
   * of this adapter is `unknown`.
   */
  readonly trajectoryEvidence?: 'event-stream';
  /**
   * The `process.platform` values this adapter supports. Brain detection
   * refuses every other platform with `platform_unsupported` before it runs a
   * probe. Absent: no platform restriction (a custom adapter's default).
   */
  readonly platforms?: readonly NodeJS.Platform[];
  /**
   * Consumes an exact `byok-profile` dispatch selection, i.e. a local
   * provider profile binding. The daemon advertises `provider-profile-binding`
   * only when such an adapter is configured. Absent: unsupported.
   */
  readonly providerProfileBinding?: boolean;
  /** Enforces the RPC file-scope guard on ordinary memory-reader turns. */
  readonly scopedReaderRpc?: boolean;
  /** Needs the run cwd appended to writable resource folders when only read-only resource folders are offered. */
  readonly resourceFoldersIncludeCwdWhenReadOnly?: boolean;
  /** MCP loopback gateway JSON Schema dialect (`'gemini'` strips unsupported keywords; default `'preserve'`). */
  readonly mcpSchemaDialect?: 'preserve' | 'gemini';
  /** Resumes memory-reader turns only in the cwd derived from the first writable Git resource folder. */
  readonly readerCwdFollowsFirstGitWriteFolder?: boolean;
  /** Declines resuming legacy handoffs recorded before the SDK passed Agent-home instructions explicitly. */
  readonly requiresWithoutAskingHandoffForResume?: boolean;
  /** Has no brain permission mode that breaks resume when `runWithoutAsking` toggles. */
  readonly resumeIgnoresWithoutAsking?: boolean;
  /** Granularity of reported terminal inference usage steps (default `'turn_aggregate'`). */
  readonly usageStepGranularity?: 'step' | 'turn_aggregate';
}

/** The pure input to one adapter admission decision. It contains no credential values or workspace resources. */
export interface BrainAdapterPrepareInput {
  /** Admission cancellation; late pure results are discarded and never started. */
  signal?: AbortSignal;
  offer: BrainTaskInput;
  descriptor: BrainAdapterDescriptor;
  requiredToolsetIds: readonly string[];
  /** Locally resolved MCP authority; available for pure admission validation only. */
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
  /** {@link McpToolsetToolObservation} for exactly the projected toolset servers in `mcpServers`. */
  mcpToolsetTools?: McpToolsetToolObservation;
  /**
   * This offer's admission observation of this adapter, so `prepare()` need
   * not probe the brain again. Fresh per offer, never cached across offers.
   * A built-in adapter's admission observation may omit `authPresent`
   * (unmeasured). Absent when the caller observed nothing: `prepare()` then
   * probes itself.
   */
  readonly detected?: BrainDetectResult;
}

/**
 * What each projected toolset MCP server said about itself when the daemon
 * started it and read its own `initialize` + `tools/list` answer
 * (`daemon/mcp-tools-probe.ts`), keyed by the projected server name.
 * SDK-reserved servers are never keyed here — they carry their own fixed,
 * single-tool grants inside the adapters.
 *
 * This is the ONLY authority an adapter may bind a brain to. Device toolset
 * configuration carries `command`/`args` only, so a configured value could
 * never say what a server exposes; a tool absent from this observation is a
 * tool no brain is ever told about.
 *
 * It carries FULL descriptors — name, description and the server's own
 * `inputSchema` — plus the server identity and negotiated protocol version.
 * pi registers one tool per MCP tool with the real schema; the prepared launch
 * path binds the schema digest into a frozen tool manifest.
 */
export type McpToolsetToolObservation = Readonly<Record<string, McpToolsetServerObservation>>;

/** A permanent or currently-unavailable pre-claim admission rejection. */
export interface BrainAdapterRejectedOperation {
  kind: 'reject';
  code?: TaskDeclineCode;
  reason: string;
  retryable: boolean;
}

/** The side-effect-free adapter decision made before TaskRunner claims an offer. */
export interface BrainAdapterPreparedOperation {
  kind: 'prepared';
  operation: PreparedBrainOperation;
  /** Facts about the installation captured by this operation. */
  detected?: Pick<Extract<BrainDetectResult, { kind: 'available' }>, 'version' | 'executableSource' | 'versionVerdict'>;
}

export type BrainAdapterPrepareResult = BrainAdapterRejectedOperation | BrainAdapterPreparedOperation;

/**
 * Credential-free immutable identity for one admitted brain operation.
 * It can be emitted, compared, and passed to a prepared operation, but never
 * serializes environment values or credential material.
 */
export interface BrainOperationManifest {
  /** Required by prepared operations, absent on ordinary operations. */
  readonly agentMemory?: PreparedAgentMemoryMode;
  readonly taskId: string;
  /** Selected brain id; lane/provider/model, when present, live only in `modelTarget`. */
  readonly brainId: string;
  readonly descriptor: BrainAdapterDescriptor;
  readonly requiredToolsetIds: readonly string[];
  readonly requiredSkillIds: readonly string[];
  /** The credential-free brain/lane/provider/model authority for this operation: the offer's model-lane target. */
  readonly selection?: HarnessSelection;
  readonly effort?: string;
  readonly serviceTier?: string;
  readonly serviceTierFallback?: 'default';
  readonly sessionRef?: string;
  /** Strict Agent identity, present on every `task.offer`. */
  readonly agentRef?: AgentRef;
  /**
   * Canonical brain cwd. For an Agent writer it is the Agent home root. For
   * a `memory-reader` Attempt it is the run directory
   * `<home>/.byok/runs/<taskId>/`, and `lease.canonicalHome` names the home.
   */
  readonly cwd?: string;
  /**
   * Present for a `memory-reader` Agent Attempt only. An adapter whose brain
   * does not read instruction files from ancestors of `cwd` uses it to point
   * the brain at `lease.canonicalHome`.
   */
  readonly homeAccess?: 'memory-reader';
  /** Opaque local lease identity sealed with the Agent manifest. */
  readonly lease?: {
    readonly leaseId: string;
    readonly canonicalHome: string;
  };
  readonly workspace: {
    readonly workspaceDir: string;
  };
  /** Names are audit-safe; credential values intentionally never enter the manifest. */
  readonly forwardedEnvironmentNames: readonly string[];
}

/**
 * The durable identity of one already-counted preparation record
 * (`daemon/input-preparation-store.ts`'s {@link InputPreparationRecordKey} plus
 * its derived `recordId`).
 *
 * Carried so a prepared launch names the record it consumes rather than being
 * handed anonymous bytes: the launch is refused if the artifact on disk does
 * not carry this `recordId`.
 */
export interface BrainPreparedLaunchReferenceV1 {
  readonly scopeId: string;
  readonly agentRef: string;
  readonly requestId: string;
  readonly recordId: string;
}

/**
 * The independently trusted expectations the prepared-input verifier
 * requires (`adapters/pi/input-preparation.ts`'s `PreparedPiExpectedV1`).
 *
 * They come from the DURABLE record — its artifact summary and its binding —
 * never from the artifact file itself. The verifier contract is explicit that a
 * value read out of the envelope can never serve as its own expectation, so
 * carrying them here is what makes the envelope on disk checkable at all.
 */
export interface BrainPreparedLaunchExpectationV1 {
  /** `InputPreparationArtifactSummaryV1.envelopeDigest`. */
  readonly envelopeDigest: string;
  /** `InputPreparationArtifactSummaryV1.toolManifestDigest`. */
  readonly toolManifestDigest: string;
  /** The exact model identity the record's binding pinned. */
  readonly model: InputPreparationModelV1;
  /** The compiler binding the record's request was compiled under. */
  readonly binding: {
    readonly inputIdentity: string;
    readonly brainIdentity: string;
    readonly policyIdentity: string;
    readonly profileRevision: string;
  };
}

/**
 * Everything one prepared Execution needs to launch the frozen request it was
 * counted for.
 *
 * There is no `instruction` here and no way to supply one: the user request is
 * already inside the frozen envelope, and a prepared run that accepted a
 * separate instruction would have two answers to what it is about to send.
 */
export interface BrainPreparedLaunchV1 {
  readonly terminalProjection?: TerminalProjectionSelection;
  readonly agentMemory: PreparedAgentMemoryMode;
  readonly memory: PreparedAgentMemoryState | null;
  readonly reference: BrainPreparedLaunchReferenceV1;
  /**
   * Absolute path of the retained `InputPreparationArtifact` JSON.
   *
   * A path rather than inline bytes on purpose: the artifact carries D, P(D)
   * and the whole native envelope, and there is exactly one retained copy of
   * it. A second inline representation would be a second authority over the
   * same bytes.
   */
  readonly artifactPath: string;
  readonly expected: BrainPreparedLaunchExpectationV1;
  readonly toolBindingDigest: string;
  readonly observationDigest: string;
  /** `toolsetId` -> the registry definition revision the preparation bound. */
  readonly toolsetDefinitionRevisions: Readonly<Record<string, string>>;
}

/** Trusted daemon barriers for the opt-in durable worker; never serialized. */
export interface DurableLifecycle {
  record(kind: 'tool-intent' | 'tool-committed' | 'respawn-intent', ordinal: number): Promise<void>;
  ownsLease(): boolean;
}

/**
 * What an adapter's `resolveBrainLaunch` resolved before claim. The daemon
 * only passes it back to the same operation's `start`; its fields beyond these
 * are the adapter's own.
 */
export interface BrainLaunchResources {
  readonly scratch: ExecutionScratch;
  /** A single cleanup authority, idempotent across declined, start and terminal paths. */
  release(): Promise<void>;
}

/** Keeps the web pages a brain publishes with its own artifact tool. */
export interface NativeArtifactHost {
  /** Decides on a page before it leaves the device. A returned text refuses it, and the model reads that text. */
  admit(page: { readonly html: string; readonly url?: string }): string | undefined | Promise<string | undefined>;
  /** Receives exactly the HTML that was admitted, once the brain reports its address and, when it has one, its title. */
  published(page: { readonly html: string; readonly url: string; readonly title?: string }): void | Promise<void>;
}

/** Brain resources shared by every start variant. */
interface BrainOperationStartBase {
  /** Device-owned memory grant; never sourced from the offer. */
  readonly memoryLane?: import('./file-scope-types.js').FileScopeGrant;
  readonly scratch: ExecutionScratch;
  /** Exact local resource acquired by this operation before resume handoff validation; never serialized. */
  readonly sessionLease?: BrainSessionLease;
  /** Trusted parent-only recovery authority; never serialized into the worker. */
  readonly durableContext?: { readonly tenantId: string; readonly lifecycle: DurableLifecycle; readonly replicaRoot: string };

  /** The resources this operation's `resolveBrainLaunch` returned, by identity. */
  readonly brainLaunch?: BrainLaunchResources;
  /** Exact daemon MCP admission environment; Pi requires it and never inherits brain credentials. */
  readonly mcpEnv?: Readonly<Record<string, string>>;
  /** Host-local directories, projected into the brain’s reader workspace. */
  readonly resourceFolders?: readonly string[];
  /** Apply the brain's coordinator restriction for this ordinary writer. */
  readonly disableNativeWriteTools?: boolean;
  /** Shared folders the task may only read. */
  readonly readOnlyFolders?: readonly string[];
  /**
   * The user on this device lets the agent run without asking. Absent, the
   * user's own rules for the agent decide, and what the agent would ask is
   * refused at once. Never set together with `disableNativeWriteTools`.
   */
  readonly withoutAsking?: boolean;
  /** Offer the brain's own artifact tool, where it has one that writes local HTML. */
  readonly nativeArtifacts?: NativeArtifactHost;
  /** Startup cancellation only; rejection must preserve unresolved process ownership. */
  readonly signal?: AbortSignal;
  readonly manifest: BrainOperationManifest;
  readonly env: NodeJS.ProcessEnv;
  /** Local MCP authority resolved from logical wire ids. */
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  /** Verified Host skills projected into this operation's scratch. */
  readonly skills?: readonly ProjectedSkill[];
  /** Local registry approvals copied and frozen with this attempt's servers, present only when the descriptor declares `mcpToolApprovals`; never sourced from wire or transcript. */
  readonly mcpToolApprovals?: Readonly<Record<string, readonly string[]>>;
  /** Servers whose tool authorization is enforced by the daemon's MCP gateway. */
  readonly mediatedMcpServers?: ReadonlySet<string>;
  /** {@link McpToolsetToolObservation} for exactly the projected toolset servers in `mcpServers`. */
  readonly mcpToolsetTools?: McpToolsetToolObservation;
  /**
   * Present only when the adapter declares `approvalInteractive: true`. A
   * request made before `start()` returns waits until the task is active.
   * `start()` must return its Session before awaiting the request's decision.
   */
  readonly approvalChannel?: ApprovalChannel;
  /**
   * Present only for an `auto` task on an adapter declaring
   * `toolAuthorizationAuto`. Every native tool call must pass it before
   * execution; a denial becomes the tool's error result.
   */
  readonly toolAuthorization?: ToolAuthorizationGate;
}

/** The ordinary start: a resolved instruction the brain turns into its own first request. */
export interface BrainOperationInstructionStartInput extends BrainOperationStartBase {
  readonly kind: 'instruction';
  readonly instruction: string;
  readonly images?: readonly BrainInputImage[];
}

/**
 * The prepared start: an already-compiled, already-counted provider request the
 * brain must send verbatim.
 *
 * A separate variant rather than an optional field beside `instruction`,
 * because the two are mutually exclusive authority over the same bytes: with
 * both reachable on one shape every adapter would have to decide which one
 * wins, and the answer would be written three times.
 */
export interface BrainOperationPreparedStartInput extends BrainOperationStartBase {
  readonly kind: 'prepared';
  readonly preparation: BrainPreparedLaunchV1;
}

/**
 * Brain resources only available after TaskRunner has sealed the manifest and
 * claimed the task.
 *
 * Discriminated, not an optional bag: an adapter that does not implement the
 * prepared lane must refuse it by name, and a union is what makes forgetting to
 * a compile error rather than a silently ignored field.
 */
export type BrainOperationStartInput =
  | BrainOperationInstructionStartInput
  | BrainOperationPreparedStartInput;

/** Retains brain-owned session data until brain disposal succeeds. Release is idempotent. */
export interface BrainSessionLease {
  readonly sessionRef: string;
  release(): Promise<void>;
}

/** A pinned provider/brain decision. `start()` receives resources only, never a raw offer. */
export interface PreparedBrainOperation {
  /**
   * Acquire before validating a resume handoff. The caller retains this resource across
   * admission/startup and passes the exact object to start; release only after disposal,
   * or on an offer that never started. Absent when the brain owns no swept session data.
   */
  acquireSessionLease?(sessionRef: string): Promise<BrainSessionLease | undefined>;
  /** Resource phase after workspace resolution and before claim. May verify native login without reading credential values. */
  resolveBrainLaunch?(input: {
    kind: 'instruction' | 'prepared'; cwd: string; env: Readonly<Record<string, string | undefined>>;
    scratch: ExecutionScratch;
    signal?: AbortSignal;
    /** Apply the coordinator restriction to any pre-claim brain process. */
    disableNativeWriteTools?: boolean;
    /** The value `start` gets. */
    withoutAsking?: boolean;
    /** The locally leased Agent home, when this is an Agent task. */
    agentHome?: { readonly canonicalHome: string; readonly access: 'writer' | 'memory-reader' };
  }): Promise<BrainLaunchResources>;
  /**
   * Must resolve without waiting on anything a first-turn tool call produces.
   * The startup deadline bounds the normal start path. Every `close()` during
   * startup disposal has no bound. Memory calls pending at a startup failure are
   * rejected before the offer disposes its startup owner, except for the closes
   * that run inside the start path: incomplete-session close and memory-lane
   * abort disposal (which awaits start).
   */
  start(input: BrainOperationStartInput): Promise<DriverSession>;
}

/**
 * Uniform public adapter seam. `prepare()` is required and must not spawn,
 * create temp files, mutate a workspace, allocate a session id, or read a
 * credential value. There is intentionally no direct `BrainAdapter.start`.
 */
export interface BrainAdapter {
  readonly descriptor: BrainAdapterDescriptor;
  /** Readiness probing must not mutate an Agent home or allocate execution ownership. */
  detect(signal?: AbortSignal): Promise<BrainDetectResult>;
  /** Explicit native catalog read. Absent when the adapter does not support it. */
  listModels?(options?: BrainListModelsOptions): Promise<BrainModelCatalog>;
  /** Explicit local account quota read. Absent when the adapter does not support it. */
  accountUsage?(options?: BrainAccountUsageOptions): Promise<BrainAccountUsage>;
  prepare(input: BrainAdapterPrepareInput): Promise<BrainAdapterPrepareResult>;
  /**
   * The environment every child process of this brain's tasks receives
   * (#1095), built under the adapter's own `BrainEnvironmentPolicy`
   * (`buildBrainEnvironment`): a fresh `env` and, from the same pass, the
   * `report` of its names and sources that `byok-agent doctor` shows. Rejects
   * with `BrainEnvironmentUnavailableError` when that policy has no
   * environment to build from; the daemon then refuses the brain.
   */
  brainEnvironment(): Promise<BrainEnvironment>;
  /**
   * The environment this brain's task-scoped MCP servers receive, derived
   * from the task's brain child environment. The daemon's admission-time
   * MCP probes and helper preflights use the same value, so probe and run see
   * one projection. Absent: MCP servers receive that environment unchanged.
   */
  projectMcpEnvironment?(env: Readonly<Record<string, string>>): Readonly<Record<string, string>>;
}

function accountConfigDirEnvOf(value: unknown): string {
  if (typeof value === 'string' && /^[A-Z][A-Z0-9_]*$/.test(value)) return value;
  throw new TypeError(`invalid BrainAdapterDescriptor.accounts.configDirEnv: ${String(value)}`);
}

function progressMessageBoundaryOf(value: unknown): 'event' | 'session' {
  if (value === 'event' || value === 'session') return value;
  throw new TypeError(`invalid BrainAdapterDescriptor.progressMessageBoundary: ${String(value)}`);
}

/** Copy then deeply freeze descriptor authority so callers cannot retain a mutable source reference. */
export function freezeBrainAdapterDescriptor(descriptor: BrainAdapterDescriptor): BrainAdapterDescriptor {
  const { coordinator } = descriptor;
  if (coordinator !== undefined && coordinator !== 'tools-off' && coordinator !== 'prompt-only') {
    throw new TypeError(`invalid BrainAdapterDescriptor.coordinator: ${String(coordinator)}`);
  }
  return Object.freeze({
    id: descriptor.id,
    ...(descriptor.memoryLane === undefined ? {} : { memoryLane: descriptor.memoryLane }),
    selectionModes: Object.freeze([...descriptor.selectionModes]),
    ...(descriptor.defaultModelModes === undefined ? {} : { defaultModelModes: Object.freeze([...descriptor.defaultModelModes]) }),
    ...(descriptor.byokProviderId === undefined ? {} : { byokProviderId: descriptor.byokProviderId }),
    ...(descriptor.supportsEffort === true ? { supportsEffort: true } : {}),
    ...(descriptor.supportsServiceTier === true ? { supportsServiceTier: true } : {}),
    ...(descriptor.supportsServiceTierFallback === true ? { supportsServiceTierFallback: true } : {}),
    requiresMcpToolsetToolObservation: descriptor.requiresMcpToolsetToolObservation === true,
    ...(descriptor.mcpToolApprovals === true ? { mcpToolApprovals: true } : {}),
    ...(coordinator === undefined ? {} : { coordinator }),
    readerResourceFolders: descriptor.readerResourceFolders === true,
    ...(descriptor.onlyWithoutAsking === true ? { onlyWithoutAsking: true } : {}),
    ...(descriptor.accounts === undefined ? {} : { accounts: Object.freeze({ configDirEnv: accountConfigDirEnvOf(descriptor.accounts.configDirEnv) }) }),
    ...(descriptor.mcpLoopbackGateway === true ? { mcpLoopbackGateway: true } : {}),
    ...(descriptor.progressMessageBoundary === undefined ? {} : { progressMessageBoundary: progressMessageBoundaryOf(descriptor.progressMessageBoundary) }),
    ...(descriptor.trajectoryEvidence === 'event-stream' ? { trajectoryEvidence: 'event-stream' as const } : {}),
    ...(descriptor.platforms === undefined ? {} : { platforms: Object.freeze([...descriptor.platforms]) }),
    ...(descriptor.providerProfileBinding === true ? { providerProfileBinding: true } : {}),
    ...(descriptor.scopedReaderRpc === true ? { scopedReaderRpc: true } : {}),
    ...(descriptor.resourceFoldersIncludeCwdWhenReadOnly === true ? { resourceFoldersIncludeCwdWhenReadOnly: true } : {}),
    ...(descriptor.mcpSchemaDialect === 'gemini' || descriptor.mcpSchemaDialect === 'preserve'
      ? { mcpSchemaDialect: descriptor.mcpSchemaDialect }
      : {}),
    ...(descriptor.readerCwdFollowsFirstGitWriteFolder === true ? { readerCwdFollowsFirstGitWriteFolder: true } : {}),
    ...(descriptor.requiresWithoutAskingHandoffForResume === true ? { requiresWithoutAskingHandoffForResume: true } : {}),
    ...(descriptor.resumeIgnoresWithoutAsking === true ? { resumeIgnoresWithoutAsking: true } : {}),
    ...(descriptor.usageStepGranularity === 'step' || descriptor.usageStepGranularity === 'turn_aggregate'
      ? { usageStepGranularity: descriptor.usageStepGranularity }
      : {}),
    ...(descriptor.versionPolicy === undefined ? {} : { versionPolicy: freezeBrainVersionPolicy(descriptor.versionPolicy) }),
    capabilities: Object.freeze({
      ...(descriptor.capabilities.toolAuthorizationAuto === undefined ? {} : { toolAuthorizationAuto: descriptor.capabilities.toolAuthorizationAuto === true }),
      ...(descriptor.capabilities.durableLane === undefined ? {} : { durableLane: descriptor.capabilities.durableLane === true }),
      ...(descriptor.capabilities.preparedLane === undefined ? {} : { preparedLane: descriptor.capabilities.preparedLane === true }),
      ...(descriptor.capabilities.isolation === undefined ? {} : {
        isolation: Object.freeze({
          userInstructions: descriptor.capabilities.isolation.userInstructions === true,
          userOutputStyle: descriptor.capabilities.isolation.userOutputStyle === true,
          userMemory: descriptor.capabilities.isolation.userMemory === true,
          userSkills: descriptor.capabilities.isolation.userSkills === true,
          userHookContext: descriptor.capabilities.isolation.userHookContext === true,
          userMcpServers: descriptor.capabilities.isolation.userMcpServers === true,
          sessionPersistence: descriptor.capabilities.isolation.sessionPersistence === true,
        }),
      }),
      ...(descriptor.capabilities.nativeInteractions === undefined ? {} : {
        nativeInteractions: Object.freeze({
          approvalDecisions: Object.freeze([...descriptor.capabilities.nativeInteractions.approvalDecisions]),
          structuredQuestions: descriptor.capabilities.nativeInteractions.structuredQuestions === true,
        }),
      }),
      steer: descriptor.capabilities.steer === true,
      ...(descriptor.capabilities.images === undefined ? {} : { images: descriptor.capabilities.images === true }),
      resume: descriptor.capabilities.resume === true,
      approvalInteractive: descriptor.capabilities.approvalInteractive === true,
      ...(descriptor.capabilities.skills === undefined ? {} : { skills: descriptor.capabilities.skills === true }),
      ...(descriptor.capabilities.mcpToolsets === undefined ? {} : { mcpToolsets: descriptor.capabilities.mcpToolsets === true }),
      ...(descriptor.capabilities.messageDraft === undefined ? {} : { messageDraft: descriptor.capabilities.messageDraft === true }),
    }),
  });
}

/** Copy then freeze the complete safe operation authority just before claim. */
export function sealBrainOperationManifest(manifest: BrainOperationManifest): BrainOperationManifest {
  const selection = manifest.selection === undefined
    ? undefined
    : manifest.selection.mode === 'byok-profile'
      ? Object.freeze({
          ...manifest.selection,
          providerProfile: Object.freeze({
            ...manifest.selection.providerProfile,
            requiredCapabilities: Object.freeze([...manifest.selection.providerProfile.requiredCapabilities]),
          }),
        }) as HarnessSelection
      : Object.freeze({ ...manifest.selection });
  return Object.freeze({
    ...(manifest.agentMemory === undefined ? {} : {agentMemory: manifest.agentMemory}),
    taskId: manifest.taskId,
    brainId: manifest.brainId,
    descriptor: freezeBrainAdapterDescriptor(manifest.descriptor),
    requiredToolsetIds: Object.freeze([...manifest.requiredToolsetIds]),
    requiredSkillIds: Object.freeze([...manifest.requiredSkillIds]),
    ...(selection === undefined ? {} : { selection }),
    ...(manifest.effort === undefined ? {} : { effort: manifest.effort }),
    ...(manifest.serviceTier === undefined ? {} : { serviceTier: manifest.serviceTier }),
    ...(manifest.serviceTierFallback === undefined ? {} : { serviceTierFallback: manifest.serviceTierFallback }),
    ...(manifest.sessionRef === undefined ? {} : { sessionRef: manifest.sessionRef }),
    ...(manifest.agentRef === undefined
      ? {}
      : { agentRef: Object.freeze({ agentId: manifest.agentRef.agentId, profileRevision: manifest.agentRef.profileRevision }) }),
    cwd: manifest.cwd ?? manifest.workspace.workspaceDir,
    ...(manifest.homeAccess === undefined ? {} : { homeAccess: manifest.homeAccess }),
    ...(manifest.lease === undefined
      ? {}
      : { lease: Object.freeze({ leaseId: manifest.lease.leaseId, canonicalHome: manifest.lease.canonicalHome }) }),
    workspace: Object.freeze({ ...manifest.workspace }),
    forwardedEnvironmentNames: Object.freeze([...manifest.forwardedEnvironmentNames]),
  });
}

/**
 * Thrown by a prepared operation's `start()` when an already admitted task
 * cannot continue because an internal invariant was violated. Permanent
 * offer semantics are rejected by `BrainAdapter.prepare()` before claim;
 * this class remains for post-claim operational/session failures whose
 * retryability is already part of the frozen task behavior.
 */
export class PolicyUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyUnsupportedError';
  }
}

/**
 * Thrown by {@link Session.steer} when a brain that declares a steering
 * channel cannot accept a particular steer. The daemon logs and acknowledges
 * this error without retry; other session errors retain cursor redelivery.
 * Brains declaring `descriptor.capabilities.steer !== true` are gated by
 * the daemon before the session is called.
 */
export class SteerUnsupportedError extends Error {
  /** The `BrainAdapter.descriptor.id` that cannot steer (e.g. `claude`, `codex`). */
  readonly brainId: string;

  constructor(brainId: string, message: string) {
    super(message);
    this.name = 'SteerUnsupportedError';
    this.brainId = brainId;
  }
}
