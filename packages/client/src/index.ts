export type { StoreCompatibility } from '@byok-sdk/core';
export type {
  RuntimeAdapter,
  RuntimeAdapterDescriptor,
  RuntimeAdapterPrepareInput,
  RuntimeTaskInput,
  RuntimeInputImage,
  RuntimeInputOptions,
  RuntimeAdapterPrepareResult,
  RuntimeAdapterRejectedOperation,
  RuntimeAdapterPreparedOperation,
  PreparedRuntimeOperation,
  RuntimeSessionLease,
  RuntimeOperationManifest,
  RuntimeOperationStartInput,
  NativeArtifactHost,
  RuntimeLaunchResources,
  RuntimeCapabilities,
  RuntimeIsolationCapabilities,
  RuntimeVersionPolicy,
  RuntimeVersionSpec,
  RuntimeVersionVerdict,
  RuntimeDetectResult,
  RuntimeDetectionRefusalReason,
  RuntimeExecutableSource,
  Session,
  MessageDraftDelta,
  SessionEvidence,
  McpHttpServerConfig,
  McpServerConfig,
  McpStdioServerConfig,
  HostReservedToolsetServerConfig,
  HostReservedToolsetConfig,
  McpToolsetConfig,
  McpRemoteClient,
  McpToolsetConnection,
  McpToolsetConnectionRef,
  McpToolsetConnectionResolver,
  McpToolsetLifecycleState,
  McpToolsetObservation,
  McpToolsetObservedTools,
  McpToolsetStatus,
  McpToolsetRegistryStatus,
  McpToolsetReloadReceipt,
  SkillSource,
  SkillEntryStatus,
  SkillRegistryStatus,
  SkillReloadReceipt,
  ControlSkillEntryStatus,
  ControlSkillRegistryStatus,
  ControlSkillReloadReceipt,
  ProjectedSkill,
  AgentEgressPolicy,
} from './types.js';
export type { AgentRef } from './agent-home.js';
export {
  AgentHomeError,
  AgentRefValidationError,
  AgentHomeResolutionError,
  AgentHomeCollisionError,
  AgentHomeBusyError,
  AgentHomeLeaseHeldError,
  AgentHomeForeignLeaseError,
  AgentHomeLeaseMarkerMismatchError,
  AgentHomeLeaseCorruptError,
  AgentHomeReaderRunMissingError,
  AgentHomeLayout,
  AgentHomeLeaseManager,
  AgentHomeManager,
  createAgentHomeProjectionConsumer,
  AGENT_HOME_PROJECTION_STATE_FILE,
  stableAgentHomeOwnerId,
  validateAgentRef,
} from './agent-home.js';
export {
  AgentSessionHandoffStore,
  AgentSessionHandoffStoreError,
  AgentSessionHandoffCorruptError,
  AgentSessionHandoffMismatchError,
} from './daemon/agent-session-handoff-store.js';
export type {
  AgentSessionHandoff,
  AgentSessionHandoffMatch,
  AgentTaskTerminalEvidence,
  AgentTaskTerminalMatch,
  AgentTerminalCause,
} from './daemon/agent-session-handoff-store.js';
export type {
  AgentHomeResolution,
  AgentHomeProjection,
  AgentHomeProjectionInput,
  AgentHomeProjectionApplyInput,
  AgentHomeProjectionApplyFunction,
  AgentHomeLease,
  AgentHomeBinding,
  AgentHomeExecutionLease,
  AgentHomeExecutionBinding,
  AgentHomeExecutionStatus,
} from './agent-home.js';
export type { AgentHomeLeaseBlock } from './agent-home.js';
export type { AgentHomeAccessMode } from './agent-home-readers.js';
export {
  localStateRelocation,
  LocalStateRelocationError,
  LocalStateRelocationBusyError,
  LocalStateRelocationIntegrityError,
} from './local-state-relocation.js';
export type {
  LocalStateRelocationInput,
  LocalStateRelocationLease,
} from './local-state-relocation.js';
export { PolicyUnsupportedError, SteerUnsupportedError, freezeRuntimeAdapterDescriptor, isMcpHttpServerConfig, sealRuntimeOperationManifest } from './types.js';
export {
  startMcpLoopbackFrontHost,
  type McpLoopbackFrontBinding,
  type McpLoopbackFrontClaim,
  type McpLoopbackFrontDispatch,
  type McpLoopbackFrontHost,
  type McpLoopbackFrontHostOptions,
  type McpLoopbackFrontLease,
  type McpLoopbackFrontReservation,
  type McpLoopbackFrontReserveOptions,
} from './mcp/loopback-fronts.js';
export {
  startMcpLoopbackGateway,
  type McpLoopbackGateway,
  type McpLoopbackGatewayOptions,
  type McpLoopbackGatewayUpstream,
  type McpGatewaySchemaDialect,
} from './mcp/loopback-gateway.js';
export {
  MCP_SCHEMA_NORMALIZE_MAX_BYTES,
  normalizeMcpToolSchemaForGemini,
} from './mcp/schema-normalizer.js';
export { resolveLocalAgentReleaseIdentity } from './release-identity.js';
export type { LocalAgentReleaseIdentity } from './release-identity.js';
export {
  BYOK_SDK_HELPER_SUBCOMMAND,
  bundledSdkHelperHost,
  resolveSdkReservedHelperBin,
} from './sdk-reserved-helper-host.js';
export { runSdkReservedHelperCommand } from './lifecycle/sdk-reserved-helper-command.js';
export type {
  SdkHelperHostConfig,
  SdkReservedHelperKind,
  ResolvedSdkReservedHelperBin,
} from './sdk-reserved-helper-host.js';
export {
  RuntimeExecutionFailure,
  RuntimeStartupDisposalFailure,
  isRuntimeStartupDisposalFailure,
  RuntimeDisposalFailure,
  RUNTIME_ADAPTER_CONTRACT_VIOLATION_REASON,
  isRuntimeDisposalFailure,
  isRuntimeExecutionFailure,
  projectRuntimeBoundaryFailure,
  projectRuntimeExecutionFailure,
} from './runtime-failure.js';
export type {
  RuntimeExecutionFailureInput,
  RuntimeDisposalFailureInput,
  RuntimeDisposalStage,
  RuntimeFailurePhase,
  RuntimeFailureProjection,
  RuntimeRetryDisposition,
} from './runtime-failure.js';



