import {
  InMemoryBoardStore,
  InMemoryPresenceStore,
  InMemoryQuotaStore,
  InMemoryStorageLedger,
  InMemoryTruthStore,
  type Clock,
  type CoreStores,
  type TenantId,
} from '@byok-sdk/core';
import {
  InMemoryPairingCodeStore,
  createInMemoryBlobBytes,
  createInMemoryCloudStores,
  type BlobContentProxy,
  type CloudCrypto,
  type CloudStores,
  type ProofReceiptRetentionAuthority,
  type TaskEventsWake,
} from '@byok-sdk/cloud';
import type { EmbeddedBlobAccess } from '../../embedded-blob-storage-contract.js';
import type { WakeStore } from '../../wakes/store.js';
import type { WakeConsumer } from '../../wakes/types.js';
import { SqliteActivityStore } from './activity.js';
import { SqliteApprovalTimelineStore } from './approval-timeline.js';
import {
  SqliteBlobContentProxy,
  SqliteBlobRegistry,
  SqliteCloudBlobStore,
  sqliteEmbeddedBlobAccess,
} from './blobs.js';
import { SqliteCoordinator } from './coordinator.js';
import { SqliteDeviceDirectory } from './device-directory.js';
import { SqliteMailboxStore } from './mailbox.js';
import { SqliteObjectStore } from './objects.js';
import { SqliteProofReceiptRetentionAuthority, SqliteProofRequestReceiptStore } from './proof-receipts.js';
import { SqliteRequestReceiptStore } from './request-receipts.js';
import { SqliteTaskSteerRefusalStore } from './steer-refusals.js';
import { SqliteTaskArchiveStore } from './task-archive.js';
import { SqliteTaskAttemptStore } from './task-attempts.js';
import { SqliteTaskCancellationStore } from './task-cancellations.js';
import { SqliteWakeStore } from './wakes.js';

const DEFAULT_BLOB_URL_TTL_MS = 15 * 60_000;
const SQLITE_SCHEMA_VERSION = '11';

export interface SqliteEmbeddedStoreOptions {
  readonly path: string;
  readonly urlTtlMs?: number;
}

export interface SqliteEmbeddedStores {
  readonly core: CoreStores;
  readonly cloud: CloudStores;
  readonly blobContentProxy: BlobContentProxy;
  readonly embeddedBlobs: EmbeddedBlobAccess;
  /** Prunes the used device-proof request ids that `cloud.proofReceipts` records. */
  readonly proofReceiptAuthority: ProofReceiptRetentionAuthority;
  /**
   * Hints after each commit that changed a task's state, activity log or
   * approval timeline (#1113 A4). The file has one owner process, so this
   * in-process wake hears every writer.
   */
  readonly taskEventsWake: TaskEventsWake;
  wakes(tenant: TenantId): WakeStore;
  close(): Promise<void>;
}

/** Embedded SQLite authorities share one coordinator; other ports remain process-local. */
export function createSqliteEmbeddedStores(
  options: SqliteEmbeddedStoreOptions,
  dependencies: { readonly clock: Clock; readonly crypto: CloudCrypto; readonly wake?: WakeConsumer },
): SqliteEmbeddedStores {
  const coordinator = new SqliteCoordinator(options.path, SQLITE_SCHEMA_VERSION, dependencies.wake);
  const ledger = new InMemoryStorageLedger(dependencies.clock);
  const objects = new SqliteObjectStore(coordinator, dependencies.clock, ledger);
  const quota = new InMemoryQuotaStore(dependencies.clock, objects, ledger);
  const mailbox = new SqliteMailboxStore(coordinator, dependencies.clock, quota);
  const tasks = new SqliteTaskAttemptStore(coordinator, dependencies.clock);
  const cancellations = new SqliteTaskCancellationStore(coordinator, dependencies.clock, quota);
  const registry = new SqliteBlobRegistry(
    coordinator,
    dependencies.clock,
    dependencies.crypto,
    options.urlTtlMs ?? DEFAULT_BLOB_URL_TTL_MS,
  );
  const blobs = new SqliteCloudBlobStore(registry);
  const blobContentProxy = new SqliteBlobContentProxy(registry);

  const core: CoreStores = {
    board: new InMemoryBoardStore(dependencies.clock),
    truth: new InMemoryTruthStore(dependencies.clock),
    presence: new InMemoryPresenceStore(dependencies.clock),
    mailbox,
    objects,
    quota,
  };
  // Agent message drafts remain ephemeral in this composition; activity is durable below.
  const inMemoryCloud = createInMemoryCloudStores(
    dependencies.clock,
    dependencies.crypto,
    objects,
    mailbox,
    core.presence,
    createInMemoryBlobBytes(dependencies.clock, dependencies.crypto),
    (rows) => new SqliteTaskArchiveStore(coordinator, dependencies.clock, rows),
  );
  const devices = new SqliteDeviceDirectory(coordinator, dependencies.clock, {
    presence: core.presence,
    nonces: inMemoryCloud.stores.nonces,
    dedup: inMemoryCloud.stores.dedup,
  });
  const pairing = new InMemoryPairingCodeStore(dependencies.clock, devices);
  const cloud: CloudStores = {
    ...inMemoryCloud.stores,
    activity: new SqliteActivityStore(coordinator, dependencies.clock),
    approvals: new SqliteApprovalTimelineStore(coordinator, dependencies.clock),
    devices,
    pairingCodes: { issue: pairing.issue.bind(pairing), collectExpired: pairing.collectExpired.bind(pairing) },
    pairing: { redeemAndRegister: pairing.redeemAndRegister.bind(pairing) },
    tasks,
    steerRefusals: new SqliteTaskSteerRefusalStore(coordinator, dependencies.clock),
    receipts: new SqliteRequestReceiptStore(coordinator, dependencies.clock),
    proofReceipts: new SqliteProofRequestReceiptStore(coordinator, dependencies.clock),
    cancellations,
    blobs,
  };
  return {
    core,
    cloud,
    blobContentProxy,
    embeddedBlobs: sqliteEmbeddedBlobAccess(registry),
    proofReceiptAuthority: new SqliteProofReceiptRetentionAuthority(coordinator),
    taskEventsWake: coordinator.taskEventsWake,
    wakes: tenant => new SqliteWakeStore(coordinator, tenant),
    close: () => coordinator.close(),
  };
}
