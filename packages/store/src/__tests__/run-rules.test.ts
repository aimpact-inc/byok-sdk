import { fileURLToPath } from 'node:url';
import { runRunStoreConformance } from '@byok-sdk/conformance';
import {
  type Queue,
  type QueueKey,
  type State,
  type Submission,
  type TenantId,
  runQueueKey,
  runWake,
  submitRun,
  tenantId,
  runId,
  agentId,
  installationId,
} from '@byok-sdk/kernel';
import { runQueuedAt, serializeRun } from '@byok-sdk/kernel/internal';
import { createMutableClock } from '../clock.js';
import { RUN_ATTEMPT_EXTENSION_AREA, runLaneKey } from '../run-store.js';
import { describe, expect, it } from 'vitest';
import { migrate } from '../migrate';
import { PostgresObjectStore } from '../stores/core/objects';
import { PostgresDeviceDirectory } from '../stores/devices';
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
    const store = new PostgresRunStore(scope.pool, clock);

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
      devices: new PostgresDeviceDirectory(scope.pool, clock),
      objects: new PostgresObjectStore(scope.pool, clock, { deleteObject: async () => { throw new Error('not used'); } }),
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
      dispose: () => scope.dispose(),
    };
  }, console.info);

  describe('Postgres RunStore crash-atomicity', () => {
    it('injected failure at every write point leaves zero half-done rows', async () => {
      const scope = await createDataplaneScope();
      try {
        await migrate(scope.pool, DEPLOY_SQL);
        const store = new PostgresRunStore(scope.pool, createMutableClock());
        const tenant = tenantId('pg-fault-tenant');
        await new PostgresDeviceDirectory(scope.pool, createMutableClock()).register(tenant, {
          productId: 'fault',
          deviceId: installationId('dev-1'),
          deviceName: 'Fault device',
          devicePublicKey: 'public-key',
          proofKeyId: 'proof-1',
          proofKeyEpoch: 1,
          expectedDeviceDigest: null,
        });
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
            mail: { area: 'bot.thread', key: 'th-1', version: 'v1' },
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
          { name: 'streams', table: 'streams' },
          { name: 'mailbox', table: 'mailbox' },
        ];

        const countAll = async () => {
          const counts = await Promise.all([
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM queues WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM runs WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM requests WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM extension_rows WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM extension_places WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM streams WHERE tenant_id = $1', [tenant]),
            scope.pool.query<{ readonly n: string }>('SELECT count(*)::text AS n FROM mailbox WHERE tenant_id = $1', [tenant]),
          ]);
          return {
            queues: Number(counts[0].rows[0]?.n ?? 0),
            runs: Number(counts[1].rows[0]?.n ?? 0),
            requests: Number(counts[2].rows[0]?.n ?? 0),
            extRows: Number(counts[3].rows[0]?.n ?? 0),
            extPlaces: Number(counts[4].rows[0]?.n ?? 0),
            streams: Number(counts[5].rows[0]?.n ?? 0),
            mail: Number(counts[6].rows[0]?.n ?? 0),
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
            streams: 0,
            mail: 0,
          });
        }

        await store.commit(tenant, commitPayload);
        expect(await countAll()).toEqual({
          queues: 1,
          runs: 1,
          requests: 1,
          extRows: 2,
          extPlaces: 1,
          streams: 1,
          mail: 2,
        });
      } finally {
        await scope.dispose();
      }
    });
  });
}
