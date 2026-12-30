import {
  ByokCoreError,
  CollectExpiredFailure,
  type CollectExpiredResult,
  type ContentHash,
  type TenantId,
  assertCollectExpiredInput,
} from '@byok-sdk/kernel';
import { assertCanonicalTimestamp } from '@byok-sdk/kernel/internal';
import {
  type ObjectCollectExpiredInput,
  type ObjectCommitInput,
  type ObjectListQuery,
  type ObjectManifestEntry,
  type ObjectManifestInput,
  type ObjectReferenceInput,
  type ObjectStore,
  isLegalObjectTransition,
} from '../../blob.js';
import type { Clock } from '../../stores.js';
import type { DatabaseSync } from 'node:sqlite';
import type { ProcessLocalStorageLedger } from '../process-local/storage-ledger.js';
import type { SqliteCoordinator } from './coordinator.js';

const DEFAULT_OBJECT_LIST_LIMIT = 100;

interface ManifestRow extends Record<string, unknown> {
  tenant_id: string;
  hash: string;
  byte_size: string;
  state: ObjectManifestEntry['state'];
  created_at: string;
  updated_at: string;
  delete_pending_at: string | null;
  ref_count: number;
}

function manifestRow(row: ManifestRow): ObjectManifestEntry {
  return {
    tenantId: row.tenant_id as TenantId,
    hash: row.hash as ContentHash,
    byteSize: BigInt(row.byte_size),
    state: row.state,
    refCount: Number(row.ref_count),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.delete_pending_at === null ? {} : { deletePendingAt: row.delete_pending_at }),
  };
}

const MANIFEST_SELECT = `
SELECT m.tenant_id, m.hash, m.byte_size, m.state, m.created_at, m.updated_at, m.delete_pending_at,
       COUNT(r.ref_id) AS ref_count
FROM object_manifest m
LEFT JOIN object_reference r ON r.tenant_id = m.tenant_id AND r.hash = m.hash`;

export function readManifest(db: DatabaseSync, tenant: TenantId, hash: ContentHash): ObjectManifestEntry | undefined {
  const row = db.prepare(
    `${MANIFEST_SELECT} WHERE m.tenant_id = ? AND m.hash = ? GROUP BY m.tenant_id, m.hash`,
  ).get(tenant, hash) as ManifestRow | undefined;
  return row === undefined ? undefined : manifestRow(row);
}

/**
 * Validates that a committed manifest row matches the declared byte size and
 * pins one object reference (carrying its reference-side content type) inside
 * the caller's transaction. Returns `false` (writing nothing) when the object
 * is absent, not committed, or mismatched.
 */
