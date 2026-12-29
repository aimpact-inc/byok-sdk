/**
 * Postgres and the S3 endpoint of `docker-compose.test.yml`, for one run of a test file: a role of its own, with a schema for
 * the tables of the SDK and one for the scopes. Node migrates and provisions, and the Worker serves.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import pg from 'pg';
import { Views, personId } from '@byok-sdk/bot-collaboration/next';
import { DEFAULT_LIMITS } from '@byok-sdk/bot-collaboration/next/rules';
import type { TenantId } from '@byok-sdk/kernel';
import type { CoreStores } from '@byok-sdk/store';
import { type ByokPool, PostgresRunStore, createByokPool, createPostgresCoreStores } from '@byok-sdk/store/postgres';
import { migrate, migrationsDir } from '@byok-sdk/store/postgres/migrate';
import type { Env } from './env';
import { HostScopes, type ScopeBot, type ScopeConfig, hostScopeDdl } from './host-scopes';
import { provisionScope } from './operator-provision';

/** With `1`, a missing service is an error. CI sets it, so that no suite is skipped there without a word. */
export const REQUIRE_ENV = 'BYOK_REQUIRE_WORKER_DATAPLANE';
export const POSTGRES_URL = process.env.BYOK_TEST_POSTGRES_URL || undefined;
export const S3_ENDPOINT = process.env.BYOK_TEST_S3_ENDPOINT || undefined;

export const OWNER = personId('owner');
/** The runtime of the stub device. */
export const HARNESS = 'pi';
export const configOf = (...bots: readonly ScopeBot[]): ScopeConfig => ({ model: { id: 'default', harness: HARNESS }, limits: DEFAULT_LIMITS, bots });
export const botOf = (id: string, device: string | null = null): ScopeBot => ({ id, name: `Bot ${id}`, instructions: 'Be short.', device });

/** They are the same in the whole run: the token of a device from one instance is good for the next one. */
const TOKEN_SECRET = randomBytes(32).toString('hex');
export const ADMIN_TOKEN = randomBytes(24).toString('hex');

export interface Substrate {
  /** As the role of the run. */
  readonly connectionString: string;
  readonly sdkSchema: string;
  readonly hostSchema: string;
  readonly pool: ByokPool;
  readonly core: CoreStores;
  readonly scopes: HostScopes;
  readonly views: Views;
  /** Writes the row of a scope and returns the new token of its owner. */
  provision(tenant: TenantId, config: ScopeConfig): Promise<string>;
  /** Makes the bucket of the run. What it returns reads an object from S3 itself, by its SHA-256. */
  openObjects(): Promise<(tenant: TenantId, sha256: string) => Promise<Buffer>>;
  dispose(): Promise<void>;
}

/** The variables of the Worker, without its bindings. */
export function varsOf({ sdkSchema, hostSchema }: Pick<Substrate, 'sdkSchema' | 'hostSchema'>): Omit<Env, 'BYOK_PG' | 'HOST_CLOCK'> {
  const { endpoint, bucket, region, accessKeyId, secretAccessKey } = s3(sdkSchema);
  return {
    HOST_SCHEMA: hostSchema, BYOK_TOKEN_SECRET: TOKEN_SECRET, HOST_ADMIN_TOKEN: ADMIN_TOKEN, BYOK_S3_ENDPOINT: endpoint, BYOK_S3_BUCKET: bucket,
    BYOK_S3_REGION: region, BYOK_S3_ACCESS_KEY_ID: accessKeyId, BYOK_S3_SECRET_ACCESS_KEY: secretAccessKey,
  };
}

/** The SeaweedFS of the compose file stands in for the S3 endpoint of R2. */
function s3(seed: string) {
  return {
    endpoint: S3_ENDPOINT ?? 'http://127.0.0.1:1', bucket: `hw-${createHash('sha256').update(seed).digest('hex').slice(0, 20)}`,
    accessKeyId: 'byokminio', secretAccessKey: 'byokminio', region: 'us-east-1',
  };
}

const clock = { now: () => new Date() };
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export async function openSubstrate(): Promise<Substrate> {
  if (POSTGRES_URL === undefined) throw new Error('BYOK_TEST_POSTGRES_URL is not set');
  const nonce = randomUUID().replaceAll('-', '').slice(0, 20);
  const role = `hw_role_${nonce}`, sdkSchema = `hw_sdk_${nonce}`, hostSchema = `hw_host_${nonce}`;
  const url = new URL(POSTGRES_URL);
  const database = url.pathname.slice(1);
  const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 1 });
  await admin.query(`CREATE ROLE ${quote(role)} LOGIN PASSWORD '${role}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
  for (const schema of [sdkSchema, hostSchema]) await admin.query(`CREATE SCHEMA ${quote(schema)} AUTHORIZATION ${quote(role)}`);
  await admin.query(`ALTER ROLE ${quote(role)} IN DATABASE ${quote(database)} SET search_path TO ${quote(sdkSchema)}, public`);
  url.username = role;
  url.password = role;
  const connectionString = url.toString();
  const pool = createByokPool({ connectionString, max: 4 });
  const dispose = async () => {
    await pool.end().catch(() => {});
    for (const schema of [sdkSchema, hostSchema]) await admin.query(`DROP SCHEMA IF EXISTS ${quote(schema)} CASCADE`);
    await admin.query(`ALTER ROLE ${quote(role)} IN DATABASE ${quote(database)} RESET ALL`);
    await admin.query(`DROP ROLE IF EXISTS ${quote(role)}`);
    await admin.end();
  };
  try {
    await migrate(pool, migrationsDir());
    await pool.query(hostScopeDdl(hostSchema));
  } catch (error) {
    await dispose();
    throw error;
  }
  const core = createPostgresCoreStores({ pool, clock, objectStorage: { ...s3(sdkSchema), signingClock: clock } });
  const scopes = new HostScopes(pool, hostSchema);
  return {
    connectionString, sdkSchema, hostSchema, pool, core, scopes, dispose,
    views: new Views(new PostgresRunStore(pool, clock)),
    provision: (tenant, config) => provisionScope(core.quota, scopes, { tenant, owner: OWNER, config }),
    async openObjects() {
      const { endpoint, bucket, accessKeyId, secretAccessKey, region } = s3(sdkSchema);
      // The signer that the store package has itself, so the example needs no dependency of its own.
      const storePackage = createRequire(import.meta.url).resolve('@byok-sdk/store/package.json');
      const { AwsClient } = createRequire(storePackage)('aws4fetch') as {
        AwsClient: new (options: Record<string, unknown>) => { fetch(url: string, init?: RequestInit): Promise<Response> };
      };
      const client = new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3', retries: 0 });
      const send = async (route: string, init?: RequestInit) => {
        const response = await client.fetch(`${endpoint}/${bucket}${route}`, init);
        if (!response.ok) throw new Error(`S3 ${route || bucket}: HTTP ${response.status} ${await response.text()}`);
        return Buffer.from(await response.arrayBuffer());
      };
      await send('', { method: 'PUT' });
      return (tenant, sha256) => send(`/tenants/${tenant}/objects/sha256/${sha256}`);
    },
  };
}

/** Asks `check` again and again until it returns something other than `undefined`. At the end it throws the last error. */
export async function until<T>(check: () => Promise<T | undefined>, timeoutMs = 60_000, intervalMs = 250): Promise<T> {
  let last: unknown;
  for (const deadline = Date.now() + timeoutMs; ;) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw last instanceof Error ? last : new Error('until: timed out');
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
