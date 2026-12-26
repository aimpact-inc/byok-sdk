import type { TerminalReceiptParser } from '../../attempt-report.js';
import { decideStoredAttempt } from '../../attempt-transition.js';
import type {
  TaskAbandonRequest,
  TaskAttempt,
  TaskCancellationMutation,
  TaskCancellationRequest,
  TaskCancellationStore,
} from '../ports.js';
import type { TenantId } from '@byok-sdk/kernel';
import type { Clock } from '../../stores.js';
import { closeHeadApprovalInTx } from './approvals.js';
import type { SqliteCoordinator } from './coordinator.js';
import { appendMailbox, mailboxMessage, type MailboxQuota, type MailboxRow } from './mailbox.js';
import { readTask, readTerminalReceiptBody } from './task-attempts.js';
import { abandonTask } from './task-retirement.js';

export class SqliteTaskCancellationStore implements TaskCancellationStore {
  constructor(
    private readonly coordinator: SqliteCoordinator,
    private readonly clock: Clock,
    private readonly quota: MailboxQuota,
    private readonly parseTerminalReceipt?: TerminalReceiptParser,
  ) {}

  request(tenant: TenantId, input: TaskCancellationRequest): Promise<TaskCancellationMutation | undefined> {
    return this.coordinator.transaction(async (db) => {
      const existing = readTask(db, tenant, input.taskId);
      if (existing === undefined) return undefined;
      if (input.ifUnclaimed === true && existing.ownerDeviceId !== undefined) return { attempt: existing };

      const receiptBody = readTerminalReceiptBody(db, tenant, input.taskId);
      const parser = input.parseTerminalReceipt ?? this.parseTerminalReceipt;
      const decided = decideStoredAttempt(
        existing,
        receiptBody,
        { type: 'cancel', reason: input.reason ?? '' },
        parser === undefined ? undefined : { parseTerminalReceipt: parser },
      );
      if (decided.decision === 'refuse' || (decided.decision === 'corrupt_receipt' && existing.cancellation === undefined)) {
        return { attempt: existing, refusal: 'AlreadySettled' };
      }
      if (decided.decision === 'replay' || decided.decision === 'corrupt_receipt') {
        const existingMessageId = (db.prepare(
          `SELECT cancellation_message_id FROM task_attempt WHERE tenant_id = ? AND task_id = ?`,
        ).get(tenant, input.taskId) as { cancellation_message_id: string | null }).cancellation_message_id;
        if (existingMessageId !== null) {
          const row = db.prepare(
            `SELECT * FROM mailbox_message WHERE tenant_id = ? AND device_id = ? AND message_id = ?`,
          ).get(tenant, existing.deviceId, existingMessageId) as MailboxRow | undefined;
          // Only retention deletes a row, and only once acked: a missing row was delivered.
          return row === undefined ? { attempt: existing } : { attempt: existing, message: mailboxMessage(row) };
        }
        return { attempt: existing };
      }

      const message = await appendMailbox(db, this.clock, this.quota, tenant, {
        deviceId: existing.deviceId,
        messageId: input.proposedMessageId,
        materialize: (seq) => input.materialize(seq, input.proposedMessageId),
        admission: 'cancellation',
      });
      const requestedAt = this.clock.now().toISOString();
      db.prepare(
        `UPDATE task_attempt SET
           status = ?,
           cancellation_requested_at = ?, cancellation_reason = ?, cancellation_message_id = ?, updated_at = ?
         WHERE tenant_id = ? AND task_id = ?`,
      ).run(decided.status, requestedAt, input.reason ?? null, input.proposedMessageId, requestedAt, tenant, input.taskId);
      closeHeadApprovalInTx(db, tenant, input.taskId);
      return { attempt: readTask(db, tenant, input.taskId)!, message };
    });
  }

  abandon(tenant: TenantId, input: TaskAbandonRequest): Promise<TaskAttempt | undefined> {
    return this.coordinator.transaction((db) => {
      const existing = readTask(db, tenant, input.taskId);
      if (existing === undefined) return undefined;
      abandonTask(
        db,
        tenant,
        existing,
        input.cause,
        this.clock.now().toISOString(),
        input.parseTerminalReceipt ?? this.parseTerminalReceipt,
      );
      return readTask(db, tenant, input.taskId)!;
    });
  }
}