export { createDaemon, createDaemonWithAdapters } from './daemon/create-daemon.js';
export type { DaemonTaskMcpObservation, DaemonTaskMcpObservations, DaemonTaskMcpServerBinding } from './daemon/task-mcp-observations.js';
export {
  DEFAULT_MAX_INLINE_EVENT_BYTES,
  MCP_OBSERVATION_MAX_STRUCTURED_BYTES,
  MCP_OBSERVATION_INDEX_MAX_ENTRIES,
  MCP_OBSERVATION_INDEX_MAX_BYTES,
} from '@byok-sdk/protocol/constants';
export { upgradeRuntime, uninstallManagedRuntime, type RuntimeUpgradeOptions, type RuntimeUpgradeResult } from './lifecycle/runtime-installation.js';
export type { ManagedRuntimeId } from './adapters/managed-runtime-path.js';
export {
  SUGGESTED_RUNTIME_VERSIONS_URL,
  suggestedRuntimeVersions,
  parseSuggestedRuntimeVersions,
  checkSuggestedRuntimeVersion,
  type SuggestedRuntimeVersionEntry,
  type SuggestedRuntimeVersionsManifest,
  type SuggestedRuntimeVersionAdvice,
  type UpgradeableRuntimeId,
  type RuntimeUpgradeAdvice,
} from './runtime/runtime-releases.js';
export {
  DAEMON_CONFIG_SCHEMA_VERSION,
  DaemonConfigInvalidError,
  checkDaemonConfig,
  validateDaemonConfig,
  type DaemonConfigCheck,
  type DaemonConfigCheckOptions,
  type DaemonConfigIssue,
  type DaemonConfigIssueCode,
  type DaemonConfigSource,
  type DaemonConfigValidation,
  type DaemonEffectiveConfig,
  type DaemonEffectiveMcpServer,
  type DaemonEffectiveRuntime,
  type DaemonEffectiveToolAuthorization,
  type DaemonMemoryHelperResolution,
} from './daemon/config-schema/index.js';
export type {
  DaemonEffectiveSkill,
  DaemonEffectiveSkills,
} from './daemon/config-schema/effective.js';
export {
  DaemonJournalProtocolUnsupportedError,
  DeviceStoreBindingMismatchError,
  EmbeddedPairingError,
  PairingAttemptRefusedError,
  PairingBusyError,
  PairingInputInvalidError,
  PairingCodeRejectedError,
  PairingSupersededError,
  type DaemonJournalProtocolRecord,
} from './daemon/daemon-errors.js';
/** #1101: approvals carry their kind; the control socket cannot approve a tool authorization by default. */
export { APPROVAL_REQUIRES_HOST } from './daemon/approvals.js';
export type { ApprovalKind, LocalToolApprovalPolicy } from './daemon/approvals.js';
export { RESULT_NOT_SUBMITTED_REASON_PREFIX, RESULT_UNREADABLE_REASON_PREFIX } from './daemon/task-runner/result-reason-prefixes.js';
export type {
  Daemon,
  EmbeddedPairingServer,
  DaemonConfig,
  DaemonOfferOptions,
  HostMcpToolAuthorizer,
  HostMcpToolCallContext,
  DaemonStatus,
  DaemonOverrides,
  DaemonBranding,
  DeviceAssertionConfig,
  InputPreparationDaemonConfig,
  AgentEgressConfig,
  AgentContentReadConfig,
  AgentContentReadSurfaceConfig,
  AgentReliableEgressInput,
} from './daemon/create-daemon.js';
export {
  ProviderProvisioningNoticeError,
  PROVIDER_PROVISIONING_NOTICE_FAILURE_REASONS,
} from './daemon/provider-provisioning.js';
export type {
  ProviderProvisioningHandler,
  ProviderProvisioningNotice,
  ProviderProvisioningNoticeFailureReason,
} from './daemon/provider-provisioning.js';
export {
  AgentMemoryIntentNoticeError,
  AGENT_MEMORY_INTENT_NOTICE_FAILURE_REASONS,
} from './daemon/agent-memory-intent.js';
export type {
  AgentMemoryIntentNoticeFailureReason,
} from './daemon/agent-memory-intent.js';
export {
  AgentMemorySnapshotLimitError,
  AgentMemoryOutboxVersionUnsupportedError,
  AgentMemoryRevisionConflictError,
  isAgentMemorySecureFilesystemAvailable,
  AGENT_MEMORY_AUDIT_FILENAME,
  AGENT_MEMORY_OUTBOX_FILENAME,
} from './daemon/agent-memory.js';
export type {
  AgentMemoryRedactor,
  AgentMemoryProjectionGrant,
  AgentMemoryHostedProjection,
} from './daemon/agent-memory.js';
export type {
  AgentEgressLaneStatus,
  AgentEgressStatus,
} from './daemon/agent-egress-policy.js';
export {
  AGENT_CONTENT_READ_CAPABILITIES,
} from './daemon/agent-content-read.js';
export type {
  AgentContentReadSurface,
  AgentContentReadDecision,
  AgentContentReadReason,
  AgentContentReadRoot,
  AgentContentReadPolicy,
  AgentContentReadPolicySelection,
  AgentContentReadRequest,
  AgentContentReadResult,
  AgentContentReadAllowed,
  AgentContentReadDenied,
  AgentContentSessionIdentity,
  AgentContentAuditReceipt,
} from './daemon/agent-content-read.js';
export {
  MCP_TOOLSET_VALIDATION_ERROR_CODES,
  McpToolsetValidationError,
  McpToolsetRevisionConflictError,
  McpToolsetDefinitionRevisionConflictError,
  type HostReservedToolsetConfigInput,
  type McpToolsetValidationErrorCode,
  type McpToolsetRefusalCode,
} from './daemon/toolset-registry.js';
export {
  SKILL_REGISTRY_ERROR_CODES,
  SkillRegistry,
  SkillRegistryError,
  SkillRevisionConflictError,
} from './daemon/skill-registry.js';
export type {
  PinnedSkillFile,
  ResolvedSkillSnapshot,
  SkillConfigInput,
  SkillRegistryErrorCode,
  SkillRegistryOptions,
  SkillRegistrySnapshot,
} from './daemon/skill-registry.js';
export {
  SKILL_PROJECTION_INTEGRITY_REASONS,
  SkillProjectionIntegrityError,
} from './daemon/skill-projection.js';
export type { SkillProjectionIntegrityReason } from './daemon/skill-projection.js';
export type { ProgressBatcherOptions } from './daemon/progress-batcher.js';

