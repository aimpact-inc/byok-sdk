import type {
  ActivityIngress,
  AgentEgressPolicy,
  Envelope,
  HarnessInfo,
  RuntimeId,
  TaskOfferPlainPayload,
} from '@byok-sdk/wire';
import type { AgentHomeManager, AgentRef } from '../../agent-home.js';
import type { FileScopeAudit } from '@byok-sdk/runtime/internal';
import type { InputPreparationRuntimeIdentityV1 } from '@byok-sdk/runtime';
import type { InputPreparationBindingV1 } from '@byok-sdk/runtime/internal';
import type { McpServerObservation } from '@byok-sdk/runtime';
import type { LocalAgentReleaseIdentity } from '../../release-identity.js';
import type { RuntimeDisposalStage } from '@byok-sdk/platform';
import type { ToolAuthorizationDecision, ToolReminder } from '@byok-sdk/runtime';
import type { ToolAuthorizationResolver } from '@byok-sdk/runtime/internal';
import type { McpServerConfig, McpStdioServerConfig } from '@byok-sdk/runtime';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';
import type { AgentEgressController } from '../agent-egress-controller.js';
import type { AgentMemoryCommitStore } from '../agent-memory-commit.js';
import type { AgentSessionHandoffStore, AgentTerminalCause } from '../agent-session-handoff-store.js';
import type { ApprovalDecision, ApprovalRegistry } from '../approvals.js';
import type { BlobClient, BlobResolver } from '../blob-client.js';
import type { ExecutionRecord } from '../execution-record.js';
import type { InputPreparationStore } from '../input-preparation-store.js';
import type { McpToolsProbeOptions } from '../mcp-tools-probe.js';
import type { ProgressBatcherOptions } from '../progress-batcher.js';
import type { ResolvedAgentMemoryMcpBin } from '../resolve-agent-memory-mcp-bin.js';
import type { ResultReplyFailure } from '../result-reply-failure.js';
import type { ScratchRoot } from '@byok-sdk/platform/internal';
import type { SealedTasks } from '../sealed-task.js';
import type { SkillRegistrySnapshot } from '../skill-registry.js';
import type { TaskRuntimeOwnership } from '../task-settlement.js';
import type { McpToolsetRegistrySnapshot, RecordMcpToolsetObservedTools } from '../toolset-registry.js';

type ResolvedAgentMessageMcpBin = ResolvedAgentMemoryMcpBin;

export type AcceptedOfferPayload = TaskOfferPlainPayload;

export interface TaskRunnerOfferCliSkill {
  readonly binDir: string;
  readonly skillId: string;
  readonly skillDir: string;
}

/** Local offer settings consumed by `TaskRunner`, independent of product-named options. */
export interface TaskRunnerOfferOptions {
  readonly resourceFolders?: readonly { readonly path: string; readonly access: 'read' | 'write' }[];
  readonly mcpToolRules?: readonly import('@byok-sdk/runtime').HostMcpToolRule[];
  readonly authorizeMcpToolCall?: import('../create-daemon.js').HostMcpToolAuthorizer;
  /** Host-installed local CLI binary and skill directories for ordinary local reader offers. */
  readonly cliSkills?: readonly TaskRunnerOfferCliSkill[];
  readonly nativeArtifacts?: import('@byok-sdk/runtime').NativeArtifactHost;
}

