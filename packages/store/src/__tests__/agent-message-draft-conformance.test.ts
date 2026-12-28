import { fileURLToPath } from 'node:url';
import { contentHash, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../clock.js';
import { createWebCrypto, parseCanonicalTerminalReceipt } from '@byok-sdk/host';
import { createEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { runAgentMessageDraftConformance } from '@byok-sdk/conformance';
import { describe, expect, it } from 'vitest';
import { migrate } from '../migrate';
import { PostgresAgentMessageDraftStore } from '../stores/agent-message-draft';
import { PostgresTaskAttemptStore } from '../stores/task-attempts';
import { PostgresTaskCancellationStore } from '../stores/task-cancellations';
import { createDataplaneScope, SKIP_DATAPLANE, SKIP_REASON } from './support/dataplane';
import { postgresHost } from './support/host';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));

if (SKIP_DATAPLANE) {
  describe.skip(`Agent message draft [postgres] — ${SKIP_REASON}`, () => { it('needs a dataplane substrate', () => undefined); });
} else {
  runAgentMessageDraftConformance('postgres', {
    async create() {
      const scope = await createDataplaneScope();
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      return { store: new PostgresAgentMessageDraftStore(scope.pool, clock), clock, host: () => postgresHost(scope.pool, clock),
        advanceTime: ms => clock.advance(ms), dispose: () => scope.dispose() };
    },
  });

  describe('PostgresAgentMessageDraftStore task lock serialization (D2-001)', () => {
    it('blocks draft apply behind a held task FOR UPDATE lock and discards once settlement commits', async () => {
      const scope = await createDataplaneScope(6);
      const clock = createMutableClock();
      const tenant = tenantId('draft-lock-d2-001');
      const taskId = 'task-draft-race';
      const agentRef = { agentId: 'agent-1', profileRevision: '1' };
      try {
        await migrate(scope.pool, DEPLOY_SQL);
        const tasks = new PostgresTaskAttemptStore(scope.pool, clock, parseCanonicalTerminalReceipt);
        const drafts = new PostgresAgentMessageDraftStore(scope.pool, clock);
        await tasks.reserveAgentOffer(tenant, { taskId, deviceId: 'dev-1', agentRef });
        await tasks.claim(tenant, { taskId, deviceId: 'dev-1', executor: { id: 'pi' } });

        const holder = await scope.pool.connect();
        let settled = false;
        let applyResolved = false;
        let applyPromise!: Promise<unknown>;
        try {
          await holder.query('BEGIN');
          await holder.query(
            'SELECT 1 FROM task WHERE tenant_id = $1 AND task_id = $2 FOR UPDATE',
            [tenant, taskId],
          );

          applyPromise = drafts
            .apply(tenant, {
              taskId,
              deviceId: 'dev-1',
              agentRef,
              revision: 1,
              offset: 0,
              text: 'late-racing-draft',
              maxBytes: 1024,
              now: clock.now().toISOString(),
            })
            .then((value) => {
              applyResolved = true;
              return value;
            });

          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(applyResolved).toBe(false);

          // Settle the task inside the holding transaction before releasing the lock.
          const terminalBody = encodeEnvelope(
            createEnvelope(
              'task.complete',
              { executor: { id: 'pi' }, agentRef, summary: 'done', sessionRef: 'sess-1' },
              { taskId },
            ),
          );
          await holder.query(
            `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at)
             VALUES ($1, $2, $3, $4)`,
            [tenant, `task:${taskId}:terminal`, terminalBody, clock.now().toISOString()],
          );
          await holder.query(
            `UPDATE task SET status = 'complete', terminal_at = $3, updated_at = $3
              WHERE tenant_id = $1 AND task_id = $2`,
            [tenant, taskId, clock.now().toISOString()],
          );
          await holder.query('COMMIT');
          settled = true;
        } finally {
          if (!settled) await holder.query('ROLLBACK').catch(() => {});
          holder.release();
        }

        await applyPromise;
        expect(applyResolved).toBe(true);
        expect(await drafts.read(tenant, taskId)).toBeUndefined();
      } finally {
        await scope.dispose();
      }
    });

    it('preserves agent_message_draft across host cancel_requested until device settlement (GK-003)', async () => {
      const scope = await createDataplaneScope(6);
      const clock = createMutableClock();
      const tenant = tenantId('draft-cancel-gk-003');
      const taskId = 'task-draft-cancel';
      const agentRef = { agentId: 'agent-cancel', profileRevision: '1' };
      try {
        await migrate(scope.pool, DEPLOY_SQL);
        const tasks = new PostgresTaskAttemptStore(scope.pool, clock, parseCanonicalTerminalReceipt);
        const cancellations = new PostgresTaskCancellationStore(scope.pool, clock, parseCanonicalTerminalReceipt);
        const drafts = new PostgresAgentMessageDraftStore(scope.pool, clock);
        await tasks.reserveAgentOffer(tenant, { taskId, deviceId: 'dev-1', agentRef });
        await tasks.claim(tenant, { taskId, deviceId: 'dev-1', executor: { id: 'pi' } });

        expect(await drafts.apply(tenant, {
          taskId, deviceId: 'dev-1', agentRef, revision: 1, offset: 0,
          text: 'before-cancel', maxBytes: 1024, now: clock.now().toISOString(),
        })).toBe('applied');

        // Host cancellation on a claimed task moves status to `cancel_requested`
        // without deleting the draft or blocking later draft frames.
        const cancelled = await cancellations.request(tenant, {
          taskId,
          reason: 'user_cancelled',
          proposedMessageId: '10000000-0000-4000-8000-000000000003',
          materialize: async (seq, messageId) => {
            const body = encodeEnvelope(createEnvelope('task.cancel', { reason: 'user_cancelled' }, { id: messageId, taskId, seq }));
            const bytes = new TextEncoder().encode(body);
            return {
              body,
              bodyHash: contentHash(await createWebCrypto().sha256(bytes)),
              byteSize: BigInt(bytes.length),
            };
          },
        });
        expect(cancelled?.attempt.status).toBe('cancel_requested');
        expect(await drafts.read(tenant, taskId)).toMatchObject({ revision: 1, text: 'before-cancel', state: 'open' });

        expect(await drafts.apply(tenant, {
          taskId, deviceId: 'dev-1', agentRef, revision: 1, offset: 13,
          text: '-after', maxBytes: 1024, now: clock.now().toISOString(),
        })).toBe('applied');
        expect(await drafts.read(tenant, taskId)).toMatchObject({ revision: 1, text: 'before-cancel-after', state: 'open' });

        // Device settlement deletes the draft atomically and blocks later frames.
        const settled = await tasks.settleAttempt(tenant, {
          taskId,
          by: 'dev-1',
          executor: 'pi',
          report: { kind: 'cancelled' },
          terminalReceiptBody: encodeEnvelope(createEnvelope('task.cancelled', { agentRef, executor: { id: 'pi' } }, { taskId })),
          parseTerminalReceipt: parseCanonicalTerminalReceipt,
        });
        expect(settled?.decision).toBe('commit');
        expect(await drafts.read(tenant, taskId)).toBeUndefined();
        expect(await drafts.apply(tenant, {
          taskId, deviceId: 'dev-1', agentRef, revision: 2, offset: 0,
          text: 'after-terminal', maxBytes: 1024, now: clock.now().toISOString(),
        })).toBe('stale');
        expect(await drafts.read(tenant, taskId)).toBeUndefined();
      } finally {
        await scope.dispose();
      }
    });
  });
}