/**
 * Plan `device-assertion-broker`: the ONLY control-socket capability this
 * package exposes publicly. `connectControlClient`/`ControlClient` are
 * deliberately NOT exported and must never be — they also carry `shutdown`,
 * approval resolution and the raw task-event stream, and exporting the client
 * would make all of it public API in one line. See `daemon/assertion-client.ts`
 * and the constraint test that pins this.
 */
export { requestDeviceAssertion, requestTaskAssertion } from './daemon/assertion-client.js';
export type {
  RequestDeviceAssertionOptions,
  RequestDeviceAssertionResult,
  RequestDeviceAssertionErrorCode,
  RequestTaskAssertionOptions,
  RequestTaskAssertionResult,
  RequestTaskAssertionErrorCode,
} from './daemon/assertion-client.js';
/**
 * Contract §8.1 / §8.2(1): the task lane's wire contract.
 *
 * `parseTaskAssertionIssueParams` is exported alongside the helper because it
 * IS the definition of what `task_assertion.issue` accepts — a host building
 * its own MCP child against this daemon needs the same strict shape the daemon
 * enforces, and a hand-rolled copy on the caller's side is how the two drift
 * apart. Nothing else about the control socket becomes public with it: this is
 * a pure function over a params value, not a way to reach the client.
 */
