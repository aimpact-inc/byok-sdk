import type {
  BlobContentProxy,
  BlobObservation,
  BlobReadResult,
  BlobWriteResult,
  CloudBlobStore,
  CloudCrypto,
} from '@byok-sdk/cloud';
import { ByokCoreError, type Clock, type StorageReservation, type TenantId } from '@byok-sdk/core';
import type { DatabaseSync } from 'node:sqlite';
import type { EmbeddedBlobAccess } from '../../embedded-blob-access.js';
import type { SqliteCoordinator } from './coordinator.js';
import { putManifest, readManifest } from './objects.js';

const SIGNING_SECRET_BYTES = 32;
const defaultBlobContentPath = (blobId: string): string => `/byok/blobs/${blobId}/content`;

interface BlobRow extends Record<string, unknown> {
  blob_id: string;
  tenant_id: string;
  reservation_id: string;
  content_hash: string;
  byte_size: string;
  content_type: string;
  uploaded: number;
  data: Uint8Array | null;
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
    const blobId = await this.registry.coordinator.transaction(db => registerBlob(db, this.registry, tenant, reservation));
    return { blobId, uploadUrl: await this.registry.signUrl(blobId, 'put') };
  }

  observeUpload(tenant: TenantId, blobId: string, reservation: StorageReservation): Promise<BlobObservation | undefined> {
    return this.registry.coordinator.run((db) => {
      // `length` of a stored BLOB comes from the row header: SQLite does not read the content.
      const row = db.prepare(`SELECT tenant_id, reservation_id, content_hash, content_type, uploaded,
        length(data) AS stored_bytes FROM blob WHERE blob_id = ?`).get(blobId) as
        | Pick<BlobRow, 'tenant_id' | 'reservation_id' | 'content_hash' | 'content_type' | 'uploaded'> & { stored_bytes: number | null }
        | undefined;
      if (
        row === undefined || row.tenant_id !== tenant || reservation.tenantId !== tenant ||
        row.reservation_id !== reservation.reservationId || row.content_hash !== reservation.contentHash || !row.uploaded
      ) return undefined;
      return { observedByteSize: BigInt(row.stored_bytes ?? 0), observedContentType: row.content_type };
    });
  }

  async getDownloadUrl(tenant: TenantId, blobId: string): Promise<string | undefined> {
    const found = await this.registry.coordinator.run(db => readCommittedBlob(db, tenant, blobId));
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
      const row = db.prepare('SELECT byte_size FROM blob WHERE blob_id = ?').get(blobId) as { byte_size: string } | undefined;
      return row === undefined ? undefined : BigInt(row.byte_size);
    });
  }

  writeContent(blobId: string, data: Uint8Array): Promise<BlobWriteResult> {
    return this.registry.coordinator.run(async (db) => {
      const row = db.prepare('SELECT content_hash, byte_size FROM blob WHERE blob_id = ?').get(blobId) as
        | Pick<BlobRow, 'content_hash' | 'byte_size'>
        | undefined;
      if (row === undefined) return { ok: false, reason: 'unknown blobId' };
      if (BigInt(data.length) !== BigInt(row.byte_size)) {
        return { ok: false, reason: `size mismatch: declared ${row.byte_size}, received ${data.length}` };
      }
      if (await this.registry.crypto.sha256(data) !== row.content_hash) {
        return { ok: false, reason: 'contentHash mismatch' };
      }
      sealBlobBytes(db, blobId, data);
      return { ok: true };
    });
  }

  readContent(blobId: string): Promise<BlobReadResult | undefined> {
    return this.registry.coordinator.run((db) => {
      const row = db.prepare('SELECT * FROM blob WHERE blob_id = ?').get(blobId) as BlobRow | undefined;
      if (row === undefined || !row.uploaded || row.data === null) return undefined;
      const data = new Uint8Array(row.data.buffer, row.data.byteOffset, row.data.byteLength);
      return { ok: true, content: { data, contentType: row.content_type } };
    });
  }
}

