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
import { agentId, contentHash, installationId, runId, tenantId } from '@byok-sdk/kernel';
import { DEVICE_ASSERTION_SCHEMA_ID } from '@byok-sdk/wire';
import { createMutableClock } from '../clock.js';
import { createWebCrypto, parseCanonicalTerminalReceipt } from '@byok-sdk/host';
import { terminalReceiptKey } from '../attempt-report.js';
import { VERSION, createEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { pairDeviceDigest } from '@byok-sdk/wire';
import { migrate } from '../migrate';
import { submitRunStep } from '../run-store.js';
import { PostgresDeviceDirectory } from '../stores/devices';
import { PostgresRunStore } from '../stores/runs';
import { RevocationUnfinishedError } from '../stores/ports';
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

  it('does not overwrite a revocation that begins while the same id registers again', async () => {
    const scope = await createDataplaneScope(4);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const tenant = tenantId('tenant-revoke-race');
      const devices = new PostgresDeviceDirectory(scope.pool, createMutableClock());
      const registration = {
        productId: 'p', deviceId: 'dev-race', deviceName: 'Race', devicePublicKey: 'k',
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

      // 2. Unsupported wire version, non-canonical JSON, and malformed wire-v9
      //    payloads (`retryable: "false"`, bad UUID, bad executor) fail closed
      //    WITHOUT passing any per-call parser (both on parser-wired stores and
      //    on bare default stores with no shadow parser fallback).
      const badPayloads = [
        [
          'task-bad-version',
          `${JSON.stringify({
            ...createEnvelope('task.complete', { summary: 'ok', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId: 'task-bad-version' }),
            v: VERSION + 1,
          })}\n`,
        ],
        [
          'task-non-canonical',
          ` ${encodeEnvelope(createEnvelope('task.complete', { summary: 'ok', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId: 'task-non-canonical' }))}`,
        ],
        [
          'task-string-retryable',
          `${JSON.stringify({
            ...createEnvelope('task.fail', { reason: 'boom', retryable: false, agentRef, executor: { id: 'pi' } }, { taskId: 'task-string-retryable' }),
            payload: { reason: 'boom', retryable: 'false', agentRef, executor: { id: 'pi' } },
          })}\n`,
        ],
        [
          'task-bad-uuid',
          `${JSON.stringify({
            ...createEnvelope('task.complete', { summary: 'ok', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId: 'task-bad-uuid' }),
            id: 'not-a-uuid',
          })}\n`,
        ],
        [
          'task-bad-executor',
          `${JSON.stringify({
            ...createEnvelope('task.complete', { summary: 'ok', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId: 'task-bad-executor' }),
            payload: { summary: 'ok', sessionRef: 's', agentRef, executor: { id: '' } },
          })}\n`,
        ],
      ] as const;

      const bareTasks = new PostgresTaskAttemptStore(scope.pool, clock);
      const bareCancellations = new PostgresTaskCancellationStore(scope.pool, clock);
      const bareDevices = new PostgresDeviceDirectory(scope.pool, clock);

      for (const [taskId, body] of badPayloads) {
        await tasks.reserveAgentOffer(TENANT_A, { taskId, deviceId: 'guard-device', agentRef });
        await tasks.claim(TENANT_A, { taskId, deviceId: 'guard-device', executor: { id: 'pi' } });
        await scope.pool.query(
          `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at) VALUES ($1, $2, $3, now())`,
          [TENANT_A, terminalReceiptKey(taskId), body],
        );
        // No per-call parser passed on either wired or bare stores.
        for (const [tStore, cStore] of [[tasks, cancellations], [bareTasks, bareCancellations]] as const) {
          const afterRecordStatus = await tStore.recordStatus(TENANT_A, { taskId, status: 'complete', agentRef });
          expect(afterRecordStatus).toMatchObject({ status: 'claimed' });
          expect(afterRecordStatus?.terminalAt).toBeUndefined();
          const afterAbandon = await cStore.abandon(TENANT_A, { taskId, cause: 'operator' });
          expect(afterAbandon).toMatchObject({ status: 'claimed' });
          expect(afterAbandon?.terminalAt).toBeUndefined();
        }
      }

      // 3. `settle` rejects mismatched report vs proposed terminalReceiptBody
      //    without writing any receipt or mutating attempt status.
      await tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-mismatch-settle', deviceId: 'guard-device', agentRef });
      await tasks.claim(TENANT_A, { taskId: 'task-mismatch-settle', deviceId: 'guard-device', executor: { id: 'pi' } });
      const mismatchBody = encodeEnvelope(
        createEnvelope('task.fail', { reason: 'boom', retryable: false, agentRef, executor: { id: 'pi' } }, { taskId: 'task-mismatch-settle' }),
      );
      expect(await tasks.applyCommand(TENANT_A, {
        taskId: 'task-mismatch-settle',
        type: 'settle',
        by: 'guard-device',
        executor: 'pi',
        report: { kind: 'completed', result: '{"kind":"plain","summary":"fake"}' },
        terminalReceiptBody: mismatchBody,
        terminalCause: 'boom',
      })).toMatchObject({ decision: 'corrupt_receipt', attempt: { status: 'claimed' } });
      const mismatchReceipt = await scope.pool.query(
        'SELECT body FROM device_request_receipts WHERE tenant_id = $1 AND key = $2',
        [TENANT_A, terminalReceiptKey('task-mismatch-settle')],
      );
      expect(mismatchReceipt.rows).toHaveLength(0);

      // 4. Legacy pre-D1 unclaimed Host-cancelled row (`status='cancelled'`,
      //    `cancel_requested_at` & `terminal_at` set, `terminal_cause` NULL, no
      //    receipt): first valid device terminal records receipt and preserves
      //    `terminal_at`, while conflicting second terminal is refused.
      const legacyAt = '2026-01-01T00:00:00.000Z';
      await scope.pool.query(
        `INSERT INTO task (
           tenant_id, task_id, device_id, agent_id, agent_profile_revision,
           status, cancel_requested_at, cancel_reason, terminal_at, archive_after, updated_at
         )
         VALUES ($1, 'task-legacy-unclaimed-cancel', 'guard-device', $2, $3,
                 'cancelled', $4, 'legacy-stop', $4, $4, $4)`,
        [TENANT_A, agentRef.agentId, agentRef.profileRevision, legacyAt],
      );
      const legacyCancelBody = encodeEnvelope(
        createEnvelope('task.cancelled', { reason: 'device-ack', agentRef }, { taskId: 'task-legacy-unclaimed-cancel' }),
      );
      const parsedLegacyCancel = parseCanonicalTerminalReceipt('task-legacy-unclaimed-cancel', legacyCancelBody)!;
      const legacyCommit = await tasks.applyCommand(TENANT_A, {
        taskId: 'task-legacy-unclaimed-cancel',
        type: 'settle',
        by: 'guard-device',
        executor: parsedLegacyCancel.executor,
        report: parsedLegacyCancel.report,
        terminalReceiptBody: legacyCancelBody,
        ...(parsedLegacyCancel.terminalCause === undefined ? {} : { terminalCause: parsedLegacyCancel.terminalCause }),
      });
      expect(legacyCommit).toMatchObject({
        decision: 'commit',
        attempt: { status: 'cancelled', terminalAt: legacyAt },
      });
      expect(legacyCommit?.attempt.terminalCause).toBeUndefined();
      const legacyReceipt = await scope.pool.query<{ body: string }>(
        'SELECT body FROM device_request_receipts WHERE tenant_id = $1 AND key = $2',
        [TENANT_A, terminalReceiptKey('task-legacy-unclaimed-cancel')],
      );
      expect(legacyReceipt.rows[0]?.body).toBe(legacyCancelBody);
      const lateDeclineBody = encodeEnvelope(
        createEnvelope('task.decline', { reason: 'too-late', retryable: false, agentRef }, { taskId: 'task-legacy-unclaimed-cancel' }),
      );
      const parsedLateDecline = parseCanonicalTerminalReceipt('task-legacy-unclaimed-cancel', lateDeclineBody)!;
      expect(await tasks.applyCommand(TENANT_A, {
        taskId: 'task-legacy-unclaimed-cancel',
        type: 'settle',
        by: 'guard-device',
        executor: parsedLateDecline.executor,
        report: parsedLateDecline.report,
        terminalReceiptBody: lateDeclineBody,
        ...(parsedLateDecline.terminalCause === undefined ? {} : { terminalCause: parsedLateDecline.terminalCause }),
      })).toMatchObject({ decision: 'refuse', refusal: 'AlreadySettled' });

      // 5. Receipt-less terminal installation rows (`failed` and `cancelled`
      //    without retirement cause) fail closed (`corrupt_receipt`) on settle
      //    instead of synthesizing a report and returning `replay`.
      for (const [taskId, status, cause, envelope] of [
        [
          'task-receiptless-failed',
          'failed',
          'boom',
          createEnvelope('task.fail', { reason: 'boom', retryable: false, agentRef, executor: { id: 'pi' } }, { taskId: 'task-receiptless-failed' }),
        ],
        [
          'task-receiptless-cancelled',
          'cancelled',
          undefined,
          createEnvelope('task.cancelled', { agentRef, executor: { id: 'pi' } }, { taskId: 'task-receiptless-cancelled' }),
        ],
      ] as const) {
        await tasks.reserveAgentOffer(TENANT_A, { taskId, deviceId: 'guard-device', agentRef });
        await tasks.claim(TENANT_A, { taskId, deviceId: 'guard-device', executor: { id: 'pi' } });
        await tasks.recordStatus(TENANT_A, {
          taskId,
          status,
          agentRef,
          ...(cause === undefined ? {} : { terminalCause: cause }),
        });
        const body = encodeEnvelope(envelope);
        const parsed = parseCanonicalTerminalReceipt(taskId, body)!;
        expect(await tasks.applyCommand(TENANT_A, {
          taskId,
          type: 'settle',
          by: 'guard-device',
          executor: parsed.executor,
          report: parsed.report,
          terminalReceiptBody: body,
          ...(parsed.terminalCause === undefined ? {} : { terminalCause: parsed.terminalCause }),
        })).toMatchObject({ decision: 'corrupt_receipt', attempt: { status } });
        const receiptRow = await scope.pool.query(
          'SELECT body FROM device_request_receipts WHERE tenant_id = $1 AND key = $2',
          [TENANT_A, terminalReceiptKey(taskId)],
        );
        expect(receiptRow.rows).toHaveLength(0);
      }

      // 6. Markerless `cancel_requested`: `recordStatus` refuses writing one,
      //    and a pre-existing markerless `cancel_requested` row still commits
      //    the first real cancellation + mailbox row and settles cleanly on late
      //    `task.complete`.
      await tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-markerless-cancel', deviceId: 'guard-device', agentRef });
      await tasks.claim(TENANT_A, { taskId: 'task-markerless-cancel', deviceId: 'guard-device', executor: { id: 'pi' } });
      expect(await tasks.recordStatus(TENANT_A, {
        taskId: 'task-markerless-cancel',
        status: 'cancel_requested',
        agentRef,
      })).toMatchObject({ status: 'claimed' });
      await scope.pool.query(
        `UPDATE task SET status = 'cancel_requested', cancel_requested_at = NULL WHERE tenant_id = $1 AND task_id = $2`,
        [TENANT_A, 'task-markerless-cancel'],
      );
      const markerlessCancel = await cancellations.request(TENANT_A, {
        taskId: 'task-markerless-cancel',
        proposedMessageId: 'msg-markerless-cancel',
        reason: 'real-pg-cancel',
        materialize: async () => ({
          body: '{"type":"task.cancel"}',
          bodyHash: contentHash(`sha256:${'b'.repeat(64)}`),
          byteSize: 22n,
        }),
      });
      expect(markerlessCancel?.attempt).toMatchObject({
        status: 'cancel_requested',
        cancellation: { reason: 'real-pg-cancel' },
      });
      expect(markerlessCancel?.message?.messageId).toBe('msg-markerless-cancel');
      const lateCompleteBody = encodeEnvelope(
        createEnvelope('task.complete', { summary: 'done', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId: 'task-markerless-cancel' }),
      );
      const parsedLateComplete = parseCanonicalTerminalReceipt('task-markerless-cancel', lateCompleteBody)!;
      expect(await tasks.applyCommand(TENANT_A, {
        taskId: 'task-markerless-cancel',
        type: 'settle',
        by: 'guard-device',
        executor: parsedLateComplete.executor,
        report: parsedLateComplete.report,
        terminalReceiptBody: lateCompleteBody,
      })).toMatchObject({
        decision: 'commit',
        attempt: { status: 'cancelled', cancellation: { reason: 'real-pg-cancel' }, terminalAt: expect.any(String) },
      });

      // 6b. D1-017: an unowned markerless `cancel_requested` row still commits a
      //     valid claim, while a durably cancelled row refuses with `Cancelled`.
      await tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-markerless-claim', deviceId: 'guard-device', agentRef });
      await scope.pool.query(
        `UPDATE task SET status = 'cancel_requested', cancel_requested_at = NULL WHERE tenant_id = $1 AND task_id = $2`,
        [TENANT_A, 'task-markerless-claim'],
      );
      expect(await tasks.applyCommand(TENANT_A, {
        taskId: 'task-markerless-claim',
        type: 'claim',
        by: 'guard-device',
        executor: 'pi',
      })).toMatchObject({
        decision: 'commit',
        attempt: { taskId: 'task-markerless-claim', status: 'claimed', ownerDeviceId: 'guard-device', claimedExecutor: { id: 'pi' } },
      });
      await tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-durable-cancel-claim', deviceId: 'guard-device', agentRef });
      await cancellations.request(TENANT_A, {
        taskId: 'task-durable-cancel-claim',
        proposedMessageId: 'msg-durable-cancel-claim',
        reason: 'host-stop',
        materialize: async () => ({
          body: '{"type":"task.cancel"}',
          bodyHash: contentHash(`sha256:${'c'.repeat(64)}`),
          byteSize: 22n,
        }),
      });
      expect(await tasks.applyCommand(TENANT_A, {
        taskId: 'task-durable-cancel-claim',
        type: 'claim',
        by: 'guard-device',
        executor: 'pi',
      })).toMatchObject({
        decision: 'refuse',
        refusal: 'Cancelled',
        attempt: { taskId: 'task-durable-cancel-claim', status: 'cancel_requested' },
      });

      // Revoke on bare device directory first against a second device holding
      // a malformed receipt (proving zero shadow fallback without per-call parser).
      await bareDevices.register(TENANT_A, {
        productId: PRODUCT,
        deviceId: 'bare-device',
        deviceName: 'bare-device',
        devicePublicKey: 'bare-device-key',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        expectedDeviceDigest: null,
      });
      await bareTasks.reserveAgentOffer(TENANT_A, { taskId: 'task-bare-revoke', deviceId: 'bare-device', agentRef });
      await bareTasks.claim(TENANT_A, { taskId: 'task-bare-revoke', deviceId: 'bare-device', executor: { id: 'pi' } });
      await scope.pool.query(
        `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at) VALUES ($1, $2, $3, now())`,
        [TENANT_A, terminalReceiptKey('task-bare-revoke'), badPayloads[2][1].replace('task-string-retryable', 'task-bare-revoke')],
      );
      await bareDevices.revoke(TENANT_A, 'bare-device');
      const afterBareRevoke = await bareTasks.get(TENANT_A, 'task-bare-revoke');
      expect(afterBareRevoke).toMatchObject({ status: 'claimed' });
      expect(afterBareRevoke?.terminalAt).toBeUndefined();

      // Revoke on wired directory (no per-call parser): repairs valid stranded
      // receipt, fails closed on all 5 malformed receipts.
      await devices.revoke(TENANT_A, 'guard-device');
      await expect(tasks.get(TENANT_A, 'task-stranded-fail')).resolves.toMatchObject({
        status: 'failed',
        terminalCause: 'boom',
        terminalAt: expect.any(String),
      });
      for (const [taskId] of badPayloads) {
        const afterRevoke = await tasks.get(TENANT_A, taskId);
        expect(afterRevoke).toMatchObject({ status: 'claimed' });
        expect(afterRevoke?.terminalAt).toBeUndefined();
      }
    } finally {
      await scope.dispose();
    }
  });
});

