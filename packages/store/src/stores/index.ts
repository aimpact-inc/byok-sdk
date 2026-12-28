import { PostgresAgentMessageDraftStore } from './agent-message-draft.js';
export { PostgresAgentMessageDraftStore } from './agent-message-draft.js';
/**
 * The Postgres composition of the cloud-local ports.
 *
 * Nine durable stores, one object-storage blob store, one in-process limiter:
 *
 * - Six durable ones have rows in `deploy/sql/0001_cloud_local.sql`; S6's
 *   proof receipt authority is the seventh, in `0004_device_proof_truth.sql`;
 *   typed activity uses the JSONB tail row in `0002_core_domain.sql`; approval
 *   lifecycle observations use `0007_approval_timeline.sql`.
 * - `blobs` is the R2 adapter over the `object_manifest` row the core store
 *   already owns: metadata in Postgres, bytes in the object store, one
 *   reserve/verify protocol binding them (design §6). It supplies grants only,
 *   and this composition deliberately hands `createByokCloud` NO
 *   `BlobContentProxy` — a device uploading straight to R2 is what having no
 *   byte-proxy path means, and saying so by absence is what keeps the two
 *   `/content` routes from mounting on a deployment that cannot serve them.
 * - `rateLimiter` is a per-process token bucket over every inbound envelope
 *   and admitted device route request, configured by the required `rateLimit`
 *   option, with NO table: a per-request Postgres write would cost more than
 *   the flood it refuses (`rate-limiter.ts`).
 */
import type { TerminalReceiptParser } from '../attempt-report.js';
import type { CloudCrypto } from '../crypto/port.js';
import type { CloudStores } from './ports.js';
import type { Clock } from '../stores.js';
import type { ByokPool } from '../pool.js';
import { assertByokPool } from '../pool-brand.js';
import { PostgresObjectStore } from './core/objects.js';
import { R2CloudBlobStore, R2ObjectMaintenanceStore, type R2BlobStoreOptions } from './r2-blobs.js';
import { PostgresDeviceDirectory } from './devices.js';
import { PostgresInboundDedupStore } from './dedup.js';
import { PostgresNonceStore } from './nonces.js';
import { PostgresPairingCodeStore } from './pairing-codes.js';
import { PostgresRequestReceiptStore } from './receipts.js';
import { PostgresTaskArchiveStore } from './task-archive.js';
import { PostgresProofRequestReceiptStore } from './proof-receipts.js';
import { PostgresTaskAttemptStore } from './task-attempts.js';
import { PostgresTaskCancellationStore } from './task-cancellations.js';
import { PostgresTaskApprovalStore } from './approvals.js';
import { PostgresAgentEgressStore } from './agent-egress.js';
import { assertStoreEpoch } from './store-epoch.js';
import { PostgresTaskSteerRefusalStore } from './steer-refusals.js';
import { TokenBucketRateLimiter, type PostgresRateLimitOptions } from './rate-limiter.js';

export { PostgresDeviceDirectory } from './devices.js';
export { PostgresInboundDedupStore } from './dedup.js';
export { PostgresNonceStore } from './nonces.js';
export { PostgresPairingCodeStore } from './pairing-codes.js';
export { PostgresRequestReceiptStore } from './receipts.js';
export { PostgresProofReceiptRetentionAuthority, PostgresProofRequestReceiptStore } from './proof-receipts.js';
export { PostgresTaskAttemptStore } from './task-attempts.js';
export { PostgresTaskCancellationStore } from './task-cancellations.js';
export { PostgresTaskApprovalStore } from './approvals.js';
export { PostgresAgentEgressStore } from './agent-egress.js';
export type { PostgresRateLimitOptions } from './rate-limiter.js';
export {
  POSTGRES_STORE_EPOCH_UNSUPPORTED,
  PostgresStoreEpochUnsupportedError,
} from './store-epoch.js';
export { PostgresTaskSteerRefusalStore } from './steer-refusals.js';
export { PostgresExtensionRowStore } from './extension-rows.js';
export type { PostgresExtensionRowMetrics } from './extension-rows.js';
export { PostgresRunStore } from './runs.js';
export type { PostgresRunStoreOptions } from './runs.js';
export { PostgresTaskRedactionStore } from './task-redaction.js';
export { PostgresE2eeMemberStore } from './e2ee-member.js';
import { PostgresE2eeMemberStore } from './e2ee-member.js';
export type { PostgresTaskRedactionStoreOptions } from './task-redaction.js';
export { PostgresDeviceAssertionReplayAuthority } from './device-assertion-replay.js';
export {
  DEFAULT_SAAS_HOST_INLINE_RESULT_LIMIT_BYTES,
  PostgresSaasHostStore,
  createPostgresSaasHostStore,
} from './saas-host.js';
export type { PostgresSaasHostStoreOptions } from './saas-host.js';
export {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_PRESIGN_TTL_SECONDS,
  DEFAULT_RETRY_DELAY_MS,
  MAX_PRESIGN_TTL_SECONDS,
  MIN_PRESIGN_TTL_SECONDS,
  ObjectStoreRequestError,
  R2_BLOB_ERROR_CODES,
  R2BlobStoreError,
  R2CloudBlobStore,
  R2ObjectMaintenanceStore,
} from './r2-blobs.js';
export type { ObjectStoreFetch, R2BlobErrorCode, R2BlobStoreOptions } from './r2-blobs.js';
export type {
  R2DeleteResult,
  R2ListedObject,
  R2ObjectMaintenance,
  R2ObjectMaintenanceOptions,
  R2ObjectPage,
} from './r2-blobs.js';

