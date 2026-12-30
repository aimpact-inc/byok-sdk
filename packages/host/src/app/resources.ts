/** The routes of a device beside its work: the board, presence, files, records and member keys. */
import type { DevicePrincipal } from '@byok-sdk/kernel';
import type { BlobContentProxy, Clock, CloudCrypto, CloudStores, CoreStores, TruthCommitter, TruthObjectDownloads } from '@byok-sdk/store';
import {
  DEFAULT_PRESENCE_DETAIL_MAX_BYTES,
  DEFAULT_PRESENCE_MINIMUM_INTERVAL_MS,
  DEFAULT_PRESENCE_TTL_MS,
} from '@byok-sdk/store/internal';
import { CHAIN_PATH, type CapabilityDeclaration, KEY_PACKAGES_PATH, MEMBER_KEY_PATH, PAIRING_MAC_PATH } from '@byok-sdk/wire';
import {
  BYOK_BLOBS_PATH,
  BYOK_BLOB_CONTENT_ROUTE,
  BYOK_BLOB_FINALIZE_ROUTE,
  BYOK_BLOB_URL_ROUTE,
  BYOK_BOARD_CLAIM_ROUTE,
  BYOK_BOARD_PATH,
  BYOK_BOARD_STATUS_ROUTE,
  BYOK_BOARD_STREAM_PATH,
  BYOK_BOARD_UNCLAIM_ROUTE,
  BYOK_PRESENCE_PATH,
  BYOK_RECORDS_PATH,
  BYOK_RECORD_ROUTE,
} from '@byok-sdk/wire/internal';
import type { BearerAuthDeps } from '../auth/bearer.js';
import { CLOUD_CAPABILITIES, type CloudCapability, declares } from '../capabilities.js';
import {
  blobDownloadContentHandler,
  blobDownloadUrlHandler,
  blobUploadContentHandler,
  createBlobHandler,
  finalizeBlobHandler,
} from '../handlers/blobs.js';
import {
  DEFAULT_BOARD_PAGE_LIMIT,
  DEFAULT_BOARD_STREAM_HEARTBEAT_INTERVAL_MS,
  DEFAULT_BOARD_STREAM_QUERY_INTERVAL_MS,
  DEFAULT_BOARD_STREAM_RECONCILIATION_INTERVAL_MS,
  boardClaimHandler,
  boardListHandler,
  boardStatusHandler,
  boardStreamHandler,
  boardUnclaimHandler,
} from '../handlers/board.js';
import {
  DEFAULT_MAX_E2EE_REQUEST_BYTES,
  e2eeMemberChainAppendHandler,
  e2eeMemberChainReadHandler,
  e2eeMemberKeyRegisterHandler,
  e2eePairingMacReadHandler,
  e2eeScopeKeyPackagePutHandler,
  e2eeScopeKeyPackageReadHandler,
} from '../handlers/e2ee-member.js';
import { presencePublishHandler } from '../handlers/presence.js';
import { DEFAULT_MAX_TRUTH_REQUEST_BYTES, truthGetHandler, truthManifestHandler, truthPutHandler } from '../handlers/truth.js';
import type { CloudRouteHandler, CloudRouteRegistry, RouteClass, RouteMethod } from '../router/registry.js';
import type { E2eeMemberContext } from '../member-ops.js';

export const DEFAULT_MAX_BLOB_BYTES = 100 * 1024 * 1024;

/** Limits and stores that only some Hosts have. A route is there when {@link CapabilityDeclaration} names it. */
export interface AppResourceOptions {
  /** Without it, a device sends the bytes of a file to the object storage itself. */
  readonly blobContentProxy?: BlobContentProxy;
  readonly truthCommitter?: TruthCommitter;
  readonly truthObjectDownloads?: TruthObjectDownloads;
  readonly maxBlobSizeBytes?: number;
  readonly maxTruthRequestBytes?: number;
  readonly maxE2eeRequestBytes?: number;
  readonly boardPageLimit?: number;
  readonly boardStreamQueryIntervalMs?: number;
  readonly boardStreamHeartbeatIntervalMs?: number;
  readonly boardStreamReconciliationIntervalMs?: number;
  /** How long a device counts as present after it said so. */
  readonly presenceTtlMs?: number;
  readonly presenceMinimumIntervalMs?: number;
  readonly presenceDetailMaxBytes?: number;
}

export interface ResourceDeps {
  readonly declaration: CapabilityDeclaration;
  readonly core: CoreStores;
  readonly stores: CloudStores;
  readonly bearer: BearerAuthDeps;
  readonly crypto: CloudCrypto;
  readonly clock: Clock;
  readonly members: (device: DevicePrincipal) => E2eeMemberContext;
}

