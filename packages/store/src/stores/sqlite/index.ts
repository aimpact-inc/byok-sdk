import type { Clock, CoreStores } from '../../stores.js';
import { BLOB_URL_TTL_MS } from '../../blob-url-ttl.js';
import type { CloudCrypto } from '../../crypto/port.js';
import type { ProofReceiptRetentionAuthority } from '../../maintenance.js';
import type { BlobContentProxy, CloudStores } from '../ports.js';
import type { EmbeddedBlobAccess } from '../../embedded-blob-access.js';
import { ProcessLocalAgentMessageDraftStore } from '../process-local/agent-message-draft.js';
import { ProcessLocalBoardStore } from '../process-local/board.js';
import { ProcessLocalNonceStore } from '../process-local/nonces.js';
import { ProcessLocalPairingCodeStore } from '../process-local/pairing-codes.js';
import { ProcessLocalPresenceStore } from '../process-local/presence.js';
import { ProcessLocalQuotaStore } from '../process-local/quota.js';
import { ProcessLocalStorageLedger } from '../process-local/storage-ledger.js';
import { ProcessLocalTruthStore } from '../process-local/truth.js';
import {
  SqliteBlobContentProxy,
  SqliteBlobRegistry,
  SqliteCloudBlobStore,
  sqliteEmbeddedBlobAccess,
} from './blobs.js';
import { SqliteCoordinator } from './coordinator.js';
import { SqliteDeviceDirectory, type DeviceDigestFn } from './device-directory.js';
import { SqliteObjectStore } from './objects.js';
import { SqliteProofReceiptRetentionAuthority, SqliteProofRequestReceiptStore } from './proof-receipts.js';
import { SqliteRunStore } from './runs.js';

import type { ByokServerStorage } from '../../store-compatibility.js';

export type { ByokServerStorage };

/** A change of a table is a new version, and so is a new major version of the wire: rows of runs have messages in them. */
const SQLITE_SCHEMA_VERSION = '13';

export interface SqliteEmbeddedStoreOptions {
  readonly path: string;
  readonly urlTtlMs?: number;
}

/** Open and validate a SQLite store handle without constructing runtime ports (used by store compatibility precheck). */
export function openSqliteCoordinatorForCheck(path: string): SqliteCoordinator {
  return new SqliteCoordinator(path, SQLITE_SCHEMA_VERSION);
}

export interface SqliteEmbeddedStores {
  readonly core: CoreStores;
  /** Every port but the rate limiter, which a Host composes. */
  readonly cloud: Omit<CloudStores, 'rateLimiter'>;
  readonly blobContentProxy: BlobContentProxy;
  readonly embeddedBlobs: EmbeddedBlobAccess;
  /** Prunes the used device-proof request ids that `cloud.proofReceipts` records. */
  readonly proofReceiptAuthority: ProofReceiptRetentionAuthority;
  readonly runs: SqliteRunStore;
  close(): Promise<void>;
}

/** Embedded SQLite authorities share one coordinator; a restart loses the `ProcessLocal*` ports. */
export function createSqliteEmbeddedStores(
  options: SqliteEmbeddedStoreOptions,
  dependencies: {
    readonly clock: Clock;
    readonly crypto: CloudCrypto;
    readonly blobContentPath?: (blobId: string) => string;
    readonly deviceDigest?: DeviceDigestFn;
  },
): SqliteEmbeddedStores {
  const coordinator = new SqliteCoordinator(options.path, SQLITE_SCHEMA_VERSION);
  const ledger = new ProcessLocalStorageLedger(dependencies.clock);
  const objects = new SqliteObjectStore(coordinator, dependencies.clock, ledger);
  const quota = new ProcessLocalQuotaStore(dependencies.clock, objects, ledger);
  const registry = new SqliteBlobRegistry(
    coordinator,
    dependencies.clock,
    dependencies.crypto,
    options.urlTtlMs ?? BLOB_URL_TTL_MS,
    dependencies.blobContentPath,
  );

  const core: CoreStores = {
    board: new ProcessLocalBoardStore(dependencies.clock),
    truth: new ProcessLocalTruthStore(dependencies.clock),
    presence: new ProcessLocalPresenceStore(dependencies.clock),
    objects,
    quota,
  };
  const nonces = new ProcessLocalNonceStore(dependencies.clock, dependencies.crypto);
  const devices = new SqliteDeviceDirectory(coordinator, { presence: core.presence, nonces }, dependencies.deviceDigest);
  const pairing = new ProcessLocalPairingCodeStore(dependencies.clock, devices);
  const cloud: SqliteEmbeddedStores['cloud'] = {
    agentMessageDraft: new ProcessLocalAgentMessageDraftStore(dependencies.clock),
    nonces,
    devices,
    pairingCodes: { issue: pairing.issue.bind(pairing), collectExpired: pairing.collectExpired.bind(pairing) },
    pairing: { redeemAndRegister: pairing.redeemAndRegister.bind(pairing) },
    proofReceipts: new SqliteProofRequestReceiptStore(coordinator, dependencies.clock),
    blobs: new SqliteCloudBlobStore(registry),
  };
  return {
    core,
    cloud,
    blobContentProxy: new SqliteBlobContentProxy(registry),
    embeddedBlobs: sqliteEmbeddedBlobAccess(registry),
    proofReceiptAuthority: new SqliteProofReceiptRetentionAuthority(coordinator),
    runs: new SqliteRunStore(coordinator, dependencies.clock),
    close: () => coordinator.close(),
  };
}
