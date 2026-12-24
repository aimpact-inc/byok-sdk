/**
 * `@byok-sdk/cloud` — the hosted device surface.
 *
 * Cloud sits BESIDE `@byok-sdk/server`, not above it (§12.1): `cloud → core +
 * protocol`, and never `cloud → server`. The self-hosted embedded coordinator
 * stays the self-hosted option; this package serves the same frozen v1 device
 * wire contract statelessly, over `@byok-sdk/core` ports plus the cloud-local auth
 * and task ports in `stores/ports.ts`.
 *
 * `src/__tests__/constraints.test.ts` asserts the properties this export list
 * implies: no `@byok-sdk/server` import, no `node:` import, no module-level
 * mutable state, no session/Running map, and no route mounted outside the I1
 * registry.
 */

// Tenant identity. RE-exported from `@byok-sdk/core`, never redefined: core owns
// the single mint point, and every control-plane function on this package's
// own API takes a `TenantId` first, so a host composing cloud has to be able
// to mint one without reasoning about which package's brand it got.
export { isTenantId, tenantId } from '@byok-sdk/core';
export type { TenantId } from '@byok-sdk/core';

// The composition entry points
export { createByokCloud } from './cloud.js';
export { assertCommittedInputImages } from './input-images.js';
export type { TaskAgentMessage } from './task-agent-message.js';
export type { AgentMessageConsumers, AgentMessageConsumeInput, AgentMessageDecision } from './agent-message-disposition.js';
export type {
  ByokCloud,
  ByokCloudOptions,
  LimitedPublicRoute,
  PublicRouteLimiter,
  AgentDispatchInput,
  AgentEgressDispatchInput,
  AgentContentReadInput,
  AgentHomeProjectionInput,
  AgentMemoryIntentNoticeInput,
  AgentHomeProjectionStatusInput,
  InputPreparationInput,
  InputPreparationStatusInput,
  ApproveTaskOptions,
  RejectTaskOptions,
  EnqueuedAgentControl,
  EnqueuedAgentHomeProjection,
  EnqueuedInputPreparation,
  EnqueuedOffer,
  TaskOfferReadback,
} from './cloud.js';
export {
  agentHomeProjectionCompletionKey,
  agentHomeProjectionRequestKey,
  readAgentHomeProjectionStatus,
  recordAgentHomeProjectionCompletion,
} from './agent-home-projections.js';
export type { AgentHomeProjectionReceiptInput } from './agent-home-projections.js';
export {
  inputPreparationCompletionKey,
  inputPreparationRequestKey,
  readInputPreparationStatus,
  recordInputPreparationCompletion,
  sameInputPreparationRequest,
} from './input-preparations.js';
export type { InputPreparationReceiptInput } from './input-preparations.js';
export {
  AGENT_HOME_CONTRACT_CAPABILITY,
  DEFAULT_EVENTS_PAGE_LIMIT,
  DEFAULT_LONG_POLL_HOLD_MS,
  DEFAULT_MAX_BLOB_SIZE_BYTES,
} from './cloud.js';
export {
  DEFAULT_BOARD_PAGE_LIMIT,
  DEFAULT_BOARD_STREAM_HEARTBEAT_INTERVAL_MS,
  DEFAULT_BOARD_STREAM_QUERY_INTERVAL_MS,
  DEFAULT_BOARD_STREAM_RECONCILIATION_INTERVAL_MS,
} from './handlers/board.js';
export { createInMemoryByokCloud } from './composition/in-memory.js';
export type { InMemoryByokCloud, InMemoryByokCloudOptions } from './composition/in-memory.js';

// Errors
export { ByokCloudError, CLOUD_ERROR_CODES, DeviceRetiredError, TaskOfferAppendRefusedError, isCloudError } from './errors.js';
export type { CloudErrorCode } from './errors.js';

export type {
  AgentMemoryProjectionAuthorization,
  AgentMemoryProjectionEraseResult,
  AgentMemoryProjectionAuthorizer,
  AgentMemoryProjectionAuthorizerInput,
  AgentMemoryProjectionCommitInput,
  AgentMemoryProjectionMeteringReceipt,
  AgentMemoryProjectionMutation,
  AgentMemoryProjectionReceipt,
  AgentMemoryProjectionSealing,
  AgentMemoryProjectionStore,
} from './agent-memory-projection.js';

