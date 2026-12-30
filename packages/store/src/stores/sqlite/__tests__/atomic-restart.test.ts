import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { agentId, contentHash, installationId, runId, tenantId } from '@byok-sdk/kernel';
import { createWebCrypto } from '@byok-sdk/host';
import { createMutableClock } from '../../../clock.js';
import type { StorageReservation } from '../../../quota.js';
import { submitRunStep } from '../../../run-store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSqliteEmbeddedStores } from '../index';
import { isSqliteAvailable, SqliteSchemaError } from '../../../sqlite-support';

// Faults run as TEMP triggers on the store's own connection: a trigger written
// into the file is an object schema 11 does not know, and the open refuses it.
const faults = vi.hoisted((): string[] => []);
afterEach(() => { faults.length = 0; });
vi.mock('../../../sqlite-support.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../sqlite-support.js')>();
  return { ...actual, openSqliteDatabase: (...args: Parameters<typeof actual.openSqliteDatabase>) => {
    const db = actual.openSqliteDatabase(...args);
    for (const fault of faults) db.exec(fault);
    return db;
  } };
});

const describeSqlite = (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') ? describe : describe.skip;
const TENANT = tenantId('tenant-restart');

describeSqlite('SQLite embedded atomicity and restart', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function databasePath(): string {
    const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-restart-'));
    directories.push(directory);
    return join(directory, 'stores.sqlite');
  }

  it('keeps a device and its state when its revoke rolls back (#2237)', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    await createSqliteEmbeddedStores({ path }, { clock, crypto }).close();
    faults.push(`
      CREATE TEMP TRIGGER fail_retirement
      AFTER DELETE ON main.device_directory
      BEGIN
        SELECT RAISE(ABORT, 'injected retirement failure');
      END;
    `);
    const composition = createSqliteEmbeddedStores({ path }, { clock, crypto });
    try {
      await composition.cloud.devices.register(TENANT, {
        productId: 'product-1', deviceId: installationId('device-1'), deviceName: 'device-1',
        devicePublicKey: 'pk-device-1', proofKeyId: 'identity', proofKeyEpoch: 0, expectedDeviceDigest: null,
      });
      await composition.core.presence.publish(TENANT, { deviceId: 'device-1', level: 'online', ttlMs: 60_000, minimumIntervalMs: 0 });
      const nonce = await composition.cloud.nonces.issue(TENANT, 'device-1');

      await expect(composition.cloud.devices.revoke(TENANT, 'device-1')).rejects.toThrow('injected retirement failure');

      await expect(composition.cloud.devices.get(TENANT, 'device-1')).resolves.toBeDefined();
      await expect(composition.core.presence.read(TENANT, 'device-1')).resolves.toBeDefined();
      await expect(composition.cloud.nonces.consumeIfValid(TENANT, 'device-1', nonce)).resolves.toBe(true);
    } finally {
      await composition.close();
    }
  });

  it('stores nothing of a run when the reference to its object fails', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const hash = contentHash(`sha256:${'d'.repeat(64)}`);
    const run = runId('run-pinned');
    const device = installationId('device-1');
    const submit = (stores: ReturnType<typeof createSqliteEmbeddedStores>) => submitRunStep(stores.runs, TENANT, {
      id: run, installation: device, agent: agentId('agent-1'), home: { access: 'writer' }, wait: 1_000n, retry: { delays: [], failures: false },
    }, 'request', BigInt(clock.now().getTime()), {
      join: () => ({ holds: [{ run, hash, byteSize: 64n, contentType: 'application/octet-stream' }] }),
    });
    const seed = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await seed.cloud.devices.register(TENANT, {
      productId: 'product-1', deviceId: device, deviceName: 'device-1',
      devicePublicKey: 'pk-device-1', proofKeyId: 'identity', proofKeyEpoch: 0, expectedDeviceDigest: null,
    });
    await seed.core.objects.putManifest(TENANT, { hash, byteSize: 64n });
    await seed.core.objects.commit(TENANT, { hash, observedByteSize: 64n });
    await seed.close();

    faults.push(`
      CREATE TEMP TRIGGER fail_reference BEFORE INSERT ON main.object_reference
      BEGIN SELECT RAISE(ABORT, 'injected reference failure'); END;
    `);
    const failing = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await expect(submit(failing)).rejects.toThrow('injected reference failure');
    await failing.close();

    faults.length = 0;
    const recovered = createSqliteEmbeddedStores({ path }, { clock, crypto });
    try {
      expect(await recovered.runs.loadRun(TENANT, run)).toBeNull();
      expect(await recovered.runs.loadRequest(TENANT, run)).toBeNull();
      expect(await recovered.runs.deliveries(TENANT, device, 0, 10)).toEqual([]);
      expect((await recovered.core.objects.get(TENANT, hash))?.refCount).toBe(0);
      expect(await submit(recovered)).toBe('committed');
      expect((await recovered.core.objects.get(TENANT, hash))?.refCount).toBe(1);
    } finally {
      await recovered.close();
    }
  });

  it('fails closed on an unsupported schema version', () => {
    const path = databasePath();
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE byok_sqlite_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT INTO byok_sqlite_meta (key, value) VALUES ('schema_version', '999')").run();
    db.close();

    const open = () => createSqliteEmbeddedStores(
      { path },
      { clock: createMutableClock(), crypto: createWebCrypto() },
    );
    expect(open).toThrow('Unsupported BYOK SQLite schema version');
    expect(open).toThrow(SqliteSchemaError);
    expect(open).toThrow(expect.objectContaining({
      code: 'SQLITE_SCHEMA_UNSUPPORTED', foundVersion: '999', requiredVersion: '13',
    }));
  });

  it('reopens a run, its message, object manifest, blob metadata, and bytes', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const first = createSqliteEmbeddedStores({ path }, { clock, crypto });

    await first.cloud.devices.register(TENANT, {
      productId: 'product-1', deviceId: installationId('device-1'), deviceName: 'device-1',
      devicePublicKey: 'pk-device-1', proofKeyId: 'identity', proofKeyEpoch: 0, expectedDeviceDigest: null,
    });
    const run = runId('run-restart');
    const device = installationId('device-1');
    const now = BigInt(clock.now().getTime());
    await submitRunStep(first.runs, TENANT, {
      id: run, installation: device, agent: agentId('agent-1'), home: { access: 'writer' }, wait: 1_000n, retry: { delays: [], failures: false },
    }, 'request', now);

    const bytes = new TextEncoder().encode('persistent blob');
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    const hash = contentHash(`sha256:${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`);
    const reservation: StorageReservation = {
      tenantId: TENANT,
      reservationId: 'reservation-restart',
      state: 'reserved',
      kind: 'object',
      expectedBytes: BigInt(bytes.length),
      contentHash: hash,
      contentType: 'text/plain',
      createdAt: clock.now().toISOString(),
      expiresAt: new Date(clock.now().getTime() + 60_000).toISOString(),
    };
    await first.core.objects.putManifest(TENANT, {
      hash,
      byteSize: BigInt(bytes.length),
    });
    const grant = await first.cloud.blobs.createUpload(TENANT, reservation);
    await expect(first.blobContentProxy.writeContent(grant.blobId, bytes)).resolves.toEqual({ ok: true });
    const observation = await first.cloud.blobs.observeUpload(TENANT, grant.blobId, reservation);
    expect(observation).toBeDefined();
    await first.core.objects.commit(TENANT, { hash, ...observation! });
    await first.close();

    expect(statSync(path).mode & 0o777).toBe(0o600);

    const reopened = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await expect(reopened.runs.loadRequest(TENANT, run)).resolves.toBe('request');
    await expect(reopened.runs.deliveries(TENANT, device, 0, 10)).resolves.toEqual([
      { seq: 1, mail: { kind: 'attempt', message: { type: 'offer', attempt: 'run-restart.1', agent: 'agent-1' } } },
    ]);
    await expect(reopened.core.objects.get(TENANT, hash)).resolves.toMatchObject({ state: 'committed' });
    await expect(reopened.cloud.blobs.getDownloadUrl(TENANT, grant.blobId)).resolves.toContain(
      `/byok/blobs/${encodeURIComponent(grant.blobId)}/content`,
    );
    const content = await reopened.blobContentProxy.readContent(grant.blobId);
    expect(content?.ok).toBe(true);
    if (content?.ok) expect(content.content.data).toEqual(bytes);
    await reopened.close();
  });
});