/** Every cloud-local port. All twelve, or it is not a composition. */
export type PostgresCloudStores = CloudStores;

/** Everything the blob store needs that is not already a composition-wide input. */
export type PostgresObjectStorageOptions = Omit<R2BlobStoreOptions, 'objects'>;

export interface PostgresCloudStoreOptions {
  readonly pool: ByokPool;
  /**
   * The clock every TTL and timestamp in this composition reads. Injected, not
   * the database's own: expiry has to be assertable under a test clock, and a
   * store that asks the server for the time cannot be.
   */
  readonly clock: Clock;
  readonly crypto: CloudCrypto;
  /**
   * Where the bytes go. Required, because a composition that cannot say where
   * its objects live cannot honestly claim the `blobs` port — and the
   * conformance suite certifies compositions whole, never in parts.
   */
  readonly objectStorage: PostgresObjectStorageOptions;
  /**
   * Each device's admission budget, per process: every inbound envelope and
   * every authenticated device route request except `POST /byok/messages`
   * spends one token. Required — there is no unlimited composition.
   */
  readonly rateLimit: PostgresRateLimitOptions;
  /**
   * Adds `e2eeMember`, a `PostgresE2eeMemberStore` on the same pool, for a
   * deployment that declares `e2ee.member`. Device retirement deletes its rows
   * in the retirement transaction.
   */
  readonly e2eeMember?: boolean;
  /**
   * Optional wire-layer parser for stored terminal receipts (such as
   * `@byok-sdk/cloud`'s `parseCanonicalTerminalReceipt`) used when direct store
   * callers omit a per-call parser.
   */
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

/**
 * Compose the cloud-local ports over one pool.
 *
 * Async because it first checks the store's wire epoch: unless the database
 * was created for this build's `PROTOCOL_VERSION` (`byok_wire_epoch`, written
 * by the migration that opens the epoch) it rejects with
 * {@link PostgresStoreEpochUnsupportedError} and returns no stores. The check
 * is read-only, and there is no synchronous variant that skips it.
 */
export async function createPostgresCloudStores(
  options: PostgresCloudStoreOptions,
): Promise<PostgresCloudStores> {
  const { pool, clock, crypto, parseTerminalReceipt } = options;
  assertByokPool(pool, 'createPostgresCloudStores');
  await assertStoreEpoch(pool);
  const devices = new PostgresDeviceDirectory(pool, clock, parseTerminalReceipt);
  const pairing = new PostgresPairingCodeStore(pool, clock, parseTerminalReceipt);
  return {
    approvals: new PostgresTaskApprovalStore(pool, clock, parseTerminalReceipt),
    agentMessageDraft: new PostgresAgentMessageDraftStore(pool, clock),
    devices,
    // One durable code authority, projected into issuance and enrollment ports
    // so consumers cannot reopen the old redeem-then-register sequence.
    pairingCodes: { issue: pairing.issue.bind(pairing), collectExpired: pairing.collectExpired.bind(pairing) },
    pairing: { redeemAndRegister: pairing.redeemAndRegister.bind(pairing) },
    nonces: new PostgresNonceStore(pool, clock, crypto),
    dedup: new PostgresInboundDedupStore(pool),
    tasks: new PostgresTaskAttemptStore(pool, clock, parseTerminalReceipt),
    cancellations: new PostgresTaskCancellationStore(pool, clock, parseTerminalReceipt),
    receipts: new PostgresRequestReceiptStore(pool, clock),
    steerRefusals: new PostgresTaskSteerRefusalStore(pool, clock),
    egress: new PostgresAgentEgressStore(pool, clock),
    proofReceipts: new PostgresProofRequestReceiptStore(pool, clock),
    // A second `PostgresObjectStore` instance, not a shared one: it is a
    // stateless wrapper over the pool, so the two read and write the same rows
    // under the same locks, and requiring the caller to build the core
    // composition first would be an ordering dependency bought for nothing.
    blobs: new R2CloudBlobStore({
      ...options.objectStorage,
      objects: new PostgresObjectStore(pool, clock, new R2ObjectMaintenanceStore(options.objectStorage)),
    }),
    rateLimiter: new TokenBucketRateLimiter(options.rateLimit, clock),
    taskArchive: new PostgresTaskArchiveStore(pool, clock),
    ...(options.e2eeMember === true ? { e2eeMember: new PostgresE2eeMemberStore(pool, clock) } : {}),
  };
}
