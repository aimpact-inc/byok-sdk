import { fileURLToPath } from 'node:url';
import {
  App,
  type AppOptions,
  Runs,
  createWebCrypto,
} from '@byok-sdk/host';
import { capabilityDeclarationForPorts } from '../../../../host/src/capabilities.js';
import { type TenantId, installationId, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../../clock.js';
import { afterEach } from 'vitest';
import { migrate } from '../../migrate';
import type { ByokPool } from '../../pool';
import { createPostgresCoreStores } from '../../stores/core/index';
import { createPostgresCloudStores, PostgresE2eeMemberStore } from '../../stores/index';
import { PostgresProofReceiptRetentionAuthority } from '../../stores/proof-receipts';
import { PostgresRunStore } from '../../stores/runs';
import { createDataplaneScope, createObjectStorageScope, type DataplaneScope } from './dataplane';

export const TENANT_A = tenantId('tenant-a');
export const TENANT_B = tenantId('tenant-b');

const DEPLOY_SQL = fileURLToPath(new URL('../../../../../deploy/sql', import.meta.url));

const open: DataplaneScope[] = [];
afterEach(async () => {
  for (const scope of open.splice(0)) await scope.dispose();
});

/** The receipt that a shred of a scope leaves for an operator. No store reads it. */
export async function shredReceipt(pool: ByokPool, tenant: TenantId, scopeId: string): Promise<string | undefined> {
  const { rows } = await pool.query<{ body: string }>(
    'SELECT body FROM device_request_receipts WHERE tenant_id = $1 AND key = $2', [tenant, `e2ee-scope-shred:${scopeId}`],
  );
  return rows[0]?.body;
}

/**
 * The Postgres composition that opted in to `e2eeMember`, in a schema of its
 * own that goes when the case ends. `compose` builds an `App` over it.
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
  const runs = new Runs(new PostgresRunStore(scope.pool, clock), { devices: stores.devices, drafts: stores.agentMessageDraft, board: core.board });
  const hashToken = async (token: string): Promise<Uint8Array> =>
    new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  /** An access token of a device that never paired through the route. */
  const tokenFor = async (tenant: TenantId, deviceId: string): Promise<string> => {
    const token = crypto.randomToken(32);
    const nowMs = BigInt(clock.now().getTime());
    const stored = await stores.devices.putToken(tenant, installationId(deviceId), { hash: await hashToken(token), expiresAt: nowMs + 60_000n }, nowMs);
    if (!stored) throw new Error(`device ${deviceId} is not active in ${tenant}`);
    return token;
  };
  const compose = (overrides: Partial<AppOptions> = {}): App => new App({
    runs,
    core,
    stores,
    proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(scope.pool) },
    longPollHoldMs: 0,
    crypto,
    clock,
    capabilities: capabilityDeclarationForPorts({ stores }),
    ...overrides,
  });
  return { pool: scope.pool, clock, crypto, core, store, stores, storesWithoutMember, runs, tokenFor, compose };
}
