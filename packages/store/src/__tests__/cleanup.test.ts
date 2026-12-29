import type { MaintenanceReport } from '../maintenance.js';
/** S4B-c retention, tombstone, crash and reconciliation matrix. */
import { describe, expect, it } from 'vitest';
import { type ContentHash, type TenantId, contentHash, runId, tenantId } from '@byok-sdk/kernel';
import { pairDevice } from '../../../conformance/src/cloud/host';
import { DAY, NO_RETRY, PADDED, sealedOffer } from '../../../conformance/src/rules/app-device';
import type { Clock } from '../stores.js';
import type { BlobObservation } from '../stores/ports.js';
import { PostgresCloudCleanup } from '../cleanup';
import { migrate } from '../migrate';
import { PostgresObjectStore } from '../stores/core/objects';
import { PostgresQuotaStore } from '../stores/core/quota';
import {
  R2ObjectMaintenanceStore,
  type R2DeleteResult,
  type R2ListedObject,
  type R2ObjectMaintenance,
  type R2ObjectPage,
} from '../stores/r2-blobs';
import {
  createDataplaneScope,
  createObjectStorageScope,
  SKIP_DATAPLANE,
} from './support/dataplane';
import { openPostgresHost } from './support/run-host';
import { fileURLToPath } from 'node:url';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const TENANT = tenantId('tenant-cleanup');
const HASH_A = contentHash(`sha256:${'a'.repeat(64)}`);
const HASH_B = contentHash(`sha256:${'b'.repeat(64)}`);
const HASH_C = contentHash(`sha256:${'c'.repeat(64)}`);

class MutableClock implements Clock {
  #instant: Date;

  constructor(iso: string) {
    this.#instant = new Date(iso);
  }

  now(): Date {
    return new Date(this.#instant);
  }

  set(iso: string): void {
    this.#instant = new Date(iso);
  }
}

class FakeObjectMaintenance implements R2ObjectMaintenance {
  readonly objects = new Map<string, BlobObservation>();
  readonly failingDeletes = new Set<ContentHash>();
  deleteThenFail = false;
  inspectionFailure = false;

  put(tenant: TenantId, hash: ContentHash, byteSize: bigint, contentType = 'text/plain'): void {
    this.objects.set(`${tenant}/${hash}`, {
      observedByteSize: byteSize,
      observedContentType: contentType,
    });
  }

  async inspectObject(tenant: TenantId, hash: ContentHash): Promise<BlobObservation | undefined> {
    if (this.inspectionFailure) throw new Error('injected HEAD outage');
    return this.objects.get(`${tenant}/${hash}`);
  }

  async deleteObject(tenant: TenantId, hash: ContentHash): Promise<R2DeleteResult> {
    if (this.failingDeletes.has(hash)) throw new Error(`injected DELETE failure for ${hash}`);
    const key = `${tenant}/${hash}`;
    const present = this.objects.delete(key);
    if (this.deleteThenFail) throw new Error('injected response loss after DELETE');
    return present ? 'deleted' : 'absent';
  }