export function mountResources(registry: CloudRouteRegistry, deps: ResourceDeps, options: AppResourceOptions): void {
  const { declaration, core, stores, bearer, clock } = deps;
  const device = { core, stores, bearer };
  const proof = { devices: stores.devices, crypto: deps.crypto, clock };
  const has = (capability: CloudCapability): boolean => declares(declaration, capability);
  const mount = (method: RouteMethod, path: string, required: RouteClass, handler: CloudRouteHandler): void =>
    registry.register({ method, path, class: required }, handler);

  const pageLimit = options.boardPageLimit ?? DEFAULT_BOARD_PAGE_LIMIT;
  if (has(CLOUD_CAPABILITIES.boardCoordination)) {
    mount('GET', BYOK_BOARD_PATH, 'device', boardListHandler({ ...device, pageLimit }));
    mount('POST', BYOK_BOARD_CLAIM_ROUTE, 'device', boardClaimHandler(device));
    mount('POST', BYOK_BOARD_UNCLAIM_ROUTE, 'device', boardUnclaimHandler(device));
    mount('POST', BYOK_BOARD_STATUS_ROUTE, 'device', boardStatusHandler(device));
  }
  if (has(CLOUD_CAPABILITIES.boardSse)) {
    mount('GET', BYOK_BOARD_STREAM_PATH, 'device', boardStreamHandler({
      ...device,
      pageLimit,
      queryIntervalMs: options.boardStreamQueryIntervalMs ?? DEFAULT_BOARD_STREAM_QUERY_INTERVAL_MS,
      heartbeatIntervalMs: options.boardStreamHeartbeatIntervalMs ?? DEFAULT_BOARD_STREAM_HEARTBEAT_INTERVAL_MS,
      reconciliationIntervalMs: options.boardStreamReconciliationIntervalMs ?? DEFAULT_BOARD_STREAM_RECONCILIATION_INTERVAL_MS,
    }));
  }
  if (has(CLOUD_CAPABILITIES.presenceHints)) {
    mount('PUT', BYOK_PRESENCE_PATH, 'device', presencePublishHandler({
      ...device,
      ttlMs: options.presenceTtlMs ?? DEFAULT_PRESENCE_TTL_MS,
      minimumIntervalMs: options.presenceMinimumIntervalMs ?? DEFAULT_PRESENCE_MINIMUM_INTERVAL_MS,
      detailMaxBytes: options.presenceDetailMaxBytes ?? DEFAULT_PRESENCE_DETAIL_MAX_BYTES,
    }));
  }

  const { truthCommitter: truth, truthObjectDownloads: objectDownloads } = options;
  if (truth !== undefined && objectDownloads !== undefined && has(CLOUD_CAPABILITIES.truthRecords)) {
    const records = { proof, truth, objectDownloads, maxRequestBytes: options.maxTruthRequestBytes ?? DEFAULT_MAX_TRUTH_REQUEST_BYTES };
    mount('GET', BYOK_RECORDS_PATH, 'proof', truthManifestHandler(records));
    mount('GET', BYOK_RECORD_ROUTE, 'proof', truthGetHandler(records));
    mount('PUT', BYOK_RECORD_ROUTE, 'proof', truthPutHandler(records));
  }
  if (stores.e2eeMember !== undefined && has(CLOUD_CAPABILITIES.e2eeMember)) {
    const members = { proof, device, context: deps.members, maxRequestBytes: options.maxE2eeRequestBytes ?? DEFAULT_MAX_E2EE_REQUEST_BYTES };
    mount('POST', MEMBER_KEY_PATH, 'proof', e2eeMemberKeyRegisterHandler(members));
    mount('POST', CHAIN_PATH, 'proof', e2eeMemberChainAppendHandler(members));
    mount('POST', KEY_PACKAGES_PATH, 'proof', e2eeScopeKeyPackagePutHandler(members));
    mount('GET', CHAIN_PATH, 'device', e2eeMemberChainReadHandler(members));
    mount('GET', KEY_PACKAGES_PATH, 'device', e2eeScopeKeyPackageReadHandler(members));
    mount('GET', PAIRING_MAC_PATH, 'device', e2eePairingMacReadHandler(members));
  }

  const maxBlobSizeBytes = options.maxBlobSizeBytes ?? DEFAULT_MAX_BLOB_BYTES;
  if (has(CLOUD_CAPABILITIES.blobsPresigned)) {
    const blobs = { ...device, maxBlobSizeBytes };
    mount('POST', BYOK_BLOBS_PATH, 'device', createBlobHandler(blobs));
    mount('POST', BYOK_BLOB_FINALIZE_ROUTE, 'device', finalizeBlobHandler(blobs));
    mount('GET', BYOK_BLOB_URL_ROUTE, 'device', blobDownloadUrlHandler(blobs));
  }
  const { blobContentProxy: contentProxy } = options;
  if (contentProxy !== undefined && has(CLOUD_CAPABILITIES.blobsContentProxy)) {
    const content = { contentProxy, maxUploadBytes: maxBlobSizeBytes };
    mount('PUT', BYOK_BLOB_CONTENT_ROUTE, 'presigned', blobUploadContentHandler(content));
    mount('GET', BYOK_BLOB_CONTENT_ROUTE, 'presigned', blobDownloadContentHandler(content));
  }
}
