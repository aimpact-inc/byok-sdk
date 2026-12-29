/**
 * The Postgres transitions device retirement and task abandonment share.
 *
 * Each runs inside the caller's transaction, which must be opened with
 * `BEGIN_OUTBOX_WRITE`: under READ COMMITTED a guarded `UPDATE` re-checks a row
 * that a concurrent writer committed while it waited, so an attempt or a row
 * that became terminal or acked meanwhile is skipped instead of overwritten.
 *
 * Lock order, the same as cancellation's: task rows (in `task_id` order), then
 * each device's `device_stream` row (in `device_id` order), then the outbox
 * rows. The stream row is the lock every mailbox writer and the ack take before
 * an outbox row, so taking it first means a row appended before this
 * transaction is either expired here or already acked, and an ack never waits
 * on an outbox row this transaction holds while this one waits on its stream.
 * No tenant mailbox lock is taken: expiring only lowers the `pending` sum a
 * limited append is checked against (`outbox-writer.ts`).
 */
import { type TerminalReceiptParser, terminalReceiptKey } from '../attempt-report.js';
import { decideStoredAttempt } from '../attempt-transition.js';
import { TASK_ATTEMPT_UNFINISHED_STATUSES, type TaskAbandonCause } from './ports.js';
import type { TenantId } from '@byok-sdk/kernel';
import type { PoolClient } from 'pg';
import { closeHeadApprovalInTx, closeHeadApprovalsInTx } from './approvals.js';
import { closeDeviceStreams, expirePendingRows, lockDeviceStreams } from './core/outbox-writer.js';
import { TASK_SELECT_COLUMNS, taskRowToAttempt, type TaskRow } from './task-attempts.js';
import { readOutbox } from './task-redaction.js';

type Querier = Pick<PoolClient, 'query'>;

const UNFINISHED = [...TASK_ATTEMPT_UNFINISHED_STATUSES];

/**
 * Device retirement: every unfinished attempt the devices were offered or own,
 * then their streams, closed with the tombstone, and every pending row on them
 * expired (no device will ack it). Callers pass only ids whose row they deleted
 * in this transaction. Settling is a terminal transition, so `archive_after`
 * takes the `terminal_at` instant in the same UPDATE and the task becomes
 * archive work like one a device finished.
 */
export async function retireDevices(
  client: Querier,
  tenant: TenantId,
  deviceIds: readonly string[],
  cause: Extract<TaskAbandonCause, 'device_revoked' | 'device_superseded'>,
  now: string,
  parseTerminalReceipt?: TerminalReceiptParser,
): Promise<void> {
  if (deviceIds.length === 0) return;
  const ids = [...deviceIds].sort();
  const locked = await client.query<TaskRow>(
    `SELECT ${TASK_SELECT_COLUMNS} FROM task
      WHERE tenant_id = $1 AND status = ANY($2::text[])
        AND (device_id = ANY($3::text[]) OR owner_device_id = ANY($3::text[]))
      ORDER BY task_id FOR UPDATE`,
    [tenant, UNFINISHED, ids],
  );
  if (locked.rows.length > 0) {
    const keys = locked.rows.map((row) => terminalReceiptKey(row.task_id));
    const receipts = await client.query<{ readonly key: string; readonly body: string }>(
      `SELECT key, body FROM device_request_receipts
        WHERE tenant_id = $1 AND key = ANY($2::text[])`,
      [tenant, keys],
    );
    const receiptByKey = new Map(receipts.rows.map((row) => [row.key, row.body]));
    const taskIds: string[] = [];
    const statuses: string[] = [];
    const causes: (string | null)[] = [];
    const settlementKinds: (string | null)[] = [];
    for (const row of locked.rows) {
      const decided = decideStoredAttempt(
        taskRowToAttempt(row),
        receiptByKey.get(terminalReceiptKey(row.task_id)),
        { type: 'retire', cause },
        parseTerminalReceipt === undefined ? undefined : { parseTerminalReceipt },
      );
      if (decided.decision === 'commit') {
        taskIds.push(row.task_id);
        statuses.push(decided.status);
        causes.push(decided.terminalCause);
        settlementKinds.push(decided.settlementKind);
      }
    }
    if (taskIds.length > 0) {
      await client.query(
        `UPDATE task AS t
            SET status = u.status,
                terminal_cause = u.terminal_cause,
                settlement_kind = u.settlement_kind,
                terminal_at = COALESCE(t.terminal_at, $6),
                archive_after = COALESCE(t.archive_after, t.terminal_at, $6),
                updated_at = $6
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS u(task_id, status, terminal_cause, settlement_kind)
          WHERE t.tenant_id = $1 AND t.task_id = u.task_id`,
        [tenant, taskIds, statuses, causes, settlementKinds, now],
      );
      await closeHeadApprovalsInTx(client, tenant, taskIds);
      await client.query(
        'DELETE FROM agent_message_draft WHERE tenant_id = $1 AND task_id = ANY($2::text[])',
        [tenant, taskIds],
      );
    }
  }
  await closeDeviceStreams(client, tenant, ids, cause, now);
}

/**
 * Task abandonment for an attempt the caller holds under `FOR UPDATE`: decides
 * retirement via `decideAttempt`, then expires pending rows on target and owner
 * devices that are no longer registered. Returns `true` when the row changed.
 */
export async function abandonTask(
  client: Querier,
  tenant: TenantId,
  task: TaskRow,
  cause: TaskAbandonCause,
  now: string,
  parseTerminalReceipt?: TerminalReceiptParser,
): Promise<boolean> {
  const receipt = await client.query<{ readonly body: string }>(
    `SELECT body FROM device_request_receipts
      WHERE tenant_id = $1 AND key = $2`,
    [tenant, terminalReceiptKey(task.task_id)],
  );
  const decided = decideStoredAttempt(
    taskRowToAttempt(task),
    receipt.rows[0]?.body,
    { type: 'retire', cause },
    parseTerminalReceipt === undefined ? undefined : { parseTerminalReceipt },
  );
  if (decided.decision !== 'commit') return false;
  await client.query(
    `UPDATE task
        SET status = $3, terminal_cause = $4, settlement_kind = $6, terminal_at = COALESCE(terminal_at, $5),
            archive_after = COALESCE(archive_after, terminal_at, $5), updated_at = $5
      WHERE tenant_id = $1 AND task_id = $2`,
    [tenant, task.task_id, decided.status, decided.terminalCause, now, decided.settlementKind],
  );
  await closeHeadApprovalInTx(client, tenant, task.task_id);
  await client.query(
    'DELETE FROM agent_message_draft WHERE tenant_id = $1 AND task_id = $2',
    [tenant, task.task_id],
  );
  const candidates = task.owner_device_id === null || task.owner_device_id === task.device_id
    ? [task.device_id]
    : [task.device_id, task.owner_device_id];
  const registered = await client.query<{ device_id: string }>(
    'SELECT device_id FROM device WHERE tenant_id = $1 AND device_id = ANY($2::text[]) AND NOT revoked',
    [tenant, candidates],
  );
  const live = new Set(registered.rows.map((row) => row.device_id));
  const devices = candidates.filter((deviceId) => !live.has(deviceId));
  if (devices.length === 0) return true;
  await lockDeviceStreams(client, tenant, devices);
  const rows = await readOutbox(client, tenant, task.task_id, task, false, true);
  for (const deviceId of [...devices].sort()) {
    await expirePendingRows(client, tenant, deviceId, rows.filter((row) => row.device_id === deviceId).map((row) => row.seq));
  }
  return true;
}