export {
  parseTaskAssertionIssueParams,
  TASK_ASSERTION_ISSUE_ERROR_CODES,
  TASK_ASSERTION_CONTEXT_TOKEN_MAX_BYTES,
} from './daemon/control-protocol.js';
export type {
  TaskAssertionIssueParams,
  TaskAssertionIssueResult,
  TaskAssertionIssueErrorCode,
} from './daemon/control-protocol.js';
export type { OperationalHealthSnapshot, OperationalHealthState } from './daemon/operational-health.js';
/**
 * B-P2 local primitive (`docs/researches/runtime-input-preparation-contract.md`
 * §10.3 / §10.4): the task-free `input_preparation.*` control surface's public
 * contract.
 *
 * What becomes public here is the CONTRACT, not a way to reach the daemon:
 * the wire shapes a host must produce, the two seams it must supply (its local
 * device/Agent/Profile authority and its separately authorized counter), and
 * the required limits policy plus its validator. `connectControlClient` stays
 * unexported for the same reason it always has — see the assertion-client note
 * above.
 *
 * The three strict param parsers are exported alongside them because they ARE
 * the definition of what each method accepts. A host building its own caller
 * needs the same gate the daemon enforces; a hand-rolled copy is how the two
 * drift apart.
 */
export {
  INPUT_PREPARATION_ARTIFACT_FORMAT,
  INPUT_PREPARATION_ERROR_CODES,
  INPUT_PREPARATION_RECEIPT_FORMAT,
  INPUT_PREPARATION_RECORD_FORMAT,
  INPUT_PREPARATION_REQUEST_FORMAT,
  INPUT_PREPARATION_VERSION,
  InputPreparationPolicyError,
  validateInputPreparationLimits,
} from './input-preparation.js';
export type {
  InputPreparationArtifactSummaryV1,
  InputPreparationAuthorityGrantV1,
  InputPreparationCompiledPromptSnapshotV1,
  InputPreparationCompiledSnapshotV1,
  InputPreparationAuthorityOutcomeV1,
  InputPreparationAuthorityResolver,
  InputPreparationSourceAuthorityRequestV1,
  InputPreparationSourceAuthorityOutcomeV1,
  InputPreparationBindingV1,
  InputPreparationCancelParamsV1,
  InputPreparationCounterAdapter,
  InputPreparationCounterAuthorityV1,
  InputPreparationCounterEvidenceV1,
  InputPreparationCounterRequestV1,
  InputPreparationCounterResultV1,
  InputPreparationCounterTargetV1,
  InputPreparationCoverageProofV1,
  InputPreparationDenialReasonV1,
  InputPreparationErrorCodeV1,
  InputPreparationHostCanonicalAssistantMessageV1,
  InputPreparationLimitsPolicyV1,
  InputPreparationLookupParamsV1,
  InputPreparationModelCostV1,
  InputPreparationMessageV1,
  InputPreparationModelV1,
  InputPreparationOptionsV1,
  InputPreparationPinV1,
  InputPreparationPromptSnapshotV1,
  InputPreparationReadinessReasonV1,
  InputPreparationReceiptV1,
  InputPreparationRequestV1,
  InputPreparationRuntimeIdentityV1,
  InputPreparationScopeClaimV1,
  InputPreparationSelectionV1,
  InputPreparationSnapshotV1,
  InputPreparationSourceV1,
  InputPreparationStateV1,
  InputPreparationToolV1,
  InputPreparationUserMessageV1,
} from './input-preparation.js';
export {
  INPUT_PREPARATION_CANCEL_METHOD,
  INPUT_PREPARATION_IDENTIFIER_MAX_BYTES,
  INPUT_PREPARATION_LOOKUP_METHOD,
  INPUT_PREPARATION_PREPARE_METHOD,
  parseInputPreparationCancelParams,
  parseInputPreparationLookupParams,
  parseInputPreparationRequestParams,
} from './daemon/control-protocol.js';
export type { InputPreparationResult } from './daemon/control-protocol.js';

// S3b (L-001/L-002): the durable local journal (architecture §12.7.2). The
// PORT is exported, not just the SQLite implementation, because §12.7.2 lets a
// host inject its own backend — provided it meets the same durability contract
// (a resolved `appendEnvelope` means fsynced). The typed errors are exported
// for the same reason a host needs them: `JournalUnavailableError` is what a
// deployment on the wrong Node version actually sees, and it must be
// distinguishable from a generic startup failure.
export {
  journalHash,
  JournalUnavailableError,
  JournalCorruptError,
  JournalRecordTooLargeError,
  JournalUnknownTaskError,
  JournalClosedError,
} from './daemon/journal/journal.js';
export type {
  LocalTaskJournal,
  JournalIdentity,
  JournalReceipt,
  ReceivedEnvelopeRecord,
  AdmissionRecord,
  LocalTransitionRecord,
  LocalTerminalRecord,
  TerminalTruthState,
  RecoverableTask,
  WithheldOfferRecord,
  WithheldOfferTask,
  RecoveryOutcome,
  RecoveryDisposition,
  LocalStorageUsage,
  CompactOptions,
  CompactResult,
} from './daemon/journal/journal.js';
export { SqliteLocalTaskJournal, JOURNAL_DB_FILENAME, JOURNAL_QUARANTINE_DIRNAME } from './daemon/journal/sqlite-journal.js';
export type { SqliteLocalTaskJournalOptions } from './daemon/journal/sqlite-journal.js';
export { inspectDaemonStores } from './diagnostics/store-compatibility.js';
export type { InspectDaemonStoresInput } from './diagnostics/store-compatibility.js';

