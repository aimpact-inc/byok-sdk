import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRunStoreConformance } from '@byok-sdk/conformance';
import {
  createMutableClock,
  MailboxStreamClosedError,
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
import { HostLedger } from '../../../execution-core/ledger';
import { openSqliteCoordinatorForCheck, SqliteRunStore } from '..';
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
      requireRegisteredDevice: false,
    });

    const insertRun = (tenant: TenantId, run: RunState['run'], requestBody?: string) =>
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
      async seedQueue(tenant: TenantId, key: RunQueueKey, queue: RunQueue) {
        const lane = runLaneKey(key.home);
        await coordinator.transaction((db) => {
          db.prepare(
            `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
             VALUES (?, ?, ?, ?, 1, ?, ?)`,
          ).run(tenant, key.installation, key.agent, lane, queue.last, queue.holder);
        });
      },
      async seedState(tenant: TenantId, state: RunState, requestBody?: string) {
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
             WHERE tenant_id = ? AND device_id = ? AND message_id LIKE 'run:%'
             ORDER BY seq`,
          ).all(tenant, installation) as { body: string }[];
          return rows.map((row) => JSON.parse(row.body));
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
      requireRegisteredDevice: false,
    });
    const tenant = tenantId('fault-tenant');
    const submission: RunSubmission = {
      id: 'run-atomic-1',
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
        installation: 'dev-1',
        messageId: 'run:fault:1',
        kind: 'offer' as const,
        body: JSON.stringify({ kind: 'run.offer', id: 'run-atomic-1' }),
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

      // Also verify HostLedger.rowTransaction rolls back every row & place on mid-tx error.
      const ledger = new HostLedger(join(directory, 'host-fault.sqlite'), 'host-fault');
      try {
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
      } finally {
        ledger.close();
      }
    } finally {
      await coordinator.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
