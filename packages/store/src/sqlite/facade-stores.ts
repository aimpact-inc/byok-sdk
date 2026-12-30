import { type TenantId, tenantId } from '@byok-sdk/kernel';
import type { CloudCrypto } from '../crypto/port.js';
import type { EmbeddedBlobAccess } from '../embedded-blob-access.js';
import type { ProofReceiptRetentionAuthority } from '../maintenance.js';
import type { PresenceStore } from '../presence.js';
import { RateLimiter, createCountingInboundRateLimiter, type InboundRateLimiterCounters, type RateLimiterOptions } from '../rate-limiter.js';
import type { Clock, CoreStores } from '../stores.js';
import type { BlobContentProxy, CloudStores } from '../stores/ports.js';
import type { DeviceDigestFn } from '../stores/sqlite/device-directory.js';
import { createSqliteEmbeddedStores, type ByokServerStorage } from '../stores/sqlite/index.js';
import type { SqliteRunStore } from '../stores/sqlite/runs.js';

/**
 * Real time, deliberately: a daemon compares the `expiresAt`
 * it is handed against its own wall clock, so a frozen clock would make every
 * minted token look expired.
 */
function systemClock(): Clock {
  return { now: () => new Date() };
}

/**
 * The one tenant of a Host on SQLite. The id comes from `productId`, so a device that pairs with this Host can only
 * land in it.
 */
export function serverTenantId(productId: string): TenantId {
  return tenantId(`product:${productId}`);
}

export interface FacadeStoreComposition {
  readonly core: CoreStores;
  readonly cloud: CloudStores;
  readonly blobContentProxy: BlobContentProxy;
  readonly embeddedBlobs: EmbeddedBlobAccess;
  readonly proofReceiptAuthority: ProofReceiptRetentionAuthority;
  readonly clock: Clock;
  readonly crypto: CloudCrypto;
  readonly counters: InboundRateLimiterCounters;
  readonly runs: SqliteRunStore;
  /** Keeps what the device said last about itself for one more TTL. Without anything, the device is online. */
  readonly renewPresence: (tenant: TenantId, deviceId: string) => Promise<void>;
  close(): Promise<void>;
}

export interface FacadeStoreOptions {
  readonly tenant: TenantId;
  readonly maxBlobSizeBytes: number;
  readonly storage: ByokServerStorage;
  readonly crypto: CloudCrypto;
  readonly blobContentPath?: (blobId: string) => string;
  readonly deviceDigest?: DeviceDigestFn;
  readonly rateLimit?: RateLimiterOptions;
  /** One TTL for heartbeat and authenticated transport observations. */
  readonly presenceTtlMs: number;
  /** Fired once per rate-limit EPISODE, not per refused envelope. */
  readonly onRateLimited: (deviceId: string, at: string) => void;
}

export function composeFacadeStores(options: FacadeStoreOptions): FacadeStoreComposition {
  const clock = systemClock();
  const { crypto } = options;
  // It can refuse its options, so it comes before the file is open.
  const limiter = new RateLimiter(options.rateLimit);
  const sqlite = createSqliteEmbeddedStores(
    options.storage,
    {
      clock,
      crypto,
      ...(options.blobContentPath === undefined ? {} : { blobContentPath: options.blobContentPath }),
      ...(options.deviceDigest === undefined ? {} : { deviceDigest: options.deviceDigest }),
    },
  );
  const { core, cloud: stores, embeddedBlobs, blobContentProxy } = sqlite;

  const rateLimiter = createCountingInboundRateLimiter(limiter, options.onRateLimited);
  const presence = serialPresence(core.presence, options.presenceTtlMs);
  // Blob uploads reserve against the tenant's storage entitlement (`quota`), so
  // a composition that never writes one has working coordination and 4xx blob
  // routes. The embedded server has exactly one tenant and one configured
  // ceiling, so the entitlement is that ceiling — there is no second party here
  // to negotiate one.
  void core.quota.writeEntitlement(options.tenant, {
    version: 1n,
    hardLimitBytes: BigInt(options.maxBlobSizeBytes) * 1024n,
    maxObjectBytes: BigInt(options.maxBlobSizeBytes),
    maxInlineBytes: BigInt(options.maxBlobSizeBytes),
  });

  return {
    core: { ...core, presence },
    cloud: { ...stores, rateLimiter: rateLimiter.limiter },
    blobContentProxy,
    embeddedBlobs,
    proofReceiptAuthority: sqlite.proofReceiptAuthority,
    clock,
    crypto,
    counters: rateLimiter.counters,
    runs: sqlite.runs,
    renewPresence: presence.renew,
    close: () => sqlite.close(),
  };
}

interface LeasedPresence extends PresenceStore {
  renew(tenant: TenantId, deviceId: string): Promise<void>;
}

/**
 * One store, with per-device write exclusion shared by heartbeat and transport.
 * A renewal reads and republishes live discovery facts, so that pair must not
 * overwrite a heartbeat that committed between them. Only in-flight barriers
 * live here; the inner core store owns every presence fact and expiry decision.
 */
function serialPresence(inner: PresenceStore, ttlMs: number): LeasedPresence {
  const pending = new Map<string, Promise<void>>();
  async function write<T>(tenant: TenantId, deviceId: string, operation: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([tenant, deviceId]);
    const previous = pending.get(key);
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    pending.set(key, done);
    if (previous !== undefined) await previous;
    try {
      return await operation();
    } finally {
      release();
      if (pending.get(key) === done) pending.delete(key);
    }
  }
  return {
    read: (tenant, deviceId) => inner.read(tenant, deviceId),
    list: tenant => inner.list(tenant),
    collectExpired: (tenant, input) => inner.collectExpired(tenant, input),
    publish: (tenant, input) => write(tenant, input.deviceId, () => inner.publish(tenant, input)),
    deleteDevice: (tenant, deviceId) => write(tenant, deviceId, () => inner.deleteDevice(tenant, deviceId)),
    renew: (tenant, deviceId) => write(tenant, deviceId, async () => {
      const current = await inner.read(tenant, deviceId);
      await inner.publish(tenant, {
        ...current, deviceId, level: current?.level ?? 'online', ttlMs, minimumIntervalMs: 0,
      });
    }),
  };
}
