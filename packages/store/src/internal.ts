// @stage-e-manual-barrel
/** Names that only the other SDK packages use. No public API: they change without a note. */
export { agentMessageDraftSuffix } from './agent-message-draft.js';
export { BLOB_URL_TTL_MS } from './blob-url-ttl.js';
export { BOARD_STATUSES } from './board.js';
export { createMutableClock } from './clock.js';
export {
  assertBoardLabels,
  DEFAULT_ACTIVITY_BOUNDS,
  DEFAULT_BOARD_CHANNEL_MAX_BYTES,
  DEFAULT_BOARD_TITLE_MAX_BYTES,
  DEFAULT_PRESENCE_DETAIL_MAX_BYTES,
  DEFAULT_PRESENCE_MINIMUM_INTERVAL_MS,
  DEFAULT_PRESENCE_TTL_MS,
} from './coordination.js';
export { MAX_DEVICE_PROOF_CLOCK_SKEW_MS } from './crypto/device-proof-bounds.js';
export { E2EE_SCOPE_SHRED_RECEIPT_PREFIX } from './e2ee-member.js';
export type { E2eeMemberWriter } from './e2ee-member.js';
export { resolveProofReceiptRetention } from './maintenance.js';
export type { ResolvedProofReceiptRetention } from './maintenance.js';
export { CORE_PORT_METHODS } from './ports-contract.js';
export { STORAGE_ERROR_CODES, STORAGE_ERROR_HTTP_STATUS } from './quota.js';
export type { StorageErrorCode } from './quota.js';
export { DEVICE_PLACES, DEVICE_ROW_AREAS, RUN_ATTEMPT_EXTENSION_AREA, forgetEndedRunStep, forgetRunStep, requestDigest } from './run-store.js';
export { stableJson } from './stable-json.js';
export { CORE_STORE_NAMES } from './stores.js';
export { CLOUD_PORT_METHODS } from './stores/ports-contract.js';
export { NONCE_TTL_MS } from './stores/ports.js';
export type { BlobDeclaration } from './stores/ports.js';
export { ProcessLocalDeviceAssertionReplayAuthority } from './stores/process-local/device-assertion-replay.js';
export { TRUTH_RECORD_KINDS } from './truth.js';
export {
  TRUTH_MANIFEST_MAX_LIMIT,
  TRUTH_REQUEST_ID_MAX_LENGTH,
  truthManifestMetadata,
  TruthRecordKeySchema,
  truthRecordMetadata,
  TruthWriteRequestSchema,
} from './truth/contract.js';
export type { TruthBodyInput } from './truth/contract.js';
export { isTruthCommitError } from './truth/errors.js';
