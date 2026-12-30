import { App, type AppOptions, type AgentMessageConsumers, Runs, createHmacTokenSigner, createWebCrypto } from '@byok-sdk/host';
import { type ByokPool, createByokPool } from '../../pool.js';
import { createPostgresCoreStores } from '../../stores/core/index.js';
import { createPostgresCloudStores } from '../../stores/index.js';
import { PostgresProofReceiptRetentionAuthority } from '../../stores/proof-receipts.js';
import { PostgresRunStore } from '../../stores/runs.js';
import type { Clock } from '../../stores.js';

export interface HostEnv {
  readonly BYOK_PG: { readonly connectionString: string };
  readonly BYOK_S3_ENDPOINT: string;
  readonly BYOK_S3_BUCKET: string;
  readonly BYOK_S3_ACCESS_KEY_ID: string;
  readonly BYOK_S3_SECRET_ACCESS_KEY: string;
  readonly BYOK_S3_REGION: string;
}

export interface HostHooks extends Partial<Pick<AppOptions, 'observer' | 'rereadMs'>> {
  readonly agentMessage?: AgentMessageConsumers;
}

/** Wall time: these fixtures assert delivery and durability, not TTL edges. */
export const clock: Clock = { now: () => new Date() };
export const now = (): bigint => BigInt(Date.now());

/** A pool cannot outlive its invocation, so each one opens its own and ends it. */
export const openPool = (env: HostEnv): ByokPool => createByokPool({ connectionString: env.BYOK_PG.connectionString });

/** A Host for many tenants. */
export async function openWorkerHost(env: HostEnv, pool: ByokPool, tokenSecret: Uint8Array, { agentMessage, ...options }: HostHooks = {}) {
  const crypto = createWebCrypto();
  const objectStorage = {
    endpoint: env.BYOK_S3_ENDPOINT,
    bucket: env.BYOK_S3_BUCKET,
    accessKeyId: env.BYOK_S3_ACCESS_KEY_ID,
    secretAccessKey: env.BYOK_S3_SECRET_ACCESS_KEY,
    region: env.BYOK_S3_REGION,
    signingClock: clock,
  };
  const core = createPostgresCoreStores({ pool, clock, objectStorage });
  const stores = await createPostgresCloudStores({ rateLimit: { tokensPerSecond: 1_000, burst: 1_000 }, pool, clock, crypto, objectStorage });
  const store = new PostgresRunStore(pool, clock);
  const runs = new Runs(store, {
    devices: stores.devices,
    drafts: stores.agentMessageDraft,
    board: core.board,
    ...(agentMessage === undefined ? {} : { agentMessage }),
  });
  const app = new App({
    runs, core, stores, crypto, clock,
    tokenSigner: createHmacTokenSigner(tokenSecret, clock),
    proofReceiptRetention: { authority: new PostgresProofReceiptRetentionAuthority(pool) },
    ...options,
  });
  return { app, runs, core, store };
}
