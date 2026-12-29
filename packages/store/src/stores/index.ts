/**
 * The Postgres composition of `CloudStores`.
 *
 * - `blobs` is R2: metadata in the rows of `object_manifest`, bytes in the object store. It supplies grants only, and
 *   the composition has no `BlobContentProxy`, because a device uploads straight to R2.
 * - `rateLimiter` is a token bucket of this process with no table: a write per request would cost more than the flood
 *   that it refuses (`rate-limiter.ts`).
 */
import type { CloudCrypto } from '../crypto/port.js';
import type { CloudStores } from './ports.js';
import type { Clock } from '../stores.js';
import type { ByokPool } from '../pool.js';
import { assertByokPool } from '../pool-brand.js';
import { PostgresObjectStore } from './core/objects.js';
import { PostgresAgentMessageDraftStore } from './agent-message-draft.js';
import { R2CloudBlobStore, R2ObjectMaintenanceStore, type R2BlobStoreOptions } from './r2-blobs.js';
import { PostgresDeviceDirectory } from './devices.js';
import { PostgresE2eeMemberStore } from './e2ee-member.js';
import { PostgresNonceStore } from './nonces.js';
import { PostgresPairingCodeStore } from './pairing-codes.js';
import { PostgresProofRequestReceiptStore } from './proof-receipts.js';
import { assertStoreEpoch } from './store-epoch.js';
import { TokenBucketRateLimiter, type PostgresRateLimitOptions } from './rate-limiter.js';

export { PostgresDeviceDirectory } from './devices.js';
export { PostgresAgentMessageDraftStore } from './agent-message-draft.js';
export { PostgresNonceStore } from './nonces.js';
export { PostgresPairingCodeStore } from './pairing-codes.js';
export { PostgresProofReceiptRetentionAuthority, PostgresProofRequestReceiptStore } from './proof-receipts.js';
export type { PostgresRateLimitOptions } from './rate-limiter.js';
export {
  POSTGRES_STORE_EPOCH_UNSUPPORTED,
  PostgresStoreEpochUnsupportedError,
} from './store-epoch.js';
export { PostgresRunStore } from './runs.js';
export { PostgresE2eeMemberStore } from './e2ee-member.js';
export { PostgresDeviceAssertionReplayAuthority } from './device-assertion-replay.js';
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

/** Every store. All of them, or it is not a composition. */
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
   * Each device's admission budget, per process: every message and every
   * authenticated request of a device except `POST /byok/messages` spends one
   * token. Required — there is no unlimited composition.
   */
  readonly rateLimit: PostgresRateLimitOptions;
  /**
   * Adds `e2eeMember`, a `PostgresE2eeMemberStore` on the same pool, for a
   * deployment that declares `e2ee.member`. The rows of a device go in the
   * transaction that ends its registration.
   */
  readonly e2eeMember?: boolean;
}

/**
 * Composes the stores over one pool.
 *
 * Async because it first checks for which build the database was created: unless
 * `byok_wire_epoch`, written by the migration, has this build's
 * `PROTOCOL_VERSION` and its generation of the schema, it rejects with
 * {@link PostgresStoreEpochUnsupportedError} and returns no stores. The check
 * is read-only, and there is no synchronous variant that skips it.
 */
export async function createPostgresCloudStores(
  options: PostgresCloudStoreOptions,
): Promise<PostgresCloudStores> {
  const { pool, clock, crypto } = options;
  assertByokPool(pool, 'createPostgresCloudStores');
  await assertStoreEpoch(pool);
  const devices = new PostgresDeviceDirectory(pool, clock);
  const pairing = new PostgresPairingCodeStore(pool, clock);
  return {
    agentMessageDraft: new PostgresAgentMessageDraftStore(pool, clock),
    devices,
    // One durable code authority, projected into issuance and enrollment ports
    // so consumers cannot reopen the old redeem-then-register sequence.
    pairingCodes: { issue: pairing.issue.bind(pairing), collectExpired: pairing.collectExpired.bind(pairing) },
    pairing: { redeemAndRegister: pairing.redeemAndRegister.bind(pairing) },
    nonces: new PostgresNonceStore(pool, clock, crypto),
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
    ...(options.e2eeMember === true ? { e2eeMember: new PostgresE2eeMemberStore(pool, clock) } : {}),
  };
}
