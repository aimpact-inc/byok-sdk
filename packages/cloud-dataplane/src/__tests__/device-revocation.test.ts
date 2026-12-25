import { createObjectStorageScope } from './support/dataplane';
/**
 * Revocation deletes — asserted against the tables, because the whole point is
 * what is NOT there afterwards.
 *
 * Two boundaries are pinned here and neither is visible through the port:
 *
 * 1. Which dependent rows go. Device-scoped state (presence, challenge nonces,
 *    inbound dedup) is deleted with the row it hung off; the history keyed by
 *    the device_id STRING (task, agent_egress_event, proof_request_receipt)
 *    survives, because what a device did stays true after the grant that let
 *    it is gone. Its unfinished `task` rows are settled as cancelled under the
 *    retirement cause (#1119), not deleted. Assertion replay entries stay
 *    until their assertion expires (#2264).
 * 2. That the delete never leaves a stranger's row short. `device_id` is
 *    globally unique but the DELETEs are tenant-first, and a tenant-blind
 *    dependent delete would be invisible to every port-level assertion.
 */
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEVICE_ASSERTION_SCHEMA_ID, createMutableClock, tenantId } from '@byok-sdk/core';
import { createWebCrypto, parseCanonicalTerminalReceipt, terminalReceiptKey } from '@byok-sdk/cloud';
import { createEnvelope, encodeEnvelope, pairDeviceDigest, PROTOCOL_VERSION } from '@byok-sdk/protocol';
import { migrate } from '../migrate';
import { PostgresDeviceDirectory } from '../stores/devices';
import { PostgresTaskAttemptStore } from '../stores/task-attempts';
import { PostgresTaskCancellationStore } from '../stores/task-cancellations';
import { PostgresNonceStore } from '../stores/nonces';
import { PostgresInboundDedupStore } from '../stores/dedup';
import { PostgresDeviceAssertionReplayAuthority } from '../stores/device-assertion-replay';
import { createPostgresCoreStores } from '../stores/core/index';
import { createDataplaneScope, SKIP_DATAPLANE } from './support/dataplane';
import type { Pool } from 'pg';
import type { ByokPool } from '../pool';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const TENANT_A = tenantId('device-revocation-a');
const TENANT_B = tenantId('device-revocation-b');
const PRODUCT = 'test-product';
const MACHINE = 'a'.repeat(64);

