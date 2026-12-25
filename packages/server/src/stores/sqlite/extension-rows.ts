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
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';

/** Minimal serialized SQLite runner satisfied by both `SqliteCoordinator` and `HostLedger`. */
export interface SqliteRowRunner {
  run<T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T>;
  transaction<T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T>;
}

/** Optional counters for verifying O(1) row read/write amplification in benchmarks and tests. */
export interface ExtensionRowMetrics {
  rowsRead: number;
  rowsWritten: number;
  placesRead: number;
  placesWritten: number;
  checksRun: number;
}

function asBigInt(value: unknown): bigint {
  return typeof value === 'bigint' ? value : BigInt(String(value));
}

function asRevision(value: unknown): number {
  const num = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`Invalid extension_rows revision: ${String(value)}`);
  }
  return num;
}

function prepareBigInt(db: DatabaseSync, sql: string): StatementSync {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  return stmt;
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

/** Checks a read-only row's revision (or absence when `revision === null`) inside an active write transaction. */
export function checkRowInTx(
  db: DatabaseSync,
  tenant: TenantId,
  check: RowCheck,
  metrics?: ExtensionRowMetrics,
): void {
  if (metrics) metrics.checksRun += 1;
  if (check.revision === null) {
    const existing = db.prepare(
      'SELECT 1 FROM extension_rows WHERE tenant_id = ? AND area = ? AND key = ?',
    ).get(tenant, check.area, check.key);
    if (existing !== undefined) {
      throw new StoreConflictError(`Expected row ${check.area}/${check.key} to be absent`);
    }
    return;
  }
  const matched = db.prepare(
    'SELECT 1 FROM extension_rows WHERE tenant_id = ? AND area = ? AND key = ? AND revision = ?',
  ).get(tenant, check.area, check.key, check.revision);
  if (matched === undefined) {
    throw new StoreConflictError(`Revision conflict on checked row ${check.area}/${check.key} (expected ${check.revision})`);
  }
}

/** Upserts one extension row with optimistic revision checking and replaces its `extension_places` entries. */
export function putRowInTx(
  db: DatabaseSync,
  tenant: TenantId,
  row: RowChange,
  metrics?: ExtensionRowMetrics,
): void {
  const wake: SQLInputValue = row.wake == null ? null : row.wake;
  if (row.expected === null) {
    const res = db.prepare(
      `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
       VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT DO NOTHING`,
    ).run(tenant, row.area, row.key, wake, row.body);
    if (Number(res.changes) !== 1) {
      throw new StoreConflictError(`Row ${row.area}/${row.key} already exists`);
    }
  } else {
    const res = db.prepare(
      `UPDATE extension_rows SET revision = revision + 1, wake = ?, body = ?
       WHERE tenant_id = ? AND area = ? AND key = ? AND revision = ?`,
    ).run(wake, row.body, tenant, row.area, row.key, row.expected);
    if (Number(res.changes) !== 1) {
      throw new StoreConflictError(`Revision conflict on row ${row.area}/${row.key} (expected ${row.expected})`);
    }
    db.prepare(
      'DELETE FROM extension_places WHERE tenant_id = ? AND area = ? AND key = ?',
    ).run(tenant, row.area, row.key);
  }
  if (metrics) metrics.rowsWritten += 1;

  const places = row.places;
  if (places !== undefined && places.length > 0) {
    const insertPlace = db.prepare(
      `INSERT INTO extension_places (tenant_id, area, name, grp, at, key)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const place of places) {
      insertPlace.run(tenant, row.area, place.index, place.group, place.at, row.key);
      if (metrics) metrics.placesWritten += 1;
    }
  }
}

/** Loads a single row from `extension_rows`. */
export function loadRowFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  area: string,
  key: string,
  metrics?: ExtensionRowMetrics,
): Versioned<string> | null {
  const row = db.prepare(
    'SELECT revision, body FROM extension_rows WHERE tenant_id = ? AND area = ? AND key = ?',
  ).get(tenant, area, key) as { revision: number | bigint; body: string } | undefined;
  if (metrics) metrics.rowsRead += 1;
  if (row === undefined) return null;
  return { revision: asRevision(row.revision), value: row.body };
}

/** Loads a bounded set of rows from `extension_rows` inside a single read snapshot. */
export function loadRowsFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  keys: readonly RowKey[],
  metrics?: ExtensionRowMetrics,
): Map<string, Versioned<string>> {
  const out = new Map<string, Versioned<string>>();
  if (keys.length === 0) return out;
  const stmt = db.prepare(
    'SELECT revision, body FROM extension_rows WHERE tenant_id = ? AND area = ? AND key = ?',
  );
  for (const { area, key } of keys) {
    const mapKey = extensionRowMapKey(area, key);
    if (out.has(mapKey)) continue;
    if (metrics) metrics.rowsRead += 1;
    const row = stmt.get(tenant, area, key) as { revision: number | bigint; body: string } | undefined;
    if (row !== undefined) {
      out.set(mapKey, { revision: asRevision(row.revision), value: row.body });
    }
  }
  return out;
}

/** Reads ordered index entries from `extension_places`. */
export function readPlacesFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  area: string,
  index: string,
  group: string,
  options?: { readonly after?: { readonly at: bigint; readonly key: string }; readonly limit?: number },
  metrics?: ExtensionRowMetrics,
): { readonly at: bigint; readonly key: string }[] {
  const limit = options?.limit ?? 1000;
  const afterAt = options?.after ? options.after.at : -1n;
  const afterKey = options?.after ? options.after.key : '';
  const stmt = prepareBigInt(
    db,
    `SELECT at, key FROM extension_places
     WHERE tenant_id = ? AND area = ? AND name = ? AND grp = ?
       AND (at > ? OR (at = ? AND key > ?))
     ORDER BY at, key LIMIT ?`,
  );
  const rows = stmt.all(tenant, area, index, group, afterAt, afterAt, afterKey, limit) as { at: bigint; key: string }[];
  if (metrics) metrics.placesRead += rows.length;
  return rows.map((row) => ({ at: asBigInt(row.at), key: String(row.key) }));
}

/** Counts index entries in one group of `extension_places` (optionally up to `(at, key)`). */
export function countPlacesFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  area: string,
  index: string,
  group: string,
  options?: { readonly upTo?: { readonly at: bigint; readonly key: string } },
  metrics?: ExtensionRowMetrics,
): number {
  const row = options?.upTo === undefined
    ? db.prepare(
        `SELECT COUNT(*) AS total FROM extension_places
         WHERE tenant_id = ? AND area = ? AND name = ? AND grp = ?`,
      ).get(tenant, area, index, group) as { total: number | bigint }
    : db.prepare(
        `SELECT COUNT(*) AS total FROM extension_places
         WHERE tenant_id = ? AND area = ? AND name = ? AND grp = ?
           AND (at < ? OR (at = ? AND key < ?))`,
      ).get(tenant, area, index, group, options.upTo.at, options.upTo.at, options.upTo.key) as { total: number | bigint };
  const total = Number(row.total);
  if (metrics) metrics.placesRead += 1;
  return total;
}

/** Reads cross-tenant waking rows from `extension_rows` ordered by `(wake, tenant_id, key)`. */
export function readWakingRowsFromDb(
  db: DatabaseSync,
  area: string,
  until: bigint,
  options?: { readonly after?: WakingRow; readonly limit?: number },
  metrics?: ExtensionRowMetrics,
): WakingRow[] {
  const limit = options?.limit ?? 1000;
  const afterAt = options?.after ? options.after.at : -1n;
  const afterTenant = options?.after ? options.after.tenantId : '';
  const afterKey = options?.after ? options.after.key : '';
  const stmt = prepareBigInt(
    db,
    `SELECT wake, tenant_id, key FROM extension_rows
     WHERE area = ? AND wake IS NOT NULL AND wake <= ?
       AND (wake > ? OR (wake = ? AND (tenant_id > ? OR (tenant_id = ? AND key > ?))))
     ORDER BY wake, tenant_id, key LIMIT ?`,
  );
  const rows = stmt.all(area, until, afterAt, afterAt, afterTenant, afterTenant, afterKey, limit) as {
    wake: bigint;
    tenant_id: string;
    key: string;
  }[];
  if (metrics) metrics.rowsRead += rows.length;
  return rows.map((row) => ({
    at: asBigInt(row.wake),
    tenantId: String(row.tenant_id) as TenantId,
    key: String(row.key),
  }));
}

/** SQLite implementation of {@link ExtensionRowStore} over `extension_rows` & `extension_places`. */
export class SqliteExtensionRowStore implements ExtensionRowStore {
  constructor(
    protected readonly runner: SqliteRowRunner,
    protected readonly metrics?: ExtensionRowMetrics,
  ) {}

  loadRow(tenant: TenantId, area: string, key: string): Promise<Versioned<string> | null> {
    return this.runner.run((db) => loadRowFromDb(db, tenant, area, key, this.metrics));
  }

  loadRows(tenant: TenantId, keys: readonly RowKey[]): Promise<ReadonlyMap<string, Versioned<string>>> {
    return this.runner.run((db) => loadRowsFromDb(db, tenant, keys, this.metrics));
  }

  places(
    tenant: TenantId,
    area: string,
    index: string,
    group: string,
    options?: { readonly after?: { readonly at: bigint; readonly key: string }; readonly limit?: number },
  ): Promise<readonly { readonly at: bigint; readonly key: string }[]> {
    return this.runner.run((db) => readPlacesFromDb(db, tenant, area, index, group, options, this.metrics));
  }

  countPlaces(
    tenant: TenantId,
    area: string,
    index: string,
    group: string,
    options?: { readonly upTo?: { readonly at: bigint; readonly key: string } },
  ): Promise<number> {
    return this.runner.run((db) => countPlacesFromDb(db, tenant, area, index, group, options, this.metrics));
  }

  wakingRows(
    area: string,
    until: bigint,
    options?: { readonly after?: WakingRow; readonly limit?: number },
  ): Promise<readonly WakingRow[]> {
    return this.runner.run((db) => readWakingRowsFromDb(db, area, until, options, this.metrics));
  }

  async writeRows(
    tenant: TenantId,
    input: { readonly checks?: readonly RowCheck[]; readonly rows: readonly RowChange[] },
  ): Promise<void> {
    const checks = input.checks ?? [];
    validateChecksAndRows(checks, input.rows);
    return this.runner.transaction((db) => {
      for (const check of checks) checkRowInTx(db, tenant, check, this.metrics);
      for (const row of input.rows) putRowInTx(db, tenant, row, this.metrics);
    });
  }
}
