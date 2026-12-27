import { fileURLToPath } from 'node:url';
import {
  type ByokCloud,
  type ByokCloudOptions,
  createByokCloud,
  createHmacTokenSigner,
  createWebCrypto,
} from '@byok-sdk/host';
import { capabilityDeclarationForPorts } from '../../../../host/src/capabilities.js';
import { createInProcessMailboxWake } from '../../stores/in-process-wake.js';
import { tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../../clock.js';
import { afterEach } from 'vitest';
import { migrate } from '../../migrate';
import { createPostgresCoreStores } from '../../stores/core/index';
import { createPostgresCloudStores, PostgresE2eeMemberStore } from '../../stores/index';
import { PostgresProofReceiptRetentionAuthority } from '../../stores/proof-receipts';
import { createDataplaneScope, createObjectStorageScope, type DataplaneScope } from './dataplane';

export const TENANT_A = tenantId('tenant-a');
export const TENANT_B = tenantId('tenant-b');

const DEPLOY_SQL = fileURLToPath(new URL('../../../../../deploy/sql', import.meta.url));

const open: DataplaneScope[] = [];
afterEach(async () => {
  for (const scope of open.splice(0)) await scope.dispose();
});

/**
 * The Postgres composition that opted in to `e2eeMember`, in a schema of its
 * own that goes when the case ends. `compose` builds a cloud over it.
 */
export async function createE2eeComposition(clock = createMutableClock()) {
  const scope = await createDataplaneScope();
  open.push(scope);
  await migrate(scope.pool, DEPLOY_SQL);
  const crypto = createWebCrypto();
  const objectStorage = (await createObjectStorageScope()).config;
  const core = createPostgresCoreStores({ pool: scope.pool, clock, objectStorage });
  const { e2eeMember, ...storesWithoutMember } = await createPostgresCloudStores({
    rateLimit: { tokensPerSecond: 1_000, burst: 1_000 }, pool: scope.pool, clock, crypto, objectStorage, e2eeMember: true,
  });
  const store = e2eeMember as PostgresE2eeMemberStore;
  const stores = { ...storesWithoutMember, e2eeMember: store };
  const compose = (overrides: Partial<ByokCloudOptions> = {}): ByokCloud => createByokCloud({
    proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(scope.pool) },
    core,
    cloud: stores,
    mailboxWake: createInProcessMailboxWake(),
    crypto,
    tokenSigner: createHmacTokenSigner(new Uint8Array(32).fill(7), clock),
    clock,
    capabilities: capabilityDeclarationForPorts({ cloud: stores }),
    ...overrides,
  });
  return { pool: scope.pool, clock, crypto, core, store, stores, storesWithoutMember, compose };
}
