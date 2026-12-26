import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  assertNoNulText,
  StoreConflictError,
  tenantId as makeTenantId,
  validateRunCommit,
  type RowChange,
  type RowCheck,
  type RowKey,
  type RowPlace,
  type RunCommit,
  type TenantId,
  type Versioned,
  type WakingRow,
} from '@byok-sdk/core';
import {
  readSqliteFileUnchanged,
  readSqliteSnapshot,
  SqliteReadOnlyOpenError,
  SqliteSnapshotError,
  sqliteOpenPath,
} from '@byok-sdk/core/sqlite-node';
import { loadSqliteModule } from '../sqlite-support.js';
import {
  checkRowInTx,
  countPlacesFromDb,
  loadRowFromDb,
  loadRowsFromDb,
  putRowInTx,
  readPlacesFromDb,
  readWakingRowsFromDb,
  SqliteExtensionRowStore,
  type ExtensionRowMetrics,
  type SqliteRowRunner,
} from '../stores/sqlite/extension-rows.js';
import { SqliteRunStore } from '../stores/sqlite/runs.js';
import { STEP4_TABLES_SCHEMA } from '../stores/sqlite/schema.js';
import {
  hash,
  isOccurrenceIntentKey,
  occurrenceIntentKey,
  taskId,
  time,
  type Execution,
  type IgnoredWakeAudit,
  type Intent,
  type Json,
  type LedgerState,
  type Occurrence,
  type Outbox,
  type Routine,
} from './model.js';
import { agentKey } from './transitions.js';

export interface ProjectionOutboxLimits { maxCount?: number; maxBytes?: number }
/**
 * Refuses the compaction of one intent identity with a reason, or allows it with `undefined`.
 * `compact` calls it in its own transaction, before it removes anything, with the state before the compaction.
 * It must not change the state. An application registers it once, so a plain `compact` call cannot skip it.
 */
export type CompactVeto = (state: Readonly<LedgerState>, intentKey: string) => string | undefined;
export interface ApplicationRowEntry {
  readonly key: string;
  readonly body: string;
}

/**
 * Optional row codec decomposing structured `LedgerState.application` state into individual
 * per-entity rows in `extension_rows` / `extension_places` (avoiding monolithic JSON blobs).
 */
export interface ApplicationRowCodec {
  /** Prefix of `extension_rows.area` owned by this codec (e.g. `'k8.'`). */
  readonly areaPrefix: string;
  /** Reconstruct `application` keys from ordered per-area row lists. */
  read(areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>): Record<string, Json>;
  /** Decompose `application` into ordered per-area row lists plus remaining plain `k4.application` keys. */
  write(application: Record<string, Json>): {
    readonly areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>;
    readonly remaining: Record<string, Json>;
  };
  /** Optional secondary `extension_places` indexes derived purely from one row's `(area, key, body)`. */
  placesOf?(area: string, key: string, body: string): readonly RowPlace[];
  /** Optional `extension_rows.wake` timestamp derived purely from one row's `(area, key, body)`. */
  wakeOf?(area: string, key: string, body: string): bigint | null;
}

export interface HostLedgerOptions {
  projectionOutboxLimits?: ProjectionOutboxLimits;
  compactVeto?: CompactVeto;
  /**
   * The format of each layer stored in this ledger besides K4's own `k4` row, by owner, for example K8's `{ k8: 13 }`.
   * An existing ledger opens only when its `host_store_format` rows are exactly these plus `k4`.
   */
  expectedFormats?: Readonly<Record<string, number>>;
  /** Optional row codec storing structured `application` maps/lists as individual `extension_rows` entries. */
  applicationCodec?: ApplicationRowCodec;
  /** Optional instrumentation counters tracking exact SQLite row & index operations. */
  rowMetrics?: ExtensionRowMetrics;
}

/**
 * The row-based format version of K4's tables (`runs`, `requests`, `queues`, `extension_rows`, `extension_places`, `actions`).
 * Pre-Step-4 blob ledgers (`k4 = 1`, `host_ledger`) are refused fail-closed with {@link HostStoreFormatError}.
 */
const K4_FORMAT = 2;

const AREA_META = 'k4.meta';
const AREA_INTENT = 'k4.intent';
const AREA_EXECUTION = 'k4.execution';
const AREA_ROUTINE = 'k4.routine';
const AREA_OCCURRENCE = 'k4.occurrence';
const AREA_SLOT = 'k4.slot';
const AREA_OUTBOX = 'k4.outbox';
const AREA_APPLIED = 'k4.applied';
const AREA_APPLICATION = 'k4.application';
const AREA_RETIRED = 'k4.retired';
const APP_NAMESPACE_PREFIX = 'app.';

const META_KEY = 'meta';

interface StoredMeta {
  sequence: number;
  scanSequence: number;
  scanWake: LedgerState['scanWake'];
  ignoredWakes?: IgnoredWakeAudit[];
  memory?: Record<string, Record<string, Json>>;
}

interface StoredRetired {
  kind: TombstoneKind | 'row';
  identity: string;
  expiresAt: number | null;
}

export class HostStoreFormatError extends Error {
  readonly code = 'host_store_format_unsupported' as const;
  constructor(message: string) { super(message); this.name = 'HostStoreFormatError'; }
}

export interface ProjectionOutboxUsage { count: number; bytes: number }
/** Capacity refusal contains no projection identity or payload. */
export class OutboxFullError extends Error {
  readonly code = 'outbox_full' as const;
  constructor() { super('Projection outbox capacity exceeded'); this.name = 'OutboxFullError'; }
}

function projectionUsageFromOutbox(outbox: Iterable<readonly [string, Outbox]>): ProjectionOutboxUsage {
  let count = 0;
  let bytes = 0;
  for (const [key, row] of outbox) {
    if (row.kind !== 'projection') continue;
    count += 1;
    // Stable persisted payload only: retry diagnostics must not block delivery recovery.
    bytes += Buffer.byteLength(JSON.stringify([key, { kind: row.kind, id: row.id, value: row.value }]), 'utf8');
  }
  return { count, bytes };
}

/** The registered veto refused one identity. The whole compaction rolls back. */
export class CompactVetoError extends Error {
  readonly code = 'compact_vetoed' as const;
  constructor(readonly intentKey: string, reason: string) { super(`Compaction refused: ${reason}`); this.name = 'CompactVetoError'; }
}

/**
 * Application rows by stable identity, stored in `extension_rows` (`area = 'app.<namespace>'`)
 * in the same transaction as K4 rows (#798, #3524 Step 4).
 */
export interface ApplicationRows {
  get(namespace: string, id: string): Json | undefined;
  /** `expiresAt`: `expire` may remove the row from that time on. Absent: the row never expires. */
  put(namespace: string, id: string, value: Json, expiresAt?: number): void;
  /** Returns whether a row existed. */
  delete(namespace: string, id: string): boolean;
  /** Removes the rows of a namespace whose `expiresAt` is `now` or earlier. Returns their count. */
  expire(namespace: string, now: number): number;
  retire(namespace: string, id: string): void;
  isRetired(namespace: string, id: string): boolean;
}

/**
 * Synchronous O(1) row-store handle open inside {@link HostLedger.rowTransaction}.
 * Every read and write participates in the SAME SQLite `BEGIN IMMEDIATE` transaction.
 */
export interface HostRowTransaction {
  readonly db: DatabaseSync;
  readonly tenant: TenantId;
  loadRow(area: string, key: string): Versioned<string> | null;
  loadRows(keys: readonly RowKey[]): Map<string, Versioned<string>>;
  places(
    area: string,
    index: string,
    group: string,
    options?: { readonly after?: { readonly at: bigint; readonly key: string }; readonly limit?: number },
  ): { readonly at: bigint; readonly key: string }[];
  countPlaces(
    area: string,
    index: string,
    group: string,
    options?: { readonly upTo?: { readonly at: bigint; readonly key: string } },
  ): number;
  wakingRows(
    area: string,
    until: bigint,
    options?: { readonly after?: WakingRow; readonly limit?: number },
  ): WakingRow[];
  checkRow(check: RowCheck): void;
  putRow(row: RowChange): void;
  deleteRow(area: string, key: string): boolean;
  /** Writes a K4 projection outbox row in this same transaction (triggers `onOutbox` hints after COMMIT). */
  publishProjection(id: string, value: Json): void;
  readonly rows: ApplicationRows;
}

const ROW_NAMESPACE_MAX = 128;
const ROW_ID_MAX = 1024;
function rowNamespace(namespace: unknown): void {
  if (typeof namespace !== 'string' || !namespace || namespace.length > ROW_NAMESPACE_MAX) {
    throw new Error('Invalid application row namespace');
  }
  assertNoNulText(namespace, 'namespace');
}
function rowId(id: unknown): void {
  if (typeof id !== 'string' || !id || id.length > ROW_ID_MAX) {
    throw new Error('Invalid application row id');
  }
  assertNoNulText(id, 'id');
}

export const MIN_TOMBSTONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export type TombstoneKind = 'intent' | 'application' | 'slot';

/** A retired intent key, or a routine occurrence key outside its occurrence, cannot admit new work. */
export class RetiredIntentIdentityError extends Error {
  readonly code = 'retired_intent_identity' as const;
  constructor() {
    super('Retired intent identity cannot be reused');
    this.name = 'RetiredIntentIdentityError';
  }
}

export interface CompactionOptions {
  /** Explicit acknowledgement that these results may be removed under the Host's retention policy. */
  acknowledgedIntentKeys: readonly string[];
  /** Settled Host job or Host occurrence rows without an intent; promoted occurrences are selected through their intent. */
  acknowledgedOccurrenceKeys?: readonly string[];
  now: number;
  tombstoneRetentionMs: number;
}
export interface CompactionResult {
  compactedIntents: number;
  alreadyCompactedIntents: number;
  executions: number;
  occurrences: number;
  expiredTombstones: number;
  beforeBytes: number;
  afterBytes: number;
}

/** A tombstone stored in `extension_rows` (`area = 'k4.retired'`). */
export interface LedgerDumpTombstone { kind: TombstoneKind | 'row'; identity: string; expiresAt: number | null }
export interface LedgerDumpRow { namespace: string; id: string; value: Json; expiresAt: number | null }
/** Kept empty for switch dump type parity; retired memory intents were removed in Step 3/4. */
export interface LedgerDumpMemoryTombstone { intentId: string; approval: string; row: Json; expiresAt: number }
/**
 * Every stored row of one tenant, for a topology switch (#975). Each list is ordered by its key, and each expiry is as stored.
 * It carries no tenant id: `loadForSwitch` writes it into another, empty tenant.
 */
export interface LedgerDump {
  version: 2;
  body: LedgerState;
  tombstones: LedgerDumpTombstone[];
  rows: LedgerDumpRow[];
  memoryTombstones: LedgerDumpMemoryTombstone[];
  /** Optional extension rows (e.g. `bot*` row-store areas) carried across switches. */
  extensionRows?: {
    area: string;
    key: string;
    revision: number;
    wake: string | null;
    body: string;
    places: { index: string; group: string; at: string }[];
  }[];
  /** Unified Step 4 `runs` rows of this tenant carried across switches. */
  runs?: {
    id: string;
    installation: string;
    agent: string;
    lane: string;
    queuedAt: string | null;
    wake: string | null;
    ended: string | null;
    body: string;
  }[];
  /** Unified Step 4 `requests` rows of this tenant carried across switches. */
  requests?: {
    run: string;
    body: string;
  }[];
  /** Unified Step 4 `queues` rows of this tenant carried across switches. */
  queues?: {
    installation: string;
    agent: string;
    lane: string;
    revision: string;
    last: string;
    holder: string | null;
  }[];
  /** Unified Step 4 `actions` rows of this tenant carried across switches. */
  actions?: {
    key: string;
    revision: number;
    wake: string | null;
    body: string;
  }[];
}

const TOMBSTONE_KINDS: ReadonlySet<string> = new Set(['intent', 'application', 'slot', 'row']);
const TENANT_ROW_TABLES = ['runs', 'requests', 'queues', 'extension_places', 'extension_rows', 'actions'] as const;

