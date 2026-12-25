/**
 * Postgres {@link ExtensionRowStore} over the co-frozen Step 4 tables
 * (`extension_rows` & `extension_places`).
 *
 * Deadlock prevention matches `byok-rust` (`crates/byok-store/src/postgres/runs.rs`):
 * checked rows and written rows are sorted together by `(area, key)` before
 * locking (`SELECT ... FOR SHARE` for `revision !== null`, transaction-scoped
 * advisory lock for `revision === null` / `expected === null`, and `UPDATE`/`INSERT`).
 */
import {
  assertNoNulText,
  extensionRowMapKey,
  StoreConflictError,
  type ExtensionRowStore,
  type RowChange,
  type RowCheck,
  type RowKey,
  type TenantId,
  type Versioned,
  type WakingRow,
} from '@byok-sdk/core';
import type { Pool, PoolClient } from 'pg';
import type { ByokPool } from '../pool.js';

/** Distinct seed for transaction-scoped absence-check / insert locks on `extension_rows`. */
const EXTENSION_ROW_ABSENCE_LOCK_SEED = 1_648_291_731;

export interface PostgresExtensionRowMetrics {
  rowsRead: number;
  rowsWritten: number;
  placesRead: number;
  placesWritten: number;
  checksRun: number;
}

type Querier = Pick<PoolClient, 'query'>;

function asBigInt(value: unknown): bigint {
  return typeof value === 'bigint' ? value : BigInt(String(value));
}

function asRevision(value: unknown): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`Invalid extension_rows revision: ${String(value)}`);
  }
  return num;
}

function validateChecksAndRows(checks: readonly RowCheck[], rows: readonly RowChange[]): void {
  for (const check of checks) {
    assertNoNulText(check.area, 'check.area');
    assertNoNulText(check.key, 'check.key');
  }
  for (const row of rows) {
    assertNoNulText(row.area, 'row.area');
    assertNoNulText(row.key, 'row.key');
    assertNoNulText(row.body, 'row.body');
    if (row.places !== undefined) {
      const seen = new Set<string>();
      for (const place of row.places) {
        assertNoNulText(place.index, 'place.index');
        assertNoNulText(place.group, 'place.group');
        const id = `${place.index}\0${place.group}\0${place.at.toString()}`;
        if (seen.has(id)) {
          throw new RangeError(`Duplicate place (${place.index}, ${place.group}, ${place.at}) on ${row.area}/${row.key}`);
        }
        seen.add(id);
      }
    }
  }
}

async function lockRowKeyAbsence(
  client: Querier,
  tenant: TenantId,
  area: string,
  key: string,
): Promise<void> {
  // Serializes `RowCheck(revision: null)` against concurrent `RowChange(expected: null)` on the same key.
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, $2))',
    [`${tenant}\x1f${area}\x1f${key}`, EXTENSION_ROW_ABSENCE_LOCK_SEED],
  );
}

