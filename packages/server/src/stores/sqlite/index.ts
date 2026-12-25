import type { Clock, CoreStores, TenantId } from '@byok-sdk/core';
import {
  BLOB_URL_TTL_MS,
  type BlobContentProxy,
  type CloudCrypto,
  type CloudStores,
  type ProofReceiptRetentionAuthority,
  type TaskEventsWake,
} from '@byok-sdk/cloud';
import type { EmbeddedBlobAccess } from '../../embedded-blob-access.js';
import type { WakeStore } from '../../wakes/store.js';
import type { WakeConsumer } from '../../wakes/types.js';
import { ProcessLocalAgentEgressStore } from '../process-local/agent-egress.js';
import { ProcessLocalAgentMessageDraftStore, deleteAgentMessageDraft } from '../process-local/agent-message-draft.js';
import { ProcessLocalBoardStore } from '../process-local/board.js';
import { ProcessLocalInboundDedupStore } from '../process-local/dedup.js';
import { ProcessLocalNonceStore } from '../process-local/nonces.js';
import { ProcessLocalPairingCodeStore } from '../process-local/pairing-codes.js';
import { ProcessLocalPresenceStore } from '../process-local/presence.js';
import { ProcessLocalQuotaStore } from '../process-local/quota.js';
import { ProcessLocalStorageLedger } from '../process-local/storage-ledger.js';
import { ProcessLocalTruthStore } from '../process-local/truth.js';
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

const SQLITE_SCHEMA_VERSION = '11';

export interface SqliteEmbeddedStoreOptions {
  readonly path: string;
  readonly urlTtlMs?: number;
}

export interface SqliteEmbeddedStores {
  readonly core: CoreStores;
  /** Every port but the rate limiter, which a Host composes. */
  readonly cloud: Omit<CloudStores, 'rateLimiter'>;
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

/** Embedded SQLite authorities share one coordinator; a restart loses the `ProcessLocal*` ports. */
export function createSqliteEmbeddedStores(
  options: SqliteEmbeddedStoreOptions,
  dependencies: { readonly clock: Clock; readonly crypto: CloudCrypto; readonly wake?: WakeConsumer },
): SqliteEmbeddedStores {
  const coordinator = new SqliteCoordinator(options.path, SQLITE_SCHEMA_VERSION, dependencies.wake);
  const ledger = new ProcessLocalStorageLedger(dependencies.clock);
  const objects = new SqliteObjectStore(coordinator, dependencies.clock, ledger);
  const quota = new ProcessLocalQuotaStore(dependencies.clock, objects, ledger);
  const mailbox = new SqliteMailboxStore(coordinator, dependencies.clock, quota);
  const tasks = new SqliteTaskAttemptStore(coordinator, dependencies.clock);
  const cancellations = new SqliteTaskCancellationStore(coordinator, dependencies.clock, quota);
  const registry = new SqliteBlobRegistry(
    coordinator,
    dependencies.clock,
    dependencies.crypto,
    options.urlTtlMs ?? BLOB_URL_TTL_MS,
  );
  const blobs = new SqliteCloudBlobStore(registry);
  const blobContentProxy = new SqliteBlobContentProxy(registry);

  const core: CoreStores = {
    board: new ProcessLocalBoardStore(dependencies.clock),
    truth: new ProcessLocalTruthStore(dependencies.clock),
    presence: new ProcessLocalPresenceStore(dependencies.clock),
    mailbox,
    objects,
    quota,
  };
  const nonces = new ProcessLocalNonceStore(dependencies.clock, dependencies.crypto);
  const dedup = new ProcessLocalInboundDedupStore();
  const agentMessageDraft = new ProcessLocalAgentMessageDraftStore(dependencies.clock);
  const devices = new SqliteDeviceDirectory(coordinator, dependencies.clock, {
    presence: core.presence,
    nonces,
    dedup,
  });
  const pairing = new ProcessLocalPairingCodeStore(dependencies.clock, devices);
  const cloud: SqliteEmbeddedStores['cloud'] = {
    agentMessageDraft,
    nonces,
    dedup,
    egress: new ProcessLocalAgentEgressStore(dependencies.clock),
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
    taskArchive: new SqliteTaskArchiveStore(coordinator, dependencies.clock, {
      deleteAgentMessageDraft: (tenant, taskId) => deleteAgentMessageDraft(agentMessageDraft, tenant, taskId),
    }),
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
