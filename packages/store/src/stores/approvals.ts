/**
 * Postgres {@link TaskApprovalStore} backed by one row per attempt in
 * `extension_rows` (`area = 'approvals'`, `key = taskId`) (ADR-0019).
 *
 * Every mutation locks the owning `task` row (`FOR UPDATE`) in the same
 * transaction so inbound `task.await_approval` / `task.approval_resolved`,
 * Host `approveTask` / `rejectTask`, and attempt cancel / settle / retire
 * strictly serialize and never leave a waiting approval behind a closed attempt.
 */
import { type TerminalReceiptParser, terminalReceiptKey } from '../attempt-report.js';
import {
  APPROVAL_EXTENSION_AREA,
  type TaskApprovalAwaitInput,
  type TaskApprovalDecideInput,
  type TaskApprovalDecideResult,
  type TaskApprovalInboundResult,
  type TaskApprovalRecord,
  type TaskApprovalResolveLocalInput,
  type TaskApprovalStore,
  closedHeadApprovalBody,
  decideStoredApprovalAwait,
  decideStoredApprovalResolveLocal,
  parseStoredHeadApprovalBody,
  planStoredApprovalDecide,
  toTaskApprovalRecord,
  validateApprovalAwaitInput,
} from '../head-approval.js';
import type { TenantId } from '@byok-sdk/kernel';
import type { Clock } from '../stores.js';
import type { Pool, PoolClient } from 'pg';
import type { ByokPool } from '../pool.js';
import { OUTBOX_COLUMNS, toMailboxMessage, type OutboxRow } from './core/mailbox.js';
import { BEGIN_OUTBOX_WRITE, insertOutboxRow } from './core/outbox-writer.js';
import { TASK_SELECT_COLUMNS, taskRowToAttempt, type TaskRow } from './task-attempts.js';

type Querier = Pick<PoolClient, 'query'>;

interface ExtensionRow {
  readonly revision: bigint | number | string;
  readonly body: string;
}