export type {
  TaskArchiveCounts,
  TaskArchiveListInput,
  TaskArchiveStepCounts,
  TaskArchiveStore,
  TaskArchiveStoreInput,
  TaskArchiveStoreResult,
  TaskArchiveWork,
} from './task-archive.js';
export { taskArchiveInput } from './task-archive.js';
export { TASK_REDACTION_MAX_TASKS } from './task-redaction.js';
export type {
  TaskRedactionCodec,
  TaskRedactionCounts,
  TaskRedactionRefusal,
  TaskRedactionResult,
  TaskRedactionStore,
  TaskRedactionStoreInput,
  TaskRedactionTaskResult,
} from './task-redaction.js';

export { parseRecordedWriteResult } from './e2ee-member.js';
export type {
  E2eeMemberChainAppendInput,
  E2eeMemberChainAppendResult,
  E2eeMemberChainRow,
  E2eeMemberRegisterResult,
  E2eeMemberRegistrationInput,
  E2eeMemberRegistrationRow,
  E2eeMemberStore,
  E2eeProofRequest,
  E2eeProvenWrite,
  E2eeScopeKeyPackagePutInput,
  E2eeScopeKeyPackagePutResult,
  E2eeScopeKeyPackageRow,
  E2eeScopeShred,
} from './e2ee-member.js';

// Capability declaration (ADR-010)
export {
  CLOUD_CAPABILITIES,
  capabilityDeclarationForPorts,
  declares,
  fullCapabilityDeclaration,
} from './capabilities.js';
export type {
  CapabilityPorts,
  CloudCapability,
  FullCapabilityDeclarationOptions,
} from './capabilities.js';

// Route inventory (I1)
export { CloudRouteRegistry, ROUTE_CLASSES, ROUTE_METHODS, routeKey } from './router/registry.js';
export type { CloudRouteHandler, RouteClass, RouteDescriptor, RouteMethod } from './router/registry.js';

// Auth plane
export { ACCESS_TOKEN_TTL_SECONDS, createHmacTokenSigner } from './auth/tokens.js';
export type { AccessTokenClaims, TokenSigner } from './auth/tokens.js';
export { NONCE_SIGNING_DOMAIN, verifyNonceSignature } from './auth/verify.js';
export { authenticateBearer, extractBearerToken } from './auth/bearer.js';
export type { BearerAuthDeps } from './auth/bearer.js';
export {
  DEFAULT_DEVICE_PROOF_CLOCK_SKEW_MS,
  DEFAULT_DEVICE_PROOF_MAX_LIFETIME_MS,
  MAX_DEVICE_PROOF_CLOCK_SKEW_MS,
  MAX_DEVICE_PROOF_MAX_LIFETIME_MS,
  authenticateDeviceProof,
} from './auth/device-proof.js';
export type {
  AuthenticatedDeviceProof,
  DeviceProofAuthDeps,
  DeviceProofRequestBinding,
} from './auth/device-proof.js';
export { authenticateHostedDeviceAssertion, authenticateHostedTaskAssertion } from './auth/device-assertion.js';
export type { HostedDeviceAssertionAuthDeps, HostedTaskAssertionAuthDeps } from './auth/device-assertion.js';
export {
  DEVICE_IDENTITY_PROOF_KEY_EPOCH,
  DEVICE_IDENTITY_PROOF_KEY_ID,
  PAIRING_CODE_PRODUCT_ID_MAX_LENGTH,
  PAIRING_CODE_TTL_MS,
} from './auth/plane.js';

// The crypto seam
export { createWebCrypto } from './crypto/web-crypto.js';
export type { CloudCrypto } from './crypto/port.js';

// Inbound gate
export { INBOUND_REFUSAL_REASONS, handleInboundEnvelope, terminalReceiptKey } from './inbound.js';
export type {
  ByokCloudObserver,
  InboundCommitted,
  InboundOutcome,
  InboundRefusalReason,
  InboundResult,
  InboundRefused,
} from './inbound.js';

// Typed terminal read model (the receipt `readTerminalReceipt` hands back raw)
export { projectTerminalResult } from './terminal-result.js';
export type { TerminalResult } from './terminal-result.js';

// Tenant facade (layer 2 of §12.6.2)
export { tenantStoresFor } from './tenant-stores.js';
export type {
  TenantBoundActivity,
  TenantBoundApprovalTimeline,
  TenantBoundBoard,
  CloudRootStores,
  TenantBoundBlobs,
  TenantBoundDedup,
  TenantBoundDevices,
  TenantBoundMailbox,
  TenantBoundObjects,
  TenantBoundPresence,
  TenantBoundQuota,
  TenantBoundRateLimiter,
  TenantBoundReceipts,
  TenantBoundTaskAttempts,
  TenantStores,
} from './tenant-stores.js';

