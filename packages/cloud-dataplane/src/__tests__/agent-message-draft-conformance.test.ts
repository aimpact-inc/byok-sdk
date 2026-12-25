import { fileURLToPath } from 'node:url';
import { createMutableClock, tenantId } from '@byok-sdk/core';
import { parseCanonicalTerminalReceipt } from '@byok-sdk/cloud';
import { createEnvelope, encodeEnvelope } from '@byok-sdk/protocol';
import { runAgentMessageDraftConformance } from '@byok-sdk/conformance';
import { describe, expect, it } from 'vitest';
import { migrate } from '../migrate';
import { PostgresAgentMessageDraftStore } from '../stores/agent-message-draft';
import { PostgresTaskAttemptStore } from '../stores/task-attempts';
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
  });
}
