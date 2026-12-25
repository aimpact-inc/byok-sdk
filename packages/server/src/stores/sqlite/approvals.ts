import {
  APPROVAL_EXTENSION_AREA,
  closedHeadApprovalBody,
  decideStoredApprovalAwait,
  decideStoredApprovalResolveLocal,
  parseStoredHeadApprovalBody,
  planStoredApprovalDecide,
  toTaskApprovalRecord,
  validateApprovalAwaitInput,
  type TaskApprovalAwaitInput,
  type TaskApprovalDecideInput,
  type TaskApprovalDecideResult,
  type TaskApprovalInboundResult,
  type TaskApprovalRecord,
  type TaskApprovalResolveLocalInput,
  type TaskApprovalStore,
  type TerminalReceiptParser,
} from '@byok-sdk/cloud';
import type { Clock, TenantId } from '@byok-sdk/core';
import type { DatabaseSync } from 'node:sqlite';
import type { SqliteCoordinator } from './coordinator.js';
import { appendMailbox, mailboxMessage, type MailboxQuota, type MailboxRow } from './mailbox.js';
import { readTask, readTerminalReceiptBody } from './task-attempts.js';

interface ExtensionRow {
  readonly revision: number;
  readonly body: string;
}

function readApprovalRow(
  db: DatabaseSync,
  tenant: TenantId,
  taskId: string,
): ExtensionRow | undefined {
  return db
    .prepare(
      'SELECT revision, body FROM extension_rows WHERE tenant_id = ? AND area = ? AND key = ?',
    )
    .get(tenant, APPROVAL_EXTENSION_AREA, taskId) as ExtensionRow | undefined;
}

function writeApprovalRow(
  db: DatabaseSync,
  tenant: TenantId,
  taskId: string,
  revision: number,
  body: string,
): void {
  db.prepare(
    `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
     VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT (tenant_id, area, key) DO UPDATE SET
       revision = excluded.revision,
       wake = NULL,
       body = excluded.body`,
  ).run(tenant, APPROVAL_EXTENSION_AREA, taskId, revision, body);
}

/**
 * Atomically writes the closed `HeadApproval` tombstone into `extension_rows`
 * inside the caller's attempt-settlement / cancellation / retirement
 * transaction (ADR-0019). Returns the number of rows changed (0 when already closed).
 */
export function closeHeadApprovalInTx(
  db: DatabaseSync,
  tenant: TenantId,
  taskId: string,
): number {
  const result = db
    .prepare(
      `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
       VALUES (?, ?, ?, 1, NULL, ?)
       ON CONFLICT (tenant_id, area, key) DO UPDATE SET
         revision = extension_rows.revision + 1,
         wake = NULL,
         body = excluded.body
       WHERE extension_rows.body <> excluded.body`,
    )
    .run(tenant, APPROVAL_EXTENSION_AREA, taskId, closedHeadApprovalBody());
  return Number(result.changes);
}

/**
 * SQLite {@link TaskApprovalStore} backed by one row per attempt in
 * `extension_rows` (`area = 'approvals'`, `key = taskId`).
 */
export class SqliteTaskApprovalStore implements TaskApprovalStore {
  constructor(
    private readonly coordinator: SqliteCoordinator,
    private readonly clock: Clock,
    private readonly quota: MailboxQuota,
    private readonly parseTerminalReceipt?: TerminalReceiptParser,
  ) {}

  awaitApproval(
    tenant: TenantId,
    input: TaskApprovalAwaitInput,
  ): Promise<TaskApprovalInboundResult> {
    validateApprovalAwaitInput(input);
    return this.coordinator.transaction((db): TaskApprovalInboundResult => {
      const attempt = readTask(db, tenant, input.taskId);
      if (attempt === undefined) return { outcome: 'not_found' };
      const receiptBody = readTerminalReceiptBody(db, tenant, input.taskId);
      const row = readApprovalRow(db, tenant, input.taskId);
      const currentRevision = row?.revision ?? 0;
      const currentBody = parseStoredHeadApprovalBody(row?.body);
      const parser = input.parseTerminalReceipt ?? this.parseTerminalReceipt;
      const decided = decideStoredApprovalAwait(
        attempt,
        receiptBody,
        currentBody,
        currentRevision,
        { ...input, ...(parser === undefined ? {} : { parseTerminalReceipt: parser }) },
        this.clock.now().toISOString(),
      );
      if (decided.action === 'refuse') {
        return { outcome: 'refused', refusal: decided.refusal };
      }
      if (decided.action === 'replay') {
        return {
          outcome: 'replayed',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
        };
      }
      writeApprovalRow(db, tenant, input.taskId, decided.nextRevision, JSON.stringify(decided.nextBody));
      return {
        outcome: 'committed',
        record: toTaskApprovalRecord(tenant, input.taskId, decided.nextRevision, decided.nextBody),
      };
    });
  }

