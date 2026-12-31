/**
 * Revocation deletes — asserted against the tables, because the whole point is
 * what is NOT there afterwards.
 *
 * Two boundaries are pinned here and neither is visible through the port:
 *
 * 1. Which rows go with it. Presence and challenge nonces are deleted with the
 *    row they hung off. The proof request receipts survive, because what a
 *    device did stays true after the grant that let it is gone. Assertion
 *    replay entries stay until their assertion expires (#2264). Its runs are
 *    closed by the Host, which the rules of the run store check.
 * 2. That the delete never leaves a stranger's row short. `device_id` is
 *    globally unique but the DELETEs are tenant-first, and a tenant-blind
 *    dependent delete would be invisible to every port-level assertion.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { agentId, installationId, runId, tenantId } from '@byok-sdk/kernel';
import { deviceAssertion } from '@byok-sdk/wire';
import { createMutableClock } from '../clock.js';
import { createWebCrypto } from '@byok-sdk/host';
import { pairDeviceDigest } from '@byok-sdk/wire';
import { migrate } from '../migrate';
import { submitRunStep } from '../run-store.js';
import { PostgresDeviceDirectory } from '../stores/devices';
import { PostgresRunStore } from '../stores/runs';
import { RevocationUnfinishedError } from '../stores/ports';
import { PostgresNonceStore } from '../stores/nonces';
import { PostgresDeviceAssertionReplayAuthority } from '../stores/device-assertion-replay';
import { createPostgresCoreStores } from '../stores/core/index';
import { createDataplaneScope, createObjectStorageScope, SKIP_DATAPLANE } from './support/dataplane';
import type { Pool } from 'pg';
import type { ByokPool } from '../pool';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const TENANT_A = tenantId('device-revocation-a');
const TENANT_B = tenantId('device-revocation-b');
const PRODUCT = 'test-product';
const MACHINE = 'a'.repeat(64);

/** Every table this module claims an opinion about, counted for one device. */
async function rowCounts(
  pool: Pool,
  tenant: string,
  deviceId: string,
): Promise<Record<string, number>> {
  const tables = [
    'device',
    'device_presence',
    'auth_nonce',
    'access_token',
    'device_assertion_replay',
    'proof_request_receipt',
  ] as const;
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const result = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table} WHERE tenant_id = $1 AND device_id = $2`,
      [tenant, deviceId],
    );
    counts[table] = Number(result.rows[0]!.count);
  }
  return counts;
}

interface Fixture {
  readonly devices: PostgresDeviceDirectory;
  seed(tenant: string, deviceId: string, machineId?: string): Promise<void>;
}

async function fixture(pool: ByokPool): Promise<Fixture> {
  const clock = createMutableClock();
  const crypto = createWebCrypto();
  const core = createPostgresCoreStores({ pool, clock, objectStorage: (await createObjectStorageScope()).config });
  const devices = new PostgresDeviceDirectory(pool, clock);
  const nonces = new PostgresNonceStore(pool, clock, crypto);
  const replay = new PostgresDeviceAssertionReplayAuthority(pool);

  return {
    devices,
    async seed(tenant, deviceId, machineId) {
      const tenantBrand = tenantId(tenant);
      await devices.register(tenantBrand, {
        productId: PRODUCT,
        deviceId: installationId(deviceId),
        deviceName: deviceId,
        devicePublicKey: `${deviceId}-public-key`,
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        ...(machineId === undefined ? {} : { machineId }),
        expectedDeviceDigest: null,
      });
      await core.presence.publish(tenantBrand, {
        deviceId,
        level: 'online',
        ttlMs: 600_000,
        minimumIntervalMs: 0,
      });
      await nonces.issue(tenantBrand, deviceId);
      const tokenHash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(deviceId)));
      await devices.putToken(tenantBrand, installationId(deviceId), { hash: tokenHash, expiresAt: BigInt(clock.now().getTime() + 600_000) }, BigInt(clock.now().getTime()));
      await replay.consume({
        schema: deviceAssertion.schema,
        tenantId: tenantBrand,
        issuer: 'https://api.example.com',
        productId: PRODUCT,
        deviceId,
        audience: 'connector-binding',
        jti: `${deviceId}-jti`,
        expiresAt: '2026-08-12T04:47:00.000Z',
      });
      // History, planted directly: a revocation must not touch it.
      await pool.query(
        `INSERT INTO proof_request_receipt (
           tenant_id, device_id, request_id, operation, resource, body_sha256, body_size,
           response_status, response_body, recorded_at
         )
         VALUES ($1, $2, $3, 'read', 'memory/x', $4, 0, 200, '{}', now())`,
        [tenant, deviceId, `${deviceId}-request`, `sha256:${'0'.repeat(64)}`],
      );
    },
  };
}

describe.skipIf(SKIP_DATAPLANE)('Postgres device revocation deletes the registration', () => {
  it('removes the device row and its device-scoped state, and keeps its history', async () => {
    const scope = await createDataplaneScope(4);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const { devices, seed } = await fixture(scope.pool);
      await seed(TENANT_A, 'revoked-device');
      await seed(TENANT_A, 'kept-device');
      await seed(TENANT_B, 'other-tenant-device');

      await expect(rowCounts(scope.pool, TENANT_A, 'revoked-device')).resolves.toEqual({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        access_token: 1,
        device_assertion_replay: 1,
        proof_request_receipt: 1,
      });

      await devices.revoke(TENANT_A, 'revoked-device');

      await expect(rowCounts(scope.pool, TENANT_A, 'revoked-device')).resolves.toEqual({
        device: 0,
        device_presence: 0,
        auth_nonce: 0,
        access_token: 0,
        // Kept until the assertion expires, so a spent assertion stays spent.
        device_assertion_replay: 1,
        // What the device did stays true after its grant is gone.
        proof_request_receipt: 1,
      });
      // Neither the tenant's other device nor another tenant's lost anything.
      await expect(rowCounts(scope.pool, TENANT_A, 'kept-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        access_token: 1,
        device_assertion_replay: 1,
      });
      await expect(rowCounts(scope.pool, TENANT_B, 'other-tenant-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        access_token: 1,
        device_assertion_replay: 1,
      });
      await expect(devices.get(TENANT_A, 'revoked-device')).resolves.toBeUndefined();
      await expect(devices.resolveByDeviceId('revoked-device')).resolves.toBeUndefined();
      await expect(devices.list(TENANT_A)).resolves.toHaveLength(1);
    } finally {
      await scope.dispose();
    }
  });

  it('is a no-op when the tenant cannot address the device', async () => {
    const scope = await createDataplaneScope(4);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const { devices, seed } = await fixture(scope.pool);
      await seed(TENANT_A, 'revoked-device');

      // device_id is globally unique, so a tenant-blind dependent delete would
      // strip TENANT_A's state from under TENANT_B's request and still leave
      // the device row intact — invisible to any port-level assertion.
      await devices.revoke(TENANT_B, 'revoked-device');

      await expect(rowCounts(scope.pool, TENANT_A, 'revoked-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        access_token: 1,
        device_assertion_replay: 1,
      });
    } finally {
      await scope.dispose();
    }
  });

  it('does not overwrite a revocation that begins while the same id registers again', async () => {
    const scope = await createDataplaneScope(4);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const tenant = tenantId('tenant-revoke-race');
      const devices = new PostgresDeviceDirectory(scope.pool, createMutableClock());
      const registration = {
        productId: 'p', deviceId: installationId('dev-race'), deviceName: 'Race', devicePublicKey: 'k',
        proofKeyId: 'proof-1', proofKeyEpoch: 1, expectedDeviceDigest: null,
      };
      await devices.register(tenant, registration);
      const revoking = await scope.pool.connect();
      try {
        const { rows: [{ pid }] } = await revoking.query('SELECT pg_backend_pid() AS pid');
        await revoking.query('BEGIN');
        await revoking.query(
          `UPDATE device SET revoked = true, revoked_cause = 'device_revoked' WHERE tenant_id = $1 AND device_id = $2`,
          [tenant, registration.deviceId],
        );
        const again = devices.register(tenant, registration).catch((error: unknown) => error);
        await expect.poll(async () => (await scope.pool.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))', [pid],
        )).rowCount).toBe(1);
        await revoking.query('COMMIT');
        expect(await again).toBeInstanceOf(RevocationUnfinishedError);
      } finally {
        revoking.release();
      }
    } finally {
      await scope.dispose();
    }
  });

  it('sees the run of a submission that began before the revocation', async () => {
    const scope = await createDataplaneScope(6);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const tenant = tenantId('tenant-submit-race');
      const devices = new PostgresDeviceDirectory(scope.pool, createMutableClock());
      const store = new PostgresRunStore(scope.pool, createMutableClock());
      const installation = installationId('dev-submit');
      await devices.register(tenant, {
        productId: 'p', deviceId: installation, deviceName: 'Race', devicePublicKey: 'k',
        proofKeyId: 'proof-1', proofKeyEpoch: 1, expectedDeviceDigest: null,
      });
      const blocked = async () => (await scope.pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND cardinality(pg_blocking_pids(pid)) > 0', [scope.applicationName],
      )).rowCount;
      const blocker = await scope.pool.connect();
      try {
        // The submission writes its run, and then waits for this row.
        await blocker.query('BEGIN');
        await blocker.query(
          "INSERT INTO extension_rows (tenant_id, area, key, revision, body) VALUES ($1, 'product', 'row', 1, '{}')", [tenant],
        );
        const submitted = submitRunStep(store, tenant, {
          id: runId('racing'), installation, agent: agentId('agent'), home: { access: 'writer' }, wait: 60_000n,
          retry: { delays: [], failures: false },
        }, 'request', 1_000n, { join: () => ({ rows: [{ area: 'product', key: 'row', expected: null, body: '{}' }] }) });
        await expect.poll(blocked).toBe(1);
        const revoked = devices.revoke(tenant, installation);
        await expect.poll(blocked).toBe(2);
        await blocker.query('ROLLBACK');
        expect(await submitted).toBe('committed');
        await revoked;
        expect(await devices.revocations()).toEqual([{ tenant, installation, cause: 'device_revoked' }]);
        expect(await store.openRun(tenant, installation)).toBe('racing');
      } finally {
        blocker.release();
      }
    } finally {
      await scope.dispose();
    }
  });

  it('deletes the predecessor and its state when a machine re-pairs', async () => {
    const scope = await createDataplaneScope(4);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const { devices, seed } = await fixture(scope.pool);
      await seed(TENANT_A, 'first-device', MACHINE);
      await seed(TENANT_B, 'stranger-device', MACHINE);

      await devices.register(TENANT_A, {
        productId: PRODUCT,
        deviceId: installationId('second-device'),
        deviceName: 'second-device',
        devicePublicKey: 'second-device-public-key',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        machineId: MACHINE,
        expectedDeviceDigest: await pairDeviceDigest({ tenantId: TENANT_A, productId: PRODUCT, deviceId: 'first-device' }),
      });

      await expect(rowCounts(scope.pool, TENANT_A, 'first-device')).resolves.toEqual({
        device: 0,
        device_presence: 0,
        auth_nonce: 0,
        access_token: 0,
        device_assertion_replay: 1,
        proof_request_receipt: 1,
      });
      await expect(devices.list(TENANT_A)).resolves.toHaveLength(1);
      await expect(devices.resolveByDeviceId('first-device')).resolves.toBeUndefined();
      // The same physical machine legitimately holds a row in another tenant.
      await expect(rowCounts(scope.pool, TENANT_B, 'stranger-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        access_token: 1,
        device_assertion_replay: 1,
      });
    } finally {
      await scope.dispose();
    }
  });

  it('keeps its own state when the SAME device id re-pairs from the same machine', async () => {
    const scope = await createDataplaneScope(4);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const { devices, seed } = await fixture(scope.pool);
      await seed(TENANT_A, 'stable-device', MACHINE);

      // Re-pairing the same id is the in-place ON CONFLICT replacement, not a
      // supersession of itself: the row is replaced, nothing is superseded.
      await devices.register(TENANT_A, {
        productId: PRODUCT,
        deviceId: installationId('stable-device'),
        deviceName: 'stable-device',
        devicePublicKey: 'stable-device-rotated-key',
        proofKeyId: 'identity',
        proofKeyEpoch: 1,
        machineId: MACHINE,
        expectedDeviceDigest: await pairDeviceDigest({ tenantId: TENANT_A, productId: PRODUCT, deviceId: 'stable-device' }),
      });

      await expect(rowCounts(scope.pool, TENANT_A, 'stable-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
      });
      await expect(devices.get(TENANT_A, 'stable-device')).resolves.toMatchObject({
        devicePublicKey: 'stable-device-rotated-key',
        proofKeyEpoch: 1,
        revoked: false,
      });
    } finally {
      await scope.dispose();
    }
  });
});