export { LocalStorageConfigError, resolveStorageConfig, DEFAULT_RETENTION_TTL_MS } from './daemon/retention/config.js';
export type { StorageConfig, StorageBudgetInput } from './daemon/retention/config.js';
export { LocalStorageEmergencyError } from './daemon/retention/pressure.js';
export type { StoragePressureState } from './daemon/retention/pressure.js';
export type { ExpiringClassId, ProtectedClassId, RetentionClassId, ClassUsage, SweepReport } from './daemon/retention/registry.js';
export { readDeviceEnrollmentStatus, readDeviceEnrollmentIdentity } from './daemon/store.js';
export { clearDeviceEnrollment, inspectDeviceEnrollmentClear, DeviceEnrollmentClearError } from './daemon/enrollment-clear.js';
export type { DeviceEnrollmentClearErrorCode } from './daemon/enrollment-clear.js';
export { DeviceCredentialStoreError, DeviceCredentialStoreUnavailableError, DeviceCredentialInteractionRequiredError, DeviceCredentialCommandAbortedError } from './daemon/device-credential-store.js';
export { AuthResponseInvalidError } from './daemon/auth-manager.js';
export type { DeviceCredentialBackend, DeviceCredentialConfig } from './daemon/device-credential-store.js';
export type {
  DeviceEnrollment,
  DeviceEnrollmentIdentity,
  DeviceEnrollmentIdentityStatus,
  DeviceEnrollmentStatus,
  DeviceEnrollmentStatusOptions,
} from './daemon/store.js';
/**
 * Host device proofs signed with the stored enrollment key, scoped to one
 * enrollment identity and an explicit operation allowlist. The key never
 * leaves the signer.
 */
export { createStoredDeviceProofSigner, DeviceProofSignerError } from './daemon/device-proof-signer.js';
export type {
  CreateStoredDeviceProofSignerOptions,
  DeviceProofRequest,
  DeviceProofSigner,
  DeviceProofSignerErrorCode,
  HostDeviceProofSigner,
} from './daemon/device-proof-signer.js';
/**
 * Plan `skill-pack-delivery-channel`: the device half of the `skills.pack`
 * channel. The install pipeline and the projection API are public because the
 * HOST, not this SDK, decides where a vendor CLI keeps its skills (K4) — a host
 * installs packs and projects the pack it wants into the directory its
 * own runtime reads. Nothing here ever writes to a vendor CLI's skill directory.
 */
export {
  SKILL_PACKS_CAPABILITY,
  SKILL_PACKS_DIRNAME,
  SKILL_PACK_AUDIT_FILENAME,
  SKILL_PACK_INSTALL_ERROR_CODES,
  SKILL_PACK_LOCK_FILENAME,
  SKILL_PACK_LOCK_SCHEMA,
  SKILL_PACK_RESPONSE_MAX_BYTES,
  SkillPackInstallError,
  installSkillPacks,
  skillPacksRoot,
} from './daemon/skill-pack-installer.js';
export type {
  InstallSkillPacksOptions,
  InstalledSkillPack,
  SkillPackInstallErrorCode,
  SkillPackInstallResult,
  SkillPackLock,
} from './daemon/skill-pack-installer.js';
export type { ConnectionState } from './daemon/connection-manager.js';
export { DaemonTaskUnknownError, type DaemonTaskSettlement, type DaemonTaskTerminal } from './daemon/task-settlement.js';
export { DAEMON_HALT_REASONS, DaemonHaltError, DaemonNotOpenError, isDaemonHaltReason } from './daemon/daemon-lifecycle.js';
export type {
  DaemonCapabilitiesSettlement,
  DaemonDeploymentDiscoveryState,
  DaemonHaltReason,
  DaemonLifecycle,
  DaemonMemoryBackendProofState,
} from './daemon/daemon-lifecycle.js';
export { ReplayCursorTooOldError } from './daemon/replay-cursor.js';
export { BlobClient, BlobRequestAbortedError } from './daemon/blob-client.js';
export type { BlobClientOptions, BlobRequestAbortReason, BlobRequestOptions, BlobResolver } from './daemon/blob-client.js';
// M3-2a: local observability — the seam the CLI (M3-2b) consumes for a live
// task feed, a task list, and approve/reject/unpair, all local to a running
// daemon. See `daemon/observer.ts`.
export { DaemonObserver } from './daemon/observer.js';
export type { DaemonEvent, DaemonEventListener, DaemonTaskInfo, Unsubscribe } from './daemon/observer.js';
// Issue #395: the content-free projection every durable sink writes (`start`
// stdout and `audit.jsonl`). `DaemonEvent` carries content and is only for
// authenticated live views. See `daemon/daemon-record.ts`.
export { createDaemonRecordProjector, DAEMON_RECORD_KINDS, isDaemonRecordKind } from './daemon/daemon-record.js';
export type { DaemonRecord, DaemonRecordKind, DaemonRecordProjector, DaemonTurnRecord } from './daemon/daemon-record.js';
// Octop ③ (#553): the local execution record a `DaemonEvent` carries. See `daemon/execution-record.ts`.
export type { ExecutionRecord, ExecutionRecordGap, ExecutionRecordStatus, ExecutionRecordUnknown } from './daemon/execution-record.js';