function registerBlob(db: DatabaseSync, registry: SqliteBlobRegistry, tenant: TenantId, reservation: StorageReservation): string {
  assertReservedObject(tenant, reservation);
  const entry = putManifest(db, registry.clock, tenant, {
    hash: reservation.contentHash, byteSize: reservation.expectedBytes, contentType: reservation.contentType,
  });
  if (entry.byteSize !== reservation.expectedBytes || entry.contentType !== reservation.contentType) {
    throw new ByokCoreError('storage_integrity_mismatch', 'The object binds a different storage declaration.');
  }
  if (entry.state !== 'pending') {
    throw new ByokCoreError('object_state_invalid', `Object ${entry.hash} is ${entry.state}.`);
  }
  const existing = db.prepare('SELECT blob_id FROM blob WHERE tenant_id = ? AND reservation_id = ?')
    .get(tenant, reservation.reservationId) as { blob_id: string } | undefined;
  if (existing !== undefined) return existing.blob_id;
  const blobId = `blob_${registry.crypto.randomUuid()}`;
  db.prepare(`INSERT INTO blob (blob_id, tenant_id, reservation_id, content_hash, byte_size, content_type)
    VALUES (?, ?, ?, ?, ?, ?)`).run(blobId, tenant, reservation.reservationId, entry.hash, String(entry.byteSize), entry.contentType);
  return blobId;
}

function sealBlobBytes(db: DatabaseSync, blobId: string, data: Uint8Array): void {
  db.prepare('UPDATE blob SET data = ?, uploaded = 1 WHERE blob_id = ?').run(data, blobId);
}

function readCommittedBlob(db: DatabaseSync, tenant: TenantId, blobId: string) {
  const row = db.prepare(`SELECT b.content_hash, b.byte_size, b.content_type FROM blob b
    JOIN object_manifest m ON m.tenant_id = b.tenant_id AND m.hash = b.content_hash
    WHERE b.tenant_id = ? AND b.blob_id = ? AND b.uploaded = 1 AND m.state = 'committed'`)
    .get(tenant, blobId) as Pick<BlobRow, 'content_hash' | 'byte_size' | 'content_type'> | undefined;
  return row === undefined ? undefined : { blobId, contentHash: row.content_hash, size: Number(row.byte_size), contentType: row.content_type };
}

export function sqliteEmbeddedBlobAccess(registry: SqliteBlobRegistry): EmbeddedBlobAccess {
  return {
    readCommitted: (tenant, blobId) => registry.coordinator.run(db => readCommittedBlob(db, tenant, blobId)),
    reuseCommitted: (tenant, hash, size, contentType) => registry.coordinator.transaction(db => {
      const entry = readManifest(db, tenant, hash);
      if (entry?.state === 'delete_pending') {
        throw new ByokCoreError('object_state_invalid', 'The image object is pending deletion.');
      }
      if (entry?.state !== 'committed') return undefined;
      if (entry.byteSize !== BigInt(size) || entry.contentType !== contentType) {
        throw new ByokCoreError('storage_integrity_mismatch', 'The committed object binds a different storage declaration.');
      }
      const row = db.prepare('SELECT blob_id FROM blob WHERE tenant_id = ? AND content_hash = ? AND uploaded = 1 LIMIT 1')
        .get(tenant, hash) as { blob_id: string } | undefined;
      if (row === undefined) throw new ByokCoreError('object_state_invalid', 'The committed image object has no uploaded blob.');
      db.prepare('UPDATE object_manifest SET updated_at = ? WHERE tenant_id = ? AND hash = ?')
        .run(registry.clock.now().toISOString(), tenant, hash);
      return row.blob_id;
    }),
    writeReserved: (tenant, reservation, bytes) => registry.coordinator.transaction(db => {
      const blobId = registerBlob(db, registry, tenant, reservation);
      sealBlobBytes(db, blobId, bytes);
      return blobId;
    }),
  };
}