export interface TaskRunnerDeps {
  /** Present only when the device declared native-sessions. */
  readonly nativeSessions?: { readonly sessionDir: string };
  adapters: RuntimeAdapter[];
  advertisedHarnesses: () => readonly HarnessInfo[];
  /** The configuration directory of a managed runtime account (ADR-066); undefined when this device has no such account. */
  accountConfigDir?: (runtime: string, accountId: string) => string | undefined;
  runtimeAllowlist?: string[];
  /**
   * M5 batch-3 (workstream 1): auto-select priority order for `pickAdapter`'s
   * no-explicit-runtime branch — see `DaemonConfig.runtimePreference`'s own
   * doc comment (`create-daemon.ts`) for the full rationale behind this
   * existing at all. Unset defaults to `DEFAULT_RUNTIME_PREFERENCE`
   * (pi LAST, deliberately — product decision: pi is this SDK's fallback
   * runtime, not its default). Independent of `runtimeAllowlist` above
   * (which restricts WHICH runtimes are eligible at all) — this only orders
   * the attempt sequence among whatever that allowlist, if set, already let
   * through.
   */
  runtimePreference?: RuntimeId[];
  /** One registry read per offer, including the exact definitions' revisions. */
  getMcpToolsetSnapshot?: () => Pick<McpToolsetRegistrySnapshot, 'toolsets' | 'definitionRevisions' | 'resolveMcpConnection'>;
  /**
   * Keeps each toolset's complete admission `tools/list` answer in the same
   * registry `getMcpToolsetSnapshot` reads. The daemon sets both.
   */
  recordMcpToolsetObservedTools?: RecordMcpToolsetObservedTools;
  getSkillSnapshot?: () => SkillRegistrySnapshot;
  /**
   * The prepared-Execution lane. Absent on a daemon with no `inputPreparation`
   * section, and a prepared `task.offer` arriving there is declined by name
   * rather than reinterpreted as an ordinary offer.
   *
   * It carries the durable store plus the three device facts a prepared
   * admission compares against, resolved by the daemon that already owns them —
   * never re-derived here, because a second derivation of the installed runtime
   * identity or the operator's policy revision is a second opinion about the
   * same configuration.
   */
  inputPreparationLane?: {
    readonly store: InputPreparationStore;
    readonly authorizeAgentMemory: (binding: InputPreparationBindingV1) => Promise<void>;
    /**
     * Await the store's open before the first record read.
     *
     * The prepared offer path is reachable on a freshly restarted daemon that
     * has served no prepare/lookup/cancel call yet, and a store that was never
     * opened holds an EMPTY map — which would make a perfectly good durable
     * record answer `preparation_not_found`. This is the preparation service's
     * own once-only `ensureOpen` latch, passed in rather than re-implemented:
     * the replay that recovers the log stays the service's, so this lane adds
     * no second open authority and no second replay path.
     */
    readonly open: () => Promise<void>;
    /** The VERIFIED installed runtime/compiler identity every artifact is bound to. */
    readonly runtime: InputPreparationRuntimeIdentityV1;
    /** The operator's configured limits-policy revision currently in force. */
    readonly policyRevision: string;
  };
  /** Agent offer authority. Absent, every offer is declined. */
  agentHome?: AgentHomeManager;
  /**
   * How many `memory-reader` Attempts may run concurrently in ONE canonical
   * Agent home — see `DaemonConfig.maxConcurrentReaderAttemptsPerAgentHome`'s
   * own doc comment (`create-daemon.ts`) for the validated contract. Unset
   * defaults to `DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME`.
   * The writer limit is fixed at one.
   */
  maxConcurrentReaderAttemptsPerAgentHome?: number;
  /**
   * Device-wide task cap — see `DaemonConfig.maxConcurrentTasks`. Unset
   * defaults to `DEFAULT_MAX_CONCURRENT_TASKS`.
   */
  maxConcurrentTasks?: number;
  /** Wall-clock limit for an offer without `limits.maxDurationMs` — see `DaemonConfig.defaultMaxDurationMs`. */
  defaultMaxDurationMs?: number;
  /** Exact host-selected policy accepted by a `task.offer` that carries `egressPolicy`. */
  agentEgressPolicy?: Readonly<AgentEgressPolicy>;
  /** Latest-value activity lane and reliable spool for Agent egress offers. */
  agentEgress?: AgentEgressController;
  /** Durable exact-match Agent session handoff authority. */
  agentSessionHandoffs?: AgentSessionHandoffStore;
  deviceId: string;
  send: (envelope: Envelope) => void;
  awaitTerminalCommit?: (taskId: string) => Promise<void>;
  /** Fsync the execution commitment before claim/runtime side effects. */
  beforeClaim?: (taskId: string, runtime: string) => Promise<void>;
  /**
   * The cloud's outcome for the posted `task.claim` with this envelope id
   * (#2294). Registered before the claim is sent; resolves `undefined` once
   * `signal` aborts first. The runtime starts only after an accepted claim.
   */
  awaitClaimSettlement: (taskId: string, claimId: string, signal: AbortSignal) => Promise<
    | { readonly outcome: 'accepted' | 'duplicate' }
    | { readonly outcome: 'rejected'; readonly reason: string }
    | undefined
  >;
  blobClient: BlobResolver;
  /** Verified download service for the input-images lane. */
  inputImages?: Pick<BlobClient, 'downloadBlob'>;
  batcherOptions?: ProgressBatcherOptions;
  /** Runtime ownership facts for `Daemon.whenTaskSettled`. */
  runtimeOwnership?: TaskRuntimeOwnership;
  /** Local-only evidence that a semantic terminal outcome could not yet release its runtime ownership. */
  onRuntimeDisposalFailure?: (event: {
    taskId: string;
    runtimeId: string;
    stage: RuntimeDisposalStage;
    reason: string;
  }) => void;
  /**
   * Local-only evidence that an offer-owned scratch release failed. Separate
   * from {@link onRuntimeDisposalFailure}: that scratch is not the task's
   * runtime, and a custom harness may itself be named `scratch`.
   */
  onOfferScratchDisposalFailure?: (event: { taskId: string; reason: string }) => void;
  /**
   * Local-only diagnostic: one {@link ExecutionRecord} per started execution,
   * after the first terminal finalization attempt settles, including failure.
   * It never changes the
   * terminal, its retryability or any retry decision. A throwing callback is
   * logged and ignored.
   */
  onExecutionRecord?: (record: ExecutionRecord) => void;
  /**
   * Local audit signal emitted only after bounded Agent-home terminal
   * evidence retries are exhausted. The wire terminal still proceeds so a
   * cloud task cannot remain Claimed/Running forever behind auxiliary local
   * storage failure.
   */
  onAgentTerminalEvidenceFailure?: (event: {
    taskId: string;
    agentRef: AgentRef;
    runtimeId: string;
    cwd: string;
    cause: AgentTerminalCause;
    reason?: string;
    attempts: number;
    error: string;
  }) => void;
  /**
   * M4 Phase 3: this daemon's control-socket identity + the shared registry
   * backing the control socket's own `approvals.list`/`approvals.resolve`
   * methods (`create-daemon.ts` constructs ONE `ApprovalRegistry` and passes
   * the SAME instance here) — see `requestApproval`'s own doc comment for
   * why `TaskRunner` needs a handle on all three. `storeDir`/`productId` are
   * copied verbatim into every prepared operation's approval channel.
   */
  approvalRegistry: ApprovalRegistry;
  storeDir: string;
  scratchRoot: ScratchRoot;
  productId: string;
  /** Authenticated enrollment tenant projection; required by Agent message durability/recovery. */
  tenantId?: string;
  /**
   * The already-resolved, process-immutable U4a Local Agent release identity.
   * `TaskRunner` only consumes this value; it never creates, normalizes, or
   * revalidates a second version authority. It remains optional for direct
   * internal harnesses and old embedders: absence omits terminal usage rather
   * than fabricating a client version.
   */
  localAgentRelease?: Readonly<LocalAgentReleaseIdentity>;
  /** Default `requestApproval` timeout — see `DEFAULT_APPROVAL_TIMEOUT_MS`. */
  approvalTimeoutMs?: number;
  /**
   * Called by `handleApprove`/`handleReject` when a decision names an
   * approval that is not the one pending for its task (late, repeated or
   * mistargeted) — an audit-only signal, never gating any task-state
   * decision. `create-daemon.ts` wires this to
   * `DaemonObserver.noteStaleApprovalDecision`, the same way every other
   * locally-observable daemon event reaches the audit log/`tasks --follow`.
   * Optional so a caller that doesn't care about this audit trail (e.g. a
   * minimal test harness) isn't forced to supply one.
   */
  onStaleApprovalDecision?: (taskId: string, decision: ApprovalDecision, reason?: string) => void;
  /**
   * operators had no way to
   * ever learn a pending approval's `approvalId` short of reading raw
   * audit-log JSON — `approve`/`reject` require one, but nothing surfaced
   * it. Called synchronously from the approval dispatch effect, BEFORE
   * `deps.send`'s own `task.await_approval` — `create-daemon.ts` wires this to
   * `DaemonObserver.noteApprovalDispatched`, which stashes `approvalId`
   * keyed by `taskId` so the observer's `task.await_approval` handling
   * (triggered by that very `deps.send` call, synchronously, right after
   * this) can attach it to the `awaiting-approval` `DaemonEvent` it emits
   * (see `observer.ts`'s own doc comment). Optional so a minimal test
   * harness that doesn't care about this audit-trail detail isn't forced
   * to supply one — mirrors `onStaleApprovalDecision`'s own contract.
   */
  onApprovalDispatched?: (taskId: string, approvalId: string) => void;
  /** `DaemonConfig.toolAuthorization`; absent means every task runs in `all`, where the SDK adds no gate. */
  toolAuthorization?: ToolAuthorizationResolver;
  /** `DaemonConfig.runWithoutAsking`, read once for each offer. */
  runWithoutAsking?: import('../create-daemon.js').DaemonConfig['runWithoutAsking'];
  resolveOfferOptions?: (offer: Parameters<NonNullable<import('../create-daemon.js').DaemonConfig['resolveOfferOptions']>>[0]) => TaskRunnerOfferOptions | undefined;
  /** Host-reserved effects runner toolsets mounted on ordinary reader offers. */
  readerToolsetDefaults?: readonly string[];
  /** One high-risk tool call observed in an `all` task; local observability only. */
  onToolReminder?: (reminder: ToolReminder) => void;
  /** One classified auto-gate verdict, including silent allow; local observability only. */
  onToolAuthorizationDecision?: (decision: ToolAuthorizationDecision) => void;
  /**
   * #1061 D12 local file-scope audit: one event per denial and one per Attempt
   * that adopts a configured scope. Allow is never recorded.
   */
  onFileScopeAudit?: (event: FileScopeAudit) => void;
  /** Overrides the bounded soft-interrupt window before authoritative `Session.close()` disposal begins. */
  shutdownInterruptTimeoutMs?: number;
  startupTimeoutMs?: number;
  /**
   * M5 batch-3 (workstream 2): overrides `DEFAULT_MAX_TASK_OUTPUT_BYTES`
   * — see that constant's own doc comment and `DaemonConfig.maxTaskOutputBytes`
   * (`create-daemon.ts`) for the full contract. Validated (rejecting
   * zero/negative) at the `DaemonConfig` layer, not here — this seam trusts
   * its caller, same as every other optional numeric override on this
   * interface (`shutdownInterruptTimeoutMs`, `approvalTimeoutMs`).
   */
  maxTaskOutputBytes?: number;
  artifactLimits?: { maxFileBytes: number; maxTaskBytes: number };
  /**
   * Per-event inline ceiling for `tool_use.input` / `tool_result.output` —
   * see `DaemonConfig.maxInlineEventBytes` (`create-daemon.ts`) for the full
   * contract and `DEFAULT_MAX_INLINE_EVENT_BYTES` for the default.
   * Validated (positive safe integer, at least
   * `MIN_MAX_INLINE_EVENT_BYTES`) at the `DaemonConfig` layer, not here —
   * this seam trusts its caller, same as `maxTaskOutputBytes` above.
   */
  maxInlineEventBytes?: number;
  /**
   * The flags this daemon's current `conn.hello` advertises. Every `task.offer`
   * is checked against them before it is opened or run: an offer that needs a
   * flag missing here is declined non-retryably, whatever the sender admitted
   * (`requiredReceiverCapabilities`). Read fresh at offer time, because a
   * presence change or a capability declaration edits the advertisement.
   */
  advertisedCapabilities: () => readonly string[];
  /**
   * #654: opens sealed task input and seals sealed task output. Absent on a
   * daemon that holds no scope key, which declines every sealed offer.
   */
  sealedTasks?: SealedTasks;
  /**
   * The server-advertised activity ingress (protocol v3), read fresh at each
   * progress push. `create-daemon.ts` wires it to
   * `ConnectionManager.getIngressBudget`. There is no default: a task only
   * runs after an accepted handshake, which always carries one.
   */
  getIngressBudget: () => Readonly<ActivityIngress>;
  /**
   * Contract §8.1 / §8.3: is the task lane's capability gate in place right
   * now — this daemon can sign, AND it has read a deployment declaration naming
   * `host-mcp-task-context`?
   *
   * Read fresh at offer time:
   * `create-daemon.ts` builds these deps before the declaration has been read.
   *
   * ABSENT MEANS UNAVAILABLE, not "assume yes". A runner with no way to ask
   * whether the gate is open has not been told that it is, and §8.1 gives this
   * lane zero fallback — so it mints no nonce, an MCP child's context path
   * names no file, and a standalone run fails explicitly
   * (§8.2(1)) instead of quietly reaching for some other identity.
   */
  hostTaskContextAvailable?: () => boolean;
  /** Wait for the current deployment declaration before freezing host toolset env. */
  prepareHostTaskContext?: (taskId: string, signal: AbortSignal) => Promise<void>;
  /**
   * S3b (L-002): a pre-claim veto on new offers, consulted once per offer
   * immediately after the redelivery-dedup check and ahead of every other
   * admission check in `handleOffer`.
   *
   * It exists for local storage pressure (architecture §12.7.2.1's hard
   * watermark: "停止接收新的普通 task；仍允许 terminal/truth flush、删除、导出、
   * doctor 与恢复操作"). Placing it here rather than deeper in `handleOffer`
   * is what makes that split real: an offer never reaches adapter selection,
   * workspace creation, or `task.claim`, so declining costs nothing on disk —
   * while every path that FINISHES existing work runs through code this seam
   * is not on, and keeps working.
   *
   * Synchronous, matching every other single-purpose callback on this
   * interface. A decline is `retryable` by the guard's own decision — pressure
   * is a property of THIS device at THIS moment, so a dispatcher re-routing
   * the task elsewhere genuinely helps; a guard declining for a reason that
   * will not change says so.
   *
   * Optional and absent by default: with no guard supplied, `handleOffer`
   * behaves exactly as it did before this seam existed.
   */
  admissionGuard?: (offer: { readonly taskId: string; readonly payload: AcceptedOfferPayload }) => AdmissionGuardDecision;
  /** Durable normal-turn result failure intent, before handing off a required reply. */
  recordResultReplyFailure?(taskId: string, failure: ResultReplyFailure): Promise<void>;
  recordAgentMessageAccepted?(taskId: string): Promise<void>;
  recordDurableTransition?(taskId: string, leaseId: string, kind: string, ordinal: number): Promise<void>;
  /** SDK-owned, task-scoped MCP helper. Required only for offers declaring messageEgress. */
  agentMessageMcpBin?: Readonly<ResolvedAgentMessageMcpBin>;
  /** SDK-owned, task-scoped `submit_result` helper. Required only for result-document offers. */
  agentResultMcpBin?: Readonly<ResolvedAgentMessageMcpBin>;
  /** Pre-runtime handshake gate for the exact result helper config; same contract as `agentMessageMcpPreflight`. */
  agentResultMcpPreflight?: (
    server: Readonly<McpStdioServerConfig>,
    env: Readonly<Record<string, string>>,
  ) => Promise<void>;
  /**
   * Production pre-runtime executability/handshake gate for the exact message
   * helper config. `env` is the same child environment the runtime
   * gets (`RuntimeAdapter.runtimeEnvironment`), so the helper is proved under the environment
   * it will actually run in.
   */
  agentMessageMcpPreflight?: (
    server: Readonly<McpStdioServerConfig>,
    env: Readonly<Record<string, string>>,
  ) => Promise<void>;
  /**
   * Override the `initialize` + `tools/list` observation of a projected
   * toolset MCP server. Defaults to the real handshake
   * (`mcp-tools-probe.ts`); tests substitute a stub. It is deliberately NOT
   * optional-with-no-default the way `agentMessageMcpPreflight` is: an adapter
   * may only bind tools that were observed, so a runner with no observation at
   * all would silently project toolsets the model can list and never call.
   */
  mcpToolsetToolsProbe?: (
    serverName: string,
    server: Readonly<McpServerConfig>,
    options: McpToolsProbeOptions,
  ) => Promise<McpServerObservation>;
  /** SDK-owned MCP helper injected only into strict Agent tasks. */
  agentMemoryMcpBin?: Readonly<ResolvedAgentMemoryMcpBin>;
  /**
   * `DaemonConfig.agentMemoryMcp`. `off` also drops the Agent memory guidance
   * from the instruction, so the model gets no request to change `MEMORY.md`
   * or `notes/`. Absent is `auto`.
   */
  agentMemoryMcp?: 'auto' | 'off';
  /** SDK-owned task-free Agent-memory descriptor helper a preparation observes. */
  agentMemoryDescribeBin?: Readonly<ResolvedAgentMemoryMcpBin>;
  /** Resolve the verified SDK helper only when memory needs filesystem authority. */
  resolveAgentMemoryFilesystemHelperBin?: () => string;
  agentMemoryHelperAssetRoot?: string;
  /** Present only with a proven strict backend: `agent-memory-commit-on-success` is declared exactly then. */
  agentMemoryCommit?: AgentMemoryCommitStore;
  /**
   * Production `persist` effect handler wired to `LocalTaskJournal.recordDeviceExecution`.
   * Must resolve before `TaskRunnerHost` commits execution state or runs later effects.
   */
  persistExecution?: (event: {
    readonly taskId: string;
    readonly input: import('@byok-sdk/kernel').DeviceInput;
    readonly execution: import('@byok-sdk/kernel').DeviceExecution;
    readonly meta: import('./host.js').HostInputMeta;
  }) => Promise<void> | void;
  /** When true, `TaskRunnerHost` fails closed if `persistExecution` is absent. */
  requirePersist?: boolean;
}

/** See {@link TaskRunnerDeps.admissionGuard}. */
export type AdmissionGuardDecision =
  | { readonly admit: true }
  | { readonly admit: false; readonly reason: string; readonly retryable: boolean };

/**
 * What the daemon's `task_assertion.issue` handler learns about one token.
 *
 * Three outcomes, not a nullable entry: the handler must answer
 * `context_revoked` and `context_token_invalid` differently, and neither may
 * ever be reachable by a caller reading fields off an entry it should not see.
 * Only the `active` case carries claims, and it carries exactly the three the
 * envelope binds.
 */
export type HostToolsetContextLookup =
  | { readonly status: 'active'; readonly taskId: string; readonly agentRef: AgentRef; readonly toolsetId: string }
  | { readonly status: 'revoked' }
  | { readonly status: 'unknown' };
