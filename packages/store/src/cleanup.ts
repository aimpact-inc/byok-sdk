/**
 * What an operator does by hand for the objects of the Postgres and R2 composition.
 *
 * Postgres remains the manifest/accounting authority. R2 is touched only after
 * a durable `delete_pending` tombstone, and a missing object is an idempotent
 * DELETE replay — never evidence that a committed manifest was truthful.
 */
import { CloudCleanupError } from './maintenance-errors.js';
import type { ContentHash, TenantId } from '@byok-sdk/kernel';
import type { Clock } from './stores.js';
import type { Pool, PoolClient } from 'pg';
import type { ByokPool } from './pool.js';
import { assertByokPool } from './pool-brand.js';
import type { R2ObjectMaintenance } from './stores/r2-blobs.js';
import { settleDeletedObject } from './stores/core/object-gc.js';

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 1000;

export interface ObjectStorageReconcileResult {
  readonly objectsDeleted: bigint;
  readonly objectReleasedBytes: bigint;
  readonly orphanWitnessesCreated: bigint;
  readonly missingObjects: bigint;
  readonly shapeDrift: bigint;
  readonly invalidObjectKeys: bigint;
  readonly operationErrors: bigint;
}

export interface ObjectUsageRebuildResult {
  readonly committedObjectBytes: bigint;
  readonly objectCount: bigint;
  readonly updatedAt: string;
}

export interface PostgresCloudCleanupOptions {
  readonly pool: ByokPool;
  readonly clock: Clock;
  readonly objectStorage: R2ObjectMaintenance;
  readonly batchSize?: number;
}

interface ManifestMaintenanceRow {
  readonly hash: string;
  readonly byte_size: bigint;
  readonly state: string;
  readonly gc_accounted_bytes: bigint | null;
  readonly gc_accounted_object: boolean | null;
}

interface MutableCounts {
  objectsDeleted: bigint;
  objectReleasedBytes: bigint;
  orphanWitnessesCreated: bigint;
  missingObjects: bigint;
  shapeDrift: bigint;
  invalidObjectKeys: bigint;
  operationErrors: bigint;
}

export class PostgresCloudCleanup {
  readonly #pool: Pool;
  readonly #clock: Clock;
  readonly #objectStorage: R2ObjectMaintenance;
  readonly #batchSize: number;

  constructor(options: PostgresCloudCleanupOptions) {
    assertByokPool(options.pool, 'PostgresCloudCleanup');
    this.#pool = options.pool;
    this.#clock = options.clock;
    this.#objectStorage = options.objectStorage;
    this.#batchSize = assertBatchSize(options.batchSize ?? DEFAULT_BATCH_SIZE);
  }

  /** Reconcile manifest/R2 observations as an explicit operator action. */
  async reconcileObjectStorage(tenant: TenantId): Promise<ObjectStorageReconcileResult> {
    const client = await this.#pool.connect();
    try {
      const counts = emptyCounts();
      await this.#reconcileManifests(client, tenant, counts);
      await this.#reconcileR2(client, tenant, counts);
      return counts;
    } finally { client.release(); }
  }

