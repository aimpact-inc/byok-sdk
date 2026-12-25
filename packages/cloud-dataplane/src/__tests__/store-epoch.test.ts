/**
 * The store wire-epoch fence on the Worker-loadable cloud composition (#1757
 * D-7, #3524 Step 3). Wire v9 starts on a fresh empty database:
 * `0001_schema.sql` refuses any schema that already holds relations, writes
 * `byok_wire_epoch`, and `createPostgresCloudStores` refuses any epoch other
 * than `PROTOCOL_VERSION`.
 *
 * Two layers: a substrate-free one over a recording pool stand-in, which pins
 * the typed refusal and the read-only SQL and runs everywhere; and a Postgres
 * one over the real `deploy/sql`, which skips without the dataplane substrate.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createWebCrypto } from '@byok-sdk/cloud';
import { createMutableClock } from '@byok-sdk/core';
import { PROTOCOL_VERSION } from '@byok-sdk/protocol';
import { migrate } from '../migrate';
import { createByokPool, type ByokPool } from '../pool';
import * as runtime from '../runtime';
import {
  createPostgresCloudStores,
  POSTGRES_STORE_EPOCH_UNSUPPORTED,
  PostgresStoreEpochUnsupportedError,
  type PostgresObjectStorageOptions,
} from '../stores/index';
import { createDataplaneScope, POSTGRES_URL, SKIP_DATAPLANE, SKIP_REASON } from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));

/** Constructing the blob store opens no connection, so a static config is enough for the fence. */
const OBJECT_STORAGE: PostgresObjectStorageOptions = {
  endpoint: 'http://127.0.0.1:9',
  bucket: 'byok-store-epoch',
  accessKeyId: 'unused',
  secretAccessKey: 'unused',
  region: 'us-east-1',
  signingClock: { now: () => new Date() },
};

/** A never-connected pool whose `query` answers the epoch reads: `undefined` is a database without the table. */
function epochPool(epoch: number | undefined): { readonly pool: ByokPool; readonly queries: string[] } {
  const queries: string[] = [];
  const pool = Object.assign(createByokPool({ connectionString: 'postgres://byok:byok@127.0.0.1:1/never_connected' }), {
    async query(sql: string) {
      queries.push(sql);
      return sql.includes('to_regclass') ? { rows: [{ present: epoch !== undefined }] } : { rows: [{ epoch }] };
    },
  }) as unknown as ByokPool;
  return { pool, queries };
}

const compose = (pool: ByokPool) =>
  createPostgresCloudStores({ rateLimit: { tokensPerSecond: 1_000, burst: 1_000 }, pool, clock: createMutableClock(), crypto: createWebCrypto(), objectStorage: OBJECT_STORAGE });

describe('store wire-epoch fence (substrate-free)', () => {
  it('is exported from the Worker runtime entry, and the factory has no synchronous form', () => {
    expect(runtime.PostgresStoreEpochUnsupportedError).toBe(PostgresStoreEpochUnsupportedError);
    expect(runtime.POSTGRES_STORE_EPOCH_UNSUPPORTED).toBe('POSTGRES_STORE_EPOCH_UNSUPPORTED');
    const pending = compose(epochPool(PROTOCOL_VERSION).pool);
    expect(pending).toBeInstanceOf(Promise);
    return pending;
  });

  it('returns the full composition over a database of this epoch, after read-only queries', async () => {
    const { pool, queries } = epochPool(PROTOCOL_VERSION);
    const stores = await compose(pool);
    expect(Object.keys(stores).sort()).toEqual([
      'agentMessageDraft', 'approvals', 'blobs', 'cancellations', 'dedup', 'devices', 'egress', 'nonces',
      'pairing', 'pairingCodes', 'proofReceipts', 'rateLimiter', 'receipts', 'steerRefusals', 'taskArchive', 'tasks',
    ]);
    for (const sql of queries) expect(sql.trimStart()).toMatch(/^SELECT /u);
  });

  it.each([
    ['no epoch table', undefined],
    ['an older epoch', PROTOCOL_VERSION - 1],
    ['a newer epoch', PROTOCOL_VERSION + 1],
  ])('refuses %s with the typed error and returns no stores', async (_label, epoch) => {
    const refusal = await compose(epochPool(epoch).pool).then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(PostgresStoreEpochUnsupportedError);
    expect(refusal).toMatchObject({ code: POSTGRES_STORE_EPOCH_UNSUPPORTED, requiredEpoch: PROTOCOL_VERSION });
    expect((refusal as PostgresStoreEpochUnsupportedError).foundEpoch).toBe(epoch);
  });
});

describe.skipIf(SKIP_DATAPLANE)(`store wire-epoch fence [postgres] — ${SKIP_REASON}`, () => {
  it('opens epoch 9 on a new empty database', async () => {
    const scope = await createDataplaneScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      expect((await scope.pool.query('SELECT epoch FROM byok_wire_epoch')).rows).toEqual([{ epoch: PROTOCOL_VERSION }]);
      expect((await compose(scope.pool)).steerRefusals).toBeDefined();
    } finally {
      await scope.dispose();
    }
  });

  it('refuses to migrate a pre-existing non-empty schema, changes nothing, and the composition refuses it', async () => {
    const scope = await createDataplaneScope();
    try {
      await scope.pool.query('CREATE TABLE legacy_table (id text PRIMARY KEY)');
      await scope.pool.query("INSERT INTO legacy_table (id) VALUES ('keep-me')");

      await expect(migrate(scope.pool, DEPLOY_SQL)).rejects.toThrow(
        '0001_schema: fresh empty database required; existing relation legacy_table',
      );
      expect((await scope.pool.query('SELECT id FROM legacy_table')).rows).toEqual([{ id: 'keep-me' }]);
      expect((await scope.pool.query('SELECT version FROM byok_schema_migration')).rows).toEqual([]);
      await expect(compose(scope.pool)).rejects.toMatchObject({
        code: POSTGRES_STORE_EPOCH_UNSUPPORTED,
        requiredEpoch: PROTOCOL_VERSION,
      });
    } finally {
      await scope.dispose();
    }
  });

  it('ignores unrelated schemas in a shared database while refusing pre-existing relations in the target schema', async () => {
    const scope = await createDataplaneScope();
    const other = `${scope.schema}_other`;
    const admin = createByokPool({ connectionString: POSTGRES_URL!, max: 1 });
    try {
      await admin.query(`CREATE SCHEMA "${other}" AUTHORIZATION "${scope.role}"`);
      await scope.pool.query(`CREATE TABLE "${other}".unrelated (k integer)`);
      await scope.pool.query(`INSERT INTO "${other}".unrelated VALUES (1)`);
      await scope.pool.query('CREATE TABLE host_partitioned (k integer NOT NULL) PARTITION BY LIST (k)');
      await scope.pool.query(`CREATE TABLE "${other}".leaf PARTITION OF host_partitioned FOR VALUES IN (1)`);

      await expect(migrate(scope.pool, DEPLOY_SQL)).rejects.toThrow(
        '0001_schema: fresh empty database required; existing relation host_partitioned',
      );
      await scope.pool.query('DROP TABLE host_partitioned CASCADE');
      await expect(migrate(scope.pool, DEPLOY_SQL)).resolves.toMatchObject({
        applied: ['0001_schema.sql'],
      });
      expect((await scope.pool.query('SELECT epoch FROM byok_wire_epoch')).rows).toEqual([{ epoch: PROTOCOL_VERSION }]);
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${other}" CASCADE`);
      await admin.end();
      await scope.dispose();
    }
  });
});