// M3-4: OS service lifecycle (launchd/systemd/WinSW) — see `lifecycle/create-service-lifecycle.ts`.
export { createServiceLifecycle, UnsupportedServicePlatformError } from './lifecycle/create-service-lifecycle.js';
export type { CreateServiceLifecycleOptions } from './lifecycle/create-service-lifecycle.js';
export { inspectStoreServiceState } from './lifecycle/store-service-state.js';
export type { StoreServiceState } from './lifecycle/store-service-state.js';
export { nodeAgentProgram, sanitizeServiceName } from './lifecycle/service-types.js';
export type {
  NodeAgentProgramOptions,
  ServiceDefinition,
  ServiceInstallOptions,
  ServiceLifecycle,
  ServiceProgram,
  ServiceStatusResult,
  ServiceWindowsOptions,
} from './lifecycle/service-types.js';
export { generateLaunchdPlist } from './lifecycle/launchd.js';
export { generateSystemdUnit } from './lifecycle/systemd.js';
export { generateWinswXml } from './lifecycle/winsw.js';
// #1097: one service implementation for the CLI and embedded Hosts — the stable
// launcher, unit classification and repair, the lifecycle owner, the exit-code
// contract and the daemon-owned rotated log.
export { AGENT_PAYLOAD_ENTRY, agentServiceDefinition, agentServiceInstallation } from './lifecycle/agent-service.js';
export type { AgentServiceDefinitionInput, AgentServiceInstallationInput } from './lifecycle/agent-service.js';
// #1097 slice 2: versioned installs from a Host-verified payload, upgrade with
// the candidate's store precheck and snapshot, health-checked switch, rollback.
export { createServiceInstallation, readPayloadManifest, ServiceInstallationError } from './lifecycle/service-installation.js';
export { readServiceInstallationRecord } from './util/service-installation-record.js';
export type { ServiceInstallationRecord } from './util/service-installation-record.js';
export type {
  ServiceDaemonStore, ServiceInstallation, ServiceInstallationErrorCode, ServiceInstallationOptions,
  ServiceStoreVerdict, ServiceUninstallResult, ServiceUpgradeReceipt,
} from './lifecycle/service-installation.js';
export { SERVICE_PAYLOAD_MANIFEST } from './service-payload-manifest.js';
export type { ServicePayloadManifest } from './service-payload-manifest.js';
export {
  claimServiceLifecycleOwner, generateServiceLauncher, readServiceLifecycleOwner, releaseServiceLifecycleOwner, ServiceUnitError,
} from './lifecycle/service-unit.js';
export type {
  ServiceLifecycleOwnerInput, ServiceRepairResult, ServiceUnitErrorCode, ServiceUnitInspection, ServiceUnitState,
} from './lifecycle/service-unit.js';
// #1316: the breaking upgrade-manifest entries since a version, and the @byok-sdk/* train check.
export { checkUpgradeFrom } from './lifecycle/upgrade-from.js';
export type {
  UpgradeFromBreakingEntry, UpgradeFromRefusalCode, UpgradeFromReport, UpgradeTrainPackage,
} from './lifecycle/upgrade-from.js';
export { EXIT_CODE_CONTRACT } from './lifecycle/exit-codes.js';
export type { ExitCode } from './lifecycle/exit-codes.js';
export { DAEMON_LOG_LIMITS, inspectServiceLogs, SERVICE_REDIRECT_LIMITS } from './lifecycle/service-log.js';
export type { DaemonLogOptions, ServiceLogReport } from './lifecycle/service-log.js';
// Issue #392: one-time login-shell environment capture for service-launched (or Dock-launched) hosts.
export { applyLoginShellEnvironment } from './lifecycle/service-environment.js';
export { serviceEnvironmentStatus, RuntimeEnvironmentUnavailableError } from './login-shell-environment.js';
export { buildRuntimeEnvironment } from './runtime/environment.js';
export type { RuntimeEnvironment, RuntimeEnvironmentConflictRule, RuntimeEnvironmentPolicy, RuntimeEnvironmentRemovalRule, RuntimeEnvironmentReport, RuntimeEnvironmentSource } from './runtime/environment.js';
export type { RuntimeObservation, RuntimeVersionChange, RuntimeVersionChangeDirection } from './runtime-detection.js';
export type { ServiceEnvironmentRecord, ServiceEnvironmentStatus } from './login-shell-environment.js';
export type { ServiceEnvironmentUnavailableCode } from './service-environment-unavailable.js';