  /**
   * Explicit recovery operation: rebuild object accounting from committed
   * Postgres manifests. Reconciliation must run first; R2 LIST is never used as
   * billing authority and inline usage is left untouched.
   */
  async rebuildObjectUsage(tenant: TenantId): Promise<ObjectUsageRebuildResult> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        'SELECT 1 FROM storage_usage WHERE tenant_id = $1 FOR UPDATE',
        [tenant],
      );
      if (locked.rowCount === 0) {
        throw new CloudCleanupError(
          'cleanup_policy_missing',
          `Tenant ${tenant} has no storage usage row to rebuild.`,
        );
      }
      const rebuilt = await client.query<{
        readonly committed_object_bytes: bigint;
        readonly object_count: bigint;
        readonly updated_at: string;
      }>(
        `WITH authority AS MATERIALIZED (
           SELECT COALESCE(SUM(byte_size), 0)::bigint AS committed_object_bytes,
                  count(*)::bigint AS object_count
             FROM object_manifest
            WHERE tenant_id = $1 AND state = 'committed'
         )
         UPDATE storage_usage u
            SET committed_object_bytes = authority.committed_object_bytes,
                object_count = authority.object_count,
                updated_at = $2
           FROM authority
          WHERE u.tenant_id = $1
         RETURNING u.committed_object_bytes, u.object_count, u.updated_at`,
        [tenant, this.#now()],
      );
      await client.query('COMMIT');
      const row = rebuilt.rows[0]!;
      return {
        committedObjectBytes: row.committed_object_bytes,
        objectCount: row.object_count,
        updatedAt: row.updated_at,
      };
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async #reconcileManifests(
    client: PoolClient,
    tenant: TenantId,
    counts: MutableCounts,
  ): Promise<void> {
    const cursor = await this.#readCursor(client, tenant, 'manifest');
    const page = await client.query<ManifestMaintenanceRow>(
      `SELECT hash, byte_size, state,
              gc_accounted_bytes, gc_accounted_object
         FROM object_manifest
        WHERE tenant_id = $1
          AND state IN ('committed', 'delete_pending')
          AND hash > $2
        ORDER BY hash
        LIMIT $3`,
      [tenant, cursor ?? '', this.#batchSize],
    );
    for (const manifest of page.rows) {
      const observed = await this.#objectStorage.inspectObject(
        tenant,
        manifest.hash as ContentHash,
      );
      if (manifest.state === 'delete_pending') {
        if (observed === undefined) {
          try {
            const released = await settleDeletedObject(client, tenant, manifest.hash as ContentHash, this.#now());
            if (released !== undefined) {
              counts.objectsDeleted += 1n;
              counts.objectReleasedBytes += released;
            }
          } catch {
            counts.operationErrors += 1n;
          }
        }
        continue;
      }
      if (observed === undefined) {
        counts.missingObjects += 1n;
      } else if (observed.observedByteSize !== manifest.byte_size) {
        counts.shapeDrift += 1n;
      }
    }
    await this.#advanceLexicalCursor(
      client,
      tenant,
      'manifest',
      page.rows.at(-1)?.hash,
      page.rows.length,
    );
  }

  async #reconcileR2(
    client: PoolClient,
    tenant: TenantId,
    counts: MutableCounts,
  ): Promise<void> {
    const cursor = await this.#readCursor(client, tenant, 'r2');
    const page = await this.#objectStorage.listTenantObjects(
      tenant,
      cursor ?? undefined,
      this.#batchSize,
    );
    for (const object of page.objects) {
      if (object.hash === undefined) {
        counts.invalidObjectKeys += 1n;
        continue;
      }
      const manifest = await client.query<{ readonly state: string }>(
        'SELECT state FROM object_manifest WHERE tenant_id = $1 AND hash = $2',
        [tenant, object.hash],
      );
      const state = manifest.rows[0]?.state;
      if (state !== undefined && state !== 'deleted') continue;
      const observed = await this.#objectStorage.inspectObject(tenant, object.hash);
      if (observed === undefined) continue;
      const witnessed = await client.query(
        `INSERT INTO object_manifest (
           tenant_id, hash, byte_size, state, ref_count,
           created_at, updated_at, delete_pending_at,
           gc_accounted_bytes, gc_accounted_object
         ) VALUES ($1, $2, $3, 'pending', 0, $4, $4, NULL, NULL, NULL)
         ON CONFLICT (tenant_id, hash) DO UPDATE
            SET byte_size = EXCLUDED.byte_size,
                state = 'pending', ref_count = 0,
                created_at = EXCLUDED.created_at,
                updated_at = EXCLUDED.updated_at,
                delete_pending_at = NULL,
                gc_accounted_bytes = NULL,
                gc_accounted_object = NULL
          WHERE object_manifest.state = 'deleted'
         RETURNING 1`,
        [
          tenant,
          object.hash,
          observed.observedByteSize,
          this.#now(),
        ],
      );
      counts.orphanWitnessesCreated += BigInt(witnessed.rowCount ?? 0);
    }
    if (page.nextContinuationToken === undefined) {
      await this.#clearCursor(client, tenant, 'r2');
    } else {
      await this.#writeCursor(client, tenant, 'r2', page.nextContinuationToken);
    }
  }

  async #advanceLexicalCursor(
    client: PoolClient,
    tenant: TenantId,
    kind: string,
    lastValue: string | undefined,
    rowCount: number,
  ): Promise<void> {
    if (lastValue === undefined || rowCount < this.#batchSize) {
      await this.#clearCursor(client, tenant, kind);
    } else {
      await this.#writeCursor(client, tenant, kind, lastValue);
    }
  }

  async #readCursor(
    client: PoolClient,
    tenant: TenantId,
    kind: string,
  ): Promise<string | null> {
    const result = await client.query<{ readonly cursor_value: string | null }>(
      'SELECT cursor_value FROM gc_cursor WHERE tenant_id = $1 AND cursor_kind = $2',
      [tenant, kind],
    );
    return result.rows[0]?.cursor_value ?? null;
  }

  async #writeCursor(
    client: PoolClient,
    tenant: TenantId,
    kind: string,
    value: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO gc_cursor (tenant_id, cursor_kind, cursor_value, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, cursor_kind) DO UPDATE
          SET cursor_value = EXCLUDED.cursor_value, updated_at = EXCLUDED.updated_at`,
      [tenant, kind, value, this.#now()],
    );
  }

  async #clearCursor(client: PoolClient, tenant: TenantId, kind: string): Promise<void> {
    await client.query(
      'DELETE FROM gc_cursor WHERE tenant_id = $1 AND cursor_kind = $2',
      [tenant, kind],
    );
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}

function emptyCounts(): MutableCounts {
  return {
    objectsDeleted: 0n,
    objectReleasedBytes: 0n,
    orphanWitnessesCreated: 0n,
    missingObjects: 0n,
    shapeDrift: 0n,
    invalidObjectKeys: 0n,
    operationErrors: 0n,
  };
}

function assertBatchSize(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_BATCH_SIZE) {
    throw new CloudCleanupError(
      'cleanup_invalid_input',
      `batchSize must be a whole number in [1, ${String(MAX_BATCH_SIZE)}].`,
    );
  }
  return value;
}