  resolveLocal(
    tenant: TenantId,
    input: TaskApprovalResolveLocalInput,
  ): Promise<TaskApprovalInboundResult> {
    return this.coordinator.transaction((db): TaskApprovalInboundResult => {
      const attempt = readTask(db, tenant, input.taskId);
      if (attempt === undefined) return { outcome: 'not_found' };
      const receiptBody = readTerminalReceiptBody(db, tenant, input.taskId);
      const row = readApprovalRow(db, tenant, input.taskId);
      const currentRevision = row?.revision ?? 0;
      const currentBody = parseStoredHeadApprovalBody(row?.body);
      const parser = input.parseTerminalReceipt ?? this.parseTerminalReceipt;
      const decided = decideStoredApprovalResolveLocal(
        attempt,
        receiptBody,
        currentBody,
        currentRevision,
        { ...input, ...(parser === undefined ? {} : { parseTerminalReceipt: parser }) },
      );
      if (decided.action === 'refuse') {
        return { outcome: 'refused', refusal: decided.refusal };
      }
      if (decided.action === 'replay') {
        return {
          outcome: 'replayed',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
        };
      }
      writeApprovalRow(db, tenant, input.taskId, decided.nextRevision, JSON.stringify(decided.nextBody));
      return {
        outcome: 'committed',
        record: toTaskApprovalRecord(tenant, input.taskId, decided.nextRevision, decided.nextBody),
      };
    });
  }

  decide(tenant: TenantId, input: TaskApprovalDecideInput): Promise<TaskApprovalDecideResult> {
    return this.coordinator.transaction(async (db): Promise<TaskApprovalDecideResult> => {
      const attempt = readTask(db, tenant, input.taskId);
      if (attempt === undefined) return { outcome: 'not_found' };
      const receiptBody = readTerminalReceiptBody(db, tenant, input.taskId);
      const row = readApprovalRow(db, tenant, input.taskId);
      const currentRevision = row?.revision ?? 0;
      const currentBody = parseStoredHeadApprovalBody(row?.body);
      const parser = input.parseTerminalReceipt ?? this.parseTerminalReceipt;
      const plan = await planStoredApprovalDecide(
        attempt,
        receiptBody,
        currentBody,
        currentRevision,
        { ...input, ...(parser === undefined ? {} : { parseTerminalReceipt: parser }) },
        this.clock.now().toISOString(),
      );
      if (plan.action === 'refuse') {
        return { outcome: 'refused', refusal: plan.refusal };
      }
      if (plan.action === 'stale') {
        return {
          outcome: 'stale',
          requestedApprovalId: plan.requestedApprovalId,
          currentApprovalId: plan.currentApprovalId,
        };
      }
      if (plan.action === 'replay_local') {
        return {
          outcome: 'replayed_local',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
        };
      }
      const targetDeviceId = attempt.ownerDeviceId ?? attempt.deviceId;
      if (plan.action === 'replay_host') {
        const existingRow = db
          .prepare(
            'SELECT * FROM mailbox_message WHERE tenant_id = ? AND device_id = ? AND message_id = ?',
          )
          .get(tenant, targetDeviceId, plan.messageId) as MailboxRow | undefined;
        return {
          outcome: 'replayed',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
          ...(existingRow === undefined ? {} : { message: mailboxMessage(existingRow) }),
        };
      }

      const message = await appendMailbox(db, this.clock, this.quota, tenant, {
        admission: 'limited',
        deviceId: targetDeviceId,
        messageId: plan.messageId,
        materialize: (seq) => input.materialize(seq, plan.messageId, plan.approvalId, plan.verdict),
      });
      writeApprovalRow(db, tenant, input.taskId, plan.nextRevision, JSON.stringify(plan.nextBody));
      return {
        outcome: 'committed',
        record: toTaskApprovalRecord(tenant, input.taskId, plan.nextRevision, plan.nextBody),
        message,
      };
    });
  }

  read(tenant: TenantId, taskId: string): Promise<TaskApprovalRecord | undefined> {
    return this.coordinator.run((db) => {
      const row = readApprovalRow(db, tenant, taskId);
      if (row === undefined) return undefined;
      return toTaskApprovalRecord(tenant, taskId, row.revision, parseStoredHeadApprovalBody(row.body));
    });
  }
}