async function readApprovalRow(
  client: Querier,
  tenant: TenantId,
  taskId: string,
  forUpdate: boolean,
): Promise<{ readonly revision: number; readonly body: string } | undefined> {
  const result = await client.query<ExtensionRow>(
    `SELECT revision, body FROM extension_rows
      WHERE tenant_id = $1 AND area = $2 AND key = $3${forUpdate ? ' FOR UPDATE' : ''}`,
    [tenant, APPROVAL_EXTENSION_AREA, taskId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : { revision: Number(row.revision), body: row.body };
}

async function writeApprovalRow(
  client: Querier,
  tenant: TenantId,
  taskId: string,
  revision: number,
  body: string,
): Promise<void> {
  await client.query(
    `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
     VALUES ($1, $2, $3, $4::bigint, NULL, $5)
     ON CONFLICT (tenant_id, area, key) DO UPDATE SET
       revision = EXCLUDED.revision,
       wake = NULL,
       body = EXCLUDED.body`,
    [tenant, APPROVAL_EXTENSION_AREA, taskId, revision, body],
  );
}

/**
 * Atomically writes the closed `HeadApproval` tombstone into `extension_rows`
 * inside the caller's locked attempt transaction (ADR-0019). Returns the number
 * of rows changed (0 when already closed).
 */
export async function closeHeadApprovalInTx(
  client: Querier,
  tenant: TenantId,
  taskId: string,
): Promise<number> {
  const result = await client.query(
    `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
     VALUES ($1, $2, $3, 1, NULL, $4)
     ON CONFLICT (tenant_id, area, key) DO UPDATE SET
       revision = extension_rows.revision + 1,
       wake = NULL,
       body = EXCLUDED.body
     WHERE extension_rows.body <> EXCLUDED.body`,
    [tenant, APPROVAL_EXTENSION_AREA, taskId, closedHeadApprovalBody()],
  );
  return result.rowCount ?? 0;
}

/** Batch variant for device retirement inside the caller's locked transaction. */
export async function closeHeadApprovalsInTx(
  client: Querier,
  tenant: TenantId,
  taskIds: readonly string[],
): Promise<number> {
  if (taskIds.length === 0) return 0;
  const result = await client.query(
    `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
     SELECT $1, $2, task_id, 1, NULL, $4
       FROM unnest($3::text[]) AS task_id
     ON CONFLICT (tenant_id, area, key) DO UPDATE SET
       revision = extension_rows.revision + 1,
       wake = NULL,
       body = EXCLUDED.body
     WHERE extension_rows.body <> EXCLUDED.body`,
    [tenant, APPROVAL_EXTENSION_AREA, [...taskIds], closedHeadApprovalBody()],
  );
  return result.rowCount ?? 0;
}

export class PostgresTaskApprovalStore implements TaskApprovalStore {
  readonly #pool: Pool;
  readonly #clock: Clock;
  readonly #parseTerminalReceipt: TerminalReceiptParser | undefined;

  constructor(pool: ByokPool, clock: Clock, parseTerminalReceipt?: TerminalReceiptParser) {
    this.#pool = pool;
    this.#clock = clock;
    this.#parseTerminalReceipt = parseTerminalReceipt;
  }

  async awaitApproval(
    tenant: TenantId,
    input: TaskApprovalAwaitInput,
  ): Promise<TaskApprovalInboundResult> {
    validateApprovalAwaitInput(input);
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_OUTBOX_WRITE);
      const taskResult = await client.query<TaskRow>(
        `SELECT ${TASK_SELECT_COLUMNS} FROM task
          WHERE tenant_id = $1 AND task_id = $2 FOR UPDATE`,
        [tenant, input.taskId],
      );
      const taskRow = taskResult.rows[0];
      if (taskRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      const receiptResult = await client.query<{ readonly body: string }>(
        'SELECT body FROM device_request_receipts WHERE tenant_id = $1 AND key = $2',
        [tenant, terminalReceiptKey(input.taskId)],
      );
      const row = await readApprovalRow(client, tenant, input.taskId, true);
      const currentRevision = row?.revision ?? 0;
      const currentBody = parseStoredHeadApprovalBody(row?.body);
      const parser = input.parseTerminalReceipt ?? this.#parseTerminalReceipt;
      const decided = decideStoredApprovalAwait(
        taskRowToAttempt(taskRow),
        receiptResult.rows[0]?.body,
        currentBody,
        currentRevision,
        { ...input, ...(parser === undefined ? {} : { parseTerminalReceipt: parser }) },
        this.#clock.now().toISOString(),
      );
      if (decided.action === 'refuse') {
        await client.query('COMMIT');
        return { outcome: 'refused', refusal: decided.refusal };
      }
      if (decided.action === 'replay') {
        await client.query('COMMIT');
        return {
          outcome: 'replayed',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
        };
      }
      await writeApprovalRow(
        client,
        tenant,
        input.taskId,
        decided.nextRevision,
        JSON.stringify(decided.nextBody),
      );
      await client.query('COMMIT');
      return {
        outcome: 'committed',
        record: toTaskApprovalRecord(tenant, input.taskId, decided.nextRevision, decided.nextBody),
      };
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async resolveLocal(
    tenant: TenantId,
    input: TaskApprovalResolveLocalInput,
  ): Promise<TaskApprovalInboundResult> {
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_OUTBOX_WRITE);
      const taskResult = await client.query<TaskRow>(
        `SELECT ${TASK_SELECT_COLUMNS} FROM task
          WHERE tenant_id = $1 AND task_id = $2 FOR UPDATE`,
        [tenant, input.taskId],
      );
      const taskRow = taskResult.rows[0];
      if (taskRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      const receiptResult = await client.query<{ readonly body: string }>(
        'SELECT body FROM device_request_receipts WHERE tenant_id = $1 AND key = $2',
        [tenant, terminalReceiptKey(input.taskId)],
      );
      const row = await readApprovalRow(client, tenant, input.taskId, true);
      const currentRevision = row?.revision ?? 0;
      const currentBody = parseStoredHeadApprovalBody(row?.body);
      const parser = input.parseTerminalReceipt ?? this.#parseTerminalReceipt;
      const decided = decideStoredApprovalResolveLocal(
        taskRowToAttempt(taskRow),
        receiptResult.rows[0]?.body,
        currentBody,
        currentRevision,
        { ...input, ...(parser === undefined ? {} : { parseTerminalReceipt: parser }) },
      );
      if (decided.action === 'refuse') {
        await client.query('COMMIT');
        return { outcome: 'refused', refusal: decided.refusal };
      }
      if (decided.action === 'replay') {
        await client.query('COMMIT');
        return {
          outcome: 'replayed',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
        };
      }
      await writeApprovalRow(
        client,
        tenant,
        input.taskId,
        decided.nextRevision,
        JSON.stringify(decided.nextBody),
      );
      await client.query('COMMIT');
      return {
        outcome: 'committed',
        record: toTaskApprovalRecord(tenant, input.taskId, decided.nextRevision, decided.nextBody),
      };
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async decide(tenant: TenantId, input: TaskApprovalDecideInput): Promise<TaskApprovalDecideResult> {
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_OUTBOX_WRITE);
      const taskResult = await client.query<TaskRow>(
        `SELECT ${TASK_SELECT_COLUMNS} FROM task
          WHERE tenant_id = $1 AND task_id = $2 FOR UPDATE`,
        [tenant, input.taskId],
      );
      const taskRow = taskResult.rows[0];
      if (taskRow === undefined) {
        await client.query('ROLLBACK');
        return { outcome: 'not_found' };
      }
      const attempt = taskRowToAttempt(taskRow);
      const receiptResult = await client.query<{ readonly body: string }>(
        'SELECT body FROM device_request_receipts WHERE tenant_id = $1 AND key = $2',
        [tenant, terminalReceiptKey(input.taskId)],
      );
      const row = await readApprovalRow(client, tenant, input.taskId, true);
      const currentRevision = row?.revision ?? 0;
      const currentBody = parseStoredHeadApprovalBody(row?.body);
      const parser = input.parseTerminalReceipt ?? this.#parseTerminalReceipt;
      const now = this.#clock.now().toISOString();
      const plan = await planStoredApprovalDecide(
        attempt,
        receiptResult.rows[0]?.body,
        currentBody,
        currentRevision,
        { ...input, ...(parser === undefined ? {} : { parseTerminalReceipt: parser }) },
        now,
      );
      if (plan.action === 'refuse') {
        await client.query('COMMIT');
        return { outcome: 'refused', refusal: plan.refusal };
      }
      if (plan.action === 'stale') {
        await client.query('COMMIT');
        return {
          outcome: 'stale',
          requestedApprovalId: plan.requestedApprovalId,
          currentApprovalId: plan.currentApprovalId,
        };
      }
      if (plan.action === 'replay_local') {
        await client.query('COMMIT');
        return {
          outcome: 'replayed_local',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
        };
      }
      const targetDeviceId = attempt.ownerDeviceId ?? attempt.deviceId;
      if (plan.action === 'replay_host') {
        const replayed = await client.query<OutboxRow>(
          `SELECT ${OUTBOX_COLUMNS} FROM outbox
            WHERE tenant_id = $1 AND device_id = $2 AND message_id = $3`,
          [tenant, targetDeviceId, plan.messageId],
        );
        const existingRow = replayed.rows[0];
        await client.query('COMMIT');
        return {
          outcome: 'replayed',
          record: toTaskApprovalRecord(tenant, input.taskId, currentRevision, currentBody),
          ...(existingRow === undefined ? {} : { message: toMailboxMessage(existingRow) }),
        };
      }

      const written = await insertOutboxRow(client, tenant, {
        deviceId: targetDeviceId,
        messageId: plan.messageId,
        admission: 'limited',
        now,
        materialize: (seq) => input.materialize(seq, plan.messageId, plan.approvalId, plan.verdict),
      });
      await writeApprovalRow(
        client,
        tenant,
        input.taskId,
        plan.nextRevision,
        JSON.stringify(plan.nextBody),
      );
      await client.query('COMMIT');
      return {
        outcome: 'committed',
        record: toTaskApprovalRecord(tenant, input.taskId, plan.nextRevision, plan.nextBody),
        message: toMailboxMessage(written.row),
      };
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async read(tenant: TenantId, taskId: string): Promise<TaskApprovalRecord | undefined> {
    const row = await readApprovalRow(this.#pool, tenant, taskId, false);
    if (row === undefined) return undefined;
    return toTaskApprovalRecord(tenant, taskId, row.revision, parseStoredHeadApprovalBody(row.body));
  }
}
