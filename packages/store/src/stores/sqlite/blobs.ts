import type { CloudCrypto } from '../../crypto/port.js';
import type {
  BlobContentProxy,
  BlobObservation,
  BlobReadResult,
  BlobWriteResult,
  CloudBlobStore,
} from '../ports.js';
import { ByokCoreError, type ContentHash, type TenantId } from '@byok-sdk/kernel';
import type { StorageReservation } from '../../quota.js';
import type { Clock } from '../../stores.js';
import type { DatabaseSync } from 'node:sqlite';
import type { EmbeddedBlobAccess } from '../../embedded-blob-access.js';
import type { SqliteCoordinator } from './coordinator.js';
import { putManifest, readManifest } from './objects.js';

const SIGNING_SECRET_BYTES = 32;
const BLOB_ID_PREFIX = 'b1.';
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const defaultBlobContentPath = (blobId: string): string => `/byok/blobs/${blobId}/content`;

/**
 * Deterministic tenant-scoped blob identifier backed directly by
 * `object_manifest(tenant_id, hash)` (T39: unified row lifecycle, no shadow
 * `blob` table). Including the tenant keeps destinations distinct across
 * tenants even for byte-identical content.
 */
function encodeSqliteBlobId(tenant: TenantId, hash: ContentHash): string {
  return `${BLOB_ID_PREFIX}${Buffer.from(tenant, 'utf8').toString('base64url')}.${hash.slice('sha256:'.length)}`;
}

function decodeSqliteBlobId(
  blobId: string,
): { readonly tenant: TenantId; readonly hash: ContentHash } | undefined {
  if (!blobId.startsWith(BLOB_ID_PREFIX)) return undefined;
  const rest = blobId.slice(BLOB_ID_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const tenantPart = rest.slice(0, dot);
  const digest = rest.slice(dot + 1);
  if (!SHA256_HEX.test(digest)) return undefined;
  let tenant: string;
  try {
    tenant = Buffer.from(tenantPart, 'base64url').toString('utf8');
  } catch {
    return undefined;
  }
  if (tenant.length === 0 || Buffer.from(tenant, 'utf8').toString('base64url') !== tenantPart) {
    return undefined;
  }
  return { tenant: tenant as TenantId, hash: `sha256:${digest}` as ContentHash };
}

function assertReservedObject(tenant: TenantId, reservation: StorageReservation): void {
  if (
    reservation.tenantId === tenant &&
    reservation.kind === 'object' &&
    reservation.state === 'reserved' &&
    reservation.expectedBytes >= 0n
  ) return;
  throw new ByokCoreError(
    'storage_integrity_mismatch',
    'An upload grant requires a reserved object reservation owned by this tenant.',
  );
}

export class SqliteBlobRegistry {
  readonly secret: Uint8Array;
  readonly urlTtlMs: number;
  readonly #blobContentPath: (blobId: string) => string;

  constructor(
    readonly coordinator: SqliteCoordinator,
    readonly clock: Clock,
    readonly crypto: CloudCrypto,
    urlTtlMs: number,
    blobContentPath: (blobId: string) => string = defaultBlobContentPath,
  ) {
    this.urlTtlMs = urlTtlMs;
    this.#blobContentPath = blobContentPath;
    const row = coordinator.db.prepare("SELECT value FROM byok_sqlite_meta WHERE key = 'blob_signing_secret'").get() as
      | { value: string }
      | undefined;
    if (row === undefined) {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(SIGNING_SECRET_BYTES));
      coordinator.db.prepare(
        "INSERT OR IGNORE INTO byok_sqlite_meta (key, value) VALUES ('blob_signing_secret', ?)",
      ).run(Buffer.from(bytes).toString('base64url'));
    }
    const stored = coordinator.db.prepare("SELECT value FROM byok_sqlite_meta WHERE key = 'blob_signing_secret'").get() as { value: string };
    this.secret = Buffer.from(stored.value, 'base64url');
  }

  async signUrl(blobId: string, action: 'put' | 'get'): Promise<string> {
    const exp = this.clock.now().getTime() + this.urlTtlMs;
    const sig = await this.crypto.hmacSha256(this.secret, `${blobId}:${action}:${exp}`);
    return `${this.#blobContentPath(blobId)}?sig=${sig}&exp=${exp}`;
  }
}

