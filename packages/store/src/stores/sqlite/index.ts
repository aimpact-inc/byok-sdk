import type { TenantId } from '@byok-sdk/kernel';
import type { RunMailboxEncoder } from '../../run-store.js';
import type { Clock, CoreStores } from '../../stores.js';
import type { TerminalReceiptParser } from '../../attempt-report.js';
import { BLOB_URL_TTL_MS } from '../../blob-url-ttl.js';
import type { CloudCrypto } from '../../crypto/port.js';
import type { ProofReceiptRetentionAuthority } from '../../maintenance.js';
import type { TaskEventsWake } from '../../task-events-wake.js';
import type { BlobContentProxy, CloudStores } from '../ports.js';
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
import { SqliteTaskApprovalStore } from './approvals.js';
import {
  SqliteBlobContentProxy,
  SqliteBlobRegistry,
  SqliteCloudBlobStore,
  sqliteEmbeddedBlobAccess,
} from './blobs.js';
import { SqliteCoordinator } from './coordinator.js';
import { SqliteDeviceDirectory, type DeviceDigestFn } from './device-directory.js';
import { SqliteExtensionRowStore } from './extension-rows.js';
import { SqliteMailboxStore } from './mailbox.js';
import { SqliteObjectStore } from './objects.js';
import { SqliteProofReceiptRetentionAuthority, SqliteProofRequestReceiptStore } from './proof-receipts.js';
import { SqliteRequestReceiptStore } from './request-receipts.js';
import { SqliteRunStore } from './runs.js';
import { SqliteTaskSteerRefusalStore } from './steer-refusals.js';
import { SqliteTaskArchiveStore } from './task-archive.js';
import { SqliteTaskAttemptStore } from './task-attempts.js';
import { SqliteTaskCancellationStore } from './task-cancellations.js';
import { SqliteWakeStore } from './wakes.js';

export { SqliteExtensionRowStore, checkRowInTx, countPlacesFromDb, loadRowFromDb, loadRowsFromDb, putRowInTx, readPlacesFromDb, readWakingRowsFromDb } from './extension-rows.js';
export type { ExtensionRowMetrics, SqliteRowRunner } from './extension-rows.js';
export { SqliteRunStore } from './runs.js';
export type { SqliteRunStoreOptions } from './runs.js';

const SQLITE_SCHEMA_VERSION = '12';
/** Matches the current wire major; pinned to `PROTOCOL_VERSION` by `mailbox-protocol.test.ts` and injected by Host. */
const SQLITE_WIRE_EPOCH = 9;

/** Storage authority of the embedded server. */
export interface ByokServerStorage {
  readonly kind: 'sqlite';
  /** File-backed SQLite database. `:memory:` is accepted for tests only. */
  readonly path: string;
  /** Lifetime of signed blob upload/download URLs. Default 15 minutes. */
  readonly urlTtlMs?: number;
}

export interface SqliteEmbeddedStoreOptions {
  readonly path: string;
  readonly urlTtlMs?: number;
}

/** Open and validate a SQLite store handle without constructing runtime ports (used by store compatibility precheck). */
export function openSqliteCoordinatorForCheck(
  path: string,
  wake?: WakeConsumer,
  protocolVersion: number = SQLITE_WIRE_EPOCH,
): SqliteCoordinator {
  return new SqliteCoordinator(path, SQLITE_SCHEMA_VERSION, protocolVersion, wake);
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
   * Hints after each commit that changed a task's state, head approval, or
   * steer refusals (#1113 A4, ADR-0019). The file has one owner process, so this
   * in-process wake hears every writer.
   */
  readonly taskEventsWake: TaskEventsWake;
  /** Unified row-based Host Run + Extension Store sharing this SQLite coordinator. */
  readonly runs: SqliteRunStore;
  /** Extension row store sharing this SQLite coordinator. */
  readonly extensionRows: SqliteExtensionRowStore;
  wakes(tenant: TenantId): WakeStore;
  close(): Promise<void>;
}

/** Embedded SQLite authorities share one coordinator; a restart loses the `ProcessLocal*` ports. */
export function createSqliteEmbeddedStores(
  options: SqliteEmbeddedStoreOptions,
  dependencies: {
    readonly clock: Clock;
    readonly crypto: CloudCrypto;
    readonly wake?: WakeConsumer;
    readonly protocolVersion?: number;
    readonly blobContentPath?: (blobId: string) => string;
    readonly deviceDigest?: DeviceDigestFn;
    readonly parseTerminalReceipt?: TerminalReceiptParser;
    readonly mailboxEncoder?: RunMailboxEncoder;
  },
): SqliteEmbeddedStores {
  const coordinator = new SqliteCoordinator(
    options.path,
    SQLITE_SCHEMA_VERSION,
    dependencies.protocolVersion ?? SQLITE_WIRE_EPOCH,
    dependencies.wake,
  );
  const ledger = new ProcessLocalStorageLedger(dependencies.clock);
  const objects = new SqliteObjectStore(coordinator, dependencies.clock, ledger);
  const quota = new ProcessLocalQuotaStore(dependencies.clock, objects, ledger);
  const mailbox = new SqliteMailboxStore(coordinator, dependencies.clock, quota);
  const agentMessageDraft = new ProcessLocalAgentMessageDraftStore(dependencies.clock);
  const tasks = new SqliteTaskAttemptStore(
    coordinator,
    dependencies.clock,
    quota,
    dependencies.parseTerminalReceipt,
    (tenant, taskId) => {
      deleteAgentMessageDraft(agentMessageDraft, tenant, taskId);
    },
  );
  const cancellations = new SqliteTaskCancellationStore(
    coordinator,
    dependencies.clock,
    quota,
    dependencies.parseTerminalReceipt,
  );
  const registry = new SqliteBlobRegistry(
    coordinator,
    dependencies.clock,
    dependencies.crypto,
    options.urlTtlMs ?? BLOB_URL_TTL_MS,
    dependencies.blobContentPath,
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
  const devices = new SqliteDeviceDirectory(coordinator, dependencies.clock, {
    presence: core.presence,
    nonces,
    dedup,
  }, dependencies.deviceDigest, dependencies.parseTerminalReceipt);
  const pairing = new ProcessLocalPairingCodeStore(dependencies.clock, devices);
  const cloud: SqliteEmbeddedStores['cloud'] = {
    agentMessageDraft,
    nonces,
    dedup,
    egress: new ProcessLocalAgentEgressStore(dependencies.clock),
    approvals: new SqliteTaskApprovalStore(
      coordinator,
      dependencies.clock,
      quota,
      dependencies.parseTerminalReceipt,
    ),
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
  const runs = new SqliteRunStore(coordinator, {
    clock: dependencies.clock,
    deliverMailbox: true,
    ...(dependencies.mailboxEncoder === undefined ? {} : { mailboxEncoder: dependencies.mailboxEncoder }),
    requireRegisteredDevice: true,
  });
  const extensionRows = new SqliteExtensionRowStore(coordinator);
  return {
    core,
    cloud,
    blobContentProxy,
    embeddedBlobs: sqliteEmbeddedBlobAccess(registry),
    proofReceiptAuthority: new SqliteProofReceiptRetentionAuthority(coordinator),
    taskEventsWake: coordinator.taskEventsWake,
    runs,
    extensionRows,
    wakes: tenant => new SqliteWakeStore(coordinator, tenant),
    close: () => coordinator.close(),
  };
}
