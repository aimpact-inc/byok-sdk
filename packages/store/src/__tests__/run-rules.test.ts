import { fileURLToPath } from 'node:url';
import { runRunStoreConformance } from '@byok-sdk/conformance';
import { handleInboundEnvelope, parseCanonicalTerminalReceipt } from '@byok-sdk/host';
import {
  attemptReportFromEnvelopeJson,
  encodeCanonicalRunMailbox,
} from '../../../host/src/terminal-result.js';
import { createInProcessMailboxWake } from '../stores/in-process-wake.js';
import { tenantStoresFor } from '../tenant-stores.js';
import { VERSION, createEnvelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import {
  type Queue,
  type QueueKey,
  type State,
  type Submission,
  type TenantId,
  runConclusion,
  runQueueKey,
  runWake,
  submitRun,
  tenantId,
  runId,
  attemptId,
  agentId,
  installationId,
  executor,
} from '@byok-sdk/kernel';
import { runQueuedAt, serializeRun } from '@byok-sdk/kernel/internal';
import { createMutableClock } from '../clock.js';
import {
  RUN_ATTEMPT_EXTENSION_AREA,
  StoreConflictError,
  executeRunStep,
  reportRunStep,
  runLaneKey,
  submitRunStep,
} from '../run-store.js';
import { describe, expect, it } from 'vitest';
import { migrate } from '../migrate';
import { PostgresAgentMessageDraftStore } from '../stores/agent-message-draft';
import { PostgresDeviceDirectory } from '../stores/devices';
import { PostgresInboundDedupStore } from '../stores/dedup';
import { PostgresRequestReceiptStore } from '../stores/receipts';
import { PostgresRunStore } from '../stores/runs';
import { PostgresTaskAttemptStore } from '../stores/task-attempts';
import {
  createDataplaneScope,
  POSTGRES_URL,
  SKIP_REASON,
} from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));