export class SqliteCloudBlobStore implements CloudBlobStore {
  constructor(private readonly registry: SqliteBlobRegistry) {}

  async createUpload(tenant: TenantId, reservation: StorageReservation): Promise<{ blobId: string; uploadUrl: string }> {
    const blobId = await this.registry.coordinator.transaction((db) =>
      registerBlob(db, this.registry, tenant, reservation),
    );
    return { blobId, uploadUrl: await this.registry.signUrl(blobId, 'put') };
  }

  observeUpload(tenant: TenantId, blobId: string, reservation: StorageReservation): Promise<BlobObservation | undefined> {
    return this.registry.coordinator.run((db) => {
      const parsed = decodeSqliteBlobId(blobId);
      if (
        parsed === undefined ||
        parsed.tenant !== tenant ||
        reservation.tenantId !== tenant ||
        parsed.hash !== reservation.contentHash
      ) {
        return undefined;
      }
      // `length` of a stored BLOB comes from the row header: SQLite does not read the content.
      const row = db
        .prepare(
          `SELECT length(data) AS stored_bytes, data IS NOT NULL AS has_data
           FROM object_manifest WHERE tenant_id = ? AND hash = ?`,
        )
        .get(tenant, parsed.hash) as { stored_bytes: number | null; has_data: number } | undefined;
      if (row === undefined || row.has_data !== 1) return undefined;
      return { observedByteSize: BigInt(row.stored_bytes ?? 0) };
    });
  }

  async getDownloadUrl(tenant: TenantId, blobId: string): Promise<string | undefined> {
    const found = await this.registry.coordinator.run((db) => readCommittedBlob(db, tenant, blobId));
    return found === undefined ? undefined : this.registry.signUrl(blobId, 'get');
  }
}

export class SqliteBlobContentProxy implements BlobContentProxy {
  /** In-flight upload claims: process memory, never a row (see `BlobContentProxy.claimUpload`). */
  readonly #uploading = new Set<string>();

  constructor(private readonly registry: SqliteBlobRegistry) {}