const SCHEMA = `
CREATE TABLE host_store_format (owner TEXT PRIMARY KEY, version INTEGER NOT NULL);
${STEP4_TABLES_SCHEMA}
`;

function expectedFormats(extra: Readonly<Record<string, number>> | undefined): Readonly<Record<string, number>> {
  const formats: Record<string, number> = { k4: K4_FORMAT };
  for (const [owner, version] of Object.entries(extra ?? {})) {
    if (!owner || owner === 'k4' || !Number.isSafeInteger(version) || version < 1) {
      throw new Error('Expected formats name another layer and a positive integer version');
    }
    formats[owner] = version;
  }
  return Object.freeze(formats);
}

function storedFormats(db: DatabaseSync): Map<string, number> | undefined {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) => String(row.name));
  if (!tables.includes('host_store_format')) {
    if (tables.length === 0) return undefined;
    throw new HostStoreFormatError('This Host ledger was written before format metadata. Keep it and open a new ledger file.');
  }
  const columns = db.prepare('PRAGMA table_info(host_store_format)').all()
    .map((column) => `${String(column.name)} ${String(column.type)} ${Number(column.notnull)} ${Number(column.pk)}`);
  if (columns.join(',') !== 'owner TEXT 0 1,version INTEGER 1 0') {
    throw new HostStoreFormatError('This Host ledger has a malformed host_store_format table. Keep it and open a new ledger file.');
  }
  const found = new Map<string, number>();
  for (const row of db.prepare('SELECT owner, version FROM host_store_format').all()) {
    if (typeof row.owner !== 'string' || typeof row.version !== 'number' || found.has(row.owner)) {
      throw new HostStoreFormatError('This Host ledger has a malformed host_store_format row. Keep it and open a new ledger file.');
    }
    found.set(row.owner, row.version);
  }
  return found;
}

function admitFormat(db: DatabaseSync, expected: Readonly<Record<string, number>>): 'empty' | 'current' {
  const found = storedFormats(db);
  if (!found) return 'empty';
  for (const [owner, version] of Object.entries(expected)) {
    if (!found.has(owner)) {
      throw new HostStoreFormatError(`This Host ledger has no ${owner} format; it was not written for ${owner}. Open a new ledger file.`);
    }
    if (found.get(owner) !== version) {
      throw new HostStoreFormatError(
        `This Host ledger holds ${owner} format ${found.get(owner)}; this build reads ${version}. Keep it and open a new ledger file.`,
      );
    }
  }
  for (const owner of found.keys()) {
    if (!Object.hasOwn(expected, owner)) {
      throw new HostStoreFormatError(
        `This Host ledger holds ${owner} data, and it was opened without the ${owner} format. Open it with that layer's options.`,
      );
    }
  }
  // Ensure required Step 4 row table exists (fail closed on corrupted/legacy DB).
  const hasExtensionRows = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='extension_rows'",
  ).get();
  if (!hasExtensionRows) {
    throw new HostStoreFormatError('This Host ledger is missing row-store tables. Keep it and open a new ledger file.');
  }
  return 'current';
}