// Finding F7: the storeDir-hardening chokepoint (`DeviceStore.save()`/
// `control-server.ts`'s `startControlServer` both funnel through this) —
// exported as a building block for a product's own deployment smoke checks
// (see `templates/service/winsw/smoke-test.mjs`'s own win32-only use of it),
// mirroring `generateWinswXml`/`nodeAgentProgram` above. Finding R4:
// `SecureDirHardeningError` is also exported — win32 pairing (`daemon.pair()`)
// can now reject with this typed error if `icacls` fails, and a product
// wrapping this SDK may want to catch it specifically (e.g. to render a
// dedicated "couldn't secure the credential directory" message).
export { ensureSecureDir, buildIcaclsArgs, SecureDirHardeningError } from './util/secure-dir.js';
export type { EnsureSecureDirOptions } from './util/secure-dir.js';
// #1304: a service-lifecycle or `icacls` step whose system tool has no trusted location rejects with this.
export { SystemToolUnavailableError } from '@byok-sdk/core/system-tool';

export { PiAdapter } from './adapters/pi/pi-adapter.js';
export type { PiAdapterOptions, PiByokLauncherConfig } from './adapters/pi/pi-adapter.js';
export { PI_PACKAGE_NAME } from './adapters/pi/resolve-bin.js';
export { copyPiRuntimeAssets } from './adapters/pi/runtime-assets.js';
export type { CopyPiRuntimeAssetsOptions, PiRuntimeAssetForm } from './adapters/pi/runtime-assets.js';

export { ClaudeAdapter } from './adapters/claude/claude-adapter.js';
export type { ClaudeAdapterOptions } from './adapters/claude/claude-adapter.js';

export { CodexAdapter, type CodexAdapterOptions, type CodexSandboxSetting } from './adapters/codex/codex-adapter.js';
export { GrokAdapter, type GrokAdapterOptions } from './adapters/grok/grok-adapter.js';

export { AgyAdapter, type AgyAdapterOptions } from './adapters/antigravity/agy-adapter.js';
export { DshAdapter, type DshAdapterOptions, type DshModelSelection, type DshSandboxMode } from './adapters/dsh/dsh-adapter.js';

export { diagnoseDevice, repairDeviceEnrollmentMetadata, DeviceMetadataRepairError, resetDeviceCursor, DeviceCursorResetError } from './diagnostics/device-doctor.js';
export type {
  DiagnoseDeviceOptions, DiagnosticsSnapshot, DiagnosticCheck, DiagnosticStatus,
  RepairDeviceEnrollmentMetadataInput, DeviceMetadataRepairResult, DeviceMetadataRepairErrorCode,
  ResetDeviceCursorInput, DeviceCursorResetResult, DeviceCursorResetErrorCode,
} from './diagnostics/device-doctor.js';

export { quarantineDeviceOperationalHealth, exportDeviceSupportBundle, archiveAgentTerminalMessages, releaseAgentHomeLeases, DeviceOperatorError } from './diagnostics/operator-actions.js';
export type { ConfirmDeviceMaintenanceInput, DeviceHealthQuarantineResult, ExportDeviceSupportBundleInput,
  DeviceSupportBundleExportResult, ArchiveAgentTerminalMessagesInput, AgentTerminalMessagesArchiveResult,
  ReleaseAgentHomeLeasesInput, AgentHomeLeasesReleaseResult, DeviceOperatorErrorCode } from './diagnostics/operator-actions.js';
export type { AgentHomeLeaseMarkerName } from './agent-home.js';

export { NativeInteractionController, NativeInteractionError } from './native-interactions.js';
export type {
  NativeApprovalDecision, NativeInteractionCapabilities, NativeInteractionIdentity,
  NativeQuestion, NativeQuestionAnswer, NativeInteractionInput, NativeInteractionRequest,
  NativeInteractionResponse, NativeInteractionReceipt, NativeInteractionEndReason,
  NativeInteractionChannel, NativeInteractionOptions, NativeInteractionHostOptions, NativeInteractionTransport, NativeInteractionErrorCode,
} from './native-interactions.js';