export {
  ApprovalObservationSchema,
  ApprovalTimelineEventSchema,
  APPROVAL_SUMMARY_MAX_BYTES,
  DEFAULT_APPROVAL_TIMELINE_CAPACITY,
  DEFAULT_APPROVAL_TIMELINE_TTL_MS,
  MAX_APPROVAL_EVENT_BYTES,
  MAX_APPROVAL_TIMELINE_BYTES,
  approvalTimelineCursor,
  parseApprovalObservations,
  pendingApprovalObservation,
  retainApprovalObservations,
  sameApprovalTimelineEvent,
  validateApprovalTimelineAppend,
  validateApprovalTimelineResolve,
} from './approval-timeline.js';
export type {
  ApprovalObservation,
  ApprovalTimelineAppendInput,
  ApprovalTimelineEvent,
  ApprovalTimelineResolvePendingInput,
  ApprovalTimelineResolvePendingResult,
  ApprovalTimelineStore,
  ApprovalTimelineTail,
} from './approval-timeline.js';

// Host approval resolution. `pendingApproval` is exported alongside the error
// because it IS the rule the two host calls are gated on — a host that renders
// an approval prompt reads the same derived fact the kernel enforces, instead
// of re-deriving a second, drifting answer from the raw timeline.
export { StaleApprovalError, pendingApproval } from './approval-control.js';
export type { PendingApproval } from './approval-control.js';

// Host steering. The error is exported with its code union because a host that
// renders a steer control needs to explain a refusal in its own UI, and the
// three codes are the whole vocabulary for that.
export { SteerRejectedError } from './steer-control.js';
export type { SteerRejectionCode } from './steer-control.js';

export {
  assertTaskAttemptListLimit,
  DEFAULT_ACTIVITY_BOUNDS,
  DEFAULT_ACTIVITY_CAPACITY,
  DEFAULT_ACTIVITY_TTL_MS,
  DEFAULT_BOARD_CHANNEL_MAX_BYTES,
  DEFAULT_BOARD_TITLE_MAX_BYTES,
  DEFAULT_PRESENCE_DETAIL_MAX_BYTES,
  DEFAULT_PRESENCE_MINIMUM_INTERVAL_MS,
  DEFAULT_PRESENCE_TTL_MS,
} from './coordination.js';
export type { ActivityBounds } from './coordination.js';
export {
  TimelineEventSchema,
  ActivityAppendRequestSchema,
  projectTimelineEvents,
  validateActivityAppend,
  MAX_ACTIVITY_BYTES,
  ACTIVITY_TERMINAL_TTL_MS,
  activityEntryBytes,
  createActivityEntry,
  activitySourceHash,
} from './activity.js';
export type {
  ActivityAppendInput,
  ActivityCursor,
  ActivityReadOptions,
  ActivityStore,
  ActivityTail,
  ActivityTailEntry,
  TimelineEvent,
} from './activity.js';

export {
  TRUTH_BATCH_MAX_RECORDS,
  TRUTH_LABEL_MAX_LENGTH,
  TRUTH_MANIFEST_MAX_LIMIT,
  TRUTH_RECORD_KEY_MAX_LENGTH,
  TRUTH_REQUEST_ID_MAX_LENGTH,
  TruthBodyInputSchema,
  TruthCommitResponseSchema,
  TruthRecordKeySchema,
  TruthRecordMetadataSchema,
  TruthWriteRequestSchema,
  truthManifestMetadata,
  truthRecordMetadata,
} from './truth/contract.js';
export {
  DEFAULT_MAX_TRUTH_REQUEST_BYTES,
  DEVICE_PROOF_HEADER,
  MAX_DEVICE_PROOF_HEADER_BYTES,
} from './handlers/truth.js';
export type {
  PreparedTruthWrite,
  TruthBodyInput,
  TruthCommitInput,
  TruthCommitResponse,
  TruthCommitResult,
  TruthCommitter,
  TruthObjectDownloads,
  TruthRecordMetadata,
  TruthWriteRequest,
} from './truth/contract.js';
export { TruthCommitError, isTruthCommitError } from './truth/errors.js';
export type { TruthCommitErrorCode } from './truth/errors.js';