describe('PostgresTaskAttemptStore receipt conflict & settle validation (unit)', () => {
  it('re-reads and re-decides without updating task when INSERT ON CONFLICT DO NOTHING RETURNING key yields 0 rows', async () => {
    const clock = createMutableClock();
    const agentRef = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;
    const taskId = 'task-concurrent-receipt';
    const winningBody = encodeEnvelope(
      createEnvelope('task.fail', { reason: 'concurrent-winner', retryable: false, agentRef, executor: { id: 'pi' } }, { taskId }),
    );
    const losingBody = encodeEnvelope(
      createEnvelope('task.complete', { summary: 'losing', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId }),
    );
    const parsedLosing = parseCanonicalTerminalReceipt(taskId, losingBody)!;

    let receiptSelectCount = 0;
    const sqlLog: string[] = [];
    const fakeClient = {
      async query(sql: string) {
        sqlLog.push(sql);
        if (sql.startsWith('SELECT') && sql.includes('FROM task')) {
          return {
            rows: [{
              tenant_id: TENANT_A,
              task_id: taskId,
              device_id: 'dev-1',
              agent_id: agentRef.agentId,
              agent_profile_revision: agentRef.profileRevision,
              owner_device_id: 'dev-1',
              status: 'claimed',
              terminal_cause: null,
              cancel_requested_at: null,
              cancel_reason: null,
              cancel_message_id: null,
              claimed_harness_id: 'pi',
              claimed_runtime_capabilities: null,
              offered_at: new Date('2026-01-01T00:00:00.000Z'),
              claimed_at: new Date('2026-01-01T00:00:01.000Z'),
              first_output_at: null,
              terminal_at: null,
              archived_at: null,
              updated_at: new Date('2026-01-01T00:00:01.000Z'),
            }],
          };
        }
        if (sql.includes('FROM device_request_receipts')) {
          receiptSelectCount += 1;
          // First read sees no receipt; concurrent writer commits winningBody before INSERT.
          return { rows: receiptSelectCount === 1 ? [] : [{ body: winningBody }] };
        }
        if (sql.includes('INSERT INTO device_request_receipts')) {
          // Concurrent conflict: ON CONFLICT DO NOTHING RETURNING key returns 0 rows.
          return { rows: [] };
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = { connect: async () => fakeClient } as unknown as ByokPool;
    const store = new PostgresTaskAttemptStore(fakePool, clock, parseCanonicalTerminalReceipt);

    const outcome = await store.applyCommand(TENANT_A, {
      taskId,
      type: 'settle',
      by: 'dev-1',
      executor: parsedLosing.executor,
      report: parsedLosing.report,
      terminalReceiptBody: losingBody,
    });
    expect(outcome).toMatchObject({ decision: 'refuse', refusal: 'AlreadySettled', attempt: { status: 'claimed' } });
    expect(receiptSelectCount).toBe(2);
    expect(sqlLog.some((sql) => sql.includes('UPDATE task'))).toBe(false);
  });

  it('rolls back acceptOffer on failure at every write point and on invalid ciphertext without committing', async () => {
    const clock = createMutableClock();
    const agentRef = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;
    const taskId = 'task-pg-atomic-offer';
    const messageId = 'msg-pg-atomic-offer';
    const blobHash = contentHash(`sha256:${'d'.repeat(64)}`);
    const taskRow = {
      tenant_id: TENANT_A,
      task_id: taskId,
      device_id: 'dev-1',
      agent_id: agentRef.agentId,
      agent_profile_revision: agentRef.profileRevision,
      owner_device_id: null,
      status: 'offered',
      terminal_cause: null,
      cancel_requested_at: null,
      cancel_reason: null,
      cancel_message_id: null,
      claimed_harness_id: null,
      claimed_runtime_capabilities: null,
      offered_at: new Date('2026-01-01T00:00:00.000Z'),
      claimed_at: null,
      first_output_at: null,
      terminal_at: null,
      archived_at: null,
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    };
    const outboxRow = {
      tenant_id: TENANT_A,
      device_id: 'dev-1',
      seq: 1n,
      message_id: messageId,
      body: '{"v":9}',
      body_hash: `sha256:${'e'.repeat(64)}`,
      byte_size: 7n,
      state: 'pending',
      appended_at: '2026-01-01T00:00:00.000Z',
      replay_source_seq: null,
    };
    const input = {
      taskId,
      deviceId: 'dev-1',
      agentRef,
      messageId,
      offerReceipt: { key: `task-offer:${messageId}`, body: '{"offer":true}' },
      agentMessageOfferReceipt: { key: `agent-message-offer:dev-1:${taskId}`, body: '{"ctx":true}' },
      ciphertextRef: { hash: blobHash, byteSize: 64n, contentType: 'application/octet-stream', refKind: 'sealed-task' },
      materialize: async () => ({
        body: '{"v":9}',
        bodyHash: contentHash(`sha256:${'e'.repeat(64)}`),
        byteSize: 7n,
      }),
    };

    const failMatchers: readonly (readonly [string, (sql: string, params?: unknown[]) => boolean])[] = [
      ['INSERT INTO task', (sql) => sql.includes('INSERT INTO task')],
      ['INSERT INTO object_reference', (sql) => sql.includes('INSERT INTO object_reference')],
      ['task-offer receipt', (sql, params) => sql.includes('INSERT INTO device_request_receipts') && params?.[1] === `task-offer:${messageId}`],
      ['agent-message-offer receipt', (sql, params) => sql.includes('INSERT INTO device_request_receipts') && params?.[1] === `agent-message-offer:dev-1:${taskId}`],
      ['INSERT INTO outbox', (sql) => sql.includes('INSERT INTO outbox')],
      ['UPDATE device_stream', (sql) => sql.includes('UPDATE device_stream SET next_seq')],
    ];

    for (const [label, shouldFail] of failMatchers) {
      const sqlLog: string[] = [];
      let released = false;
      const fakeClient = {
        async query(sql: string, params?: unknown[]) {
          sqlLog.push(sql);
          if (shouldFail(sql, params)) throw new Error(`injected:${label}`);
          if (sql.includes("current_setting('transaction_isolation')")) return { rows: [{ level: 'read committed' }] };
          if (sql.includes('INSERT INTO task')) return { rows: [taskRow] };
          if (sql.includes('FROM object_manifest')) {
            return {
              rows: [{
                tenant_id: TENANT_A,
                hash: blobHash,
                byte_size: 64n,
                content_type: 'application/octet-stream',
                state: 'committed',
                ref_count: 0,
                created_at: '2026-01-01T00:00:00.000Z',
                updated_at: '2026-01-01T00:00:00.000Z',
                delete_pending_at: null,
              }],
            };
          }
          if (sql.includes('INSERT INTO object_reference')) return { rows: [], rowCount: 1 };
          if (sql.includes('INSERT INTO device_stream')) return { rows: [{ next_seq: 1n, closed_cause: null }] };
          if (sql.includes('INSERT INTO outbox')) return { rows: [outboxRow] };
          if (sql.includes('FROM outbox')) return { rows: [] };
          return { rows: [], rowCount: 0 };
        },
        release() {
          released = true;
        },
      };
      const store = new PostgresTaskAttemptStore({ connect: async () => fakeClient } as unknown as ByokPool, clock, parseCanonicalTerminalReceipt);
      await expect(store.acceptOffer(TENANT_A, input), label).rejects.toThrow(`injected:${label}`);
      expect(sqlLog[0], label).toBe('BEGIN ISOLATION LEVEL READ COMMITTED');
      expect(sqlLog, label).toContain('ROLLBACK');
      expect(sqlLog, label).not.toContain('COMMIT');
      expect(released, label).toBe(true);
    }

    // Invalid ciphertext rolls back immediately before inserting receipts or outbox.
    const invalidSqlLog: string[] = [];
    let invalidReleased = false;
    const invalidClient = {
      async query(sql: string) {
        invalidSqlLog.push(sql);
        if (sql.includes('INSERT INTO task')) return { rows: [taskRow] };
        if (sql.includes('FROM object_manifest')) {
          return {
            rows: [{
              tenant_id: TENANT_A,
              hash: blobHash,
              byte_size: 999n,
              content_type: 'application/octet-stream',
              state: 'committed',
              ref_count: 0,
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
              delete_pending_at: null,
            }],
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {
        invalidReleased = true;
      },
    };
    const invalidStore = new PostgresTaskAttemptStore({ connect: async () => invalidClient } as unknown as ByokPool, clock, parseCanonicalTerminalReceipt);
    await expect(invalidStore.acceptOffer(TENANT_A, input)).resolves.toEqual({ outcome: 'invalid_ciphertext' });
    expect(invalidSqlLog).toContain('ROLLBACK');
    expect(invalidSqlLog).not.toContain('COMMIT');
    expect(invalidSqlLog.some((sql) => sql.includes('INSERT INTO device_request_receipts'))).toBe(false);
    expect(invalidSqlLog.some((sql) => sql.includes('INSERT INTO outbox'))).toBe(false);
    expect(invalidReleased).toBe(true);
  });

  it('rolls back settleAttempt on failure at every write point and on invalid ciphertext, and deletes draft on commit', async () => {
    const clock = createMutableClock();
    const agentRef = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;
    const taskId = 'task-pg-atomic-settle';
    const blobHash = contentHash(`sha256:${'f'.repeat(64)}`);
    const body = encodeEnvelope(
      createEnvelope('task.complete', { summary: 'done', sessionRef: 's', agentRef, executor: { id: 'pi' } }, { taskId }),
    );
    const parsed = parseCanonicalTerminalReceipt(taskId, body)!;
    const claimedRow = {
      tenant_id: TENANT_A,
      task_id: taskId,
      device_id: 'dev-1',
      agent_id: agentRef.agentId,
      agent_profile_revision: agentRef.profileRevision,
      owner_device_id: 'dev-1',
      status: 'claimed',
      terminal_cause: null,
      cancel_requested_at: null,
      cancel_reason: null,
      cancel_message_id: null,
      claimed_harness_id: 'pi',
      claimed_runtime_capabilities: null,
      offered_at: new Date('2026-01-01T00:00:00.000Z'),
      claimed_at: new Date('2026-01-01T00:00:01.000Z'),
      first_output_at: null,
      terminal_at: null,
      archived_at: null,
      updated_at: new Date('2026-01-01T00:00:01.000Z'),
    };
    const settledRow = {
      ...claimedRow,
      status: 'complete',
      terminal_at: new Date('2026-01-01T00:00:02.000Z'),
      updated_at: new Date('2026-01-01T00:00:02.000Z'),
    };
    const settleInput = {
      taskId,
      by: 'dev-1',
      executor: parsed.executor,
      report: parsed.report,
      terminalReceiptBody: body,
      ciphertextRef: { hash: blobHash, byteSize: 80n, contentType: 'application/octet-stream', refKind: 'sealed-task' },
      parseTerminalReceipt: parseCanonicalTerminalReceipt,
    };

    const failMatchers: readonly (readonly [string, (sql: string) => boolean])[] = [
      ['terminal receipt', (sql) => sql.includes('INSERT INTO device_request_receipts')],
      ['object_reference pin', (sql) => sql.includes('INSERT INTO object_reference')],
      ['UPDATE task', (sql) => sql.includes('UPDATE task')],
      ['DELETE draft', (sql) => sql.includes('DELETE FROM agent_message_draft')],
    ];

    for (const [label, shouldFail] of failMatchers) {
      const sqlLog: string[] = [];
      let released = false;
      const fakeClient = {
        async query(sql: string) {
          sqlLog.push(sql);
          if (shouldFail(sql)) throw new Error(`injected:${label}`);
          if (sql.startsWith('SELECT') && sql.includes('FROM task')) return { rows: [claimedRow] };
          if (sql.includes('FROM device_request_receipts')) return { rows: [] };
          if (sql.includes('INSERT INTO device_request_receipts')) return { rows: [{ key: terminalReceiptKey(taskId) }] };
          if (sql.includes('FROM object_manifest')) {
            return {
              rows: [{
                tenant_id: TENANT_A,
                hash: blobHash,
                byte_size: 80n,
                content_type: 'application/octet-stream',
                state: 'committed',
                ref_count: 0,
                created_at: '2026-01-01T00:00:00.000Z',
                updated_at: '2026-01-01T00:00:00.000Z',
                delete_pending_at: null,
              }],
            };
          }
          if (sql.includes('INSERT INTO object_reference')) return { rows: [], rowCount: 1 };
          if (sql.includes('UPDATE task')) return { rows: [settledRow] };
          return { rows: [], rowCount: 0 };
        },
        release() {
          released = true;
        },
      };
      const store = new PostgresTaskAttemptStore({ connect: async () => fakeClient } as unknown as ByokPool, clock, parseCanonicalTerminalReceipt);
      await expect(store.settleAttempt(TENANT_A, settleInput), label).rejects.toThrow(`injected:${label}`);
      expect(sqlLog, label).toContain('ROLLBACK');
      expect(sqlLog, label).not.toContain('COMMIT');
      expect(released, label).toBe(true);
    }

    // Invalid ciphertext rolls back the terminal receipt insert without updating task or deleting draft.
    const invalidSqlLog: string[] = [];
    const invalidClient = {
      async query(sql: string) {
        invalidSqlLog.push(sql);
        if (sql.startsWith('SELECT') && sql.includes('FROM task')) return { rows: [claimedRow] };
        if (sql.includes('FROM device_request_receipts')) return { rows: [] };
        if (sql.includes('INSERT INTO device_request_receipts')) return { rows: [{ key: terminalReceiptKey(taskId) }] };
        if (sql.includes('FROM object_manifest')) return { rows: [] };
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const invalidStore = new PostgresTaskAttemptStore({ connect: async () => invalidClient } as unknown as ByokPool, clock, parseCanonicalTerminalReceipt);
    await expect(invalidStore.settleAttempt(TENANT_A, settleInput)).resolves.toMatchObject({
      decision: 'invalid_ciphertext',
      attempt: { status: 'claimed' },
    });
    expect(invalidSqlLog).toContain('ROLLBACK');
    expect(invalidSqlLog).not.toContain('COMMIT');
    expect(invalidSqlLog.some((sql) => sql.includes('UPDATE task'))).toBe(false);
    expect(invalidSqlLog.some((sql) => sql.includes('DELETE FROM agent_message_draft'))).toBe(false);

    // D1-017: Postgres claim SQL allows unowned markerless cancel_requested while guarding cancel_requested_at IS NULL.
    const claimSqlLog: string[] = [];
    const markerlessRow = { ...claimedRow, owner_device_id: null, claimed_harness_id: null, claimed_at: null, status: 'cancel_requested' };
    const claimClient = {
      async query(sql: string) {
        claimSqlLog.push(sql);
        if (sql.startsWith('SELECT') && sql.includes('FROM task')) return { rows: [markerlessRow] };
        if (sql.includes('FROM device_request_receipts')) return { rows: [] };
        if (sql.includes('UPDATE task')) return { rows: [claimedRow] };
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const claimStore = new PostgresTaskAttemptStore({ connect: async () => claimClient } as unknown as ByokPool, clock, parseCanonicalTerminalReceipt);
    await expect(claimStore.applyCommand(TENANT_A, {
      taskId,
      type: 'claim',
      by: 'dev-1',
      executor: 'pi',
    })).resolves.toMatchObject({ decision: 'commit', attempt: { status: 'claimed', ownerDeviceId: 'dev-1' } });
    const updateSql = claimSqlLog.find((sql) => sql.includes('UPDATE task')) ?? '';
    expect(updateSql).toContain('owner_device_id IS NULL');
    expect(updateSql).toContain('cancel_requested_at IS NULL');
    expect(updateSql).toContain("status IN ('offered', 'cancel_requested')");

    // Dekker barrier: on commit, Postgres settleAttempt deletes drafts both
    // Inside the transaction, `settleAttempt` closes the head approval and
    // deletes `agent_message_draft` before COMMIT (serialized against racing
    // `agent_message_draft.apply` via `SELECT ... FROM task FOR SHARE`, D2-001).
    const commitSqlLog: string[] = [];
    let draftDeletes = 0;
    const commitClient = {
      async query(sql: string) {
        commitSqlLog.push(sql);
        if (sql.startsWith('SELECT') && sql.includes('FROM task')) return { rows: [claimedRow] };
        if (sql.includes('FROM device_request_receipts')) return { rows: [] };
        if (sql.includes('INSERT INTO device_request_receipts')) return { rows: [{ key: terminalReceiptKey(taskId) }] };
        if (sql.includes('FROM object_manifest')) {
          return {
            rows: [{
              tenant_id: TENANT_A,
              hash: blobHash,
              byte_size: 80n,
              state: 'committed',
              ref_count: 0,
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
              delete_pending_at: null,
            }],
          };
        }
        if (sql.includes('INSERT INTO object_reference')) return { rows: [], rowCount: 1 };
        if (sql.includes('UPDATE task')) return { rows: [settledRow] };
        if (sql.includes('DELETE FROM agent_message_draft')) {
          draftDeletes += 1;
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const commitStore = new PostgresTaskAttemptStore({ connect: async () => commitClient } as unknown as ByokPool, clock, parseCanonicalTerminalReceipt);
    await expect(commitStore.settleAttempt(TENANT_A, settleInput)).resolves.toMatchObject({
      decision: 'commit',
      attempt: { status: 'complete' },
    });
    const commitIndex = commitSqlLog.indexOf('COMMIT');
    const deleteIndices = commitSqlLog
      .map((sql, index) => (sql.includes('DELETE FROM agent_message_draft') ? index : -1))
      .filter((index) => index >= 0);
    const approvalCloseIndex = commitSqlLog.findIndex((sql) => sql.includes('INSERT INTO extension_rows'));
    expect(draftDeletes).toBe(1);
    expect(commitIndex).toBeGreaterThan(0);
    expect(deleteIndices[0]).toBeLessThan(commitIndex);
    expect(approvalCloseIndex).toBeGreaterThan(0);
    expect(approvalCloseIndex).toBeLessThan(commitIndex);
  });
});
