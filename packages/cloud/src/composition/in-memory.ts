/**
 * The in-memory composition: core's reference stores plus cloud's, wired into
 * a working {@link ByokCloud}.
 *
 * This is what the handler suites and the client-side end-to-end test run
 * against, and it is the honest demonstration of the S3 claim — the daemon
 * cannot tell this from `@byok-sdk/server`, and nothing in the path needs a
 * database to prove it.
 */
import {
  createInMemoryCoreStores,
  type CapabilityDeclaration,
  type Clock,
  type CoreStores,
} from '@byok-sdk/core';
import { createHmacTokenSigner, type TokenSigner } from '../auth/tokens.js';
import { CLOUD_CAPABILITIES, capabilityDeclarationForPorts, declares } from '../capabilities.js';
import { createWebCrypto } from '../crypto/web-crypto.js';
import type { CloudCrypto } from '../crypto/port.js';
import { createByokCloud, type ByokCloud, type ByokCloudOptions } from '../cloud.js';
import { createInMemoryCloudStores, createInMemoryBlobBytes } from '../stores/in-memory/index.js';
import type { MailboxWake } from '../mailbox-wake.js';
import type { ProofReceiptRetentionOptions } from '../maintenance.js';
import { createInProcessMailboxWake } from '../stores/in-memory/mailbox-wake.js';
import type { BlobContentProxy, CloudStores } from '../stores/ports.js';
import type { TruthCommitter, TruthObjectDownloads } from '../truth/contract.js';
import type {
  AgentMemoryProjectionAuthorizer,
  AgentMemoryProjectionStore,
} from '../agent-memory-projection.js';

const TOKEN_SECRET_BYTES = 32;

/**
 * Real time by default, deliberately.
 *
 * Core's in-memory reference defaults to a FROZEN clock so TTL conformance is
 * deterministic. A composition serving a real daemon cannot: the daemon
 * compares the `expiresAt` it is handed against its own wall clock and would
 * treat every token from a clock stuck in the past as already expired. A test
 * that needs deterministic TTLs injects a mutable clock here instead.
 */
function systemClock(): Clock {
  return { now: () => new Date() };
}

export interface InMemoryByokCloudOptions {
  readonly clock?: Clock;
  readonly crypto?: CloudCrypto;
  readonly tokenSigner?: TokenSigner;
  readonly capabilities?: CapabilityDeclaration;
  readonly operatorId?: string;
  /** Single-product instance authority; absent leaves the device row as the whole product authority. */
  readonly instanceProductId?: string;
  readonly maxBlobSizeBytes?: number;
  readonly longPollHoldMs?: number;
  readonly mailboxWake?: MailboxWake;
  readonly eventsPageLimit?: number;
  readonly accessTokenTtlSeconds?: number;
  readonly boardPageLimit?: number;
  readonly boardStreamQueryIntervalMs?: number;
  readonly boardStreamHeartbeatIntervalMs?: number;
  readonly boardStreamReconciliationIntervalMs?: number;
  readonly boardChannelMaxBytes?: number;
  readonly boardTitleMaxBytes?: number;
  readonly presenceTtlMs?: number;
  readonly presenceMinimumIntervalMs?: number;
  readonly presenceDetailMaxBytes?: number;
  readonly activityMaxEvents?: number;
  readonly activityMaxBytes?: number;
  readonly activityCapacity?: number;
  readonly activityTtlMs?: number;
  /** Test/host supplied atomic truth authority; never synthesized from sequential stores. */
  readonly truthCommitter?: TruthCommitter;
  readonly truthObjectDownloads?: TruthObjectDownloads;
  readonly maxTruthRequestBytes?: number;
  readonly agentMessage?: ByokCloudOptions['agentMessage'];
  /** Post-commit relay; absent means nothing is watching. */
  readonly observer?: ByokCloudOptions['observer'];
  /** Unauthenticated-route admission; absent means no limit. */
  readonly publicRouteLimiter?: ByokCloudOptions['publicRouteLimiter'];
  readonly agentMemoryProjectionAuthorizer?: AgentMemoryProjectionAuthorizer;
  readonly agentMemoryProjectionStore?: AgentMemoryProjectionStore;
  /** Adds `stores.e2eeMember` and declares `e2ee.member` (see `createInMemoryCloudStores`). */
  readonly e2eeMember?: boolean;
}

export interface InMemoryByokCloud {
  readonly mailboxWake: MailboxWake;
  readonly cloud: ByokCloud;
  /** The naked stores, for a host that wants to inspect or seed state directly. */
  readonly core: CoreStores;
  readonly stores: CloudStores;
  /** The byte proxy the two `/content` routes were mounted on. */
  readonly blobContentProxy: BlobContentProxy;
  /** The retention the composition passed to `createByokCloud`, for a test that builds a second cloud on these stores. */
  readonly proofReceiptRetention: ProofReceiptRetentionOptions;
  readonly clock: Clock;
  readonly crypto: CloudCrypto;
}

