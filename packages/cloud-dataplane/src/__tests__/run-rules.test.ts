import { fileURLToPath } from 'node:url';
import { runRunStoreConformance } from '@byok-sdk/conformance';
import { encodeCanonicalRunMailbox } from '@byok-sdk/cloud';
import { createEnvelope, decodeEnvelope, encodeEnvelope, PROTOCOL_VERSION } from '@byok-sdk/protocol';
import {
  createMutableClock,
  RUN_ATTEMPT_EXTENSION_AREA,
  runLaneKey,
  runQueuedAt,
  runQueueKey,
  runWake,
  serializeRun,
  submitRun,
  tenantId,
  type RunQueue,
  type RunQueueKey,
  type RunState,
  type RunSubmission,
  type TenantId,
} from '@byok-sdk/core';
import { describe, expect, it } from 'vitest';
import { migrate } from '../migrate';
import { PostgresRunStore } from '../stores/runs';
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

    const insertRun = async (tenant: TenantId, run: RunState['run'], requestBody?: string) => {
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
      async seedQueue(tenant: TenantId, key: RunQueueKey, queue: RunQueue) {
        const lane = runLaneKey(key.home);
        await scope.pool.query(
          `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
           VALUES ($1, $2, $3, $4, 1, $5::bigint, $6)`,
          [tenant, key.installation, key.agent, lane, queue.last.toString(), queue.holder],
        );
      },
      async seedState(tenant: TenantId, state: RunState, requestBody?: string) {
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
           WHERE tenant_id = $1 AND device_id = $2 AND message_id LIKE 'run:%'
           ORDER BY seq`,
          [tenant, installation],
        );
        return res.rows.map((row) => {
          const env = decodeEnvelope(row.body);
          expect(env.v).toBe(PROTOCOL_VERSION);
          if (env.type === 'task.offer') {
            return { type: 'offer' as const, attempt: env.task_id, agent: env.payload.agentRef.agentId };
          }
          if (env.type === 'task.cancel') {
            return { type: 'cancel' as const, attempt: env.task_id, reason: env.payload.reason ?? '' };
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
        const submission: RunSubmission = {
          id: 'pg-run-atomic-1',
          installation: 'dev-1',
          agent: 'agent-1',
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
            installation: 'dev-1',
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
          { name: 'outbox', table: 'outbox' },
        ];

        const countAll = async () => {
          const counts = await Promise.all([
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM queues WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM runs WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM requests WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM extension_rows WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM extension_places WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM outbox WHERE tenant_id = $1', [tenant]),
          ]);
          return {
            queues: Number(counts[0].rows[0]?.n ?? 0),
            runs: Number(counts[1].rows[0]?.n ?? 0),
            requests: Number(counts[2].rows[0]?.n ?? 0),
            extRows: Number(counts[3].rows[0]?.n ?? 0),
            extPlaces: Number(counts[4].rows[0]?.n ?? 0),
            outbox: Number(counts[5].rows[0]?.n ?? 0),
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
          outbox: 2,
        });
      } finally {
        await scope.dispose();
      }
    });
  });
}