if (POSTGRES_URL === undefined) {
  describe.skip(`run.json durable store conformance [postgres] — ${SKIP_REASON}`, () => {
    it('needs a Postgres substrate', () => undefined);
  });
} else {
  runRunStoreConformance('postgres', async () => {
    const scope = await createDataplaneScope();
    await migrate(scope.pool, DEPLOY_SQL);
    const clock = createMutableClock();
    const ensureEntitlement = async (tenant: TenantId) => {
      await scope.pool.query(
        `INSERT INTO storage_entitlement
           (tenant_id, version, hard_limit_bytes, max_object_bytes, max_inline_bytes, mailbox_limit_bytes, retention_policy_id, downgrade_grace_until)
         VALUES ($1, 1, 1073741824, 16777216, 65536, 67108864, 'default', NULL)
         ON CONFLICT (tenant_id) DO NOTHING`,
        [tenant],
      );
    };
    const store = new PostgresRunStore(scope.pool, {
      clock,
      deliverMailbox: true,
      mailboxEncoder: encodeCanonicalRunMailbox,
      requireRegisteredDevice: false,
    });
    const baseCommit = store.commit.bind(store);
    store.commit = async (tenant, commit) => {
      await ensureEntitlement(tenant);
      return baseCommit(tenant, commit);
    };

    const insertRun = async (tenant: TenantId, run: State['run'], requestBody?: string) => {
      const key = runQueueKey(run.submission);
      const lane = runLaneKey(key.home);
      const queuedAt = runQueuedAt(run);
      const wake = runWake(run);
      await scope.pool.query(
        `INSERT INTO runs (tenant_id, id, installation, agent, lane, queued_at, wake, ended, body)
         VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8::bigint, $9)`,
        [
          tenant,
          run.submission.id,
          key.installation,
          key.agent,
          lane,
          queuedAt === null ? null : queuedAt.toString(),
          wake === null ? null : wake.toString(),
          run.ended === null ? null : run.ended.toString(),
          serializeRun(run),
        ],
      );
      if (requestBody !== undefined) {
        await scope.pool.query(
          'INSERT INTO requests (tenant_id, run, body) VALUES ($1, $2, $3)',
          [tenant, run.submission.id, requestBody],
        );
      }
    };

    return {
      store,
      async seedQueue(tenant: TenantId, key: QueueKey, queue: Queue) {
        const lane = runLaneKey(key.home);
        await scope.pool.query(
          `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
           VALUES ($1, $2, $3, $4, 1, $5::bigint, $6)`,
          [tenant, key.installation, key.agent, lane, queue.last.toString(), queue.holder],
        );
      },
      async seedState(tenant: TenantId, state: State, requestBody?: string) {
        const key = runQueueKey(state.run.submission);
        const lane = runLaneKey(key.home);
        await scope.pool.query(
          `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
           VALUES ($1, $2, $3, $4, 1, $5::bigint, $6)`,
          [tenant, key.installation, key.agent, lane, state.queue.last.toString(), state.queue.holder],
        );
        await insertRun(tenant, state.run, requestBody);
        if (state.next !== null && state.next.submission.id !== state.run.submission.id) {
          await insertRun(tenant, state.next, 'next-req');
        }
        if (state.attempt !== null) {
          await scope.pool.query(
            `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
             VALUES ($1, $2, $3, 1, NULL, $4)`,
            [tenant, RUN_ATTEMPT_EXTENSION_AREA, state.attempt.id, JSON.stringify(state.attempt)],
          );
        }
      },
      async readMessages(tenant: TenantId, installation: string) {
        const res = await scope.pool.query<{ readonly body: string }>(
          `SELECT body FROM outbox
           WHERE tenant_id = $1 AND device_id = $2
           ORDER BY seq`,
          [tenant, installation],
        );
        return res.rows.map((row) => {
          const env = decodeEnvelope(row.body);
          expect(env.v).toBe(VERSION);
          if (env.type === 'task.offer') {
            return { type: 'offer' as const, attempt: attemptId(env.task_id!), agent: agentId(env.payload.agentRef.agentId) };
          }
          if (env.type === 'task.cancel') {
            return { type: 'cancel' as const, attempt: attemptId(env.task_id!), reason: env.payload.reason ?? '' };
          }
          throw new Error(`unexpected envelope type ${env.type}`);
        });
      },
      dispose: () => scope.dispose(),
    };
  }, console.info);

  describe('Postgres RunStore crash-atomicity', () => {
    it('injected failure at every write point leaves zero half-done rows', async () => {
      const scope = await createDataplaneScope();
      try {
        await migrate(scope.pool, DEPLOY_SQL);
        const clock = createMutableClock(new Date(1_000));
        const store = new PostgresRunStore(scope.pool, {
          clock,
          deliverMailbox: true,
          mailboxEncoder: encodeCanonicalRunMailbox,
          requireRegisteredDevice: false,
        });
        const tenant = tenantId('pg-fault-tenant');
        await scope.pool.query(
          `INSERT INTO storage_entitlement
             (tenant_id, version, hard_limit_bytes, max_object_bytes, max_inline_bytes, mailbox_limit_bytes, retention_policy_id, downgrade_grace_until)
           VALUES ($1, 1, 1073741824, 16777216, 65536, 67108864, 'default', NULL)
           ON CONFLICT (tenant_id) DO NOTHING`,
          [tenant],
        );
        const submission: Submission = {
          id: runId('pg-run-atomic-1'),
          installation: installationId('dev-1'),
          agent: agentId('agent-1'),
          home: { access: 'writer' },
          wait: 60_000n,
          retry: { delays: [], failures: false },
        };
        const decision = submitRun(submission, { holder: null, last: 0n }, 1_000n);
        if (decision.decision !== 'commit') throw new Error('expected commit');
        const commitPayload = {
          runs: [{
            key: runQueueKey(submission),
            change: decision.change,
            expectedQueue: null,
            expectedAttempt: null,
            request: '{"cmd":"go"}',
          }],
          checks: [{ area: 'bot', key: 'guard', revision: null }],
          rows: [{
            area: 'bot.thread',
            key: 'th-1',
            expected: null,
            wake: 5_000n,
            body: '{"id":"th-1"}',
            places: [{ index: 'open', group: 'bot-1', at: 1_000n }],
          }],
          mail: {
            installation: installationId('dev-1'),
            messageId: 'run:pg-fault:1',
            kind: 'offer' as const,
            body: encodeEnvelope(createEnvelope('task.cancel', { reason: 'pg-fault-check' }, { taskId: 'pg-run-atomic-1.1', seq: 1 })),
          },
        };

        await scope.pool.query(`
          CREATE OR REPLACE FUNCTION byok_fault_abort() RETURNS trigger AS $$
          BEGIN
            RAISE EXCEPTION 'fault:%', TG_ARGV[0];
          END;
          $$ LANGUAGE plpgsql;
        `);

        const failPoints: readonly { readonly name: string; readonly table: string; readonly whenClause?: string }[] = [
          { name: 'queues', table: 'queues' },
          { name: 'runs', table: 'runs' },
          { name: 'requests', table: 'requests' },
          { name: 'attempt', table: 'extension_rows', whenClause: `WHEN (NEW.area = '${RUN_ATTEMPT_EXTENSION_AREA}')` },
          { name: 'ext_row', table: 'extension_rows', whenClause: "WHEN (NEW.area = 'bot.thread')" },
          { name: 'ext_place', table: 'extension_places' },
          { name: 'task', table: 'task' },
          { name: 'receipt', table: 'device_request_receipts' },
          { name: 'outbox', table: 'outbox' },
        ];

        const countAll = async () => {
          const counts = await Promise.all([
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM queues WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM runs WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM requests WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM extension_rows WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM extension_places WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM task WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM device_request_receipts WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM outbox WHERE tenant_id = $1', [tenant]),
          ]);
          return {
            queues: Number(counts[0].rows[0]?.n ?? 0),
            runs: Number(counts[1].rows[0]?.n ?? 0),
            requests: Number(counts[2].rows[0]?.n ?? 0),
            extRows: Number(counts[3].rows[0]?.n ?? 0),
            extPlaces: Number(counts[4].rows[0]?.n ?? 0),
            tasks: Number(counts[5].rows[0]?.n ?? 0),
            receipts: Number(counts[6].rows[0]?.n ?? 0),
            outbox: Number(counts[7].rows[0]?.n ?? 0),
          };
        };

        for (const point of failPoints) {
          await scope.pool.query(
            `CREATE TRIGGER fault_inject BEFORE INSERT ON ${point.table} FOR EACH ROW ${point.whenClause ?? ''} EXECUTE FUNCTION byok_fault_abort('${point.name}')`,
          );
          await expect(store.commit(tenant, commitPayload), point.name).rejects.toThrow(`fault:${point.name}`);
          await scope.pool.query(`DROP TRIGGER fault_inject ON ${point.table}`);
          expect(await countAll(), `after ${point.name}`).toEqual({
            queues: 0,
            runs: 0,
            requests: 0,
            extRows: 0,
            extPlaces: 0,
            tasks: 0,
            receipts: 0,
            outbox: 0,
          });
        }

        await store.commit(tenant, commitPayload);
        expect(await countAll()).toEqual({
          queues: 1,
          runs: 1,
          requests: 1,
          extRows: 2,
          extPlaces: 1,
          tasks: 1,
          receipts: 1,
          outbox: 2,
        });

        // GK4B2-001: End-to-end Postgres RunStore offer -> inbound task.claim -> task.started -> task.complete -> reportRunStep!
        const e2eTenant = tenantId('pg-e2e-run-tenant');
        const deviceId = 'pg-dev-e2e-1';
        await scope.pool.query(
          `INSERT INTO storage_entitlement
             (tenant_id, version, hard_limit_bytes, max_object_bytes, max_inline_bytes, mailbox_limit_bytes, retention_policy_id, downgrade_grace_until)
           VALUES ($1, 1, 1073741824, 16777216, 65536, 67108864, 'default', NULL)
           ON CONFLICT (tenant_id) DO NOTHING`,
          [e2eTenant],
        );
        const e2eSub: Submission = {
          id: runId('pg-run-e2e-1'),
          installation: installationId(deviceId),
          agent: agentId('main'),
          home: { access: 'writer' },
          wait: 60_000n,
          retry: { delays: [], failures: false },
        };
        expect(await submitRunStep(store, e2eTenant, e2eSub, '{"prompt":"pg-hello"}', 2_000n)).toBe('committed');
        const taskId = attemptId('pg-run-e2e-1.1');
        const tasksStore = new PostgresTaskAttemptStore(scope.pool, clock, parseCanonicalTerminalReceipt);
        const receiptsStore = new PostgresRequestReceiptStore(scope.pool, clock);
        const dedupStore = new PostgresInboundDedupStore(scope.pool);
        const devicesStore = new PostgresDeviceDirectory(scope.pool, clock);
        await devicesStore.register(e2eTenant, {
          productId: 'pg-e2e',
          deviceId,
          deviceName: 'PG E2E Device',
          devicePublicKey: 'pub-pg-e2e',
          proofKeyId: 'proof-1',
          proofKeyEpoch: 1,
          expectedDeviceDigest: null,
        });
        const attemptRow = await tasksStore.get(e2eTenant, taskId);
        expect(attemptRow).toMatchObject({ taskId, deviceId, status: 'offered' });

        const bound = tenantStoresFor(
          { kind: 'device', tenantId: e2eTenant, productId: 'pg-e2e', deviceId },
          {
            core: {
              objects: { get: async () => undefined },
              board: { get: async () => undefined },
            } as never,
            cloud: {
              tasks: tasksStore,
              receipts: receiptsStore,
              dedup: dedupStore,
              devices: devicesStore,
              agentMessageDraft: new PostgresAgentMessageDraftStore(scope.pool, clock),
              rateLimiter: { consume: async () => ({ allowed: true }) },
            } as never,
            mailboxWake: createInProcessMailboxWake(),
          },
        );
        const helloEnv = createEnvelope('conn.hello', {
          protocolVersions: [VERSION],
          harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default'], effort: true } }],
          capabilities: [],
          deviceId,
          productId: 'pg-e2e',
        });
        expect((await handleInboundEnvelope(bound, deviceId, helloEnv)).outcome).toBe('accepted');

        const claimEnv = createEnvelope('task.claim', {
          deviceId,
          executor: { id: 'pi' },
          agentRef: attemptRow!.agentRef,
        }, { taskId });
        expect((await handleInboundEnvelope(bound, deviceId, claimEnv)).outcome).toBe('accepted');

        const startEnv = createEnvelope('task.started', {}, { taskId });
        expect((await handleInboundEnvelope(bound, deviceId, startEnv)).outcome).toBe('accepted');

        const completeEnv = createEnvelope('task.complete', {
          executor: { id: 'pi' },
          agentRef: attemptRow!.agentRef,
          summary: 'PG Done',
          finalMessage: 'PG E2E completed',
          sessionRef: 'pg-sess-1',
        }, { taskId });
        expect((await handleInboundEnvelope(bound, deviceId, completeEnv)).outcome).toBe('accepted');

        expect((await tasksStore.get(e2eTenant, taskId))?.status).toBe('complete');
        const report = attemptReportFromEnvelopeJson(encodeEnvelope(completeEnv), taskId);
        expect(report).toBeDefined();
        await reportRunStep(store, e2eTenant, taskId, { type: 'claim', by: installationId(deviceId), executor: executor('pi') }, 2_100n);
        await reportRunStep(store, e2eTenant, taskId, { type: 'start', by: installationId(deviceId) }, 2_200n);
        await reportRunStep(store, e2eTenant, taskId, { type: 'settle', by: installationId(deviceId), executor: executor('pi'), report: report! }, 2_500n);
        const settledRun = await store.loadRun(e2eTenant, runId('pg-run-e2e-1'));
        expect(settledRun?.ended).toBe(2_500n);
        expect(runConclusion(settledRun!)).toMatchObject({ kind: 'completed' });

        // GK4B2-001 (#644): Postgres cancel sets cancel_message_id and closes open head approval; colliding task_id fails closed!
        const cancelSub: Submission = { ...e2eSub, id: runId('pg-run-e2e-cancel') };
        expect(await submitRunStep(store, e2eTenant, cancelSub, '{"prompt":"pg-cancel"}', 2_600n)).toBe('committed');
        const cancelAttemptId = 'pg-run-e2e-cancel.1';
        await store.writeRows(e2eTenant, {
          rows: [{
            area: 'approvals',
            key: cancelAttemptId,
            expected: null,
            body: JSON.stringify({ state: 'pending', approvalId: 'pg-apr-1' }),
          }],
        });
        expect(await executeRunStep(store, e2eTenant, runId('pg-run-e2e-cancel'), { type: 'cancel', reason: 'owner_cancel' }, 2_700n)).toBe('committed');
        const cancelledRow = await scope.pool.query<{ status: string; cancel_message_id: string | null }>(
          'SELECT status, cancel_message_id FROM task WHERE tenant_id = $1 AND task_id = $2',
          [e2eTenant, cancelAttemptId],
        );
        expect(cancelledRow.rows[0]).toEqual({ status: 'cancel_requested', cancel_message_id: `run:cancel:${cancelAttemptId}` });
        const approvalAfterCancel = await store.loadRow(e2eTenant, 'approvals', cancelAttemptId);
        expect(approvalAfterCancel).not.toBeNull();
        expect(JSON.parse(approvalAfterCancel!.value)).toMatchObject({ head: { state: 'closed' } });

        const collideSub: Submission = { ...e2eSub, id: runId('pg-run-e2e-collide') };
        await scope.pool.query(
          `INSERT INTO task
             (tenant_id, task_id, device_id, agent_id, agent_profile_revision, owner_device_id, status, offered_at, updated_at)
           VALUES ($1, $2, $3, 'other', '9', NULL, 'offered', $4, $4)`,
          [e2eTenant, 'pg-run-e2e-collide.1', deviceId, '2026-01-01T00:00:00.000Z'],
        );
        await expect(
          submitRunStep(store, e2eTenant, collideSub, '{"prompt":"pg-collide"}', 2_900n),
        ).rejects.toBeInstanceOf(StoreConflictError);
      } finally {
        await scope.dispose();
      }
    });
  });
}