export type { OutboundStatus, OutboundRejection } from './daemon/outbound-settlement.js';
export { createExecutionScratch, ScratchRootPathError } from './daemon/retention/scratch.js';
export type { ExecutionScratch } from './daemon/retention/scratch.js';

export { copyAgentMemoryHelperAssets, type CopyAgentMemoryHelperAssetsOptions } from './util/agent-memory-helper-release.js';
/** The reserved name of the SDK memory MCP server in an Agent task's MCP servers. */
export { AGENT_MEMORY_MCP_SERVER_NAME } from './sdk-reserved-mcp.js';
/** Reserved server and tool names for identifying SDK result submissions in MCP events. */
export { AGENT_RESULT_MCP_SERVER_NAME, AGENT_RESULT_TOOL_NAME } from './sdk-reserved-mcp.js';
/** Whether `name` is the name of an MCP server the SDK owns in a task's MCP servers. */
export { isReservedMcpServerName } from './sdk-reserved-mcp.js';
/** Valid MCP server and tool names that runtimes can grant without forging qualified tool identifiers. */
export { GRANTABLE_MCP_SERVER_NAME, GRANTABLE_TOOL_NAME } from './mcp/observation.js';

export { copySdkNativeAssets, sdkNativeAssetTargets, sdkDistributionManifest, sdkPackagingAssetLayout, sdkPackagingFormats, type CopySdkNativeAssetsOptions, type SdkDistributionBin, type SdkDistributionBinRole, type SdkPackagingFormat } from './sdk-native-assets.js';
export { resolveSdkHosting, SdkHostingAssetsMissingError, type SdkHosting, type SdkHostingOptions } from './sdk-hosting.js';

export type { AgentMemoryExportOptions } from './daemon/agent-memory-export.js';

export {
  classifyToolCall, createAutoToolAuthorizationGate, parseToolAuthorizationMode,
  parseToolAuthorizationPolicy, SENSITIVE_HOME_PATHS,
} from './tool-authorization.js';
export { mcpToolApprovalSummary } from './daemon/task-runner/host-mcp-permissions.js';
export type {
  ToolAuthorizationDenialCode, ToolAuthorizationGate, ToolAuthorizationHomeAccess, ToolAuthorizationLane,
  ToolAuthorizationMode, ToolAuthorizationTask,
  ToolAuthorizationVerdict, ToolCall, ToolReminder, ToolRisk, ToolRiskReason,
  HostMcpToolRule, ToolAuthorizationDecision, ToolAuthorizationPolicy, ToolAuthorizationReason, ToolAuthorizationRules, ToolRule,
} from './tool-authorization.js';

export { OpenCodeAdapter, type OpenCodeAdapterOptions } from './adapters/opencode/opencode-adapter.js';
export { CursorAdapter, type CursorAdapterOptions } from './adapters/cursor/cursor-adapter.js';

export {
  RuntimeAccounts,
  claudeKeychainService,
  type RuntimeAccountsOptions,
  type RuntimeAccountsView,
  type SignInTarget,
} from './accounts/runtime-accounts.js';
export { RuntimeAccountStoreError, ACCOUNT_LABEL_MAX, type RuntimeAccount, type RuntimeAccountIdentity } from './accounts/account-store.js';
export {
  SIGN_IN_ARGS,
  SIGN_IN_ORIGINS,
  SIGN_IN_TIMEOUT_MS,
  signInUrl,
  type SignInChange,
  type SignInError,
  type SignInPhase,
  type SignInProcess,
  type SignInSpawn,
  type SignInView,
} from './accounts/account-sign-in.js';
export {
  connectMcpHttp,
  connectMcpStdio,
  McpRemoteOAuth,
  type McpAuthorizationEvent,
  type McpAuthorizationResult,
  type McpAuthorizeOptions,
  type McpRemoteAuthRequirement,
  type McpRemoteConnectionState,
  type McpRemoteOAuthOptions,
} from './daemon/remote-mcp-oauth.js';
export {
  SDK_HOST_COMPOSITION_EXTENSION_KEYS,
  validateDesktopHostExtensions,
  validateHostCompositionExtensions,
} from './host-extensions.js';
export type {
  DesktopHostExtensions,
  HostArgvRoleContext,
  HostCompositionExtensions,
  HostConfirmableActionDeclaration,
  HostConfirmableRisk,
  HostExtensionContext,
  HostReadOperationDeclaration,
  HostReportDeclaration,
  ProductReservedToolsetSpec,
  SnapshotSource,
} from './host-extensions.js';