export function pinValidatedReferenceInTransaction(
  db: DatabaseSync,
  tenant: TenantId,
  ref: {
    readonly hash: ContentHash;
    readonly byteSize: bigint;
    readonly contentType?: string;
    readonly refKind: string;
  },
  refId: string,
  now: string,
): boolean {
  const current = readManifest(db, tenant, ref.hash);
  if (
    current === undefined ||
    current.state !== 'committed' ||
    current.byteSize !== ref.byteSize
  ) {
    return false;
  }
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO object_reference (tenant_id, hash, ref_kind, ref_id, content_type, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(tenant, ref.hash, ref.refKind, refId, ref.contentType ?? null, now);
  if (Number(inserted.changes) > 0) {
    db.prepare('UPDATE object_manifest SET updated_at = ? WHERE tenant_id = ? AND hash = ?')
      .run(now, tenant, ref.hash);
  }
  return true;
}

/** Removes every reference of one owner inside the caller's transaction. */
export function releaseReferencesInTransaction(
  db: DatabaseSync,
  tenant: TenantId,
  refKind: string,
  refId: string,
  now: string,
): void {
  db.prepare(
    `UPDATE object_manifest SET updated_at = ? WHERE tenant_id = ? AND hash IN
     (SELECT hash FROM object_reference WHERE tenant_id = ? AND ref_kind = ? AND ref_id = ?)`,
  ).run(now, tenant, tenant, refKind, refId);
  db.prepare('DELETE FROM object_reference WHERE tenant_id = ? AND ref_kind = ? AND ref_id = ?').run(tenant, refKind, refId);
}

function requireManifest(db: DatabaseSync, tenant: TenantId, hash: ContentHash): ObjectManifestEntry {
  const entry = readManifest(db, tenant, hash);
  if (entry === undefined) {
    throw new ByokCoreError('object_not_found', `Object ${hash} has no manifest row in this tenant.`);
  }
  return entry;
}

export function putManifest(db: DatabaseSync, clock: Clock, tenant: TenantId, input: ObjectManifestInput): ObjectManifestEntry {
  const existing = readManifest(db, tenant, input.hash);
  if (existing !== undefined && existing.state !== 'deleted') return existing;
  const now = clock.now().toISOString();
  db.prepare('DELETE FROM object_reference WHERE tenant_id = ? AND hash = ?').run(tenant, input.hash);
  db.prepare(
    `INSERT INTO object_manifest
     (tenant_id, hash, byte_size, state, created_at, updated_at, delete_pending_at, data)
     VALUES (?, ?, ?, 'pending', ?, ?, NULL, NULL)
     ON CONFLICT (tenant_id, hash) DO UPDATE SET
       byte_size = excluded.byte_size, state = 'pending',
       created_at = excluded.created_at, updated_at = excluded.updated_at,
       delete_pending_at = NULL, data = NULL`,
  ).run(tenant, input.hash, String(input.byteSize), now, now);
  return readManifest(db, tenant, input.hash)!;
}

export class SqliteObjectStore implements ObjectStore {
  constructor(private readonly coordinator: SqliteCoordinator, private readonly clock: Clock, private readonly ledger: ProcessLocalStorageLedger) {}
  readonly #deleteCursor = new Map<TenantId, string>();

  async collectExpired(tenant: TenantId, input: ObjectCollectExpiredInput): Promise<CollectExpiredResult> {
    assertCollectExpiredInput(input);
    assertCanonicalTimestamp(input.orphanBefore, 'orphanBefore');
    const predicate = `m.tenant_id = ? AND m.state IN ('pending', 'committed', 'delete_pending')
      AND (m.state = 'delete_pending' OR m.updated_at < ?)
      AND NOT EXISTS (SELECT 1 FROM object_reference r WHERE r.tenant_id = m.tenant_id AND r.hash = m.hash)
      AND m.hash NOT IN (SELECT value FROM json_each(?))`;
    const cursor = this.#deleteCursor.get(tenant) ?? '';
    const candidates = await this.coordinator.run(db => db.prepare(`SELECT m.hash, m.state FROM object_manifest m WHERE ${predicate}
      ORDER BY CASE WHEN m.state = 'delete_pending' AND m.hash > ? THEN 0 WHEN m.state <> 'delete_pending' THEN 1 ELSE 2 END, CASE WHEN m.state <> 'delete_pending' THEN m.updated_at ELSE '' END, m.hash LIMIT ?`)
      .all(tenant, input.orphanBefore, JSON.stringify(this.ledger.reservedObjectHashes(tenant)), cursor, input.limit + 1) as Array<{hash: string; state: string}>);
    let removed = 0, releasedBytes = 0n, failures = 0;
    let firstFailure: unknown;
    for (const { hash } of candidates.slice(0, input.limit)) {

      try {
        const tombstoned = await this.coordinator.transactionSync((db) => {
          const entry = readManifest(db, tenant, hash as ContentHash);
          if (entry === undefined || entry.refCount !== 0 || this.ledger.hasReservedObject(tenant, entry.hash)
            || !(entry.state === 'delete_pending' || ((entry.state === 'pending' || entry.state === 'committed') && entry.updatedAt < input.orphanBefore))) return false;
          if (entry.state !== 'delete_pending') db.prepare("UPDATE object_manifest SET state = 'delete_pending', delete_pending_at = ?, updated_at = ? WHERE tenant_id = ? AND hash = ?")
            .run(input.now, input.now, tenant, hash);
          return true;
        }, () => {});
        if (!tombstoned) continue;
        const result = await this.coordinator.transactionSync((db) => {
          const entry = readManifest(db, tenant, hash as ContentHash);
          if (entry === undefined || entry.refCount !== 0 || this.ledger.hasReservedObject(tenant, entry.hash)
            || entry.state !== 'delete_pending') return undefined;
          const release = this.ledger.prepareCollectedObjectRelease(tenant, entry.hash, entry.byteSize, input.now);
          db.prepare("UPDATE object_manifest SET state = 'deleted', data = NULL, updated_at = ? WHERE tenant_id = ? AND hash = ?").run(input.now, tenant, hash);
          return release;
        }, release => release?.commit());
        if (result !== undefined) { removed++; releasedBytes += result.releasedBytes; }
      } catch (cause) { failures++; firstFailure ??= cause; }
    }
    const committed = { removed, expired: 0, releasedBytes };
    let more: boolean;
    try {
      const selected = candidates.slice(0, input.limit).filter(row => row.state === 'delete_pending');
      const wrapped = selected.filter(row => row.hash <= cursor);
      const first = selected.filter(row => row.hash > cursor);
      this.#deleteCursor.set(tenant, wrapped.at(-1)?.hash ?? first.at(-1)?.hash ?? '');
      more = await this.coordinator.run(db => db.prepare(`SELECT 1 FROM object_manifest m WHERE ${predicate} LIMIT 1`)
        .get(tenant, input.orphanBefore, JSON.stringify(this.ledger.reservedObjectHashes(tenant))) !== undefined);
    } catch (cause) {
      throw new CollectExpiredFailure(committed, failures, undefined, { cause });
    }
    if (failures > 0) throw new CollectExpiredFailure(committed, failures, more, { cause: firstFailure });
    return { ...committed, more };
  }

  putManifest(tenant: TenantId, input: ObjectManifestInput): Promise<ObjectManifestEntry> {
    return this.coordinator.transaction((db) => putManifest(db, this.clock, tenant, input));
  }

  commit(tenant: TenantId, input: ObjectCommitInput): Promise<ObjectManifestEntry> {
    return this.coordinator.transaction((db) => {
      const current = requireManifest(db, tenant, input.hash);
      if (current.byteSize !== input.observedByteSize) {
        throw new ByokCoreError(
          'storage_integrity_mismatch',
          `Observed object ${input.hash} does not match the declared manifest.`,
        );
      }
      if (current.state === 'committed') return current;
      return this.#transition(db, tenant, current, 'committed');
    });
  }

  get(tenant: TenantId, hash: ContentHash): Promise<ObjectManifestEntry | undefined> {
    return this.coordinator.run((db) => readManifest(db, tenant, hash));
  }

  async list(tenant: TenantId, query: ObjectListQuery): Promise<readonly ObjectManifestEntry[]> {
    if (query.deletePendingBefore !== undefined) {
      assertCanonicalTimestamp(query.deletePendingBefore, 'deletePendingBefore');
    }
    return this.coordinator.run((db) => {
      const rows = db.prepare(
        `${MANIFEST_SELECT}
         WHERE m.tenant_id = ? AND (? IS NULL OR m.state = ?)
           AND (? IS NULL OR (m.delete_pending_at IS NOT NULL AND m.delete_pending_at < ?))
         GROUP BY m.tenant_id, m.hash ORDER BY m.hash COLLATE BINARY LIMIT ?`,
      ).all(
        tenant,
        query.state ?? null,
        query.state ?? null,
        query.deletePendingBefore ?? null,
        query.deletePendingBefore ?? null,
        query.limit ?? DEFAULT_OBJECT_LIST_LIMIT,
      ) as unknown as ManifestRow[];
      return rows.map(manifestRow);
    });
  }

  addReference(tenant: TenantId, input: ObjectReferenceInput): Promise<ObjectManifestEntry> {
    return this.coordinator.transaction((db) => {
      const current = requireManifest(db, tenant, input.hash);
      if (current.state !== 'committed') {
        throw new ByokCoreError('object_state_invalid', `Only committed objects can be referenced; ${input.hash} is ${current.state}.`);
      }
      db.prepare(
        `INSERT OR IGNORE INTO object_reference (tenant_id, hash, ref_kind, ref_id, content_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(tenant, input.hash, input.refKind, input.refId, input.contentType ?? null, this.clock.now().toISOString());
      db.prepare('UPDATE object_manifest SET updated_at = ? WHERE tenant_id = ? AND hash = ?')
        .run(this.clock.now().toISOString(), tenant, input.hash);
      return requireManifest(db, tenant, input.hash);
    });
  }

  removeReference(tenant: TenantId, input: ObjectReferenceInput): Promise<ObjectManifestEntry> {
    return this.coordinator.transaction((db) => {
      requireManifest(db, tenant, input.hash);
      db.prepare(
        `DELETE FROM object_reference WHERE tenant_id = ? AND hash = ? AND ref_kind = ? AND ref_id = ?`,
      ).run(tenant, input.hash, input.refKind, input.refId);
      db.prepare('UPDATE object_manifest SET updated_at = ? WHERE tenant_id = ? AND hash = ?')
        .run(this.clock.now().toISOString(), tenant, input.hash);
      return requireManifest(db, tenant, input.hash);
    });
  }

  markDeletePending(tenant: TenantId, hash: ContentHash): Promise<ObjectManifestEntry> {
    return this.coordinator.transaction((db) => {
      const current = requireManifest(db, tenant, hash);
      if (current.refCount !== 0) {
        throw new ByokCoreError('object_state_invalid', `Object ${hash} still has ${current.refCount} reference(s).`);
      }
      return this.#transition(db, tenant, current, 'delete_pending');
    });
  }

  markDeleted(tenant: TenantId, hash: ContentHash): Promise<ObjectManifestEntry> {
    return this.coordinator.transaction((db) => this.#transition(db, tenant, requireManifest(db, tenant, hash), 'deleted'));
  }

  #transition(
    db: DatabaseSync,
    tenant: TenantId,
    current: ObjectManifestEntry,
    next: ObjectManifestEntry['state'],
  ): ObjectManifestEntry {
    if (!isLegalObjectTransition(current.state, next)) {
      throw new ByokCoreError('object_state_invalid', `${current.state} to ${next} is not a legal object manifest transition.`);
    }
    const now = this.clock.now().toISOString();
    db.prepare(
      `UPDATE object_manifest SET state = ?, updated_at = ?, delete_pending_at = ?, data = CASE WHEN ? = 'deleted' THEN NULL ELSE data END
       WHERE tenant_id = ? AND hash = ?`,
    ).run(next, now, next === 'delete_pending' ? now : current.deletePendingAt ?? null, next, tenant, current.hash);
    return requireManifest(db, tenant, current.hash);
  }
}