/** The planted task's lifecycle columns after retirement. */
async function plantedTask(pool: Pool, tenant: string, deviceId: string) {
  const result = await pool.query<{ status: string; terminal_cause: string | null; terminal_at: Date | null }>(
    'SELECT status, terminal_cause, terminal_at FROM task WHERE tenant_id = $1 AND task_id = $2',
    [tenant, `${deviceId}-task`],
  );
  return result.rows[0];
}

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
    'inbound_dedup',
    'device_assertion_replay',
    'task',
    'agent_egress_event',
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
  const dedup = new PostgresInboundDedupStore(pool);
  const replay = new PostgresDeviceAssertionReplayAuthority(pool);

  return {
    devices,
    async seed(tenant, deviceId, machineId) {
      const tenantBrand = tenantId(tenant);
      await devices.register(tenantBrand, {
        productId: PRODUCT,
        deviceId,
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
      await dedup.checkAndRecord(tenantBrand, deviceId, `${deviceId}-envelope`);
      await replay.consume({
        schema: DEVICE_ASSERTION_SCHEMA_ID,
        tenantId: tenantBrand,
        issuer: 'https://api.example.com',
        productId: PRODUCT,
        deviceId,
        audience: 'connector-binding',
        jti: `${deviceId}-jti`,
        expiresAt: '2026-08-12T04:47:00.000Z',
      });
      // History, planted directly: these three tables are the ones revocation
      // must NOT touch, and reaching them through their own stores would only
      // add setup that the assertion does not depend on.
      await pool.query(
        `INSERT INTO task (tenant_id, task_id, device_id, agent_id, agent_profile_revision, status, updated_at)
         VALUES ($1, $2, $3, 'agent-1', 'rev-1', 'offered', now())`,
        [tenant, `${deviceId}-task`, deviceId],
      );
      await pool.query(
        `INSERT INTO agent_egress_event (
           tenant_id, device_id, event_id, agent_id, agent_profile_revision, session_ref,
           policy_revision, cursor, payload_json, content_hash, byte_count, receipt_id, recorded_at
         )
         VALUES ($1, $2, $3, 'agent-a', 'rev-1', 'session-1', 'policy-1', 1, $4::jsonb, $5, 2, $6, now())`,
        [
          tenant,
          deviceId,
          randomUUID(),
          JSON.stringify({ text: 'hi' }),
          `sha256:${'0'.repeat(64)}`,
          randomUUID(),
        ],
      );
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
        inbound_dedup: 1,
        device_assertion_replay: 1,
        task: 1,
        agent_egress_event: 1,
        proof_request_receipt: 1,
      });

      await devices.revoke(TENANT_A, 'revoked-device');

      await expect(rowCounts(scope.pool, TENANT_A, 'revoked-device')).resolves.toEqual({
        device: 0,
        device_presence: 0,
        auth_nonce: 0,
        inbound_dedup: 0,
        // Kept until the assertion expires, so a spent assertion stays spent.
        device_assertion_replay: 1,
        // History keyed by the device_id string, with no foreign key: what the
        // device did stays true after its grant is gone.
        task: 1,
        agent_egress_event: 1,
        proof_request_receipt: 1,
      });
      // The surviving task row is settled under the revocation, not left offered.
      await expect(plantedTask(scope.pool, TENANT_A, 'revoked-device')).resolves.toMatchObject({
        status: 'cancelled',
        terminal_cause: 'device_revoked',
        terminal_at: expect.any(Date),
      });
      await expect(plantedTask(scope.pool, TENANT_A, 'kept-device')).resolves.toMatchObject({ status: 'offered' });
      // Neither the tenant's other device nor another tenant's lost anything.
      await expect(rowCounts(scope.pool, TENANT_A, 'kept-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        inbound_dedup: 1,
        device_assertion_replay: 1,
      });
      await expect(rowCounts(scope.pool, TENANT_B, 'other-tenant-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        inbound_dedup: 1,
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
        inbound_dedup: 1,
        device_assertion_replay: 1,
      });
      await expect(plantedTask(scope.pool, TENANT_A, 'revoked-device')).resolves.toMatchObject({ status: 'offered' });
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
        deviceId: 'second-device',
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
        inbound_dedup: 0,
        device_assertion_replay: 1,
        task: 1,
        agent_egress_event: 1,
        proof_request_receipt: 1,
      });
      await expect(plantedTask(scope.pool, TENANT_A, 'first-device')).resolves.toMatchObject({
        status: 'cancelled',
        terminal_cause: 'device_superseded',
      });
      await expect(plantedTask(scope.pool, TENANT_B, 'stranger-device')).resolves.toMatchObject({ status: 'offered' });
      await expect(devices.list(TENANT_A)).resolves.toHaveLength(1);
      await expect(devices.resolveByDeviceId('first-device')).resolves.toBeUndefined();
      // The same physical machine legitimately holds a row in another tenant.
      await expect(rowCounts(scope.pool, TENANT_B, 'stranger-device')).resolves.toMatchObject({
        device: 1,
        device_presence: 1,
        auth_nonce: 1,
        inbound_dedup: 1,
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
        deviceId: 'stable-device',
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
      // Not a supersession of itself: its own task is not retired.
      await expect(plantedTask(scope.pool, TENANT_A, 'stable-device')).resolves.toMatchObject({ status: 'offered' });
      await expect(devices.get(TENANT_A, 'stable-device')).resolves.toMatchObject({
        devicePublicKey: 'stable-device-rotated-key',
        proofKeyEpoch: 1,
        revoked: false,
      });
    } finally {
      await scope.dispose();
    }
  });

  it('enforces canonical terminal receipt evidence across revoke, abandon, and recordStatus', async () => {
    const scope = await createDataplaneScope(4);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const devices = new PostgresDeviceDirectory(scope.pool, clock, parseCanonicalTerminalReceipt);
      const tasks = new PostgresTaskAttemptStore(scope.pool, clock, parseCanonicalTerminalReceipt);
      const cancellations = new PostgresTaskCancellationStore(scope.pool, clock, parseCanonicalTerminalReceipt);
      const agentRef = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;

      await devices.register(TENANT_A, {
        productId: PRODUCT,
        deviceId: 'guard-device',
        deviceName: 'guard-device',
        devicePublicKey: 'guard-device-key',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        expectedDeviceDigest: null,
      });

      // 1. Valid stranded task.fail receipt: recordStatus('complete') refuses overwrite,
      //    and revoke repairs to failed with the winning receipt's cause.
      await tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-stranded-fail', deviceId: 'guard-device', agentRef });
      await tasks.claim(TENANT_A, { taskId: 'task-stranded-fail', deviceId: 'guard-device', executor: { id: 'pi' } });
      const failEnvelope = createEnvelope(
        'task.fail',
        { reason: 'boom', retryable: false, agentRef, executor: { id: 'pi' } },
        { taskId: 'task-stranded-fail' },
      );
      await scope.pool.query(
        `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at) VALUES ($1, $2, $3, now())`,
        [TENANT_A, terminalReceiptKey('task-stranded-fail'), encodeEnvelope(failEnvelope)],
      );
      const refusedStatus = await tasks.recordStatus(TENANT_A, {
        taskId: 'task-stranded-fail',
        status: 'complete',
        agentRef,
      });
      expect(refusedStatus).toMatchObject({ status: 'claimed' });
      expect(refusedStatus?.terminalAt).toBeUndefined();

      // 2. Unsupported wire version & non-canonical JSON receipts fail closed on
      //    abandon, recordStatus, and revoke.
      for (const [taskId, body] of [
        [
          'task-bad-version',
          `${JSON.stringify({
            ...createEnvelope('task.complete', { summary: 'ok', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId: 'task-bad-version' }),
            v: PROTOCOL_VERSION + 1,
          })}\n`,
        ],
        [
          'task-non-canonical',
          ` ${encodeEnvelope(createEnvelope('task.complete', { summary: 'ok', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId: 'task-non-canonical' }))}`,
        ],
      ] as const) {
        await tasks.reserveAgentOffer(TENANT_A, { taskId, deviceId: 'guard-device', agentRef });
        await tasks.claim(TENANT_A, { taskId, deviceId: 'guard-device', executor: { id: 'pi' } });
        await scope.pool.query(
          `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at) VALUES ($1, $2, $3, now())`,
          [TENANT_A, terminalReceiptKey(taskId), body],
        );
        const afterRecordStatus = await tasks.recordStatus(TENANT_A, { taskId, status: 'complete', agentRef });
        expect(afterRecordStatus).toMatchObject({ status: 'claimed' });
        expect(afterRecordStatus?.terminalAt).toBeUndefined();
        const afterAbandon = await cancellations.abandon(TENANT_A, {
          taskId,
          cause: 'operator',
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });
        expect(afterAbandon).toMatchObject({ status: 'claimed' });
        expect(afterAbandon?.terminalAt).toBeUndefined();
      }

      await devices.revoke(TENANT_A, 'guard-device', { parseTerminalReceipt: parseCanonicalTerminalReceipt });
      await expect(tasks.get(TENANT_A, 'task-stranded-fail')).resolves.toMatchObject({
        status: 'failed',
        terminalCause: 'boom',
        terminalAt: expect.any(String),
      });
      for (const taskId of ['task-bad-version', 'task-non-canonical'] as const) {
        const afterRevoke = await tasks.get(TENANT_A, taskId);
        expect(afterRevoke).toMatchObject({ status: 'claimed' });
        expect(afterRevoke?.terminalAt).toBeUndefined();
      }
    } finally {
      await scope.dispose();
    }
  });
});