export function createInMemoryByokCloud(options: InMemoryByokCloudOptions = {}): InMemoryByokCloud {
  const clock = options.clock ?? systemClock();
  const crypto = options.crypto ?? createWebCrypto();
  const objectBytes = createInMemoryBlobBytes(clock, crypto);
  const core = createInMemoryCoreStores({ clock, objectBytes }).stores;
  const { stores, blobContentProxy, proofReceiptAuthority } = createInMemoryCloudStores(
    clock,
    crypto,
    core.objects,
    core.mailbox,
    core.presence,
    objectBytes,
    undefined,
    { e2eeMember: options.e2eeMember === true },
  );
  const proofReceiptRetention = { authority: proofReceiptAuthority };
  const tokenSigner =
    options.tokenSigner ??
    createHmacTokenSigner(globalThis.crypto.getRandomValues(new Uint8Array(TOKEN_SECRET_BYTES)), clock);

  const mailboxWake = options.mailboxWake ?? createInProcessMailboxWake();
  // The default declaration is derived from the ports this composition holds.
  const capabilities = options.capabilities ?? capabilityDeclarationForPorts({ ...options, blobContentProxy, cloud: stores });
  const cloud = createByokCloud({
    mailboxWake,
    core,
    cloud: stores,
    proofReceiptRetention,
    // This composition has nowhere else to put bytes and owns its proxy, so it
    // supplies it whenever the declaration names `blobs.contentproxy`.
    ...(declares(capabilities, CLOUD_CAPABILITIES.blobsContentProxy) ? { blobContentProxy } : {}),
    crypto,
    tokenSigner,
    clock,
    capabilities,
    ...(options.truthCommitter === undefined ? {} : { truthCommitter: options.truthCommitter }),
    ...(options.truthObjectDownloads === undefined
      ? {}
      : { truthObjectDownloads: options.truthObjectDownloads }),
    ...(options.operatorId !== undefined ? { operatorId: options.operatorId } : {}),
    ...(options.instanceProductId === undefined
      ? {}
      : { instanceProductId: options.instanceProductId }),
    ...(options.agentMessage === undefined ? {} : { agentMessage: options.agentMessage }),
    ...(options.observer === undefined ? {} : { observer: options.observer }),
    ...(options.publicRouteLimiter === undefined ? {} : { publicRouteLimiter: options.publicRouteLimiter }),
    ...(options.agentMemoryProjectionAuthorizer === undefined
      ? {}
      : { agentMemoryProjectionAuthorizer: options.agentMemoryProjectionAuthorizer }),
    ...(options.agentMemoryProjectionStore === undefined
      ? {}
      : { agentMemoryProjectionStore: options.agentMemoryProjectionStore }),
    ...(options.maxBlobSizeBytes !== undefined ? { maxBlobSizeBytes: options.maxBlobSizeBytes } : {}),
    ...(options.longPollHoldMs !== undefined ? { longPollHoldMs: options.longPollHoldMs } : {}),
    ...(options.eventsPageLimit !== undefined ? { eventsPageLimit: options.eventsPageLimit } : {}),
    ...(options.accessTokenTtlSeconds !== undefined
      ? { accessTokenTtlSeconds: options.accessTokenTtlSeconds }
      : {}),
    ...(options.boardPageLimit === undefined ? {} : { boardPageLimit: options.boardPageLimit }),
    ...(options.boardStreamQueryIntervalMs === undefined
      ? {}
      : { boardStreamQueryIntervalMs: options.boardStreamQueryIntervalMs }),
    ...(options.boardStreamHeartbeatIntervalMs === undefined
      ? {}
      : { boardStreamHeartbeatIntervalMs: options.boardStreamHeartbeatIntervalMs }),
    ...(options.boardStreamReconciliationIntervalMs === undefined
      ? {}
      : { boardStreamReconciliationIntervalMs: options.boardStreamReconciliationIntervalMs }),
    ...(options.boardChannelMaxBytes === undefined
      ? {}
      : { boardChannelMaxBytes: options.boardChannelMaxBytes }),
    ...(options.boardTitleMaxBytes === undefined
      ? {}
      : { boardTitleMaxBytes: options.boardTitleMaxBytes }),
    ...(options.presenceTtlMs === undefined ? {} : { presenceTtlMs: options.presenceTtlMs }),
    ...(options.presenceMinimumIntervalMs === undefined
      ? {}
      : { presenceMinimumIntervalMs: options.presenceMinimumIntervalMs }),
    ...(options.presenceDetailMaxBytes === undefined
      ? {}
      : { presenceDetailMaxBytes: options.presenceDetailMaxBytes }),
    ...(options.activityMaxEvents === undefined ? {} : { activityMaxEvents: options.activityMaxEvents }),
    ...(options.activityMaxBytes === undefined ? {} : { activityMaxBytes: options.activityMaxBytes }),
    ...(options.activityCapacity === undefined ? {} : { activityCapacity: options.activityCapacity }),
    ...(options.activityTtlMs === undefined ? {} : { activityTtlMs: options.activityTtlMs }),
    ...(options.maxTruthRequestBytes === undefined
      ? {}
      : { maxTruthRequestBytes: options.maxTruthRequestBytes }),
  });

  return { cloud, core, stores, blobContentProxy, proofReceiptRetention, clock, crypto, mailboxWake };
}