/** Applies checks and writes in deterministic `(area, key)` order inside an open Postgres transaction. */
export async function putExtensionRowsInTx(
  client: Querier,
  tenant: TenantId,
  checks: readonly RowCheck[],
  rows: readonly RowChange[],
  metrics?: PostgresExtensionRowMetrics,
): Promise<void> {
  type Op =
    | { readonly kind: 'check'; readonly area: string; readonly key: string; readonly item: RowCheck }
    | { readonly kind: 'write'; readonly area: string; readonly key: string; readonly item: RowChange };

  const ops: Op[] = [
    ...checks.map((item): Op => ({ kind: 'check', area: item.area, key: item.key, item })),
    ...rows.map((item): Op => ({ kind: 'write', area: item.area, key: item.key, item })),
  ];
  ops.sort((a, b) => (a.area < b.area ? -1 : a.area > b.area ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  for (const op of ops) {
    if (op.kind === 'check') {
      await checkRowInTx(client, tenant, op.item, metrics);
    } else {
      await putRowInTx(client, tenant, op.item, metrics);
    }
  }
}

async function checkRowInTx(
  client: Querier,
  tenant: TenantId,
  check: RowCheck,
  metrics?: PostgresExtensionRowMetrics,
): Promise<void> {
  if (metrics) metrics.checksRun += 1;
  if (check.revision === null) {
    await lockRowKeyAbsence(client, tenant, check.area, check.key);
    const res = await client.query(
      'SELECT 1 FROM extension_rows WHERE tenant_id = $1 AND area = $2 AND key = $3 FOR SHARE',
      [tenant, check.area, check.key],
    );
    if ((res.rowCount ?? res.rows.length) > 0) {
      throw new StoreConflictError(`Expected row ${check.area}/${check.key} to be absent`);
    }
    return;
  }
  const res = await client.query(
    `SELECT 1 FROM extension_rows
     WHERE tenant_id = $1 AND area = $2 AND key = $3 AND revision = $4::bigint
     FOR SHARE`,
    [tenant, check.area, check.key, String(check.revision)],
  );
  if ((res.rowCount ?? res.rows.length) !== 1) {
    throw new StoreConflictError(`Revision conflict on checked row ${check.area}/${check.key} (expected ${check.revision})`);
  }
}

export async function putRowInTx(
  client: Querier,
  tenant: TenantId,
  row: RowChange,
  metrics?: PostgresExtensionRowMetrics,
): Promise<void> {
  const wake = row.wake == null ? null : row.wake.toString();
  if (row.expected === null) {
    await lockRowKeyAbsence(client, tenant, row.area, row.key);
    const res = await client.query(
      `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
       VALUES ($1, $2, $3, 1, $4::bigint, $5) ON CONFLICT DO NOTHING`,
      [tenant, row.area, row.key, wake, row.body],
    );
    if ((res.rowCount ?? 0) !== 1) {
      throw new StoreConflictError(`Row ${row.area}/${row.key} already exists`);
    }
  } else {
    const res = await client.query(
      `UPDATE extension_rows SET revision = revision + 1, wake = $4::bigint, body = $5
       WHERE tenant_id = $1 AND area = $2 AND key = $3 AND revision = $6::bigint`,
      [tenant, row.area, row.key, wake, row.body, String(row.expected)],
    );
    if ((res.rowCount ?? 0) !== 1) {
      throw new StoreConflictError(`Revision conflict on row ${row.area}/${row.key} (expected ${row.expected})`);
    }
    await client.query(
      'DELETE FROM extension_places WHERE tenant_id = $1 AND area = $2 AND key = $3',
      [tenant, row.area, row.key],
    );
  }
  if (metrics) metrics.rowsWritten += 1;

  const places = row.places;
  if (places !== undefined && places.length > 0) {
    for (const place of places) {
      await client.query(
        `INSERT INTO extension_places (tenant_id, area, name, grp, at, key)
         VALUES ($1, $2, $3, $4, $5::bigint, $6)`,
        [tenant, row.area, place.index, place.group, place.at.toString(), row.key],
      );
      if (metrics) metrics.placesWritten += 1;
    }
  }
}

export async function loadExtensionRow(
  client: Querier,
  tenant: TenantId,
  area: string,
  key: string,
  metrics?: PostgresExtensionRowMetrics,
): Promise<Versioned<string> | null> {
  const res = await client.query<{ readonly revision: bigint | number | string; readonly body: string }>(
    'SELECT revision, body FROM extension_rows WHERE tenant_id = $1 AND area = $2 AND key = $3',
    [tenant, area, key],
  );
  if (metrics) metrics.rowsRead += 1;
  const row = res.rows[0];
  return row === undefined ? null : { revision: asRevision(row.revision), value: row.body };
}

/** Postgres implementation of {@link ExtensionRowStore} over `extension_rows` & `extension_places`. */
export class PostgresExtensionRowStore implements ExtensionRowStore {
  protected readonly pool: Pool;
  protected readonly metrics: PostgresExtensionRowMetrics | undefined;

  constructor(pool: ByokPool, metrics?: PostgresExtensionRowMetrics) {
    this.pool = pool;
    this.metrics = metrics;
  }

  async loadRow(tenant: TenantId, area: string, key: string): Promise<Versioned<string> | null> {
    return loadExtensionRow(this.pool, tenant, area, key, this.metrics);
  }

  async loadRows(tenant: TenantId, keys: readonly RowKey[]): Promise<ReadonlyMap<string, Versioned<string>>> {
    const out = new Map<string, Versioned<string>>();
    if (keys.length === 0) return out;
    const deduped: RowKey[] = [];
    const seen = new Set<string>();
    for (const item of keys) {
      const id = extensionRowMapKey(item.area, item.key);
      if (seen.has(id)) continue;
      seen.add(id);
      deduped.push(item);
    }
    const client = await this.pool.connect();
    try {
      // Single snapshot across all loaded rows (matches bot-rules.md "一条命令的行要在同一个时刻读出来").
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const areas = deduped.map((item) => item.area);
      const rowKeys = deduped.map((item) => item.key);
      const res = await client.query<{
        readonly area: string;
        readonly key: string;
        readonly revision: bigint | number | string;
        readonly body: string;
      }>(
        `SELECT e.area, e.key, e.revision, e.body
         FROM extension_rows e
         JOIN unnest($2::text[], $3::text[]) AS k(area, key)
           ON e.area = k.area AND e.key = k.key
         WHERE e.tenant_id = $1`,
        [tenant, areas, rowKeys],
      );
      if (this.metrics) this.metrics.rowsRead += deduped.length;
      for (const row of res.rows) {
        out.set(extensionRowMapKey(row.area, row.key), {
          revision: asRevision(row.revision),
          value: row.body,
        });
      }
      await client.query('COMMIT');
      return out;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async places(
    tenant: TenantId,
    area: string,
    index: string,
    group: string,
    options?: { readonly after?: { readonly at: bigint; readonly key: string }; readonly limit?: number },
  ): Promise<readonly { readonly at: bigint; readonly key: string }[]> {
    const limit = options?.limit ?? 1000;
    const afterAt = options?.after ? options.after.at.toString() : '-1';
    const afterKey = options?.after ? options.after.key : '';
    const res = await this.pool.query<{ readonly at: bigint | string; readonly key: string }>(
      `SELECT at, key FROM extension_places
       WHERE tenant_id = $1 AND area = $2 AND name = $3 AND grp = $4
         AND (at, key) > ($5::bigint, $6)
       ORDER BY at, key LIMIT $7::bigint`,
      [tenant, area, index, group, afterAt, afterKey, String(limit)],
    );
    if (this.metrics) this.metrics.placesRead += res.rows.length;
    return res.rows.map((row) => ({ at: asBigInt(row.at), key: row.key }));
  }

  async countPlaces(
    tenant: TenantId,
    area: string,
    index: string,
    group: string,
    options?: { readonly upTo?: { readonly at: bigint; readonly key: string } },
  ): Promise<number> {
    const res = options?.upTo === undefined
      ? await this.pool.query<{ readonly total: bigint | number | string }>(
          `SELECT COUNT(*) AS total FROM extension_places
           WHERE tenant_id = $1 AND area = $2 AND name = $3 AND grp = $4`,
          [tenant, area, index, group],
        )
      : await this.pool.query<{ readonly total: bigint | number | string }>(
          `SELECT COUNT(*) AS total FROM extension_places
           WHERE tenant_id = $1 AND area = $2 AND name = $3 AND grp = $4
             AND (at, key) < ($5::bigint, $6)`,
          [tenant, area, index, group, options.upTo.at.toString(), options.upTo.key],
        );
    if (this.metrics) this.metrics.placesRead += 1;
    return Number(res.rows[0]?.total ?? 0);
  }

  async wakingRows(
    area: string,
    until: bigint,
    options?: { readonly after?: WakingRow; readonly limit?: number },
  ): Promise<readonly WakingRow[]> {
    const limit = options?.limit ?? 1000;
    const afterAt = options?.after ? options.after.at.toString() : '-1';
    const afterTenant = options?.after ? options.after.tenantId : '';
    const afterKey = options?.after ? options.after.key : '';
    const res = await this.pool.query<{
      readonly wake: bigint | string;
      readonly tenant_id: string;
      readonly key: string;
    }>(
      `SELECT wake, tenant_id, key FROM extension_rows
       WHERE area = $1 AND wake IS NOT NULL AND wake <= $2::bigint
         AND (wake, tenant_id, key) > ($3::bigint, $4, $5)
       ORDER BY wake, tenant_id, key LIMIT $6::bigint`,
      [area, until.toString(), afterAt, afterTenant, afterKey, String(limit)],
    );
    if (this.metrics) this.metrics.rowsRead += res.rows.length;
    return res.rows.map((row) => ({
      at: asBigInt(row.wake),
      tenantId: row.tenant_id as TenantId,
      key: row.key,
    }));
  }

  async writeRows(
    tenant: TenantId,
    input: { readonly checks?: readonly RowCheck[]; readonly rows: readonly RowChange[] },
  ): Promise<void> {
    const checks = input.checks ?? [];
    validateChecksAndRows(checks, input.rows);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await putExtensionRowsInTx(client, tenant, checks, input.rows, this.metrics);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