const expiry = (value: unknown): number | null => (value === null ? null : time(value as number));
const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !value) throw new Error(`Invalid switch dump ${what}`);
  return value;
};
const record = (value: unknown, what: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid switch dump ${what}`);
  return value as Record<string, unknown>;
};
const serialized = (value: unknown, what: string): string => {
  const body = JSON.stringify(value);
  if (typeof body !== 'string') throw new Error(`Invalid switch dump ${what}`);
  return body;
};

function emptyMeta(): StoredMeta {
  return { sequence: 0, scanSequence: 0, scanWake: null };
}

function emptyState(): LedgerState {
  return {
    sequence: 0,
    scanSequence: 0,
    intents: {},
    executions: {},
    routines: {},
    occurrences: {},
    slots: {},
    outbox: {},
    applied: {},
    application: {},
    scanWake: null,
  };
}

function retiredKey(kind: TombstoneKind | 'row', identity: string): string {
  return `${kind}:${identity}`;
}

function intentPlaces(intent: Intent): RowPlace[] {
  const places: RowPlace[] = [];
  if (typeof intent.taskId === 'string' && !intent.taskId.includes('\0')) {
    places.push({ index: 'by_task', group: intent.taskId, at: 0n });
  }
  if (intent.conclusion) return places;
  const seq = typeof intent.sequence === 'number' && Number.isSafeInteger(intent.sequence) ? intent.sequence : 0;
  places.push({ index: 'open', group: '', at: BigInt(seq) });
  if (typeof intent.agent === 'string') {
    places.push({ index: 'agent', group: intent.agent, at: BigInt(seq) });
  }
  return places;
}

function occurrencePlaces(occurrence: Occurrence): RowPlace[] {
  if (occurrence.conclusion) return [];
  return [{ index: 'open', group: '', at: 0n }];
}

function outboxPlacesFor(db: DatabaseSync, tenant: string, key: string, row: Outbox): RowPlace[] {
  const existing = db.prepare(
    `SELECT at FROM extension_places
     WHERE tenant_id = ? AND area = '${AREA_OUTBOX}' AND name = 'kind' AND grp = ? AND key = ?`,
  );
  existing.setReadBigInts(true);
  const found = existing.get(tenant, row.kind, key) as { at: bigint } | undefined;
  if (found !== undefined) {
    return [{ index: 'kind', group: row.kind, at: found.at }];
  }
  const maxStmt = db.prepare(
    `SELECT COALESCE(MAX(at), 0) AS max_at FROM extension_places
     WHERE tenant_id = ? AND area = '${AREA_OUTBOX}' AND name = 'kind' AND grp = ?`,
  );
  maxStmt.setReadBigInts(true);
  const maxRow = maxStmt.get(tenant, row.kind) as { max_at: bigint } | undefined;
  return [{ index: 'kind', group: row.kind, at: (maxRow?.max_at ?? 0n) + 1n }];
}

interface InternalRowStatements {
  selectRow: StatementSync;
  selectArea: StatementSync;
  upsertRow: StatementSync;
  deleteRow: StatementSync;
  deletePlaces: StatementSync;
  insertPlace: StatementSync;
  selectRetired: StatementSync;
  expireArea: StatementSync;
}

const statementsByDb = new WeakMap<DatabaseSync, InternalRowStatements>();

function sqlOf(db: DatabaseSync): InternalRowStatements {
  let cached = statementsByDb.get(db);
  if (cached !== undefined) return cached;
  cached = {
    selectRow: db.prepare('SELECT body, wake FROM extension_rows WHERE tenant_id = ? AND area = ? AND key = ?'),
    selectArea: db.prepare('SELECT key, body, wake FROM extension_rows WHERE tenant_id = ? AND area = ? ORDER BY key'),
    upsertRow: db.prepare(
      `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT (tenant_id, area, key) DO UPDATE SET
         revision = extension_rows.revision + 1,
         wake = excluded.wake,
         body = excluded.body`,
    ),
    deleteRow: db.prepare('DELETE FROM extension_rows WHERE tenant_id = ? AND area = ? AND key = ?'),
    deletePlaces: db.prepare('DELETE FROM extension_places WHERE tenant_id = ? AND area = ? AND key = ?'),
    insertPlace: db.prepare(
      'INSERT INTO extension_places (tenant_id, area, name, grp, at, key) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    selectRetired: db.prepare(
      `SELECT 1 FROM extension_rows
       WHERE tenant_id = ? AND area = '${AREA_RETIRED}' AND key = ?
         AND (wake IS NULL OR wake > ?)`,
    ),
    expireArea: db.prepare(
      'DELETE FROM extension_rows WHERE tenant_id = ? AND area = ? AND wake IS NOT NULL AND wake <= ?',
    ),
  };
  statementsByDb.set(db, cached);
  return cached;
}

function upsertManagedRow(
  db: DatabaseSync,
  tenant: string,
  area: string,
  key: string,
  body: string,
  wake: SQLInputValue = null,
  places: readonly RowPlace[] = [],
  metrics?: ExtensionRowMetrics,
): void {
  const s = sqlOf(db);
  s.upsertRow.run(tenant, area, key, wake, body);
  if (metrics) metrics.rowsWritten += 1;
  s.deletePlaces.run(tenant, area, key);
  for (const place of places) {
    s.insertPlace.run(tenant, area, place.index, place.group, place.at, key);
    if (metrics) metrics.placesWritten += 1;
  }
}

function deleteManagedRow(
  db: DatabaseSync,
  tenant: string,
  area: string,
  key: string,
  metrics?: ExtensionRowMetrics,
): boolean {
  const s = sqlOf(db);
  s.deletePlaces.run(tenant, area, key);
  const changed = Number(s.deleteRow.run(tenant, area, key).changes) > 0;
  if (changed && metrics) metrics.rowsWritten += 1;
  return changed;
}

function readAreaMap<T>(
  db: DatabaseSync,
  tenant: string,
  area: string,
  metrics?: ExtensionRowMetrics,
): { map: Record<string, T>; raw: Map<string, { body: string; ord: bigint }> } {
  const stmt = db.prepare(
    `SELECT r.key, r.body, COALESCE(p.at, 0) AS ord
     FROM extension_rows r
     LEFT JOIN extension_places p
       ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''
     WHERE r.tenant_id = ? AND r.area = ?
     ORDER BY ord, r.key`,
  );
  stmt.setReadBigInts(true);
  const rows = stmt.all(tenant, area) as { key: string; body: string; ord: bigint }[];
  if (metrics) metrics.rowsRead += rows.length;
  const map: Record<string, T> = {};
  const raw = new Map<string, { body: string; ord: bigint }>();
  for (const row of rows) {
    raw.set(row.key, { body: row.body, ord: row.ord });
    map[row.key] = JSON.parse(row.body) as T;
  }
  return { map, raw };
}

function diffAndPersistMap<T>(
  db: DatabaseSync,
  tenant: string,
  area: string,
  beforeRaw: Map<string, { body: string; ord: bigint }>,
  afterMap: Record<string, T>,
  placesFor?: (value: T, key: string) => readonly RowPlace[],
  metrics?: ExtensionRowMetrics,
): boolean {
  let mutated = false;
  let maxOrd = -1n;
  for (const [key, value] of Object.entries(afterMap)) {
    const body = JSON.stringify(value);
    const prev = beforeRaw.get(key);
    const ord = prev !== undefined && prev.ord > maxOrd ? prev.ord : maxOrd + 1n;
    maxOrd = ord;
    if (prev !== undefined && prev.body === body && prev.ord === ord) continue;
    mutated = true;
    const extraPlaces = placesFor ? placesFor(value, key) : [];
    upsertManagedRow(
      db,
      tenant,
      area,
      key,
      body,
      null,
      [{ index: 'ord', group: '', at: ord }, ...extraPlaces],
      metrics,
    );
  }
  for (const key of beforeRaw.keys()) {
    if (Object.hasOwn(afterMap, key)) continue;
    mutated = true;
    deleteManagedRow(db, tenant, area, key, metrics);
  }
  return mutated;
}

function isK4ManagedArea(area: string, codec?: ApplicationRowCodec): boolean {
  return area.startsWith('k4.') || area.startsWith(APP_NAMESPACE_PREFIX)
    || (codec !== undefined && area.startsWith(codec.areaPrefix));
}

function readCodecAreas(
  db: DatabaseSync,
  tenant: string,
  areaPrefix: string,
  metrics?: ExtensionRowMetrics,
): {
  areas: Map<string, ApplicationRowEntry[]>;
  raw: Map<string, Map<string, { body: string; ord: bigint }>>;
} {
  const stmt = db.prepare(
    `SELECT r.area, r.key, r.body, COALESCE(p.at, 0) AS ord
     FROM extension_rows r
     LEFT JOIN extension_places p
       ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''
     WHERE r.tenant_id = ? AND r.area LIKE ?
     ORDER BY r.area, ord, r.key`,
  );
  stmt.setReadBigInts(true);
  const rows = stmt.all(tenant, `${areaPrefix}%`) as { area: string; key: string; body: string; ord: bigint }[];
  if (metrics) metrics.rowsRead += rows.length;
  const areas = new Map<string, ApplicationRowEntry[]>();
  const raw = new Map<string, Map<string, { body: string; ord: bigint }>>();
  for (const row of rows) {
    let list = areas.get(row.area);
    if (!list) areas.set(row.area, list = []);
    list.push({ key: row.key, body: row.body });
    let areaRaw = raw.get(row.area);
    if (!areaRaw) raw.set(row.area, areaRaw = new Map());
    areaRaw.set(row.key, { body: row.body, ord: row.ord });
  }
  return { areas, raw };
}

function diffCodecAreas(
  db: DatabaseSync,
  tenant: string,
  codec: ApplicationRowCodec,
  beforeRaw: Map<string, Map<string, { body: string; ord: bigint }>>,
  afterAreas: ReadonlyMap<string, readonly ApplicationRowEntry[]>,
  metrics?: ExtensionRowMetrics,
): void {
  const { areaPrefix, placesOf, wakeOf } = codec;
  for (const [area, entries] of afterAreas) {
    if (!area.startsWith(areaPrefix)) {
      throw new Error(`ApplicationRowCodec area ${area} must start with ${areaPrefix}`);
    }
    const before = beforeRaw.get(area);
    const seen = new Set<string>();
    let maxOrd = -1n;
    for (const entry of entries) {
      seen.add(entry.key);
      const prev = before?.get(entry.key);
      const ord = prev !== undefined && prev.ord > maxOrd ? prev.ord : maxOrd + 1n;
      maxOrd = ord;
      if (prev !== undefined && prev.body === entry.body && prev.ord === ord) continue;
      const extraPlaces = placesOf ? placesOf(area, entry.key, entry.body) : [];
      const wake = wakeOf ? wakeOf(area, entry.key, entry.body) : null;
      upsertManagedRow(
        db,
        tenant,
        area,
        entry.key,
        entry.body,
        wake,
        [{ index: 'ord', group: '', at: ord }, ...extraPlaces],
        metrics,
      );
    }
    if (before) {
      for (const key of before.keys()) {
        if (!seen.has(key)) deleteManagedRow(db, tenant, area, key, metrics);
      }
    }
  }
  for (const [area, before] of beforeRaw) {
    if (afterAreas.has(area)) continue;
    for (const key of before.keys()) deleteManagedRow(db, tenant, area, key, metrics);
  }
}

/**
 * Row-based single-owner Host ledger backed by the co-frozen Step 4 tables
 * (`runs`, `requests`, `queues`, `extension_rows`, `extension_places`, `actions`).
 * Zero whole-tenant JSON blob persistence (`host_ledger` dropped in #3524 Step 4b).
 */
export class HostLedger {
  private readonly db: DatabaseSync;
  private readonly outboxListeners = new Set<() => void>();
  private readonly projectionLimits?: Readonly<ProjectionOutboxLimits>;
  private readonly applicationCodec?: ApplicationRowCodec;
  private readonly metrics?: ExtensionRowMetrics;
  /** An application checks this identity to prove that its veto guards every compaction. */
  readonly compactVeto?: CompactVeto;
  /** The `host_store_format` rows of this ledger by owner: `k4` and each expected format. */
  readonly formats: Readonly<Record<string, number>>;
  /** Area prefix of the registered `ApplicationRowCodec` (e.g. `'k8.'`), or `undefined` when none is registered. */
  readonly applicationAreaPrefix: string | undefined;
  /** Unified row-based extension store sharing this SQLite database. */
  readonly extensionRows: SqliteExtensionRowStore;
  /** Unified row-based Run + Queue + Extension store sharing this SQLite database. */
  readonly runs: SqliteRunStore;
  readonly #tenantId: TenantId;
  #activeWriter = false;

  #assertNoActiveTx(kind: 'read' | 'write'): void {
    if (this.#activeWriter || this.db.isTransaction) {
      throw new Error(
        kind === 'write'
          ? 'cannot start a transaction within a transaction'
          : 'Cannot start an independent HostLedger read while a transaction is active',
      );
    }
  }

  #runSyncWrite<T>(fn: () => T): T {
    this.#assertNoActiveTx('write');
    this.#activeWriter = true;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      const value = fn();
      if (value && typeof (value as { then?: unknown }).then === 'function') {
        throw new Error('Host transactions must be synchronous');
      }
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#activeWriter = false;
    }
  }

  #runSyncRead<T>(fn: () => T): T {
    if (!this.db.isOpen) this.db.prepare('SELECT 1 FROM extension_rows LIMIT 1');
    this.#assertNoActiveTx('read');
    this.db.exec('BEGIN');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Post-commit hints for newly inserted projections. The durable outbox is the authority. */
  onOutbox(listener: () => void): () => void {
    this.outboxListeners.add(listener);
    return () => { this.outboxListeners.delete(listener); };
  }

  constructor(filename: string, readonly tenant: string, options: HostLedgerOptions = {}) {
    if (options.compactVeto !== undefined) {
      if (typeof options.compactVeto !== 'function') throw new Error('The compact veto must be a function');
      this.compactVeto = options.compactVeto;
    }
    if (options.projectionOutboxLimits !== undefined) {
      const { maxCount, maxBytes } = options.projectionOutboxLimits;
      if (maxCount === undefined && maxBytes === undefined) throw new Error('Supply a projection outbox limit');
      for (const value of [maxCount, maxBytes]) {
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
          throw new Error('Projection outbox limits must be nonnegative safe integers');
        }
      }
      this.projectionLimits = Object.freeze({ maxCount, maxBytes });
    }
    if (!filename || !tenant.trim()) throw new Error('Select a Host database and tenant');
    this.#tenantId = makeTenantId(tenant);
    if (options.applicationCodec !== undefined) {
      if (!options.applicationCodec.areaPrefix || options.applicationCodec.areaPrefix.startsWith('k4.')
        || options.applicationCodec.areaPrefix.startsWith(APP_NAMESPACE_PREFIX)) {
        throw new Error('ApplicationRowCodec must use an application-owned area prefix');
      }
      this.applicationCodec = options.applicationCodec;
    }
    this.applicationAreaPrefix = this.applicationCodec?.areaPrefix;
    this.metrics = options.rowMetrics;
    const formats = this.formats = expectedFormats(options.expectedFormats);
    readSqliteFileUnchanged(filename, (db) => admitFormat(db, formats));
    const { DatabaseSync: Database } = loadSqliteModule();
    this.db = new Database(sqliteOpenPath(filename));
    try {
      this.db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (admitFormat(this.db, formats) === 'empty') {
          this.db.exec(SCHEMA);
          const row = this.db.prepare('INSERT INTO host_store_format VALUES (?, ?)');
          for (const [owner, version] of Object.entries(formats)) row.run(owner, version);
        }
        this.db.prepare(
          `INSERT OR IGNORE INTO extension_rows (tenant_id, area, key, revision, wake, body)
           VALUES (?, ?, ?, 1, NULL, ?)`,
        ).run(tenant, AREA_META, META_KEY, JSON.stringify(emptyMeta()));
        this.db.exec('COMMIT');
      } catch (error) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
        throw error;
      }
      this.db.exec('PRAGMA journal_mode=WAL');

      let serialTail: Promise<void> = Promise.resolve();
      const serialize = <T>(fn: () => T): Promise<T> => {
        const next = serialTail.then(() => fn(), () => fn());
        serialTail = next.then(() => undefined, () => undefined);
        return next;
      };
      // Keep BEGIN IMMEDIATE, all SQLite mutations, and COMMIT inside one synchronous execution
      // segment with zero intervening await so sync and async callers share one tx authority (GK4B2-002).
      const runner: SqliteRowRunner = {
        run: <T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T> =>
          serialize(() => this.#runSyncRead(() => {
            const value = operation(this.db);
            if (value && typeof (value as { then?: unknown }).then === 'function') {
              throw new Error('HostLedger SQLite read operations must be synchronous');
            }
            return value as T;
          })),
        transaction: <T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T> =>
          serialize(() => this.#runSyncWrite(() => operation(this.db) as T)),
      };
      this.extensionRows = new SqliteExtensionRowStore(runner, this.metrics);
      this.runs = new SqliteRunStore(runner, {
        deliverMailbox: false,
        requireRegisteredDevice: false,
        ...(this.metrics === undefined ? {} : { metrics: this.metrics }),
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** O(1) point read of one `Intent` row by hashed id. */
  getIntent(id: string): Intent | undefined {
    return this.#runSyncRead(() => {
      const row = loadRowFromDb(this.db, this.#tenantId, AREA_INTENT, id, this.metrics);
      return row === null ? undefined : JSON.parse(row.value) as Intent;
    });
  }

  /** O(1) point read of one `Execution` row by `taskId`. */
  getExecution(id: string): Execution | undefined {
    return this.#runSyncRead(() => {
      const row = loadRowFromDb(this.db, this.#tenantId, AREA_EXECUTION, id, this.metrics);
      return row === null ? undefined : JSON.parse(row.value) as Execution;
    });
  }

  /** O(open intents) indexed read using `extension_places` (`index = 'open'`). */
  openIntents(): Intent[] {
    return this.#runSyncRead(() => {
      const places = readPlacesFromDb(this.db, this.#tenantId, AREA_INTENT, 'open', '', { limit: 100_000 }, this.metrics);
      if (places.length === 0) return [];
      const loaded = loadRowsFromDb(
        this.db,
        this.#tenantId,
        places.map((p) => ({ area: AREA_INTENT, key: p.key })),
        this.metrics,
      );
      const intents: Intent[] = [];
      for (const entry of loaded.values()) {
        intents.push(JSON.parse(entry.value) as Intent);
      }
      return intents;
    });
  }

  #outboxRowsInTx(kind?: Outbox['kind']): [string, Outbox][] {
    if (kind !== undefined) {
      const places = readPlacesFromDb(this.db, this.#tenantId, AREA_OUTBOX, 'kind', kind, { limit: 100_000 }, this.metrics);
      if (places.length === 0) return [];
      const loaded = loadRowsFromDb(
        this.db,
        this.#tenantId,
        places.map((p) => ({ area: AREA_OUTBOX, key: p.key })),
        this.metrics,
      );
      const result: [string, Outbox][] = [];
      for (const p of places) {
        const entry = loaded.get(`${AREA_OUTBOX}\0${p.key}`);
        if (entry !== undefined) result.push([p.key, JSON.parse(entry.value) as Outbox]);
      }
      return result;
    }
    const { map } = readAreaMap<Outbox>(this.db, this.tenant, AREA_OUTBOX, this.metrics);
    return Object.entries(map);
  }

  /** O(open outbox) indexed read of outbox rows, optionally filtered by `kind`. */
  outboxRows(kind?: Outbox['kind']): [string, Outbox][] {
    return this.#runSyncRead(() => this.#outboxRowsInTx(kind));
  }

  /** Reads every routine row (bounded by routine count, never history). */
  routines(): Routine[] {
    return this.#runSyncRead(() => {
      const { map } = readAreaMap<Routine>(this.db, this.tenant, AREA_ROUTINE, this.metrics);
      return Object.values(map);
    });
  }

  /** O(open occurrences) indexed read using `extension_places` (`index = 'open'`). */
  openOccurrences(): Occurrence[] {
    return this.#runSyncRead(() => {
      const places = readPlacesFromDb(this.db, this.#tenantId, AREA_OCCURRENCE, 'open', '', { limit: 100_000 }, this.metrics);
      if (places.length === 0) return [];
      const loaded = loadRowsFromDb(
        this.db,
        this.#tenantId,
        places.map((p) => ({ area: AREA_OCCURRENCE, key: p.key })),
        this.metrics,
      );
      const result: Occurrence[] = [];
      for (const p of places) {
        const entry = loaded.get(`${AREA_OCCURRENCE}\0${p.key}`);
        if (entry !== undefined) result.push(JSON.parse(entry.value) as Occurrence);
      }
      return result;
    });
  }

  /**
   * Executes a read-only O(1)/O(open) query directly against the row tables without scanning settled history.
   */
  readRows<T>(
    apply: (tx: Pick<HostRowTransaction, 'db' | 'tenant' | 'loadRow' | 'loadRows' | 'places' | 'countPlaces' | 'wakingRows' | 'rows'>) => T,
  ): T {
    return this.#runSyncRead(() => {
      const port = this.#openApplicationRows();
      let open = true;
      const assertOpen = () => {
        if (!open) throw new Error('The row read transaction is closed');
      };
      const tx = Object.freeze({
        db: this.db,
        tenant: this.#tenantId,
        loadRow: (area: string, key: string) => {
          assertOpen();
          return loadRowFromDb(this.db, this.#tenantId, area, key, this.metrics);
        },
        loadRows: (keys: readonly RowKey[]) => {
          assertOpen();
          return loadRowsFromDb(this.db, this.#tenantId, keys, this.metrics);
        },
        places: (
          area: string,
          index: string,
          group: string,
          options?: { readonly after?: { readonly at: bigint; readonly key: string }; readonly limit?: number },
        ) => {
          assertOpen();
          return readPlacesFromDb(this.db, this.#tenantId, area, index, group, options, this.metrics);
        },
        countPlaces: (
          area: string,
          index: string,
          group: string,
          options?: { readonly upTo?: { readonly at: bigint; readonly key: string } },
        ) => {
          assertOpen();
          return countPlacesFromDb(this.db, this.#tenantId, area, index, group, options, this.metrics);
        },
        wakingRows: (area: string, until: bigint, options?: { readonly after?: WakingRow; readonly limit?: number }) => {
          assertOpen();
          return readWakingRowsFromDb(this.db, area, until, options, this.metrics);
        },
        rows: port.rows,
      });
      try {
        return apply(tx);
      } finally {
        open = false;
        port.close();
      }
    });
  }

  /**
   * O(open) snapshot of K4 runtime state (`k4.meta`, open intents, executions of open intents,
   * routines, open occurrences, and open outbox rows). Never scans settled history or application rows.
   */
  k4OpenSnapshot(): LedgerState {
    return this.#runSyncRead(() => this.#readK4OpenState().state);
  }

  #readK4OpenState(
    extraIntentIds: readonly string[] = [],
    extraExecutionTaskIds: readonly string[] = [],
  ): {
    state: LedgerState;
    metaRaw: string;
    intentsRaw: Map<string, { body: string; ord: bigint }>;
    executionsRaw: Map<string, { body: string; ord: bigint }>;
    routinesRaw: Map<string, { body: string; ord: bigint }>;
    occurrencesRaw: Map<string, { body: string; ord: bigint }>;
    outboxRaw: Map<string, { body: string; ord: bigint }>;
    appliedRaw: Map<string, { body: string; ord: bigint }>;
  } {
    const s = sqlOf(this.db);
    const metaRow = s.selectRow.get(this.tenant, AREA_META, META_KEY) as { body: string } | undefined;
    if (this.metrics) this.metrics.rowsRead += 1;
    if (metaRow === undefined) throw new Error('Missing Host ledger');
    const meta = JSON.parse(metaRow.body) as StoredMeta;

    const readOrd = (area: string, key: string): bigint => {
      const stmt = this.db.prepare(
        `SELECT at FROM extension_places WHERE tenant_id = ? AND area = ? AND key = ? AND name = 'ord' AND grp = ''`,
      );
      stmt.setReadBigInts(true);
      const found = stmt.get(this.tenant, area, key) as { at: bigint } | undefined;
      return found?.at ?? 0n;
    };

    const outbox = readAreaMap<Outbox>(this.db, this.tenant, AREA_OUTBOX, this.metrics);
    const intentPlacesList = readPlacesFromDb(this.db, this.#tenantId, AREA_INTENT, 'open', '', { limit: 100_000 }, this.metrics);
    const intentKeySet = new Set<string>(intentPlacesList.map(p => p.key));
    for (const row of Object.values(outbox.map)) {
      if (row.kind === 'intent') intentKeySet.add(row.intentId);
    }
    for (const id of extraIntentIds) intentKeySet.add(id);
    const executionKeySet = new Set<string>();
    for (const tid of extraExecutionTaskIds) {
      executionKeySet.add(tid);
      for (const p of readPlacesFromDb(this.db, this.#tenantId, AREA_INTENT, 'by_task', tid, { limit: 8 }, this.metrics)) {
        intentKeySet.add(p.key);
      }
    }
    const intents: Record<string, Intent> = {};
    const intentsRaw = new Map<string, { body: string; ord: bigint }>();
    if (intentKeySet.size > 0) {
      const loaded = loadRowsFromDb(
        this.db,
        this.#tenantId,
        [...intentKeySet].map(key => ({ area: AREA_INTENT, key })),
        this.metrics,
      );
      for (const key of intentKeySet) {
        const entry = loaded.get(`${AREA_INTENT}\0${key}`);
        if (entry === undefined) continue;
        const intent = JSON.parse(entry.value) as Intent;
        intents[key] = intent;
        intentsRaw.set(key, { body: entry.value, ord: readOrd(AREA_INTENT, key) });
        for (let gen = 0; gen <= intent.generation; gen++) {
          executionKeySet.add(taskId(intent.key, gen));
        }
      }
    }
    const executionKeys: RowKey[] = [...executionKeySet].map(key => ({ area: AREA_EXECUTION, key }));

    const executions: Record<string, Execution> = {};
    const executionsRaw = new Map<string, { body: string; ord: bigint }>();
    if (executionKeys.length > 0) {
      const loaded = loadRowsFromDb(this.db, this.#tenantId, executionKeys, this.metrics);
      for (const k of executionKeys) {
        const entry = loaded.get(`${AREA_EXECUTION}\0${k.key}`);
        if (entry === undefined) continue;
        executions[k.key] = JSON.parse(entry.value) as Execution;
        executionsRaw.set(k.key, { body: entry.value, ord: readOrd(AREA_EXECUTION, k.key) });
      }
    }

    const applied: Record<string, true> = {};
    const appliedRaw = new Map<string, { body: string; ord: bigint }>();
    if (executionKeys.length > 0) {
      const appliedKeys = executionKeys.map(k => ({ area: AREA_APPLIED, key: k.key }));
      const loaded = loadRowsFromDb(this.db, this.#tenantId, appliedKeys, this.metrics);
      for (const k of appliedKeys) {
        const entry = loaded.get(`${AREA_APPLIED}\0${k.key}`);
        if (entry === undefined) continue;
        applied[k.key] = JSON.parse(entry.value) as true;
        appliedRaw.set(k.key, { body: entry.value, ord: readOrd(AREA_APPLIED, k.key) });
      }
    }

    const routines = readAreaMap<Routine>(this.db, this.tenant, AREA_ROUTINE, this.metrics);
    const occPlacesList = readPlacesFromDb(this.db, this.#tenantId, AREA_OCCURRENCE, 'open', '', { limit: 100_000 }, this.metrics);
    const occurrences: Record<string, Occurrence> = {};
    const occurrencesRaw = new Map<string, { body: string; ord: bigint }>();
    if (occPlacesList.length > 0) {
      const loaded = loadRowsFromDb(
        this.db,
        this.#tenantId,
        occPlacesList.map(p => ({ area: AREA_OCCURRENCE, key: p.key })),
        this.metrics,
      );
      for (const p of occPlacesList) {
        const entry = loaded.get(`${AREA_OCCURRENCE}\0${p.key}`);
        if (entry === undefined) continue;
        occurrences[p.key] = JSON.parse(entry.value) as Occurrence;
        occurrencesRaw.set(p.key, { body: entry.value, ord: readOrd(AREA_OCCURRENCE, p.key) });
      }
    }

    const state: LedgerState = {
      sequence: meta.sequence,
      scanSequence: meta.scanSequence,
      ...(meta.memory === undefined ? {} : { memory: meta.memory }),
      ...(meta.ignoredWakes === undefined ? {} : { ignoredWakes: meta.ignoredWakes }),
      intents,
      executions,
      routines: routines.map,
      occurrences,
      slots: {},
      outbox: outbox.map,
      applied,
      application: {},
      scanWake: meta.scanWake,
    };
    return {
      state,
      metaRaw: metaRow.body,
      intentsRaw,
      executionsRaw,
      routinesRaw: routines.raw,
      occurrencesRaw,
      outboxRaw: outbox.raw,
      appliedRaw,
    };
  }

  /**
   * Synchronous O(open) K4 transaction operating only on `k4.meta`, open intents, executions of open
   * intents, routines, open occurrences, and open outbox rows, plus direct `HostRowTransaction` access
   * for any caller-selected application rows. Never scans settled history!
   */
  k4OpenTransaction<T>(
    apply: (state: LedgerState, tx: HostRowTransaction) => T,
    options?: { readonly extraIntentIds?: readonly string[]; readonly extraExecutionTaskIds?: readonly string[] },
  ): T {
    let addedProjection = false;
    const result = this.#runSyncWrite(() => {
    const port = this.#openApplicationRows();
    let open = true;
    const assertOpen = () => {
      if (!open) throw new Error('The k4 open transaction is closed');
    };
    const nextOrdOf = (area: string): bigint => {
      const stmt = this.db.prepare(
        `SELECT COALESCE(MAX(at), -1) AS max_at FROM extension_places WHERE tenant_id = ? AND area = ? AND name = 'ord' AND grp = ''`,
      );
      stmt.setReadBigInts(true);
      const found = stmt.get(this.tenant, area) as { max_at: bigint } | undefined;
      return (found?.max_at ?? -1n) + 1n;
    };
    const persistPartialMap = <V>(
      area: string,
      beforeRaw: Map<string, { body: string; ord: bigint }>,
      afterMap: Record<string, V>,
      placesFor?: (value: V, key: string) => readonly RowPlace[],
    ): boolean => {
      let mutated = false;
      let nextOrd: bigint | undefined;
      for (const [key, value] of Object.entries(afterMap)) {
        const body = JSON.stringify(value);
        const prev = beforeRaw.get(key);
        if (prev !== undefined && prev.body === body) continue;
        mutated = true;
        const ord = prev !== undefined ? prev.ord : (nextOrd = nextOrd === undefined ? nextOrdOf(area) : nextOrd + 1n);
        const extraPlaces = placesFor ? placesFor(value, key) : [];
        upsertManagedRow(
          this.db,
          this.tenant,
          area,
          key,
          body,
          null,
          [{ index: 'ord', group: '', at: ord }, ...extraPlaces],
          this.metrics,
        );
      }
      for (const key of beforeRaw.keys()) {
        if (Object.hasOwn(afterMap, key)) continue;
        mutated = true;
        deleteManagedRow(this.db, this.tenant, area, key, this.metrics);
      }
      return mutated;
    };
      const loaded = this.#readK4OpenState(options?.extraIntentIds, options?.extraExecutionTaskIds);
      const { state } = loaded;
      const existingIntents = new Set(Object.keys(state.intents));
      const priorOutbox = new Set(Object.keys(state.outbox));
      const beforeUsage = this.projectionLimits
        ? projectionUsageFromOutbox(Object.entries(state.outbox))
        : undefined;
      const tx: HostRowTransaction = Object.freeze<HostRowTransaction>({
        db: this.db,
        tenant: this.#tenantId,
        loadRow: (area, key) => {
          assertOpen();
          return loadRowFromDb(this.db, this.#tenantId, area, key, this.metrics);
        },
        loadRows: (keys) => {
          assertOpen();
          return loadRowsFromDb(this.db, this.#tenantId, keys, this.metrics);
        },
        places: (area, index, group, opts) => {
          assertOpen();
          return readPlacesFromDb(this.db, this.#tenantId, area, index, group, opts, this.metrics);
        },
        countPlaces: (area, index, group, opts) => {
          assertOpen();
          return countPlacesFromDb(this.db, this.#tenantId, area, index, group, opts, this.metrics);
        },
        wakingRows: (area, until, opts) => {
          assertOpen();
          return readWakingRowsFromDb(this.db, area, until, opts, this.metrics);
        },
        checkRow: (check) => {
          assertOpen();
          validateRunCommit({ runs: [], checks: [check], rows: [] });
          checkRowInTx(this.db, this.#tenantId, check, this.metrics);
        },
        putRow: (row) => {
          assertOpen();
          validateRunCommit({ runs: [], checks: [], rows: [row] });
          putRowInTx(this.db, this.#tenantId, row, this.metrics);
        },
        deleteRow: (area, key) => {
          assertOpen();
          return deleteManagedRow(this.db, this.tenant, area, key, this.metrics);
        },
        publishProjection: (id, value) => {
          assertOpen();
          const key = `projection:${hash(id)}`;
          const prior = state.outbox[key];
          state.outbox[key] = {
            kind: 'projection',
            id,
            value: structuredClone(value),
            ...(prior?.kind === 'projection' && prior.lastError !== undefined ? { lastError: prior.lastError } : {}),
          };
        },
        rows: port.rows,
      });
      let innerResult: T;
      try {
        innerResult = apply(state, tx);
      } finally {
        open = false;
        port.close();
      }
      if (innerResult && typeof (innerResult as { then?: unknown }).then === 'function') {
        throw new Error('Host transactions must be synchronous');
      }
      const retiredCheck = this.db.prepare(
        `SELECT 1 FROM extension_rows WHERE tenant_id = ? AND area = '${AREA_RETIRED}' AND key = ?`,
      );
      for (const [id, intent] of Object.entries(state.intents)) {
        if (existingIntents.has(id)) continue;
        if (
          retiredCheck.get(this.tenant, retiredKey('intent', id))
          || (isOccurrenceIntentKey(intent.key)
            && (intent.key !== occurrenceIntentKey(intent.occurrence!)
              || state.occurrences[intent.occurrence!]?.intentId !== id))
        ) {
          throw new RetiredIntentIdentityError();
        }
      }
      if (this.projectionLimits && beforeUsage) {
        const afterUsage = projectionUsageFromOutbox(Object.entries(state.outbox));
        const countLimit = this.projectionLimits.maxCount ?? Infinity;
        const byteLimit = this.projectionLimits.maxBytes ?? Infinity;
        const recovering = beforeUsage.count > countLimit || beforeUsage.bytes > byteLimit;
        if (recovering ? afterUsage.count > beforeUsage.count || afterUsage.bytes > beforeUsage.bytes
          : afterUsage.count > countLimit || afterUsage.bytes > byteLimit) {
          throw new OutboxFullError();
        }
      }

      const nextMeta: StoredMeta = {
        sequence: state.sequence,
        scanSequence: state.scanSequence,
        scanWake: state.scanWake,
        ...(state.ignoredWakes === undefined ? {} : { ignoredWakes: state.ignoredWakes }),
        ...(state.memory === undefined ? {} : { memory: state.memory }),
      };
      const metaRawAfter = JSON.stringify(nextMeta);
      if (metaRawAfter !== loaded.metaRaw) {
        upsertManagedRow(this.db, this.tenant, AREA_META, META_KEY, metaRawAfter, null, [], this.metrics);
      }
      persistPartialMap(AREA_INTENT, loaded.intentsRaw, state.intents, intentPlaces);
      persistPartialMap(AREA_EXECUTION, loaded.executionsRaw, state.executions);
      persistPartialMap(AREA_APPLIED, loaded.appliedRaw, state.applied);
      diffAndPersistMap(this.db, this.tenant, AREA_ROUTINE, loaded.routinesRaw, state.routines, undefined, this.metrics);
      persistPartialMap(AREA_OCCURRENCE, loaded.occurrencesRaw, state.occurrences, occurrencePlaces);
      const outboxChanged = diffAndPersistMap(
        this.db,
        this.tenant,
        AREA_OUTBOX,
        loaded.outboxRaw,
        state.outbox,
        (value, key) => outboxPlacesFor(this.db, this.tenant, key, value),
        this.metrics,
      );
      if (outboxChanged) {
        addedProjection = Object.entries(state.outbox).some(([key, row]) => row.kind === 'projection' && !priorOutbox.has(key));
      }
      return structuredClone(innerResult);
    });
    if (addedProjection) this.#notifyOutboxListeners();
    return result;
  }

  /** O(1) read of projection outbox usage using the `kind = 'projection'` index. */
  projectionOutboxUsage(): ProjectionOutboxUsage {
    return projectionUsageFromOutbox(this.outboxRows('projection'));
  }

  /** Reconstructs the full tenant {@link LedgerState} from its row tables (for snapshots, diagnostics, and switch dumps). */
  snapshot(): LedgerState {
    return this.#runSyncRead(() => this.#readFullState().state);
  }

  #readFullState(): {
    state: LedgerState;
    metaRaw: string;
    intentsRaw: Map<string, { body: string; ord: bigint }>;
    executionsRaw: Map<string, { body: string; ord: bigint }>;
    routinesRaw: Map<string, { body: string; ord: bigint }>;
    occurrencesRaw: Map<string, { body: string; ord: bigint }>;
    slotsRaw: Map<string, { body: string; ord: bigint }>;
    outboxRaw: Map<string, { body: string; ord: bigint }>;
    appliedRaw: Map<string, { body: string; ord: bigint }>;
    applicationRaw: Map<string, { body: string; ord: bigint }>;
    codecRaw?: Map<string, Map<string, { body: string; ord: bigint }>>;
  } {
    const s = sqlOf(this.db);
    const metaRow = s.selectRow.get(this.tenant, AREA_META, META_KEY) as { body: string } | undefined;
    if (this.metrics) this.metrics.rowsRead += 1;
    if (metaRow === undefined) throw new Error('Missing Host ledger');
    const meta = JSON.parse(metaRow.body) as StoredMeta;
    const intents = readAreaMap<Intent>(this.db, this.tenant, AREA_INTENT, this.metrics);
    const executions = readAreaMap<Execution>(this.db, this.tenant, AREA_EXECUTION, this.metrics);
    const routines = readAreaMap<Routine>(this.db, this.tenant, AREA_ROUTINE, this.metrics);
    const occurrences = readAreaMap<Occurrence>(this.db, this.tenant, AREA_OCCURRENCE, this.metrics);
    const slots = readAreaMap<string>(this.db, this.tenant, AREA_SLOT, this.metrics);
    const outbox = readAreaMap<Outbox>(this.db, this.tenant, AREA_OUTBOX, this.metrics);
    const applied = readAreaMap<true>(this.db, this.tenant, AREA_APPLIED, this.metrics);
    const application = readAreaMap<Json>(this.db, this.tenant, AREA_APPLICATION, this.metrics);
    let codecRaw: Map<string, Map<string, { body: string; ord: bigint }>> | undefined;
    if (this.applicationCodec) {
      const loadedCodec = readCodecAreas(this.db, this.tenant, this.applicationCodec.areaPrefix, this.metrics);
      codecRaw = loadedCodec.raw;
      if (loadedCodec.areas.size > 0) {
        Object.assign(application.map, this.applicationCodec.read(loadedCodec.areas));
      }
    }

    const state: LedgerState = {
      sequence: meta.sequence,
      scanSequence: meta.scanSequence,
      ...(meta.memory === undefined ? {} : { memory: meta.memory }),
      ...(meta.ignoredWakes === undefined ? {} : { ignoredWakes: meta.ignoredWakes }),
      intents: intents.map,
      executions: executions.map,
      routines: routines.map,
      occurrences: occurrences.map,
      slots: slots.map,
      outbox: outbox.map,
      applied: applied.map,
      application: application.map,
      scanWake: meta.scanWake,
    };
    return {
      state,
      metaRaw: metaRow.body,
      intentsRaw: intents.raw,
      executionsRaw: executions.raw,
      routinesRaw: routines.raw,
      occurrencesRaw: occurrences.raw,
      slotsRaw: slots.raw,
      outboxRaw: outbox.raw,
      appliedRaw: applied.raw,
      applicationRaw: application.raw,
      ...(codecRaw === undefined ? {} : { codecRaw }),
    };
  }

  /**
   * Executes one O(1) synchronous row transaction directly against `extension_rows` /
   * `extension_places` / `runs` / `queues`, without ever reading or rewriting unrelated history rows.
   */
  rowTransaction<T>(apply: (tx: HostRowTransaction) => T): T {
    let addedProjection = false;
    const result = this.#runSyncWrite(() => {
    const port = this.#openApplicationRows();
    let open = true;
    const assertOpen = () => {
      if (!open) throw new Error('The row transaction is closed');
    };
    const tx: HostRowTransaction = Object.freeze<HostRowTransaction>({
      db: this.db,
      tenant: this.#tenantId,
      loadRow: (area, key) => {
        assertOpen();
        return loadRowFromDb(this.db, this.#tenantId, area, key, this.metrics);
      },
      loadRows: (keys) => {
        assertOpen();
        return loadRowsFromDb(this.db, this.#tenantId, keys, this.metrics);
      },
      places: (area, index, group, options) => {
        assertOpen();
        return readPlacesFromDb(this.db, this.#tenantId, area, index, group, options, this.metrics);
      },
      countPlaces: (area, index, group, options) => {
        assertOpen();
        return countPlacesFromDb(this.db, this.#tenantId, area, index, group, options, this.metrics);
      },
      wakingRows: (area, until, options) => {
        assertOpen();
        return readWakingRowsFromDb(this.db, area, until, options, this.metrics);
      },
      checkRow: (check) => {
        assertOpen();
        validateRunCommit({ runs: [], checks: [check], rows: [] });
        checkRowInTx(this.db, this.#tenantId, check, this.metrics);
      },
      putRow: (row) => {
        assertOpen();
        validateRunCommit({ runs: [], checks: [], rows: [row] });
        putRowInTx(this.db, this.#tenantId, row, this.metrics);
      },
      deleteRow: (area, key) => {
        assertOpen();
        return deleteManagedRow(this.db, this.tenant, area, key, this.metrics);
      },
      publishProjection: (id, value) => {
        assertOpen();
        const key = `projection:${hash(id)}`;
        const existingRow = loadRowFromDb(this.db, this.#tenantId, AREA_OUTBOX, key, this.metrics);
        const prior = existingRow === null ? undefined : JSON.parse(existingRow.value) as Outbox;
        const nextRow: Outbox = {
          kind: 'projection',
          id,
          value: structuredClone(value),
          ...(prior?.kind === 'projection' && prior.lastError !== undefined ? { lastError: prior.lastError } : {}),
        };
        if (this.projectionLimits) {
          const beforeRows = this.#outboxRowsInTx('projection');
          const before = projectionUsageFromOutbox(beforeRows);
          const afterMap = new Map<string, Outbox>(beforeRows);
          afterMap.set(key, nextRow);
          const after = projectionUsageFromOutbox(afterMap.entries());
          const countLimit = this.projectionLimits.maxCount ?? Infinity;
          const byteLimit = this.projectionLimits.maxBytes ?? Infinity;
          const recovering = before.count > countLimit || before.bytes > byteLimit;
          if (recovering ? after.count > before.count || after.bytes > before.bytes
            : after.count > countLimit || after.bytes > byteLimit) {
            throw new OutboxFullError();
          }
        }
        upsertManagedRow(
          this.db,
          this.tenant,
          AREA_OUTBOX,
          key,
          JSON.stringify(nextRow),
          null,
          outboxPlacesFor(this.db, this.tenant, key, nextRow),
          this.metrics,
        );
        if (existingRow === null) addedProjection = true;
      },
      rows: port.rows,
    });
    let innerResult: T;
    try {
      innerResult = apply(tx);
    } finally {
      open = false;
      port.close();
    }
    if (innerResult && typeof (innerResult as { then?: unknown }).then === 'function') {
      throw new Error('Host transactions must be synchronous');
    }
    return structuredClone(innerResult);
    });
    if (addedProjection) this.#notifyOutboxListeners();
    return result;
  }

  /**
   * Synchronous transaction exposing `LedgerState` and `ApplicationRows` while persisting
   * ONLY the modified individual rows in `extension_rows` + `extension_places`.
   */
  transaction<T>(apply: (state: LedgerState, rows: ApplicationRows) => T): T {
    let addedProjection = false;
    const result = this.#runSyncWrite(() => {
      const loaded = this.#readFullState();
      const { state } = loaded;
      const existingIntents = new Set(Object.keys(state.intents));
      const priorOutbox = new Set(Object.keys(state.outbox));
      const beforeUsage = this.projectionLimits
        ? projectionUsageFromOutbox(Object.entries(state.outbox))
        : undefined;
      const port = this.#openApplicationRows();
      let innerResult: T;
      try {
        innerResult = apply(state, port.rows);
      } finally {
        port.close();
      }
      if (innerResult && typeof (innerResult as { then?: unknown }).then === 'function') {
        throw new Error('Host transactions must be synchronous');
      }
      const retiredCheck = this.db.prepare(
        `SELECT 1 FROM extension_rows WHERE tenant_id = ? AND area = '${AREA_RETIRED}' AND key = ?`,
      );
      for (const [id, intent] of Object.entries(state.intents)) {
        if (existingIntents.has(id)) continue;
        if (
          retiredCheck.get(this.tenant, retiredKey('intent', id))
          || (isOccurrenceIntentKey(intent.key)
            && (intent.key !== occurrenceIntentKey(intent.occurrence!)
              || state.occurrences[intent.occurrence!]?.intentId !== id))
        ) {
          throw new RetiredIntentIdentityError();
        }
      }
      if (this.projectionLimits && beforeUsage) {
        const afterUsage = projectionUsageFromOutbox(Object.entries(state.outbox));
        const countLimit = this.projectionLimits.maxCount ?? Infinity;
        const byteLimit = this.projectionLimits.maxBytes ?? Infinity;
        const recovering = beforeUsage.count > countLimit || beforeUsage.bytes > byteLimit;
        if (recovering ? afterUsage.count > beforeUsage.count || afterUsage.bytes > beforeUsage.bytes
          : afterUsage.count > countLimit || afterUsage.bytes > byteLimit) {
          throw new OutboxFullError();
        }
      }

      const nextMeta: StoredMeta = {
        sequence: state.sequence,
        scanSequence: state.scanSequence,
        scanWake: state.scanWake,
        ...(state.ignoredWakes === undefined ? {} : { ignoredWakes: state.ignoredWakes }),
        ...(state.memory === undefined ? {} : { memory: state.memory }),
      };
      const metaRawAfter = JSON.stringify(nextMeta);
      if (metaRawAfter !== loaded.metaRaw) {
        upsertManagedRow(this.db, this.tenant, AREA_META, META_KEY, metaRawAfter, null, [], this.metrics);
      }
      diffAndPersistMap(this.db, this.tenant, AREA_INTENT, loaded.intentsRaw, state.intents, intentPlaces, this.metrics);
      diffAndPersistMap(this.db, this.tenant, AREA_EXECUTION, loaded.executionsRaw, state.executions, undefined, this.metrics);
      diffAndPersistMap(this.db, this.tenant, AREA_ROUTINE, loaded.routinesRaw, state.routines, undefined, this.metrics);
      diffAndPersistMap(this.db, this.tenant, AREA_OCCURRENCE, loaded.occurrencesRaw, state.occurrences, occurrencePlaces, this.metrics);
      diffAndPersistMap(this.db, this.tenant, AREA_SLOT, loaded.slotsRaw, state.slots, undefined, this.metrics);
      const outboxChanged = diffAndPersistMap(
        this.db,
        this.tenant,
        AREA_OUTBOX,
        loaded.outboxRaw,
        state.outbox,
        (value, key) => outboxPlacesFor(this.db, this.tenant, key, value),
        this.metrics,
      );
      diffAndPersistMap(this.db, this.tenant, AREA_APPLIED, loaded.appliedRaw, state.applied, undefined, this.metrics);
      if (this.applicationCodec) {
        const encoded = this.applicationCodec.write(state.application);
        diffCodecAreas(
          this.db,
          this.tenant,
          this.applicationCodec,
          loaded.codecRaw ?? new Map(),
          encoded.areas,
          this.metrics,
        );
        diffAndPersistMap(this.db, this.tenant, AREA_APPLICATION, loaded.applicationRaw, encoded.remaining, undefined, this.metrics);
      } else {
        diffAndPersistMap(this.db, this.tenant, AREA_APPLICATION, loaded.applicationRaw, state.application, undefined, this.metrics);
      }

      if (outboxChanged) {
        addedProjection = Object.entries(state.outbox).some(([key, row]) => row.kind === 'projection' && !priorOutbox.has(key));
      }
      return structuredClone(innerResult);
    });
    if (addedProjection) this.#notifyOutboxListeners();
    return result;
  }

  /** Commits a {@link RunCommit} synchronously on this ledger database inside one `BEGIN IMMEDIATE` transaction. */
  commitSync(commit: RunCommit): Promise<void> {
    return this.runs.commit(this.#tenantId, commit);
  }

  #notifyOutboxListeners(): void {
    for (const listener of [...this.outboxListeners]) {
      try { listener(); } catch { /* Hints cannot roll back committed state. */ }
    }
  }

  #openApplicationRows(): { rows: ApplicationRows; close(): void } {
    let open = true;
    const tenant = this.tenant;
    const db = this.db;
    const s = sqlOf(db);
    const metrics = this.metrics;
    const check = (namespace: string, ...id: [string] | []) => {
      if (!open) throw new Error('The application row port is closed');
      rowNamespace(namespace);
      if (id.length) rowId(id[0]);
    };
    const areaOf = (namespace: string) => `${APP_NAMESPACE_PREFIX}${namespace}`;
    const boundRows: ApplicationRows = Object.freeze({
      get(namespace: string, id: string) {
        check(namespace, id);
        if (metrics) metrics.rowsRead += 1;
        const row = s.selectRow.get(tenant, areaOf(namespace), id) as { body: string } | undefined;
        return typeof row?.body === 'string' ? JSON.parse(row.body) as Json : undefined;
      },
      put(namespace: string, id: string, value: Json, expiresAt?: number) {
        check(namespace, id);
        if (expiresAt !== undefined) time(expiresAt);
        const body = JSON.stringify(value);
        if (typeof body !== 'string') throw new Error('An application row must be JSON');
        assertNoNulText(body, 'application row body');
        upsertManagedRow(
          db,
          tenant,
          areaOf(namespace),
          id,
          body,
          expiresAt === undefined ? null : BigInt(expiresAt),
          [],
          metrics,
        );
      },
      delete(namespace: string, id: string) {
        check(namespace, id);
        return deleteManagedRow(db, tenant, areaOf(namespace), id, metrics);
      },
      expire(namespace: string, now: number) {
        check(namespace);
        const changed = Number(s.expireArea.run(tenant, areaOf(namespace), BigInt(time(now))).changes);
        if (changed > 0 && metrics) metrics.rowsWritten += changed;
        return changed;
      },
      retire(namespace: string, id: string) {
        check(namespace, id);
        const identity = hash([namespace, id]);
        const key = retiredKey('row', identity);
        const recordRow: StoredRetired = { kind: 'row', identity, expiresAt: null };
        upsertManagedRow(db, tenant, AREA_RETIRED, key, JSON.stringify(recordRow), null, [], metrics);
      },
      isRetired(namespace: string, id: string) {
        check(namespace, id);
        const identity = hash([namespace, id]);
        if (metrics) metrics.rowsRead += 1;
        return !!s.selectRow.get(tenant, AREA_RETIRED, retiredKey('row', identity));
      },
    });
    return { rows: boundRows, close: () => { open = false; } };
  }

  /** Replay evidence is time-bounded. Caller intent identities are permanent; routine occurrence identities expire with their slot. */
  hasTombstone(kind: TombstoneKind, identity: string, now: number): boolean {
    time(now);
    const key = retiredKey(kind, hash(identity));
    if (this.metrics) this.metrics.rowsRead += 1;
    return !!sqlOf(this.db).selectRetired.get(this.tenant, key, BigInt(now));
  }

  #retireInTx(kind: TombstoneKind | 'row', identity: string, expiresAt: number | null): void {
    const key = retiredKey(kind, identity);
    const existing = sqlOf(this.db).selectRow.get(this.tenant, AREA_RETIRED, key) as
      | { body: string; wake: number | bigint | null }
      | undefined;
    let effectiveExpiry: number | null = expiresAt;
    if (existing !== undefined) {
      const prior = JSON.parse(existing.body) as StoredRetired;
      effectiveExpiry = prior.expiresAt === null || expiresAt === null
        ? null
        : Math.max(prior.expiresAt, expiresAt);
    }
    const row: StoredRetired = { kind, identity, expiresAt: effectiveExpiry };
    upsertManagedRow(
      this.db,
      this.tenant,
      AREA_RETIRED,
      key,
      JSON.stringify(row),
      effectiveExpiry === null ? null : BigInt(effectiveExpiry),
      [],
      this.metrics,
    );
  }

  /** Explicit, transactional removal of acknowledged settled core history. Never runs automatically. */
  compact(options: CompactionOptions): CompactionResult {
    const now = time(options.now);
    const retention = time(options.tombstoneRetentionMs);
    if (retention < MIN_TOMBSTONE_RETENTION_MS) throw new Error('Tombstone retention must be at least seven days');
    const expiresAt = time(now + retention);
    if (!Array.isArray(options.acknowledgedIntentKeys)) throw new Error('Acknowledged intent keys must be an array');
    const keys = [...new Set(options.acknowledgedIntentKeys)];
    if (keys.some((key) => typeof key !== 'string' || !key.trim())) throw new Error('Invalid acknowledged intent key');
    if (options.acknowledgedOccurrenceKeys !== undefined && !Array.isArray(options.acknowledgedOccurrenceKeys)) {
      throw new Error('Acknowledged occurrence keys must be an array');
    }
    const occurrenceKeys = [...new Set(options.acknowledgedOccurrenceKeys ?? [])];
    if (occurrenceKeys.some((key) => typeof key !== 'string' || !key.trim())) {
      throw new Error('Invalid acknowledged occurrence key');
    }
    return this.transaction((state) => {
      const body = JSON.stringify(state);
      const result: CompactionResult = {
        compactedIntents: 0,
        alreadyCompactedIntents: 0,
        executions: 0,
        occurrences: 0,
        expiredTombstones: 0,
        beforeBytes: Buffer.byteLength(body),
        afterBytes: 0,
      };
      if (this.compactVeto) {
        for (const key of [...keys.filter((k) => state.intents[hash(k)]), ...occurrenceKeys.map(occurrenceIntentKey)]) {
          const reason: unknown = this.compactVeto(state, key);
          if (reason === undefined) continue;
          if (typeof reason !== 'string' || !reason) throw new Error('A compact veto returns a reason or undefined');
          throw new CompactVetoError(key, reason);
        }
        if (JSON.stringify(state) !== body) throw new Error('A compact veto must not change the ledger');
      }
      const pendingIntents = new Set<string>();
      const pendingResults = new Set<string>();
      for (const row of Object.values(state.outbox)) {
        if (row.kind === 'intent') pendingIntents.add(row.intentId);
        if (row.kind === 'projection') pendingResults.add(row.id);
      }
      const byIntent = new Map<string, Occurrence[]>();
      const byOccurrence = new Map<string, string[]>();
      const occurrenceOwners = new Map<string, string[]>();
      for (const intent of Object.values(state.intents)) {
        if (!intent.occurrence) continue;
        const owners = occurrenceOwners.get(intent.occurrence) ?? [];
        owners.push(intent.id);
        occurrenceOwners.set(intent.occurrence, owners);
      }
      for (const occurrence of Object.values(state.occurrences)) {
        if (!occurrence.intentId) continue;
        const list = byIntent.get(occurrence.intentId) ?? [];
        list.push(occurrence);
        byIntent.set(occurrence.intentId, list);
      }
      for (const [slot, occurrence] of Object.entries(state.slots)) {
        const slots = byOccurrence.get(occurrence) ?? [];
        slots.push(slot);
        byOccurrence.set(occurrence, slots);
      }
      for (const key of occurrenceKeys) {
        const occurrence = state.occurrences[key];
        if (
          !occurrence || occurrence.key !== key || !(occurrence.job || occurrence.hook) || occurrence.intentId
          || !occurrence.conclusion
          || Object.values(state.outbox).some((row) => row.kind === 'host-job' && row.occurrenceKey === key)
          || occurrenceOwners.has(key)
        ) {
          throw new Error('Only settled Host-only occurrences can be compacted');
        }
        const slot = hash(occurrence.wakeKey);
        if (state.slots[slot] !== key || byOccurrence.get(key)?.length !== 1) {
          throw new Error('Invalid occurrence slot association');
        }
        this.#retireInTx('slot', slot, expiresAt);
        delete state.slots[slot];
        delete state.occurrences[key];
        result.occurrences += 1;
      }
      for (const key of keys) {
        const id = hash(key);
        const intent = state.intents[id];
        if (!intent) {
          if (!this.hasTombstone('intent', key, now)) throw new Error('Acknowledged intent not found');
          result.alreadyCompactedIntents += 1;
          continue;
        }
        if (intent.id !== id || intent.key !== key || intent.phase !== 'settled' || !intent.conclusion) {
          throw new Error('Only settled intents can be compacted');
        }
        if (pendingIntents.has(id) || pendingResults.has(`intent:${key}`)) {
          throw new Error('Intent has an unacknowledged outbox record');
        }
        if (
          !Number.isSafeInteger(intent.generation) || intent.generation < 0
          || intent.generation >= intent.retry.maxAttempts || intent.taskId !== taskId(key, intent.generation)
        ) {
          throw new Error('Invalid execution generation');
        }
        const occurrences = byIntent.get(id) ?? [];
        if (
          occurrences.length !== (intent.occurrence ? 1 : 0)
          || occurrences.some((row) => row.key !== intent.occurrence || !row.conclusion
            || occurrenceOwners.get(row.key)?.length !== 1)
        ) {
          throw new Error('Invalid settled occurrence association');
        }
        for (let generation = 0; generation <= intent.generation; generation += 1) {
          const executionId = taskId(key, generation);
          const execution = state.executions[executionId];
          if (!execution || execution.input.taskId !== executionId) throw new Error('Missing execution evidence');
          if (state.applied[executionId]) this.#retireInTx('application', hash(executionId), expiresAt);
          delete state.executions[executionId];
          delete state.applied[executionId];
          result.executions += 1;
        }
        for (const occurrence of occurrences) {
          const slot = hash(occurrence.wakeKey);
          if (state.slots[slot] !== occurrence.key) throw new Error('Missing occurrence slot');
          if (byOccurrence.get(occurrence.key)?.length !== 1) throw new Error('Invalid occurrence slot association');
          this.#retireInTx('slot', slot, expiresAt);
          delete state.slots[slot];
          delete state.occurrences[occurrence.key];
          result.occurrences += 1;
        }
        this.#retireInTx(
          'intent',
          id,
          isOccurrenceIntentKey(key) && key === occurrenceIntentKey(intent.occurrence!) ? expiresAt : null,
        );
        delete state.intents[id];
        result.compactedIntents += 1;
      }
      result.expiredTombstones = Number(sqlOf(this.db).expireArea.run(this.tenant, AREA_RETIRED, BigInt(now)).changes);
      result.afterBytes = Buffer.byteLength(JSON.stringify(state));
      return result;
    });
  }

  /** Reads every stored row of this tenant in one read transaction (#975). */
  dumpForSwitch(): LedgerDump {
    return this.#runSyncRead(() => this.#readDump());
  }

  #readDump(): LedgerDump {
    const body = this.#readFullState().state;
    const retiredRows = sqlOf(this.db).selectArea.all(this.tenant, AREA_RETIRED) as { key: string; body: string }[];
    const tombstones = retiredRows
      .map((row) => JSON.parse(row.body) as StoredRetired)
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.identity.localeCompare(b.identity));

    const appRowsRaw = this.db.prepare(
      `SELECT area, key, body, wake FROM extension_rows
       WHERE tenant_id = ? AND area LIKE 'app.%'
       ORDER BY area, key`,
    ).all(this.tenant) as { area: string; key: string; body: string; wake: number | bigint | null }[];
    const rows: LedgerDumpRow[] = appRowsRaw.map((row) => ({
      namespace: row.area.slice(APP_NAMESPACE_PREFIX.length),
      id: row.key,
      value: JSON.parse(row.body) as Json,
      expiresAt: row.wake === null ? null : Number(row.wake),
    }));

    const extRowsRaw = (this.db.prepare(
      `SELECT area, key, revision, wake, body FROM extension_rows
       WHERE tenant_id = ? AND area NOT LIKE 'k4.%' AND area NOT LIKE 'app.%'
       ORDER BY area, key`,
    ).all(this.tenant) as { area: string; key: string; revision: number | bigint; wake: number | bigint | null; body: string }[])
      .filter((row) => !isK4ManagedArea(row.area, this.applicationCodec));
    const placesStmt = this.db.prepare(
      `SELECT name, grp, at FROM extension_places
       WHERE tenant_id = ? AND area = ? AND key = ?
       ORDER BY name, grp, at`,
    );
    placesStmt.setReadBigInts(true);
    const extensionRows = extRowsRaw.map((row) => ({
      area: row.area,
      key: row.key,
      revision: Number(row.revision),
      wake: row.wake === null ? null : String(row.wake),
      body: row.body,
      places: (placesStmt.all(this.tenant, row.area, row.key) as { name: string; grp: string; at: bigint }[]).map((p) => ({
        index: String(p.name),
        group: String(p.grp),
        at: p.at.toString(),
      })),
    }));

    const runsStmt = this.db.prepare(
      `SELECT id, installation, agent, lane, queued_at, wake, ended, body FROM runs
       WHERE tenant_id = ? ORDER BY id`,
    );
    runsStmt.setReadBigInts(true);
    const runs = (runsStmt.all(this.tenant) as {
      id: string;
      installation: string;
      agent: string;
      lane: string;
      queued_at: bigint | null;
      wake: bigint | null;
      ended: bigint | null;
      body: string;
    }[]).map((row) => ({
      id: String(row.id),
      installation: String(row.installation),
      agent: String(row.agent),
      lane: String(row.lane),
      queuedAt: row.queued_at === null ? null : row.queued_at.toString(),
      wake: row.wake === null ? null : row.wake.toString(),
      ended: row.ended === null ? null : row.ended.toString(),
      body: String(row.body),
    }));

    const requests = (this.db.prepare(
      'SELECT run, body FROM requests WHERE tenant_id = ? ORDER BY run',
    ).all(this.tenant) as { run: string; body: string }[]).map((row) => ({
      run: String(row.run),
      body: String(row.body),
    }));

    const queuesStmt = this.db.prepare(
      `SELECT installation, agent, lane, revision, last, holder FROM queues
       WHERE tenant_id = ? ORDER BY installation, agent, lane`,
    );
    queuesStmt.setReadBigInts(true);
    const queues = (queuesStmt.all(this.tenant) as {
      installation: string;
      agent: string;
      lane: string;
      revision: bigint;
      last: bigint;
      holder: string | null;
    }[]).map((row) => ({
      installation: String(row.installation),
      agent: String(row.agent),
      lane: String(row.lane),
      revision: row.revision.toString(),
      last: row.last.toString(),
      holder: row.holder === null ? null : String(row.holder),
    }));

    const actionsStmt = this.db.prepare(
      'SELECT key, revision, wake, body FROM actions WHERE tenant_id = ? ORDER BY key',
    );
    actionsStmt.setReadBigInts(true);
    const actions = (actionsStmt.all(this.tenant) as {
      key: string;
      revision: bigint;
      wake: bigint | null;
      body: string;
    }[]).map((row) => ({
      key: String(row.key),
      revision: Number(row.revision),
      wake: row.wake === null ? null : row.wake.toString(),
      body: String(row.body),
    }));

    return {
      version: 2,
      body,
      tombstones,
      rows,
      memoryTombstones: [],
      ...(extensionRows.length === 0 ? {} : { extensionRows }),
      ...(runs.length === 0 ? {} : { runs }),
      ...(requests.length === 0 ? {} : { requests }),
      ...(queues.length === 0 ? {} : { queues }),
      ...(actions.length === 0 ? {} : { actions }),
    };
  }

  /** Writes a `dumpForSwitch` result into this empty tenant in one transaction (#975). */
  loadForSwitch(dump: LedgerDump, verify: (readBack: LedgerDump) => void): void {
    if (typeof verify !== 'function') throw new Error('A switch load needs a read-back check');
    if (this.outboxListeners.size) throw new Error('Load a switch dump before any core is bound to this ledger');
    const input = record(dump, 'document');
    if (input.version !== 2) throw new Error('Unsupported switch dump version');
    const body = record(input.body, 'body') as unknown as LedgerState;
    for (const name of ['tombstones', 'rows', 'memoryTombstones'] as const) {
      if (!Array.isArray(input[name])) throw new Error(`Invalid switch dump ${name}`);
    }
    const tombstones = (input.tombstones as unknown[]).map((value) => {
      const row = record(value, 'tombstone');
      if (!TOMBSTONE_KINDS.has(row.kind as string)) throw new Error('Invalid switch dump tombstone kind');
      return {
        kind: text(row.kind, 'tombstone kind') as TombstoneKind | 'row',
        identity: text(row.identity, 'tombstone identity'),
        expiresAt: expiry(row.expiresAt),
      };
    });
    const rows = (input.rows as unknown[]).map((value) => {
      const row = record(value, 'row');
      rowNamespace(row.namespace);
      rowId(row.id);
      return [row.namespace as string, row.id as string, serialized(row.value, 'row value'), expiry(row.expiresAt)] as const;
    });
    const retired = new Set(tombstones.filter((t) => t.kind === 'intent').map((t) => t.identity));
    for (const [id, intent] of Object.entries(record(body.intents, 'intents') as LedgerState['intents'])) {
      if (
        retired.has(id)
        || (isOccurrenceIntentKey(intent.key)
          && (intent.key !== occurrenceIntentKey(intent.occurrence!)
            || body.occurrences?.[intent.occurrence!]?.intentId !== id))
      ) {
        throw new RetiredIntentIdentityError();
      }
      if (intent.agent !== agentKey(this.tenant, intent.execution)) {
        throw new Error('A switch dump intent must queue under this tenant');
      }
    }
    const scan = `host-scan:${hash(this.tenant)}:`;
    const scanKeys = [
      body.scanWake?.dedupKey,
      ...Object.values(record(body.outbox, 'outbox') as LedgerState['outbox']).map((row) =>
        row.kind === 'schedule' ? row.input.dedupKey : row.kind === 'cancel-wake' ? row.key : undefined),
    ];
    if (scanKeys.some((key) => key?.startsWith('host-scan:') && !key.startsWith(scan))) {
      throw new Error('A switch dump scan wake must name this tenant');
    }
    if (
      (input.memoryTombstones as unknown[]).length
      || (body.memory && Object.values(body.memory).some((value) => !value || typeof value !== 'object' || Object.keys(value).length))
    ) {
      throw new Error('A switch dump carries no memory state');
    }
    serialized(body, 'body');

    this.#runSyncWrite(() => {
      const existingNonMeta = this.db.prepare(
        `SELECT 1 FROM extension_rows WHERE tenant_id = ? AND NOT (area = '${AREA_META}' AND key = '${META_KEY}') LIMIT 1`,
      ).get(this.tenant);
      const existingNonExt = (['runs', 'requests', 'queues', 'extension_places', 'actions'] as const).some(
        (table) => this.db.prepare(`SELECT 1 FROM ${table} WHERE tenant_id = ? LIMIT 1`).get(this.tenant) !== undefined,
      );
      const currentState = this.#readFullState().state;
      if (existingNonMeta !== undefined || existingNonExt || hash(currentState) !== hash(emptyState())) {
        throw new Error('A switch dump loads only into an empty tenant');
      }
      const nextMeta: StoredMeta = {
        sequence: body.sequence,
        scanSequence: body.scanSequence,
        scanWake: body.scanWake,
        ...(body.ignoredWakes === undefined ? {} : { ignoredWakes: body.ignoredWakes }),
        ...(body.memory === undefined ? {} : { memory: body.memory }),
      };
      upsertManagedRow(this.db, this.tenant, AREA_META, META_KEY, JSON.stringify(nextMeta), null, [], this.metrics);
      const persistOrdered = <T>(area: string, map: Record<string, T>, placesFor?: (value: T, key: string) => readonly RowPlace[]) => {
        let ord = 0n;
        for (const [key, val] of Object.entries(map)) {
          const extra = placesFor ? placesFor(val, key) : [];
          upsertManagedRow(this.db, this.tenant, area, key, JSON.stringify(val), null, [{ index: 'ord', group: '', at: ord++ }, ...extra], this.metrics);
        }
      };
      persistOrdered(AREA_INTENT, body.intents, intentPlaces);
      persistOrdered(AREA_EXECUTION, body.executions);
      persistOrdered(AREA_ROUTINE, body.routines);
      persistOrdered(AREA_OCCURRENCE, body.occurrences, occurrencePlaces);
      persistOrdered(AREA_SLOT, body.slots);
      persistOrdered(AREA_OUTBOX, body.outbox, (val, key) => outboxPlacesFor(this.db, this.tenant, key, val));
      persistOrdered(AREA_APPLIED, body.applied);
      if (this.applicationCodec) {
        const encoded = this.applicationCodec.write(body.application);
        diffCodecAreas(this.db, this.tenant, this.applicationCodec, new Map(), encoded.areas, this.metrics);
        persistOrdered(AREA_APPLICATION, encoded.remaining);
      } else {
        persistOrdered(AREA_APPLICATION, body.application);
      }
      const insertStrict = this.db.prepare(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
         VALUES (?, ?, ?, 1, ?, ?)`,
      );
      for (const t of tombstones) {
        const stored: StoredRetired = { kind: t.kind, identity: t.identity, expiresAt: t.expiresAt };
        insertStrict.run(
          this.tenant,
          AREA_RETIRED,
          retiredKey(t.kind, t.identity),
          t.expiresAt === null ? null : BigInt(t.expiresAt),
          JSON.stringify(stored),
        );
      }
      for (const [namespace, id, rowBody, expiresAt] of rows) {
        insertStrict.run(
          this.tenant,
          `${APP_NAMESPACE_PREFIX}${namespace}`,
          id,
          expiresAt === null ? null : BigInt(expiresAt),
          rowBody,
        );
      }
      if (Array.isArray(dump.extensionRows)) {
        for (const ext of dump.extensionRows) {
          if (isK4ManagedArea(ext.area, this.applicationCodec)) throw new Error(`Invalid switch dump extension row area ${ext.area}`);
          const wake = ext.wake === null ? null : BigInt(ext.wake);
          const places = ext.places.map((p) => ({ index: p.index, group: p.group, at: BigInt(p.at) }));
          validateRunCommit({
            runs: [],
            checks: [],
            rows: [{ area: ext.area, key: ext.key, expected: null, wake, body: ext.body, places }],
          });
          this.db.prepare(
            `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
             VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            this.tenant,
            ext.area,
            ext.key,
            ext.revision,
            wake,
            ext.body,
          );
          for (const place of places) {
            this.db.prepare(
              `INSERT INTO extension_places (tenant_id, area, name, grp, at, key)
               VALUES (?, ?, ?, ?, ?, ?)`,
            ).run(this.tenant, ext.area, place.index, place.group, place.at, ext.key);
          }
        }
      }
      const importedRunIds = new Set<string>();
      if (Array.isArray(dump.runs)) {
        const insertRun = this.db.prepare(
          `INSERT INTO runs (tenant_id, id, installation, agent, lane, queued_at, wake, ended, body)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const r of dump.runs) {
          const queuedAt = r.queuedAt === null ? null : BigInt(r.queuedAt);
          const wake = r.wake === null ? null : BigInt(r.wake);
          const ended = r.ended === null ? null : BigInt(r.ended);
          if ((queuedAt !== null && queuedAt < 0n) || (wake !== null && wake < 0n) || (ended !== null && ended < 0n)) {
            throw new RangeError(`Negative timestamp in switch dump run ${r.id}`);
          }
          importedRunIds.add(r.id);
          insertRun.run(this.tenant, r.id, r.installation, r.agent, r.lane, queuedAt, wake, ended, r.body);
        }
      }
      if (Array.isArray(dump.requests)) {
        const insertReq = this.db.prepare('INSERT INTO requests (tenant_id, run, body) VALUES (?, ?, ?)');
        for (const req of dump.requests) {
          if (!importedRunIds.has(req.run)) {
            throw new Error(`Switch dump request references missing run ${req.run}`);
          }
          insertReq.run(this.tenant, req.run, req.body);
        }
      }
      if (Array.isArray(dump.queues)) {
        const insertQueue = this.db.prepare(
          `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const q of dump.queues) {
          const revision = BigInt(q.revision);
          const last = BigInt(q.last);
          if (revision < 0n || last < 0n) {
            throw new RangeError(`Negative revision/last in switch dump queue ${q.installation}/${q.agent}/${q.lane}`);
          }
          insertQueue.run(this.tenant, q.installation, q.agent, q.lane, revision, last, q.holder);
        }
      }
      if (dump.actions !== undefined) {
        if (!Array.isArray(dump.actions)) throw new Error('Invalid switch dump actions');
        const insertAction = this.db.prepare(
          `INSERT INTO actions (tenant_id, key, revision, wake, body)
           VALUES (?, ?, ?, ?, ?)`,
        );
        for (const action of dump.actions) {
          const item = record(action, 'action');
          const key = text(item.key, 'action key');
          assertNoNulText(key, 'action key');
          if (!Number.isSafeInteger(item.revision) || (item.revision as number) < 1) {
            throw new RangeError(`Invalid revision in switch dump action ${key}`);
          }
          const wake = item.wake === null ? null : BigInt(text(item.wake, 'action wake'));
          if (wake !== null && wake < 0n) {
            throw new RangeError(`Negative wake in switch dump action ${key}`);
          }
          const actionBody = typeof item.body === 'string' ? item.body : (() => { throw new Error(`Invalid body in switch dump action ${key}`); })();
          assertNoNulText(actionBody, 'action body');
          insertAction.run(this.tenant, key, item.revision as number, wake, actionBody);
        }
      }
      // Verify reconstructed open occurrence index matches imported occurrence bodies (GK4B2-004).
      const expectedOpenOcc = Object.entries(body.occurrences)
        .filter(([, occ]) => occ.conclusion === undefined)
        .map(([k]) => k)
        .sort();
      const actualOpenOcc = readPlacesFromDb(this.db, this.#tenantId, AREA_OCCURRENCE, 'open', '', { limit: 100_000 })
        .map((p) => p.key)
        .sort();
      if (expectedOpenOcc.length !== actualOpenOcc.length || expectedOpenOcc.some((k, i) => actualOpenOcc[i] !== k)) {
        throw new Error('Switch dump open occurrence index mismatch after import');
      }
      verify(this.#readDump());
    });
  }

  /** Deletes every row of this tenant in one transaction, then closes this ledger (#975). Irreversible. */
  discard(): void {
    if (this.outboxListeners.size) throw new Error('Close the core bound to this ledger before discarding it');
    this.#runSyncWrite(() => {
      for (const table of TENANT_ROW_TABLES) {
        this.db.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(this.tenant);
      }
    });
    this.db.close();
  }

  close(): void { this.db.close(); }
}

/** The K4 fields `readHostLedger` decodes and checks for one tenant. */
export type HostLedgerReadState = Pick<LedgerState, 'application' | 'intents' | 'executions'>;
/** One tenant entry returned by {@link readHostLedger}. A malformed row is reported here and does not hide valid tenants. */
export type HostLedgerTenantRead =
  | { tenant: string; ok: true; state: HostLedgerReadState }
  | { tenant: string | null; ok: false; code: 'corrupt_row'; message: string };

export type HostLedgerRead =
  | { kind: 'ok'; tenants: HostLedgerTenantRead[] }
  | { kind: 'absent'; reason: 'no_file' | 'no_table' }
  | { kind: 'retryable'; code: 'snapshot_changed' | 'hot_journal'; message: string }
  | { kind: 'unreadable'; code: 'not_a_file' | 'not_sqlite' | 'corrupt' | 'format_unsupported' | 'open_failed'; message: string };

type Unreadable = Extract<HostLedgerRead, { kind: 'unreadable' }>;
const unreadable = (code: Unreadable['code'], error: unknown): Unreadable =>
  ({ kind: 'unreadable', code, message: error instanceof Error ? error.message : String(error) });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Reads every tenant of a row-based K4 Host ledger without opening it for writing (#2474, #3524 Step 4b).
 * Reads from a private copy via `readSqliteSnapshot` so the original database, WAL, and SHM are never touched.
 */
export function readHostLedger(path: string): HostLedgerRead {
  try {
    let stat;
    try { stat = process.getBuiltinModule('node:fs').statSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent', reason: 'no_file' };
      return unreadable('open_failed', error);
    }
    if (!stat.isFile()) return unreadable('not_a_file', new Error('The Host ledger path is not a regular file'));
    return readSqliteSnapshot(path, (db): HostLedgerRead => {
      const hasExtensionRows = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='extension_rows'").get();
      const hasLegacyBlob = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='host_ledger'").get();
      if (!hasExtensionRows) {
        if (hasLegacyBlob) {
          return unreadable(
            'format_unsupported',
            new Error(`This Host ledger uses legacy host_ledger format; this build requires row-based K4 format ${K4_FORMAT}`),
          );
        }
        return { kind: 'absent', reason: 'no_table' };
      }
      const format = storedFormats(db)?.get('k4');
      if (format !== K4_FORMAT) {
        return unreadable('format_unsupported', new Error(`This Host ledger holds K4 format ${format ?? 'none'}; this build reads ${K4_FORMAT}`));
      }
      const metaRows = db.prepare(
        `SELECT tenant_id, body FROM extension_rows WHERE area = '${AREA_META}' AND key = '${META_KEY}' ORDER BY tenant_id`,
      ).all() as { tenant_id: unknown; body: unknown }[];
      return {
        kind: 'ok',
        tenants: metaRows.map((row) => decodeTenantRows(db, row)),
      };
    }) ?? { kind: 'absent', reason: 'no_file' };
  } catch (error) {
    if (error instanceof SqliteSnapshotError) {
      return { kind: 'retryable', code: error.reason === 'changed' ? 'snapshot_changed' : 'hot_journal', message: error.message };
    }
    if (error instanceof HostStoreFormatError) return unreadable('format_unsupported', error);
    if (error instanceof SqliteReadOnlyOpenError) return unreadable('open_failed', error);
    const { code, errcode } = (error ?? {}) as { code?: unknown; errcode?: unknown };
    if (code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number') {
      const primary = errcode & 0xff;
      if (primary === 26) return unreadable('not_sqlite', error);
      if (primary === 11) return unreadable('corrupt', error);
      if (primary === 1) return unreadable('format_unsupported', error);
    }
    return unreadable('open_failed', error);
  }
}

function decodeTenantRows(db: DatabaseSync, metaRow: { tenant_id: unknown; body: unknown }): HostLedgerTenantRead {
  const corrupt = (message: string): HostLedgerTenantRead =>
    ({ tenant: typeof metaRow.tenant_id === 'string' ? metaRow.tenant_id : null, ok: false, code: 'corrupt_row', message });
  if (typeof metaRow.tenant_id !== 'string') return corrupt('The tenant is not a string');
  if (typeof metaRow.body !== 'string') return corrupt('The ledger metadata body is not text');
  let meta: unknown;
  try { meta = JSON.parse(metaRow.body); } catch { return corrupt('The ledger metadata body is not JSON'); }
  if (!isRecord(meta)) return corrupt('The ledger metadata body is not an object');

  const tenant = metaRow.tenant_id;
  const decodeMap = (area: string): Record<string, unknown> | string => {
    const rows = db.prepare(
      'SELECT key, body FROM extension_rows WHERE tenant_id = ? AND area = ? ORDER BY key',
    ).all(tenant, area) as { key: unknown; body: unknown }[];
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      if (typeof row.key !== 'string' || typeof row.body !== 'string') return `Corrupt row in ${area}`;
      try {
        out[row.key] = JSON.parse(row.body);
      } catch {
        return `Invalid JSON in ${area}/${row.key}`;
      }
    }
    return out;
  };
  const application = decodeMap(AREA_APPLICATION);
  if (typeof application === 'string') return corrupt(application);
  const intents = decodeMap(AREA_INTENT);
  if (typeof intents === 'string') return corrupt(intents);
  const executions = decodeMap(AREA_EXECUTION);
  if (typeof executions === 'string') return corrupt(executions);
  return {
    tenant,
    ok: true,
    state: { application, intents, executions } as HostLedgerReadState,
  };
}

export { StoreConflictError };
