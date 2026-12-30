import { createWebCrypto } from '@byok-sdk/host';
import { openHost } from '../../../../conformance/src/cloud/host';
import type { Host } from '../../../../conformance/src/rules/app-device';
import type { ByokPool } from '../../pool';
import type { Clock } from '../../stores.js';
import { createPostgresCoreStores } from '../../stores/core/index';
import { createPostgresCloudStores } from '../../stores/index';
import { PostgresProofReceiptRetentionAuthority } from '../../stores/proof-receipts';
import { PostgresRunStore } from '../../stores/runs';
import type { ObjectStorageScope } from './dataplane';

/** A Host over every Postgres store, on a pool that the test owns. */
export async function openPostgresHost(
  pool: ByokPool,
  clock: Clock,
  objectStorage: ObjectStorageScope['config'],
  options: Parameters<typeof openHost>[2] = {},
): Promise<Host> {
  return openHost({
    store: new PostgresRunStore(pool, clock),
    core: createPostgresCoreStores({ pool, clock, objectStorage }),
    cloud: await createPostgresCloudStores({ rateLimit: { tokensPerSecond: 1_000, burst: 1_000 }, pool, clock, crypto: createWebCrypto(), objectStorage }),
    proofReceiptAuthority: new PostgresProofReceiptRetentionAuthority(pool),
    close: async () => undefined,
  }, clock, options);
}