  async claimUpload(blobId: string): Promise<(() => void) | undefined> {
    if (this.#uploading.has(blobId)) return undefined;
    this.#uploading.add(blobId);
    return () => { this.#uploading.delete(blobId); };
  }

  async verifySignedUrl(blobId: string, action: 'put' | 'get', sig: string, exp: number): Promise<boolean> {
    if (!Number.isFinite(exp) || this.registry.clock.now().getTime() > exp) return false;
    const expected = await this.registry.crypto.hmacSha256(this.registry.secret, `${blobId}:${action}:${exp}`);
    return this.registry.crypto.timingSafeEqual(expected, sig);
  }

  expectedUploadBytes(blobId: string): Promise<bigint | undefined> {
    return this.registry.coordinator.run((db) => {
      const parsed = decodeSqliteBlobId(blobId);
      if (parsed === undefined) return undefined;
      const row = db
        .prepare("SELECT byte_size FROM object_manifest WHERE tenant_id = ? AND hash = ? AND state = 'pending'")
        .get(parsed.tenant, parsed.hash) as { byte_size: string } | undefined;
      return row === undefined ? undefined : BigInt(row.byte_size);
    });
  }

  async writeContent(blobId: string, data: Uint8Array): Promise<BlobWriteResult> {
    const parsed = decodeSqliteBlobId(blobId);
    if (parsed === undefined) return { ok: false, reason: 'unknown blobId' };
    const digest = await this.registry.crypto.sha256(data);
    return this.registry.coordinator.run((db) => {
      const row = db
        .prepare('SELECT byte_size, state FROM object_manifest WHERE tenant_id = ? AND hash = ?')
        .get(parsed.tenant, parsed.hash) as { byte_size: string; state: string } | undefined;
      if (row === undefined) return { ok: false, reason: 'unknown blobId' };
      if (row.state !== 'pending') return { ok: false, reason: `object is ${row.state}` };
      if (BigInt(data.length) !== BigInt(row.byte_size)) {
        return { ok: false, reason: `size mismatch: declared ${row.byte_size}, received ${data.length}` };
      }
      if (digest !== parsed.hash) {
        return { ok: false, reason: 'contentHash mismatch' };
      }
      if (sealBlobBytes(db, parsed.tenant, parsed.hash, data) === 0) {
        return { ok: false, reason: 'object state changed' };
      }
      return { ok: true };
    });
  }

  readContent(blobId: string): Promise<BlobReadResult | undefined> {
    return this.registry.coordinator.run((db) => {
      const parsed = decodeSqliteBlobId(blobId);
      if (parsed === undefined) return undefined;
      const row = db
        .prepare(
          "SELECT data FROM object_manifest WHERE tenant_id = ? AND hash = ? AND state IN ('committed', 'delete_pending') AND data IS NOT NULL",
        )
        .get(parsed.tenant, parsed.hash) as { data: Uint8Array | null } | undefined;
      if (row === undefined || row.data === null) return undefined;
      const data = new Uint8Array(row.data.buffer, row.data.byteOffset, row.data.byteLength);
      return { ok: true, content: { data } };
    });
  }
}

function registerBlob(
  db: DatabaseSync,
  registry: SqliteBlobRegistry,
  tenant: TenantId,
  reservation: StorageReservation,
): string {
  assertReservedObject(tenant, reservation);
  const entry = putManifest(db, registry.clock, tenant, {
    hash: reservation.contentHash,
    byteSize: reservation.expectedBytes,
  });
  if (entry.byteSize !== reservation.expectedBytes) {
    throw new ByokCoreError('storage_integrity_mismatch', 'The object binds a different storage declaration.');
  }
  if (entry.state !== 'pending') {
    throw new ByokCoreError('object_state_invalid', `Object ${entry.hash} is ${entry.state}.`);
  }
  return encodeSqliteBlobId(tenant, entry.hash);
}

function sealBlobBytes(
  db: DatabaseSync,
  tenant: TenantId,
  hash: ContentHash,
  data: Uint8Array,
): number {
  const result = db
    .prepare("UPDATE object_manifest SET data = ? WHERE tenant_id = ? AND hash = ? AND state = 'pending'")
    .run(data, tenant, hash);
  return Number(result.changes);
}

function readCommittedBlob(db: DatabaseSync, tenant: TenantId, blobId: string) {
  const parsed = decodeSqliteBlobId(blobId);
  if (parsed === undefined || parsed.tenant !== tenant) return undefined;
  const row = db
    .prepare(
      `SELECT byte_size FROM object_manifest
       WHERE tenant_id = ? AND hash = ? AND state = 'committed' AND data IS NOT NULL`,
    )
    .get(tenant, parsed.hash) as { byte_size: string } | undefined;
  return row === undefined
    ? undefined
    : { blobId, contentHash: parsed.hash, size: Number(row.byte_size) };
}

export function sqliteEmbeddedBlobAccess(registry: SqliteBlobRegistry): EmbeddedBlobAccess {
  return {
    readCommitted: (tenant, blobId) => registry.coordinator.run((db) => readCommittedBlob(db, tenant, blobId)),
    reuseCommitted: (tenant, hash, size) => registry.coordinator.transaction((db) => {
      const entry = readManifest(db, tenant, hash);
      if (entry?.state === 'delete_pending') {
        throw new ByokCoreError('object_state_invalid', 'The image object is pending deletion.');
      }
      if (entry?.state !== 'committed') return undefined;
      if (entry.byteSize !== BigInt(size)) {
        throw new ByokCoreError('storage_integrity_mismatch', 'The committed object binds a different storage declaration.');
      }
      const row = db
        .prepare('SELECT data IS NOT NULL AS has_data FROM object_manifest WHERE tenant_id = ? AND hash = ?')
        .get(tenant, hash) as { has_data: number } | undefined;
      if (row === undefined || row.has_data !== 1) {
        throw new ByokCoreError('object_state_invalid', 'The committed image object has no uploaded blob.');
      }
      db.prepare('UPDATE object_manifest SET updated_at = ? WHERE tenant_id = ? AND hash = ?')
        .run(registry.clock.now().toISOString(), tenant, hash);
      return encodeSqliteBlobId(tenant, hash);
    }),
    writeReserved: (tenant, reservation, bytes) => registry.coordinator.transaction((db) => {
      const blobId = registerBlob(db, registry, tenant, reservation);
      sealBlobBytes(db, tenant, reservation.contentHash, bytes);
      return blobId;
    }),
  };
}