  async listTenantObjects(
    tenant: TenantId,
    _continuationToken?: string,
    limit = 100,
  ): Promise<R2ObjectPage> {
    if (this.inspectionFailure) throw new Error('injected LIST outage');
    const objects: R2ListedObject[] = [];
    for (const [key, observation] of this.objects) {
      const [owner, hash] = key.split('/');
      if (owner !== tenant || hash === undefined) continue;
      const typed = hash as ContentHash;
      objects.push({
        key: `tenants/${tenant}/objects/sha256/${typed.slice('sha256:'.length)}`,
        hash: typed,
        byteSize: observation.observedByteSize,
      });
    }
    return { objects: objects.slice(0, limit) };
  }
}

async function seedEntitlement(
  quota: PostgresQuotaStore,
  hardLimitBytes = 100n,
): Promise<void> {
  await quota.writeEntitlement(TENANT, {
    version: 1n,
    hardLimitBytes,
    maxObjectBytes: hardLimitBytes,
    maxInlineBytes: hardLimitBytes,
    mailboxLimitBytes: hardLimitBytes,
    retentionPolicyId: 'default',
  });
}

async function seedCommittedObject(
  quota: PostgresQuotaStore,
  objects: PostgresObjectStore,
  hash: ContentHash,
  byteSize: bigint,
  reservationId: string,
  contentType = 'text/plain',
): Promise<void> {
  await quota.reserve(TENANT, {
    reservationId,
    kind: 'object',
    expectedBytes: byteSize,
    contentHash: hash,
    contentType,
    ttlMs: 86_400_000,
  });
  await objects.putManifest(TENANT, { hash, byteSize });
  await quota.finalizeReservation(TENANT, {
    reservationId,
    observedByteSize: byteSize,
    observedContentType: contentType,
  });
}

function step(report: MaintenanceReport, name: string) {
  const result = report.steps.find(entry => entry.step === name);
  if (result === undefined) throw new Error('Missing maintenance step ' + name);
  return result;
}
const objectBounds = (clock: Clock, limit = 100) => ({ now: clock.now().toISOString(), limit, orphanBefore: new Date(clock.now().getTime() - 1000).toISOString() });

describe.skipIf(SKIP_DATAPLANE)('Postgres cloud cleanup', () => {
  it('refuses a new object reservation once the manifest is tombstoned', async () => {
    const storage = new FakeObjectMaintenance();
    const scope = await createDataplaneScope(4);
    const clock = new MutableClock('2026-01-01T00:00:00.000Z');
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const quota = new PostgresQuotaStore(scope.pool, clock);
      const objects = new PostgresObjectStore(scope.pool, clock, storage);
      await seedEntitlement(quota, 100n);
      await objects.putManifest(TENANT, {
        hash: HASH_A,
        byteSize: 5n,
      });
      await objects.markDeletePending(TENANT, HASH_A);

      await expect(
        quota.reserve(TENANT, {
          reservationId: 'reservation-after-tombstone',
          kind: 'object',
          expectedBytes: 5n,
          contentHash: HASH_A,
          contentType: 'text/plain',
          ttlMs: 86_400_000,
        }),
      ).rejects.toMatchObject({ code: 'object_state_invalid' });
      expect((await quota.readUsage(TENANT)).reservedBytes).toBe(0n);
    } finally {
      await scope.dispose();
    }
  });

  it('rotates past a poison delete tombstone instead of starving later objects', async () => {
    const scope = await createDataplaneScope(4);
    const clock = new MutableClock('2026-01-01T00:00:00.000Z');
    const storage = new FakeObjectMaintenance();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const quota = new PostgresQuotaStore(scope.pool, clock);
      const objects = new PostgresObjectStore(scope.pool, clock, storage);
      const cleanup = new PostgresCloudCleanup({
        pool: scope.pool,
        clock,
        objectStorage: storage,
        batchSize: 1,
      });
      await seedEntitlement(quota, 100n);
      await seedCommittedObject(quota, objects, HASH_A, 5n, 'reservation-poison-a');
      await seedCommittedObject(quota, objects, HASH_B, 5n, 'reservation-poison-b');
      storage.put(TENANT, HASH_A, 5n);
      storage.put(TENANT, HASH_B, 5n);
      storage.failingDeletes.add(HASH_A);
      clock.set('2026-01-01T00:00:02.000Z');

      const collector = new PostgresObjectStore(scope.pool, clock, storage);
      await expect(collector.collectExpired(TENANT, objectBounds(clock, 1))).rejects.toMatchObject({ failedRows: 1, committed: { removed: 0, expired: 0, releasedBytes: 0n }, more: true });
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'delete_pending' });

      const retry = await collector.collectExpired(TENANT, objectBounds(clock, 1)).catch(error => error);
      // The first pass selected a fresh row, so one failed retry precedes the fresh-only pass.
      expect(retry).toMatchObject({ failedRows: 1, committed: { removed: 0, expired: 0, releasedBytes: 0n }, more: true });
      expect(await collector.collectExpired(TENANT, objectBounds(clock, 1))).toMatchObject({ removed: 1, releasedBytes: 5n, more: true });
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'delete_pending' });
      expect(await objects.get(TENANT, HASH_B)).toMatchObject({ state: 'deleted' });
      expect(storage.objects.has(`${TENANT}/${HASH_B}`)).toBe(false);
    } finally {
      await scope.dispose();
    }
  });

  it('keeps reads/reference deletes available at hard limit and GC never evicts referenced data', async () => {
    const scope = await createDataplaneScope(4);
    const clock = new MutableClock('2026-01-01T00:00:00.000Z');
    const storage = new FakeObjectMaintenance();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const quota = new PostgresQuotaStore(scope.pool, clock);
      const objects = new PostgresObjectStore(scope.pool, clock, storage);
      const cleanup = new PostgresCloudCleanup({ pool: scope.pool, clock, objectStorage: storage });
      await seedEntitlement(quota, 10n);
      await seedCommittedObject(quota, objects, HASH_A, 5n, 'reservation-a');
      await seedCommittedObject(quota, objects, HASH_B, 5n, 'reservation-b');
      storage.put(TENANT, HASH_A, 5n);
      storage.put(TENANT, HASH_B, 5n);
      await objects.addReference(TENANT, {
        hash: HASH_A,
        refKind: 'truth',
        refId: 'truth-a',
      });

      await expect(
        quota.reserve(TENANT, {
          reservationId: 'over-limit',
          kind: 'object',
          expectedBytes: 1n,
          contentHash: HASH_C,
          contentType: 'text/plain',
          ttlMs: 86_400_000,
        }),
      ).rejects.toMatchObject({ code: 'storage_quota_exceeded' });
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'committed' });
      await objects.removeReference(TENANT, {
        hash: HASH_A,
        refKind: 'truth',
        refId: 'truth-a',
      });
      await objects.addReference(TENANT, {
        hash: HASH_A,
        refKind: 'truth',
        refId: 'truth-a',
      });

      clock.set('2026-01-01T00:00:02.000Z');
      const collector = new PostgresObjectStore(scope.pool, clock, storage);
      const result = await collector.collectExpired(TENANT, objectBounds(clock));
      expect(result).toMatchObject({ removed: 1, releasedBytes: 5n });
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'committed', refCount: 1 });
      expect(await objects.get(TENANT, HASH_B)).toMatchObject({ state: 'deleted' });
      expect(storage.objects.has(`${TENANT}/${HASH_A}`)).toBe(true);
      expect(storage.objects.has(`${TENANT}/${HASH_B}`)).toBe(false);
      expect(await quota.readUsage(TENANT)).toMatchObject({
        committedObjectBytes: 5n,
        objectCount: 1n,
      });

      const replay = await collector.collectExpired(TENANT, objectBounds(clock));
      expect(replay).toEqual({ removed: 0, expired: 0, releasedBytes: 0n, more: false });
      expect((await quota.readUsage(TENANT)).committedObjectBytes).toBe(5n);

      await scope.pool.query(
        `UPDATE storage_usage
            SET committed_object_bytes = 99, object_count = 9
          WHERE tenant_id = $1`,
        [TENANT],
      );
      await expect(cleanup.rebuildObjectUsage(TENANT)).resolves.toMatchObject({
        committedObjectBytes: 5n,
        objectCount: 1n,
      });
    } finally {
      await scope.dispose();
    }
  });

  it('recovers DELETE response loss and makes untracked R2 keys wait a fresh grace', async () => {
    const scope = await createDataplaneScope(4);
    const clock = new MutableClock('2026-01-01T00:00:00.000Z');
    const storage = new FakeObjectMaintenance();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const quota = new PostgresQuotaStore(scope.pool, clock);
      const objects = new PostgresObjectStore(scope.pool, clock, storage);
      const cleanup = new PostgresCloudCleanup({ pool: scope.pool, clock, objectStorage: storage });
      await seedEntitlement(quota, 100n);
      await seedCommittedObject(quota, objects, HASH_A, 7n, 'reservation-a');
      storage.put(TENANT, HASH_A, 7n);
      clock.set('2026-01-01T00:00:02.000Z');

      storage.deleteThenFail = true;
      storage.inspectionFailure = true;
      const collector = new PostgresObjectStore(scope.pool, clock, storage);
      await expect(collector.collectExpired(TENANT, objectBounds(clock))).rejects.toMatchObject({ failedRows: 1, committed: { removed: 0, expired: 0, releasedBytes: 0n }, more: true, cause: { message: 'injected response loss after DELETE' } });
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'delete_pending' });
      expect((await quota.readUsage(TENANT)).committedObjectBytes).toBe(7n);

      storage.deleteThenFail = false;
      storage.inspectionFailure = false;
      const recovered = await collector.collectExpired(TENANT, objectBounds(clock));
      expect(recovered.removed).toBe(1);
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'deleted' });
      expect((await quota.readUsage(TENANT)).committedObjectBytes).toBe(0n);

      storage.put(TENANT, HASH_C, 11n, 'application/octet-stream');
      const witnessed = await cleanup.reconcileObjectStorage(TENANT);
      expect(witnessed.orphanWitnessesCreated).toBe(1n);
      expect(await objects.get(TENANT, HASH_C)).toMatchObject({ state: 'pending' });
      expect(storage.objects.has(`${TENANT}/${HASH_C}`)).toBe(true);

      clock.set('2026-01-01T00:00:04.000Z');
      const collected = await collector.collectExpired(TENANT, objectBounds(clock));
      expect(collected).toMatchObject({ removed: 1, releasedBytes: 0n });
      expect(await objects.get(TENANT, HASH_C)).toMatchObject({ state: 'deleted' });
    } finally {
      await scope.dispose();
    }
  });

  it('detects a missing committed object without rewriting manifest or usage', async () => {
    const scope = await createDataplaneScope(4);
    const clock = new MutableClock('2026-01-01T00:00:00.000Z');
    const storage = new FakeObjectMaintenance();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const quota = new PostgresQuotaStore(scope.pool, clock);
      const objects = new PostgresObjectStore(scope.pool, clock, storage);
      const cleanup = new PostgresCloudCleanup({ pool: scope.pool, clock, objectStorage: storage });
      await seedEntitlement(quota, 100n);
      await seedCommittedObject(quota, objects, HASH_A, 7n, 'reservation-a');
      await objects.addReference(TENANT, { hash: HASH_A, refKind: 'truth', refId: 'truth-a' });

      const result = await cleanup.reconcileObjectStorage(TENANT);
      expect(result.missingObjects).toBe(1n);
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'committed' });
      expect((await quota.readUsage(TENANT)).committedObjectBytes).toBe(7n);
    } finally {
      await scope.dispose();
    }
  });

  it('removes expired nonces and presence, and keeps every request receipt through maintenance (#411)', async () => {
    const scope = await createDataplaneScope(4);
    const clock = new MutableClock('2026-01-01T00:00:00.000Z');
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const { app } = await openPostgresHost(scope.pool, clock, (await createObjectStorageScope()).config);
      await scope.pool.query(
        `INSERT INTO auth_nonce (tenant_id, device_id, nonce, expires_at, used)
         VALUES ($1, 'device-a', 'expired-nonce', '2026-01-01T00:00:00.500Z', false)`,
        [TENANT],
      );
      await scope.pool.query(
        `INSERT INTO device_presence (tenant_id, device_id, level, detail, observed_at, expires_at)
         VALUES ($1, 'device-a', 'idle', NULL,
                 '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.500Z')`,
        [TENANT],
      );
      const keys = ['e2ee-scope-shred:scope', 'pairing-completion:v1:durable-code'];
      for (const key of keys) {
        await scope.pool.query(
          `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at)
           VALUES ($1, $2, '{}', '2026-01-01T00:00:00.000Z')`,
          [TENANT, key],
        );
      }
      clock.set('2027-01-01T00:00:00.000Z');

      const result = await app.runMaintenance({ tenant: TENANT, now: clock.now().toISOString() });
      for (const name of ['nonces', 'presence']) expect(step(result, name)).toMatchObject({ status: 'ok', removed: 1 });
      const retained = await scope.pool.query<{ readonly key: string }>(
        'SELECT key FROM device_request_receipts WHERE tenant_id = $1 ORDER BY key',
        [TENANT],
      );
      expect(retained.rows.map((row) => row.key)).toEqual(keys);
    } finally {
      await scope.dispose();
    }
  });

  it('keeps the bytes that a run names, and frees them when its content is removed', async () => {
    const scope = await createDataplaneScope(4);
    const clock = new MutableClock('2026-01-01T00:00:00.000Z');
    const storage = new FakeObjectMaintenance();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const quota = new PostgresQuotaStore(scope.pool, clock);
      const objects = new PostgresObjectStore(scope.pool, clock, storage);
      const cleanup = new PostgresCloudCleanup({ pool: scope.pool, clock, objectStorage: storage });
      const host = await openPostgresHost(scope.pool, clock, (await createObjectStorageScope()).config);
      const device = await pairDevice(host, TENANT);
      await device.greet(host);
      const size = BigInt(PADDED + 16);
      await seedEntitlement(quota, 1_000_000n);
      await seedCommittedObject(quota, objects, HASH_A, size, 'reservation-run', 'application/octet-stream');
      storage.put(TENANT, HASH_A, size, 'application/octet-stream');
      const run = runId('run');
      const now = () => BigInt(clock.now().getTime());
      await host.runs.submit(TENANT, {
        run, installation: device.id, offer: sealedOffer(HASH_A), home: { access: 'writer' }, wait: BigInt(DAY), retry: NO_RETRY,
      }, now());

      clock.set('2026-01-01T00:00:02.000Z');
      expect(await objects.collectExpired(TENANT, objectBounds(clock))).toMatchObject({ removed: 0 });
      expect(await cleanup.reconcileObjectStorage(TENANT)).toMatchObject({ missingObjects: 0n, shapeDrift: 0n, orphanWitnessesCreated: 0n });
      expect(await cleanup.rebuildObjectUsage(TENANT)).toMatchObject({ committedObjectBytes: size, objectCount: 1n });
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'committed', refCount: 1 });

      await host.runs.cancel(TENANT, run, 'stop', now());
      expect(await host.runs.redact(TENANT, run)).toBe(true);
      expect(await objects.get(TENANT, HASH_A)).toMatchObject({ state: 'committed', refCount: 0 });
      clock.set('2026-01-01T00:00:04.000Z');
      expect(await objects.collectExpired(TENANT, objectBounds(clock))).toMatchObject({ removed: 1, releasedBytes: size });
      expect(storage.objects.size).toBe(0);
    } finally {
      await scope.dispose();
    }
  });
});

describe.skipIf(SKIP_DATAPLANE)('R2 maintenance against SeaweedFS', () => {
  it('lists tenant-prefixed objects and makes DELETE replay-safe on the independent substrate', async () => {
    const scope = await createObjectStorageScope();
    const hash = HASH_A.slice('sha256:'.length);
    const key = `tenants/${TENANT}/objects/sha256/${hash}`;
    const planted = await scope.client.fetch(
      `${scope.config.endpoint}/${scope.bucket}/${key}`,
      { method: 'PUT', body: 'bytes', headers: { 'content-type': 'text/plain' } },
    );
    expect(planted.ok).toBe(true);

    const store = new R2ObjectMaintenanceStore(scope.config);
    const page = await store.listTenantObjects(TENANT, undefined, 10);
    expect(page.objects).toContainEqual({ key, hash: HASH_A, byteSize: 5n });
    await expect(store.deleteObject(TENANT, HASH_A)).resolves.toBe('deleted');
    // S3-compatible stores may answer 204 even when the key is already absent;
    // either way the operation is a successful idempotent DELETE.
    await expect(store.deleteObject(TENANT, HASH_A)).resolves.toBe('deleted');
  });
});
