import {
  decideStoredAttempt,
  terminalReceiptKey,
  type TaskAbandonRequest,
  type TaskAttempt,
  type TaskCancellationMutation,
  type TaskCancellationRequest,
  type TaskCancellationStore,
  type TerminalReceiptParser,
} from '@byok-sdk/cloud';
import type { Clock, TenantId } from '@byok-sdk/core';
import type { Pool } from 'pg';
import type { ByokPool } from '../pool.js';
import { closeHeadApprovalInTx } from './approvals.js';
import {
  OUTBOX_COLUMNS,
  type OutboxRow,
  toMailboxMessage,
} from './core/mailbox.js';
import { BEGIN_OUTBOX_WRITE, insertOutboxRow } from './core/outbox-writer.js';
import {
  TASK_SELECT_COLUMNS,
  type TaskRow,
  taskRowToAttempt,
} from './task-attempts.js';
import { abandonTask } from './task-retirement.js';

/** PostgreSQL atomic authority for Host task termination plus its mailbox effect. */
export class PostgresTaskCancellationStore implements TaskCancellationStore {
  readonly #pool: Pool;
  readonly #clock: Clock;
  readonly #parseTerminalReceipt: TerminalReceiptParser | undefined;

  constructor(pool: ByokPool, clock: Clock, parseTerminalReceipt?: TerminalReceiptParser) {
    this.#pool = pool;
    this.#clock = clock;
    this.#parseTerminalReceipt = parseTerminalReceipt;
  }

  async request(
    tenant: TenantId,
    input: TaskCancellationRequest,
  ): Promise<TaskCancellationMutation | undefined> {
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_OUTBOX_WRITE);
      const selected = await client.query<TaskRow>(
        `SELECT ${TASK_SELECT_COLUMNS} FROM task
          WHERE tenant_id = $1 AND task_id = $2
          FOR UPDATE`,
        [tenant, input.taskId],
      );
      const current = selected.rows[0];
      if (current === undefined) {
        await client.query('ROLLBACK');
        return undefined;
      }
      const existing = taskRowToAttempt(current);
      // The row lock above is the one claim's guarded transaction waits on.
      if (input.ifUnclaimed === true && current.owner_device_id !== null) {
        await client.query('COMMIT');
        return { attempt: existing };
      }

      const receiptResult = await client.query<{ readonly body: string }>(
        `SELECT body FROM device_request_receipts
          WHERE tenant_id = $1 AND key = $2`,
        [tenant, terminalReceiptKey(input.taskId)],
      );
      const parser = input.parseTerminalReceipt ?? this.#parseTerminalReceipt;
      const decided = decideStoredAttempt(
        existing,
        receiptResult.rows[0]?.body,
        { type: 'cancel', reason: input.reason ?? '' },
        parser === undefined ? undefined : { parseTerminalReceipt: parser },
      );
      if (decided.decision === 'refuse' || (decided.decision === 'corrupt_receipt' && existing.cancellation === undefined)) {
        await client.query('COMMIT');
        return { attempt: existing, refusal: 'AlreadySettled' };
      }
      if (decided.decision === 'replay' || decided.decision === 'corrupt_receipt') {
        if (current.cancel_message_id !== null) {
          const replayed = await client.query<OutboxRow>(
            `SELECT ${OUTBOX_COLUMNS} FROM outbox
              WHERE tenant_id = $1 AND device_id = $2 AND message_id = $3`,
            [tenant, current.device_id, current.cancel_message_id],
          );
          const message = replayed.rows[0];
          await client.query('COMMIT');
          // The row is gone only after retention collected it once acked, or an
          // operator discarded it as a dead letter. Either way the delivery is
          // settled: the tombstone alone answers the repeat, whatever the
          // attempt's status, and nothing is enqueued again.
          return message === undefined
            ? { attempt: existing }
            : { attempt: existing, message: toMailboxMessage(message) };
        }
        await client.query('COMMIT');
        return { attempt: existing };
      }

      const now = this.#clock.now().toISOString();
      const messageId = input.proposedMessageId;
      // Exempt from the mailbox limit, still counted: a full mailbox must never
      // block the cancellation that would stop further work. The task row lock
      // above bounds this to one cancellation row per task.
      const written = await insertOutboxRow(client, tenant, {
        deviceId: current.device_id,
        messageId,
        admission: 'cancellation',
        now,
        materialize: (seq) => input.materialize(seq, messageId),
      });
      const updated = await client.query<TaskRow>(
        `UPDATE task
            SET status = $6,
                cancel_requested_at = $3,
                cancel_reason = $4,
                cancel_message_id = $5,
                updated_at = $3
          WHERE tenant_id = $1 AND task_id = $2
        RETURNING ${TASK_SELECT_COLUMNS}`,
        [tenant, input.taskId, now, input.reason ?? null, messageId, decided.status],
      );
      await closeHeadApprovalInTx(client, tenant, input.taskId);
      await client.query(
        'DELETE FROM agent_message_draft WHERE tenant_id = $1 AND task_id = $2',
        [tenant, input.taskId],
      );
      await client.query('COMMIT');
      return {
        attempt: taskRowToAttempt(updated.rows[0]!),
        message: toMailboxMessage(written.row),
      };
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async abandon(tenant: TenantId, input: TaskAbandonRequest): Promise<TaskAttempt | undefined> {
    const client = await this.#pool.connect();
    try {
      // Same opening and task row lock as `request`, so the two serialize.
      await client.query(BEGIN_OUTBOX_WRITE);
      const selected = await client.query<TaskRow>(
        `SELECT ${TASK_SELECT_COLUMNS} FROM task
          WHERE tenant_id = $1 AND task_id = $2
          FOR UPDATE`,
        [tenant, input.taskId],
      );
      const current = selected.rows[0];
      if (current === undefined) {
        await client.query('COMMIT');
        return undefined;
      }
      const changed = await abandonTask(
        client,
        tenant,
        current,
        input.cause,
        this.#clock.now().toISOString(),
        input.parseTerminalReceipt ?? this.#parseTerminalReceipt,
      );
      const settled = changed
        ? (await client.query<TaskRow>(
            `SELECT ${TASK_SELECT_COLUMNS} FROM task WHERE tenant_id = $1 AND task_id = $2`,
            [tenant, input.taskId],
          )).rows[0]!
        : current;
      await client.query('COMMIT');
      return taskRowToAttempt(settled);
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }
}
