import { createWebCrypto } from '@byok-sdk/host';
import { capabilityDeclarationForPorts } from '../../../../host/src/capabilities.js';
import type { ConformanceHostOptions } from '@byok-sdk/conformance';
import type { Clock } from '../../stores.js';
import type { ByokPool } from '../../pool';
import { createPostgresCoreStores } from '../../stores/core/index';
import { createPostgresCloudStores } from '../../stores/index';
import { PostgresProofReceiptRetentionAuthority } from '../../stores/proof-receipts';
import { createObjectStorageScope } from './dataplane';

/** The Host options of the whole Postgres composition over an already migrated pool. */
export async function postgresHost(pool: ByokPool, clock: Clock): Promise<ConformanceHostOptions> {
  const crypto = createWebCrypto();
  const objectStorage = (await createObjectStorageScope()).config;
  const cloud = await createPostgresCloudStores({ rateLimit: { tokensPerSecond: 1_000, burst: 1_000 }, pool, clock, crypto, objectStorage });
  return {
    core: createPostgresCoreStores({ pool, clock, objectStorage }),
    cloud,
    proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(pool) },
    capabilities: capabilityDeclarationForPorts({ cloud }),
    clock,
    crypto,
  };
}
