/**
 * The Postgres and R2 stores of a running Host. Everything here is portable: `pg` over TCP, `aws4fetch` over `fetch`,
 * and no builtin of Node. So the same bundle loads on Cloudflare Workers (`nodejs_compat` and Hyperdrive, with `pg`
 * left to the bundler of the Host) and on Node.
 *
 * What an operator does by hand (migrations, reconciliation, the erasure of a tenant) reads files and hashes with
 * `node:crypto`, so it is in `./postgres/migrate`. A Worker runs its migrations from a Node process.
 *
 * `runtime-entry.test.ts` reads what the build made of this entry, with every chunk that it loads.
 */

// The pool factory (int8 parsing configured per-pool, never globally)
export { createByokPool } from './pool.js';
export type { ByokPool, ByokPoolOptions } from './pool.js';

// The stores for devices and the runs, and the composition
export {
  createPostgresCloudStores,
  PostgresDeviceAssertionReplayAuthority,
  PostgresDeviceDirectory,
  PostgresPairingCodeStore,
  PostgresProofReceiptRetentionAuthority,
  PostgresRunStore,
  POSTGRES_STORE_EPOCH_UNSUPPORTED, PostgresStoreEpochUnsupportedError,
} from './stores/index.js';
export type {
  PostgresCloudStoreOptions,
  PostgresCloudStores,
  PostgresObjectStorageOptions,
  PostgresRateLimitOptions,
} from './stores/index.js';

// The object-storage half of blobs. Grants only: this composition supplies no
// `BlobContentProxy`, because a device uploading straight to R2 is exactly what
// having no byte-proxy path means.
export {
  ObjectStoreRequestError,
  R2BlobStoreError,
  R2CloudBlobStore,
  R2ObjectMaintenanceStore,
} from './stores/index.js';
export type { ObjectStoreFetch, R2BlobErrorCode, R2BlobStoreOptions } from './stores/index.js';
export type {
  R2DeleteResult,
  R2ListedObject,
  R2ObjectMaintenance,
  R2ObjectMaintenanceOptions,
  R2ObjectPage,
} from './stores/index.js';

// Board, truth, presence, objects and quota
export { createPostgresCoreStores, PostgresObjectStore, PostgresQuotaStore } from './stores/core/index.js';
export type { PostgresCoreStoreOptions } from './stores/core/index.js';

export { PostgresTruthCommitter } from './truth-committer.js';
export type { PostgresTruthCommitterOptions } from './truth-committer.js';

export { CloudCleanupError } from './maintenance-errors.js';
export type { CloudCleanupErrorCode } from './maintenance-errors.js';
