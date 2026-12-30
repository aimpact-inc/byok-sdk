import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRunStoreConformance } from '@byok-sdk/conformance';
import { createWebCrypto } from '@byok-sdk/host';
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
import { createMutableClock } from '../../../clock.js';
import { RUN_ATTEMPT_EXTENSION_AREA, runLaneKey } from '../../../run-store.js';
import { describe, expect, it } from 'vitest';
import { createSqliteEmbeddedStores, openSqliteCoordinatorForCheck } from '../index';
import { SqliteRunStore } from '../runs';
import { SqliteDeviceDirectory } from '../device-directory';
import { SqliteObjectStore } from '../objects';
import { ProcessLocalNonceStore } from '../../process-local/nonces';
import { ProcessLocalPresenceStore } from '../../process-local/presence';
import { ProcessLocalStorageLedger } from '../../process-local/storage-ledger';
import { isSqliteAvailable } from '../../../sqlite-support';

const describeSqlite = (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') ? describe : describe.skip;

describeSqlite('SQLite RunStore', () => {
  runRunStoreConformance('server SQLite', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-run-rules-'));
    const coordinator = openSqliteCoordinatorForCheck(join(directory, 'runs.sqlite'));
    const clock = createMutableClock();

    const insertRun = (tenant: TenantId, run: State['run'], requestBody?: string) =>
      coordinator.transaction((db) => {
        const key = runQueueKey(run.submission);
        const lane = runLaneKey(key.home);
        db.prepare(
          `INSERT INTO runs (tenant_id, id, installation, agent, lane, queued_at, wake, ended, body)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          tenant,
          run.submission.id,
          key.installation,
          key.agent,
          lane,
          runQueuedAt(run),
          runWake(run),
          run.ended,
          serializeRun(run),
        );
        if (requestBody !== undefined) {
          db.prepare('INSERT INTO requests (tenant_id, run, body) VALUES (?, ?, ?)').run(
            tenant,
            run.submission.id,
            requestBody,
          );
        }
      });

    return {
      store: new SqliteRunStore(coordinator, clock),
      objects: new SqliteObjectStore(coordinator, clock, new ProcessLocalStorageLedger(clock)),
      devices: new SqliteDeviceDirectory(coordinator, {
        presence: new ProcessLocalPresenceStore(clock),
        nonces: new ProcessLocalNonceStore(clock, createWebCrypto()),
      }),
      async seedQueue(tenant: TenantId, key: QueueKey, queue: Queue) {
        const lane = runLaneKey(key.home);
        await coordinator.transaction((db) => {
          db.prepare(
            `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
             VALUES (?, ?, ?, ?, 1, ?, ?)`,
          ).run(tenant, key.installation, key.agent, lane, queue.last, queue.holder);
        });
      },
      async seedState(tenant: TenantId, state: State, requestBody?: string) {
        const key = runQueueKey(state.run.submission);
        const lane = runLaneKey(key.home);
        await coordinator.transaction((db) => {
          db.prepare(
            `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
             VALUES (?, ?, ?, ?, 1, ?, ?)`,
          ).run(tenant, key.installation, key.agent, lane, state.queue.last, state.queue.holder);
        });
        await insertRun(tenant, state.run, requestBody);
        if (state.next !== null && state.next.submission.id !== state.run.submission.id) {
          await insertRun(tenant, state.next, 'next-req');
        }
        if (state.attempt !== null) {
          await coordinator.transaction((db) => {
            db.prepare(
              `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
               VALUES (?, ?, ?, 1, NULL, ?)`,
            ).run(tenant, RUN_ATTEMPT_EXTENSION_AREA, state.attempt!.id, JSON.stringify(state.attempt));
          });
        }
      },
      async dispose() {
        await coordinator.close();
        rmSync(directory, { recursive: true, force: true });
      },
    };
  }, console.info);

  it('crash-atomicity: injected failure at every write point leaves zero half-done rows', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-run-faults-'));
    const path = join(directory, 'faults.sqlite');
    const tenant = tenantId('fault-tenant');
    const stores = createSqliteEmbeddedStores({ path }, { clock: createMutableClock(), crypto: createWebCrypto() });
    await stores.cloud.devices.register(tenant, {
      productId: 'fault',
      deviceId: installationId('dev-1'),
      deviceName: 'Fault device',
      devicePublicKey: 'public-key',
      proofKeyId: 'proof-1',
      proofKeyEpoch: 1,
      expectedDeviceDigest: null,
    });
    await stores.close();
    const coordinator = openSqliteCoordinatorForCheck(path);
    const store = new SqliteRunStore(coordinator, createMutableClock());
    const submission: Submission = {
      id: runId('run-atomic-1'),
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
      rows: [
        {
          area: 'bot.thread',
          key: 'th-1',
          expected: null,
          wake: 5_000n,
          body: '{"id":"th-1"}',
          places: [{ index: 'open', group: 'bot-1', at: 1_000n }],
        },
      ],
      mail: {
        installation: installationId('dev-1'),
        mail: { area: 'bot.thread', key: 'th-1', version: 'v1' },
      },
    };

    const failPoints: readonly { readonly name: string; readonly triggerSql: string }[] = [
      {
        name: 'queues write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON queues BEGIN SELECT RAISE(ABORT, 'fault:queues'); END;",
      },
      {
        name: 'runs write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'fault:runs'); END;",
      },
      {
        name: 'requests write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT, 'fault:requests'); END;",
      },
      {
        name: 'attempt extension_rows write',
        triggerSql: `CREATE TRIGGER fault_inject BEFORE INSERT ON extension_rows WHEN NEW.area = '${RUN_ATTEMPT_EXTENSION_AREA}' BEGIN SELECT RAISE(ABORT, 'fault:attempt'); END;`,
      },
      {
        name: 'extension_rows write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON extension_rows WHEN NEW.area = 'bot.thread' BEGIN SELECT RAISE(ABORT, 'fault:ext_row'); END;",
      },
      {
        name: 'extension_places write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON extension_places BEGIN SELECT RAISE(ABORT, 'fault:ext_place'); END;",
      },
      {
        name: 'streams write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON streams BEGIN SELECT RAISE(ABORT, 'fault:streams'); END;",
      },
      {
        name: 'mailbox write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON mailbox BEGIN SELECT RAISE(ABORT, 'fault:mailbox'); END;",
      },
    ];

    const countAll = () => coordinator.run((db) => ({
      queues: Number((db.prepare('SELECT count(*) AS n FROM queues WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      runs: Number((db.prepare('SELECT count(*) AS n FROM runs WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      requests: Number((db.prepare('SELECT count(*) AS n FROM requests WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      extRows: Number((db.prepare('SELECT count(*) AS n FROM extension_rows WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      extPlaces: Number((db.prepare('SELECT count(*) AS n FROM extension_places WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      streams: Number((db.prepare('SELECT count(*) AS n FROM streams WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      mail: Number((db.prepare('SELECT count(*) AS n FROM mailbox WHERE tenant_id = ?').get(tenant) as { n: number }).n),
    }));

    try {
      for (const point of failPoints) {
        await coordinator.run((db) => db.exec(point.triggerSql));
        await expect(store.commit(tenant, commitPayload), point.name).rejects.toThrow('fault:');
        await coordinator.run((db) => db.exec('DROP TRIGGER fault_inject'));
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

      // After removing fault injection, the exact same commit lands completely in one transaction.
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

      // Reject negative wake / place.at timestamps (matching Rust u64 and preventing -1 cursor sentinel skips).
      await expect(
        store.writeRows(tenant, {
          rows: [{ area: 'bot.thread', key: 'neg-wake', expected: null, wake: -1n, body: '{}' }],
        }),
      ).rejects.toThrow(RangeError);
      await expect(
        store.writeRows(tenant, {
          rows: [{ area: 'bot.thread', key: 'neg-at', expected: null, body: '{}', places: [{ index: 'open', group: 'b', at: -1n }] }],
        }),
      ).rejects.toThrow(RangeError);

      // The messages are still there after the file was closed and opened again.
      await coordinator.close();
      const reopened = openSqliteCoordinatorForCheck(path);
      try {
        expect(await new SqliteRunStore(reopened, createMutableClock()).deliveries(tenant, submission.installation, 0, 100)).toEqual([
          { seq: 1, mail: { kind: 'attempt', message: { type: 'offer', attempt: 'run-atomic-1.1', agent: 'agent-1' } } },
          { seq: 2, mail: { kind: 'row', area: 'bot.thread', key: 'th-1', version: 'v1' } },
        ]);
      } finally {
        await reopened.close();
      }
    } finally {
      await coordinator.close().catch(() => undefined);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
