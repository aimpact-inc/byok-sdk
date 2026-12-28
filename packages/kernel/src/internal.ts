// @stage-e-manual-barrel
/** Names that only the other SDK packages use. No public API: they change without a note. */
export { APPROVAL_EXTENSION_AREA, closedHeadApprovalBody } from './approval.js';
export {
  ACTIVITY_INGRESS_EXCEEDED_REASON_PREFIX,
  AGENT_TERMINAL_EVIDENCE_MAX_ATTEMPTS,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME,
  DEFAULT_MAX_CONCURRENT_TASKS,
  DEFAULT_MAX_TASK_OUTPUT_BYTES,
  DEFAULT_SHUTDOWN_INTERRUPT_TIMEOUT_MS,
  MAX_DURATION_EXCEEDED_REASON_PREFIX,
  MAX_OUTPUT_BYTES_EXCEEDED_REASON_PREFIX,
  MAX_TRACKED_TASK_IDS,
  PREPARED_CONTEXT_OVERFLOW_REASON_PREFIX,
  PREPARED_USAGE_UNAVAILABLE_REASON_PREFIX,
} from './daemon/task-runner/constants.js';
export { sha256Hex } from './execution-core/canonical.js';
export { principalTenant } from './principals.js';
export { isProviderProfileModelId } from './provider-model-id.js';
export {
  decideRun,
  deserializeRun,
  reportRun,
  runAttemptId,
  runAttemptIds,
  runQueuedAt,
  sameRunSubmission,
  serializeRun,
} from './run.js';
export { TENANT_ID_MAX_LENGTH, tenantKey } from './tenant.js';
export { assertCanonicalTimestamp } from './time.js';
