import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRunStoreConformance } from '@byok-sdk/conformance';
import {
  createWebCrypto,
  handleInboundEnvelope,
  parseCanonicalTerminalReceipt,
} from '@byok-sdk/host';
import {
  attemptReportFromEnvelopeJson,
  encodeCanonicalRunMailbox,
} from '../../../../../host/src/terminal-result.js';
import { tenantStoresFor } from '../../../tenant-stores.js';
import { createInProcessMailboxWake } from '../../in-process-wake.js';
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
import { createMutableClock } from '../../../clock.js';
import { MailboxStreamClosedError } from '../../../mailbox.js';
import {
  RUN_ATTEMPT_EXTENSION_AREA,
  StoreConflictError,
  executeRunStep,
  reportRunStep,
  runLaneKey,
  submitRunStep,
} from '../../../run-store.js';
import { describe, expect, it } from 'vitest';
import { HostLedger } from '@byok-sdk/host/node';
import { createSqliteEmbeddedStores, openSqliteCoordinatorForCheck, SqliteRunStore } from '../index';
import { isSqliteAvailable } from '../../../sqlite-support';

const describeSqlite = (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') ? describe : describe.skip;

describeSqlite('SQLite RunStore', () => {
  runRunStoreConformance('server SQLite', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-run-rules-'));
    const clock = createMutableClock();
    const coordinator = openSqliteCoordinatorForCheck(join(directory, 'runs.sqlite'));
    const store = new SqliteRunStore(coordinator, {
      clock,
      deliverMailbox: true,
      mailboxEncoder: encodeCanonicalRunMailbox,
      requireRegisteredDevice: false,
    });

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
      store,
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
      async readMessages(tenant: TenantId, installation: string) {
        return coordinator.run((db) => {
          const rows = db.prepare(
            `SELECT body FROM mailbox_message
             WHERE tenant_id = ? AND device_id = ?
             ORDER BY seq`,
          ).all(tenant, installation) as { body: string }[];
          return rows.map((row) => {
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
        });
      },
      async dispose() {
        await coordinator.close();
        rmSync(directory, { recursive: true, force: true });
      },
    };
  }, console.info);

  it('crash-atomicity: injected failure at every write point leaves zero half-done rows', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-run-faults-'));
    const clock = createMutableClock(new Date(1_000));
    const coordinator = openSqliteCoordinatorForCheck(join(directory, 'faults.sqlite'));
    const store = new SqliteRunStore(coordinator, {
      clock,
      deliverMailbox: true,
      mailboxEncoder: encodeCanonicalRunMailbox,
      requireRegisteredDevice: false,
    });
    const tenant = tenantId('fault-tenant');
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
        messageId: 'run:fault:1',
        kind: 'offer' as const,
        body: encodeEnvelope(createEnvelope('task.cancel', { reason: 'fault-check' }, { taskId: 'run-atomic-1.1', seq: 1 })),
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
        name: 'task_attempt write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON task_attempt BEGIN SELECT RAISE(ABORT, 'fault:task_attempt'); END;",
      },
      {
        name: 'request_receipt write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON request_receipt BEGIN SELECT RAISE(ABORT, 'fault:request_receipt'); END;",
      },
      {
        name: 'mailbox_message write',
        triggerSql: "CREATE TRIGGER fault_inject BEFORE INSERT ON mailbox_message BEGIN SELECT RAISE(ABORT, 'fault:mailbox'); END;",
      },
    ];

    const countAll = () => coordinator.run((db) => ({
      queues: Number((db.prepare('SELECT count(*) AS n FROM queues WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      runs: Number((db.prepare('SELECT count(*) AS n FROM runs WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      requests: Number((db.prepare('SELECT count(*) AS n FROM requests WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      extRows: Number((db.prepare('SELECT count(*) AS n FROM extension_rows WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      extPlaces: Number((db.prepare('SELECT count(*) AS n FROM extension_places WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      taskAttempts: Number((db.prepare('SELECT count(*) AS n FROM task_attempt WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      receipts: Number((db.prepare('SELECT count(*) AS n FROM request_receipt WHERE tenant_id = ?').get(tenant) as { n: number }).n),
      mail: Number((db.prepare('SELECT count(*) AS n FROM mailbox_message WHERE tenant_id = ?').get(tenant) as { n: number }).n),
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
          taskAttempts: 0,
          receipts: 0,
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
        taskAttempts: 1,
        receipts: 1,
        mail: 2,
      });

      // Refuse mail delivery onto a retired/closed device stream before idempotency check and roll back atomically.
      const closedTenant = tenantId('closed-stream-tenant');
      await coordinator.run((db) => {
        db.prepare(
          "INSERT INTO mailbox_cursor (tenant_id, device_id, next_seq, acked_seq, updated_at, closed_at, closed_cause) VALUES (?, ?, 1, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'device_revoked')",
        ).run(closedTenant, 'dev-1');
      });
      await expect(store.commit(closedTenant, commitPayload)).rejects.toBeInstanceOf(MailboxStreamClosedError);
      expect(await coordinator.run((db) => ({
        runs: Number((db.prepare('SELECT count(*) AS n FROM runs WHERE tenant_id = ?').get(closedTenant) as { n: number }).n),
        mail: Number((db.prepare('SELECT count(*) AS n FROM mailbox_message WHERE tenant_id = ?').get(closedTenant) as { n: number }).n),
      }))).toEqual({ runs: 0, mail: 0 });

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

      // GK4B-001: Pending protocol v9 offer survives SqliteCoordinator close & reopen without SQLITE_MAILBOX_PROTOCOL_UNSUPPORTED.
      await coordinator.close();
      const reopened = openSqliteCoordinatorForCheck(join(directory, 'faults.sqlite'));
      try {
        const pendingBodies = await reopened.run((db) =>
          (db.prepare("SELECT body FROM mailbox_message WHERE tenant_id = ? AND state = 'pending' ORDER BY seq").all(tenant) as { body: string }[]).map((r) => r.body),
        );
        expect(pendingBodies.length).toBe(2);
        const offerEnv = decodeEnvelope(pendingBodies[0]!);
        expect(offerEnv.v).toBe(VERSION);
        expect(offerEnv.type).toBe('task.offer');
        expect(offerEnv.task_id).toBe('run-atomic-1.1');
      } finally {
        await reopened.close();
      }

      // GK4B-002 + GK4B-003 + GK4B-004: HostLedger switch dump preserves runs/requests/queues, concurrent extension writes serialize cleanly, and deliverMailbox: false fails closed!
      const ledger = new HostLedger(join(directory, 'host-fault.sqlite'), 'host-fault');
      try {
        // GK4B-004: HostLedger.runs has deliverMailbox: false -> fails closed before mutating any row when messages/mail exist!
        await expect(ledger.runs.commit(tenantId('host-fault'), commitPayload)).rejects.toThrow(/deliverMailbox is disabled/i);
        expect(await ledger.runs.loadRun(tenantId('host-fault'), runId('run-atomic-1'))).toBeNull();

        // GK4B-003: Concurrent async writes on HostLedger.extensionRows serialize without nested-transaction SQLite errors.
        const settled = await Promise.allSettled([
          ledger.extensionRows.writeRows(tenantId('host-fault'), {
            rows: [{ area: 'bot.concurrent', key: 'k1', expected: null, body: '{"n":1}' }],
          }),
          ledger.extensionRows.writeRows(tenantId('host-fault'), {
            rows: [{ area: 'bot.concurrent', key: 'k2', expected: null, body: '{"n":2}' }],
          }),
        ]);
        expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);

        // GK4B2-002: Interleaving async extensionRows.writeRows + microtask + sync rowTransaction & dumpForSwitch never throws nested tx!
        const asyncWrite = ledger.extensionRows.writeRows(tenantId('host-fault'), {
          rows: [{ area: 'bot.concurrent', key: 'k3', expected: null, body: '{"n":3}' }],
        });
        await Promise.resolve();
        expect(() => ledger.rowTransaction((tx) => {
          tx.putRow({ area: 'bot.concurrent', key: 'k4', expected: null, body: '{"n":4}' });
        })).not.toThrow();
        expect(() => ledger.dumpForSwitch()).not.toThrow();
        await asyncWrite;
        // Re-entering sync read or write inside an active writer transaction fails closed.
        expect(() => ledger.rowTransaction(() => {
          ledger.snapshot();
        })).toThrow(/active/i);

        // GK4B-002 + GK4B2-003 + GK4B2-004: Commit a queued run + action + open occurrence, dumpForSwitch -> loadForSwitch!
        const queuedSub: Submission = {
          id: runId('run-switch-q1'),
          installation: installationId('dev-1'),
          agent: agentId('agent-1'),
          home: { access: 'writer' },
          wait: 60_000n,
          retry: { delays: [], failures: false },
        };
        const queuedDecision = submitRun(queuedSub, { holder: runId('other-run'), last: 1n }, 1_500n);
        if (queuedDecision.decision !== 'commit') throw new Error('expected queued commit');
        await ledger.runs.commit(tenantId('host-fault'), {
          runs: [{
            key: runQueueKey(queuedSub),
            change: queuedDecision.change,
            expectedQueue: null,
            expectedAttempt: null,
            request: '{"cmd":"switch"}',
          }],
          checks: [],
          rows: [],
        });
        // Seed one tenant action row (GK4B2-003) and one open occurrence (GK4B2-004).
        ledger.rowTransaction((tx) => {
          tx.db.prepare(
            'INSERT INTO actions (tenant_id, key, revision, wake, body) VALUES (?, ?, ?, ?, ?)',
          ).run(tx.tenant, 'act-1', 2, 9_000n, '{"kind":"ping"}');
        });
        ledger.transaction((s) => {
          s.occurrences['occ-open-1'] = {
            key: 'occ-open-1',
            routineId: 'r-1',
            definitionVersion: 1,
            trigger: { kind: 'scheduled', plannedAt: 5_000 },
            wakeKey: 'routine:r-1:1:5000',
            recordedAt: 5_000,
            nextAt: null,
            attempts: 0,
            job: { attempts: 0 },
          };
        });
        expect(ledger.openOccurrences().map((o) => o.key)).toEqual(['occ-open-1']);
        const exported = ledger.dumpForSwitch();
        expect(exported.runs?.map((r) => r.id)).toEqual(['run-switch-q1']);
        expect(exported.requests?.map((r) => r.run)).toEqual(['run-switch-q1']);
        expect(exported.queues?.length).toBe(1);
        expect(exported.actions).toEqual([{ key: 'act-1', revision: 2, wake: '9000', body: '{"kind":"ping"}' }]);

        const targetLedger = new HostLedger(join(directory, 'host-switch-target.sqlite'), 'host-fault');
        try {
          targetLedger.loadForSwitch(exported, (readBack) => {
            expect(readBack).toEqual(exported);
          });
          expect((await targetLedger.runs.loadRun(tenantId('host-fault'), runId('run-switch-q1')))?.submission.id).toBe('run-switch-q1');
          expect(await targetLedger.runs.loadRequest(tenantId('host-fault'), runId('run-switch-q1'))).toBe('{"cmd":"switch"}');
          expect((await targetLedger.runs.loadQueue(tenantId('host-fault'), runQueueKey(queuedSub)))?.value.last).toBe(2n);
          expect(targetLedger.openOccurrences().map((o) => o.key)).toEqual(['occ-open-1']);
          const targetActions = targetLedger.readRows((tx) =>
            tx.db.prepare('SELECT key, revision, wake, body FROM actions WHERE tenant_id = ?').all(tx.tenant),
          );
          expect(targetActions).toHaveLength(1);
        } finally {
          targetLedger.close();
        }

        // Also verify HostLedger.rowTransaction rolls back every row & place on mid-tx error and rejects negative wake/place.at.
        expect(() => ledger.rowTransaction((tx) => {
          tx.putRow({ area: 'bot.thread', key: 'neg', expected: null, wake: -5n, body: '{}' });
        })).toThrow(RangeError);
        expect(() => ledger.rowTransaction((tx) => {
          tx.putRow({
            area: 'bot.thread',
            key: 'th-1',
            expected: null,
            wake: null,
            body: '{"ok":true}',
            places: [{ index: 'open', group: 'b', at: 1n }],
          });
          tx.publishProjection('p-1', { x: 1 });
          throw new Error('simulated crash mid-transaction');
        })).toThrow('simulated crash mid-transaction');
        expect(ledger.rowTransaction((tx) => tx.loadRow('bot.thread', 'th-1'))).toBeNull();
        expect(ledger.rowTransaction((tx) => tx.places('bot.thread', 'open', 'b'))).toEqual([]);
        expect(ledger.outboxRows('projection')).toEqual([]);
        // GK4B2-002 (#644): all 6 public read methods refuse re-entry while a writer transaction is active!
        ledger.rowTransaction(() => {
          expect(() => ledger.getIntent('i1')).toThrow(/while a transaction is active/);
          expect(() => ledger.getExecution('t1')).toThrow(/while a transaction is active/);
          expect(() => ledger.openIntents()).toThrow(/while a transaction is active/);
          expect(() => ledger.outboxRows()).toThrow(/while a transaction is active/);
          expect(() => ledger.routines()).toThrow(/while a transaction is active/);
          expect(() => ledger.openOccurrences()).toThrow(/while a transaction is active/);
        });
      } finally {
        ledger.close();
      }

      // GK4B2-001: End-to-end RunStore offer -> inbound task.claim -> task.started -> task.complete -> reportRunStep!
      const e2eClock = createMutableClock(new Date(10_000));
      const e2eStores = createSqliteEmbeddedStores(
        { path: join(directory, 'e2e-run-device.sqlite') },
        {
          clock: e2eClock,
          crypto: createWebCrypto(),
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
          mailboxEncoder: encodeCanonicalRunMailbox,
        },
      );
      try {
        const e2eTenant = tenantId('e2e-run-tenant');
        const deviceId = 'dev-e2e-1';
        await e2eStores.cloud.devices.register(e2eTenant, {
          productId: 'e2e',
          deviceId,
          deviceName: 'E2E Device',
          devicePublicKey: 'pub-e2e',
          proofKeyId: 'proof-1',
          proofKeyEpoch: 1,
          expectedDeviceDigest: null,
        });
        const sub: Submission = {
          id: runId('run-e2e-1'),
          installation: installationId(deviceId),
          agent: agentId('main'),
          home: { access: 'writer' },
          wait: 60_000n,
          retry: { delays: [], failures: false },
        };
        expect(await submitRunStep(e2eStores.runs, e2eTenant, sub, '{"prompt":"hello"}', 10_000n)).toBe('committed');
        const taskId = attemptId('run-e2e-1.1');
        const attemptRow = await e2eStores.cloud.tasks.get(e2eTenant, taskId);
        expect(attemptRow).toMatchObject({ taskId, deviceId, status: 'offered' });

        const bound = tenantStoresFor(
          { kind: 'device', tenantId: e2eTenant, productId: 'e2e', deviceId },
          {
            core: e2eStores.core,
            cloud: { ...e2eStores.cloud, rateLimiter: { consume: async () => ({ allowed: true }) } },
            mailboxWake: createInProcessMailboxWake(),
          },
        );
        const helloEnv = createEnvelope('conn.hello', {
          protocolVersions: [VERSION],
          harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default'], effort: true } }],
          capabilities: [],
          deviceId,
          productId: 'e2e',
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
          summary: 'Done',
          finalMessage: 'E2E completed',
          sessionRef: 'sess-e2e',
        }, { taskId });
        expect((await handleInboundEnvelope(bound, deviceId, completeEnv)).outcome).toBe('accepted');

        const finalTask = await e2eStores.cloud.tasks.get(e2eTenant, taskId);
        expect(finalTask?.status).toBe('complete');
        const report = attemptReportFromEnvelopeJson(encodeEnvelope(completeEnv), taskId);
        expect(report).toBeDefined();
        await reportRunStep(e2eStores.runs, e2eTenant, taskId, { type: 'claim', by: installationId(deviceId), executor: executor('pi') }, 10_100n);
        await reportRunStep(e2eStores.runs, e2eTenant, taskId, { type: 'start', by: installationId(deviceId) }, 10_200n);
        await reportRunStep(e2eStores.runs, e2eTenant, taskId, { type: 'settle', by: installationId(deviceId), executor: executor('pi'), report: report! }, 10_500n);
        const settledRun = await e2eStores.runs.loadRun(e2eTenant, runId('run-e2e-1'));
        expect(settledRun?.ended).toBe(10_500n);
        expect(runConclusion(settledRun!)).toMatchObject({ kind: 'completed' });

        // GK4B2-001 (#644): cancel sets cancellation_message_id and closes open head approval; colliding task_id fails closed!
        const cancelSub: Submission = { ...sub, id: runId('run-e2e-cancel') };
        expect(await submitRunStep(e2eStores.runs, e2eTenant, cancelSub, '{"prompt":"cancel-me"}', 11_000n)).toBe('committed');
        const cancelAttemptId = 'run-e2e-cancel.1';
        await e2eStores.extensionRows.writeRows(e2eTenant, {
          rows: [{
            area: 'approvals',
            key: cancelAttemptId,
            expected: null,
            body: JSON.stringify({ state: 'pending', approvalId: 'apr-1' }),
          }],
        });
        expect(await executeRunStep(e2eStores.runs, e2eTenant, runId('run-e2e-cancel'), { type: 'cancel', reason: 'owner_cancel' }, 11_100n)).toBe('committed');
        const cancelledAttempt = await e2eStores.cloud.tasks.get(e2eTenant, cancelAttemptId);
        expect(cancelledAttempt?.status).toBe('cancel_requested');
        const replayCancel = await e2eStores.cloud.cancellations.request(e2eTenant, {
          taskId: cancelAttemptId,
          reason: 'owner_cancel',
          proposedMessageId: 'ignored-new-id',
          materialize: () => { throw new Error('must replay existing cancel message'); },
        });
        expect(replayCancel?.message?.messageId).toBe(`run:cancel:${cancelAttemptId}`);
        const approvalAfterCancel = await e2eStores.extensionRows.loadRow(e2eTenant, 'approvals', cancelAttemptId);
        expect(approvalAfterCancel).not.toBeNull();
        expect(JSON.parse(approvalAfterCancel!.value)).toMatchObject({ head: { state: 'closed' } });

        const collideSub: Submission = { ...sub, id: runId('run-e2e-collide') };
        await e2eStores.close();
        const rawCheck = openSqliteCoordinatorForCheck(join(directory, 'e2e-run-device.sqlite'));
        try {
          await rawCheck.transaction((db) => {
            db.prepare(
              `INSERT INTO task_attempt
                 (tenant_id, task_id, device_id, agent_ref_json, status, offered_at, updated_at)
               VALUES (?, ?, ?, ?, 'offered', ?, ?)`,
            ).run(e2eTenant, 'run-e2e-collide.1', deviceId, JSON.stringify({ agentId: 'other', profileRevision: '9' }), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
          });
        } finally {
          await rawCheck.close();
        }
        const e2eStores2 = createSqliteEmbeddedStores(
          { path: join(directory, 'e2e-run-device.sqlite') },
          {
            clock: e2eClock,
            crypto: createWebCrypto(),
            parseTerminalReceipt: parseCanonicalTerminalReceipt,
            mailboxEncoder: encodeCanonicalRunMailbox,
          },
        );
        try {
          await expect(
            submitRunStep(e2eStores2.runs, e2eTenant, collideSub, '{"prompt":"collide"}', 11_400n),
          ).rejects.toBeInstanceOf(StoreConflictError);
        } finally {
          await e2eStores2.close();
        }
      } finally {
        await e2eStores.close().catch(() => undefined);
      }
    } finally {
      await coordinator.close().catch(() => undefined);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