// Cloud-local ports
export {
  BLOB_READ_ERROR_CODES,
  CLOUD_STORE_NAMES,
  TASK_ABANDON_CAUSES,
  TASK_ATTEMPT_STATUSES,
  TASK_ATTEMPT_ACTIVE_STATUSES,
  TASK_ATTEMPT_UNFINISHED_STATUSES,
} from './stores/ports.js';
// The port method inventory. Contract data, shipped so `@byok-sdk/conformance` and
// durable adapters read the same table; `ports.ts` itself is untouched.
export { CLOUD_PORT_METHODS } from './stores/ports-contract.js';
export type {
  BlobContent,
  BlobContentProxy,
  BlobDeclaration,
  BlobObservation,
  BlobReadErrorCode,
  BlobReadResult,
  BlobWriteResult,
  CloudBlobStore,
  CloudStoreName,
  CloudStores,
  DeviceDirectory,
  DeviceRecord,
  DeviceRegistration,
  DeviceRegistrationResult,
  InboundDedupStore,
  DeviceScopedStores,
  InboundRateLimiter,
  NonceStore,
  PairingCodeClaims,
  PairingCodeInfo,
  PairingCodeIssueInput,
  PairingCodeStore,
  PairingEnrollment,
  PairingEnrollmentInput,
  PairingEnrollmentResult,
  ProofRequestReceipt,
  ProofRequestReceiptInput,
  ProofRequestReceiptStore,
  RateLimitDecision,
  RateLimitUnit,
  RequestReceipt,
  RequestReceiptStore,
  SteerRefusalRecord,
  TaskSteerRefusalStore,
  TaskAttempt,
  TaskAttemptListQuery,
  TaskAttemptCounts,
  TaskAttemptPage,
  TaskAttemptStatus,
  TaskAttemptStore,
  AgentRef,
  AgentEgressRecord,
  AgentEgressStore,
  AgentMessageAdmission,
  TaskAbandonCause,
  TaskAbandonRequest,
  TaskCancellationMutation,
  TaskCancellationRequest,
  TaskCancellationStore,
} from './stores/ports.js';

// In-memory reference implementations
export {
  AllowAllRateLimiter,
  BLOB_URL_TTL_MS,
  DEDUP_RING_CAPACITY,
  InMemoryBlobContentProxy,
  InMemoryCloudBlobStore,
  InMemoryActivityStore,
  InMemoryAgentMessageDraftStore,
  InMemoryDeviceDirectory,
  InMemoryInboundDedupStore,
  InMemoryNonceStore,
  InMemoryPairingCodeStore,
  InMemoryRequestReceiptStore,
  InMemoryAgentEgressStore,
  InMemoryProofRequestReceiptStore,
  InMemoryTaskAttemptStore,
  InMemoryTaskCancellationStore,
  NONCE_TTL_MS,
  createInMemoryCloudStores,
  createInMemoryBlobBytes,
  InMemoryBlobBytes,
} from './stores/in-memory/index.js';
export type {
  InMemoryBlobStoreOptions,
  InMemoryBlobs,
  InMemoryCloudComposition,
} from './stores/in-memory/index.js';

export type { DeviceTerminal } from './terminal-result.js';

export {
  AgentExecutionInputSchema,
  SealedAgentExecutionInputSchema,
  type AgentExecutionInput,
  type SealedAgentExecutionInput,
} from './agent-execution.js';

export {
  DEFAULT_RETENTION_POLICY, DEFAULT_MAINTENANCE_LIMIT, MAINTENANCE_STEPS, resolveRetentionPolicy,
  DEFAULT_PROOF_RECEIPT_RETENTION_MS, PROOF_RECEIPT_RETENTION_FLOOR_MS,
} from './maintenance.js';
export type {
  RetentionPolicy, MaintenanceInput, MaintenanceReport, MaintenanceStep, MaintenanceStepReport,
  ProofReceiptCollectExpiredInput, ProofReceiptRetentionAuthority, ProofReceiptRetentionOptions,
} from './maintenance.js';
export { RECEIPT_RETENTION, REQUEST_RECEIPT_PREFIXES } from './receipt-retention.js';
export type { ReceiptRetentionClass } from './receipt-retention.js';
export type { ReceiptCollectExpiredInput } from './stores/ports.js';
export type { MailboxWake, MailboxWakeSubscription } from './mailbox-wake.js';
export type { TaskEventsWake, TaskEventsWakeSubscription } from './task-events-wake.js';
export {
  createInProcessMailboxWake,
  createInProcessTaskEventsWake,
  DEFAULT_MAILBOX_WAKE_FALLBACK_MS,
  DEFAULT_TASK_EVENTS_WAKE_FALLBACK_MS,
} from './stores/in-memory/mailbox-wake.js';
export type { InProcessMailboxWakeOptions, InProcessTaskEventsWakeOptions } from './stores/in-memory/mailbox-wake.js';

export type { AgentMessageDraftStore, AgentMessageDraftRow, AgentMessageDraftCursor, AgentMessageDraftApplyInput, AgentMessageDraftApplyResult, AgentMessageDraftReadback } from './agent-message-draft.js';

export * from './timeline-fold/index.js';
