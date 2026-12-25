/**
 * Postgres {@link TaskAttemptStore} — the ownership authority the inbound gate
 * reads (N2).
 *
 * `claim` is a single guarded statement: `UPDATE ... WHERE owner_device_id IS
 * NULL RETURNING ...`. Two devices racing the same offer therefore produce one
 * owner, not a last writer. When the guard rejects, the row is re-read and
 * returned as-is, which makes a losing claim (and the winner's own re-claim)
 * idempotent rather than an error — the caller learns who owns the task either
 * way. Ownership never transfers: reassigning an owner is the one operation
 * that would make the gate's cross-device assertion unfalsifiable.
 *
 * Two deliberate no-ops, both about not letting a guessed id leave a trace:
 * `claim` and `recordStatus` on a task this tenant never offered write nothing
 * and return `undefined`.
 */
import {
  ByokCloudError,
  TASK_ATTEMPT_ACTIVE_STATUSES,
  TASK_ATTEMPT_STATUSES,
  assertTaskAttemptListLimit,
  decideStoredAttempt,
  decideStoredRecordStatus,
  terminalReceiptKey,
  type AgentMessageAdmission,
  type TaskAttempt,
  type TaskAttemptCommandInput,
  type TaskAttemptCommandResult,
  type TaskAttemptCounts,
  type TaskAttemptListQuery,
  type TaskAttemptPage,
  type TaskAttemptSettleInput,
  type TaskAttemptSettleResult,
  type TaskAttemptStatus,
  type TaskAttemptStore,
  type TaskOfferAcceptInput,
  type TaskOfferAcceptResult,
  type TerminalReceiptParser,
} from '@byok-sdk/cloud';
import type { Clock, TenantId } from '@byok-sdk/core';
import type { Pool } from 'pg';
import type { ByokPool } from '../pool.js';
import { toMailboxMessage } from './core/mailbox.js';
import { pinValidatedReferenceInTransaction } from './core/objects.js';
import { BEGIN_OUTBOX_WRITE, insertOutboxRow } from './core/outbox-writer.js';

type StoreAgentRef = TaskAttempt['agentRef'];
type StoredClaimedExecutor = NonNullable<TaskAttempt['claimedExecutor']>;
type StoredRuntimeCapabilities = NonNullable<TaskAttempt['claimedRuntimeCapabilities']>;

export interface TaskRow {
  readonly tenant_id: string;
  readonly task_id: string;
  readonly device_id: string;
  // NOT NULL from 0039 on.
  readonly agent_id: string;
  readonly agent_profile_revision: string;
  readonly owner_device_id: string | null;
  readonly status: string;
  readonly terminal_cause: string | null;
  readonly cancel_requested_at: Date | null;
  readonly cancel_reason: string | null;
  readonly cancel_message_id: string | null;
  readonly claimed_harness_id: string | null;
  readonly claimed_runtime_capabilities: StoredRuntimeCapabilities | null;
  readonly offered_at: Date | null;
  readonly claimed_at: Date | null;
  readonly first_output_at: Date | null;
  readonly terminal_at: Date | null;
  readonly archived_at: Date | null;
  readonly updated_at: Date;
}

export const TASK_SELECT_COLUMNS =
  'tenant_id, task_id, device_id, agent_id, agent_profile_revision, owner_device_id, status, terminal_cause, cancel_requested_at, cancel_reason, cancel_message_id, claimed_harness_id, claimed_runtime_capabilities, offered_at, claimed_at, first_output_at, terminal_at, archived_at, updated_at';

interface AgentMessageAdmissionRow {
  readonly message_id: string;
  readonly payload_body: string;
  readonly terminal_body: string | null;
}

const AGENT_MESSAGE_ADMISSION_SELECT_COLUMNS = 'message_id, payload_body, terminal_body';

function admissionRowToRecord(row: AgentMessageAdmissionRow): AgentMessageAdmission {
  return {
    messageId: row.message_id,
    payloadBody: row.payload_body,
    ...(row.terminal_body === null ? {} : { terminalBody: row.terminal_body }),
  };
}

export function taskRowToAttempt(row: TaskRow): TaskAttempt {
  // The one task row mapping (the archive step reads through it too).
  return {
    tenantId: row.tenant_id as TenantId,
    taskId: row.task_id,
    deviceId: row.device_id,
    agentRef: { agentId: row.agent_id, profileRevision: row.agent_profile_revision },
    // `exactOptionalPropertyTypes` is off here, but an explicit absent key is
    // still what the SQLite store produces for an unclaimed attempt, and
    // `toEqual` in the suite treats `undefined` and absent alike only for the
    // former.
    ...(row.owner_device_id === null ? {} : { ownerDeviceId: row.owner_device_id }),
    status: row.status as TaskAttemptStatus,
    ...(row.claimed_harness_id === null ? {} : { claimedExecutor: { id: row.claimed_harness_id } }),
    ...(row.claimed_runtime_capabilities === null
      ? {}
      : { claimedRuntimeCapabilities: row.claimed_runtime_capabilities }),
    ...(row.terminal_cause == null ? {} : { terminalCause: row.terminal_cause }),
    ...(row.cancel_requested_at === null
      ? {}
      : {
          cancellation: {
            requestedAt: row.cancel_requested_at.toISOString(),
            ...(row.cancel_reason === null ? {} : { reason: row.cancel_reason }),
          },
        }),
    ...(row.offered_at === null ? {} : { offeredAt: row.offered_at.toISOString() }),
    ...(row.claimed_at === null ? {} : { claimedAt: row.claimed_at.toISOString() }),
    ...(row.first_output_at === null ? {} : { firstOutputAt: row.first_output_at.toISOString() }),
    ...(row.terminal_at === null ? {} : { terminalAt: row.terminal_at.toISOString() }),
    ...(row.archived_at === null ? {} : { archivedAt: row.archived_at.toISOString() }),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class PostgresTaskAttemptStore implements TaskAttemptStore {
  readonly #pool: Pool;
  readonly #clock: Clock;
  readonly #parseTerminalReceipt: TerminalReceiptParser | undefined;

  constructor(pool: ByokPool, clock: Clock, parseTerminalReceipt?: TerminalReceiptParser) {
    this.#pool = pool;
    this.#clock = clock;
    this.#parseTerminalReceipt = parseTerminalReceipt;
  }

  async acceptOffer(tenant: TenantId, input: TaskOfferAcceptInput): Promise<TaskOfferAcceptResult> {
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_OUTBOX_WRITE);
      // Share-lock the device row when registered so concurrent device
      // revocation/supersession cannot commit between our task insert and
      // stream-close check, stranding an unfinished task on a revoked device.
      await client.query(
        'SELECT 1 FROM device WHERE tenant_id = $1 AND device_id = $2 FOR KEY SHARE',
        [tenant, input.deviceId],
      );
      const now = this.#now();
      const inserted = await client.query<TaskRow>(
        `INSERT INTO task (
           tenant_id, task_id, device_id, agent_id, agent_profile_revision,
           owner_device_id, status, offered_at, updated_at
         )
         SELECT $1, $2, $3, $4, $5, NULL, 'offered', $6, $6
          WHERE NOT EXISTS (SELECT 1 FROM task_agentless_retired WHERE tenant_id = $1 AND task_id = $2)
         ON CONFLICT (tenant_id, task_id) DO NOTHING
         RETURNING ${TASK_SELECT_COLUMNS}`,
        [tenant, input.taskId, input.deviceId, input.agentRef.agentId, input.agentRef.profileRevision, now],
      );
      const created = inserted.rows[0];
      if (created === undefined) {
        const existingResult = await client.query<TaskRow>(
          `SELECT ${TASK_SELECT_COLUMNS} FROM task WHERE tenant_id = $1 AND task_id = $2`,
          [tenant, input.taskId],
        );
        const existing = existingResult.rows[0];
        await client.query('ROLLBACK');
        if (existing === undefined) {
          return { outcome: 'conflict', reason: 'already_exists' };
        }
        const mismatch =
          existing.device_id !== input.deviceId ||
          existing.agent_id !== input.agentRef.agentId ||
          existing.agent_profile_revision !== input.agentRef.profileRevision;
        return {
          outcome: 'conflict',
          reason: mismatch ? 'agent_ref_mismatch' : 'already_exists',
          attempt: taskRowToAttempt(existing),
        };
      }
      if (input.ciphertextRef !== undefined) {
        const pinned = await pinValidatedReferenceInTransaction(
          client,
          tenant,
          input.ciphertextRef,
          input.taskId,
          now,
        );
        if (!pinned) {
          await client.query('ROLLBACK');
          return { outcome: 'invalid_ciphertext' };
        }
      }
      await client.query(
        `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at)
         VALUES ($1, $2, $3, $4)`,
        [tenant, input.offerReceipt.key, input.offerReceipt.body, now],
      );
      if (input.agentMessageOfferReceipt !== undefined) {
        await client.query(
          `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at)
           VALUES ($1, $2, $3, $4)`,
          [tenant, input.agentMessageOfferReceipt.key, input.agentMessageOfferReceipt.body, now],
        );
      }
      const written = await insertOutboxRow(client, tenant, {
        deviceId: input.deviceId,
        messageId: input.messageId,
        admission: 'limited',
        now,
        materialize: input.materialize,
      });
      if (!written.inserted) {
        throw new Error(`Outbox already holds offer message ${input.messageId} for new task ${input.taskId}.`);
      }
      await client.query('COMMIT');
      return {
        outcome: 'accepted',
        attempt: taskRowToAttempt(created),
        message: toMailboxMessage(written.row),
      };
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async reserveAgentOffer(
    tenant: TenantId,
    input: { readonly taskId: string; readonly deviceId: string; readonly agentRef: StoreAgentRef },
  ): Promise<{ readonly attempt: TaskAttempt; readonly created: boolean }> {
    // A task id in task_agentless_retired stays fenced: the same statement refuses it.
    const inserted = await this.#pool.query<TaskRow>(
      `INSERT INTO task (
         tenant_id, task_id, device_id, agent_id, agent_profile_revision,
         owner_device_id, status, offered_at, updated_at
       )
       SELECT $1, $2, $3, $4, $5, NULL, 'offered', $6, $6
        WHERE NOT EXISTS (SELECT 1 FROM task_agentless_retired WHERE tenant_id = $1 AND task_id = $2)
       ON CONFLICT (tenant_id, task_id) DO NOTHING
       RETURNING ${TASK_SELECT_COLUMNS}`,
      [tenant, input.taskId, input.deviceId, input.agentRef.agentId, input.agentRef.profileRevision, this.#now()],
    );
    const created = inserted.rows[0];
    if (created !== undefined) return { attempt: taskRowToAttempt(created), created: true };
    const existing = await this.get(tenant, input.taskId);
    // The insert declines on a conflicting row or a retired id. With no row
    // to read back, the id is a retired one.
    if (existing === undefined) {
      throw new ByokCloudError('agent_task_already_exists', `Task ${input.taskId} was retired without an Agent identity and cannot be enqueued again.`);
    }
    return { attempt: existing, created: false };
  }

  async reserveAgentMessage(
    tenant: TenantId,
    input: { readonly taskId: string; readonly deviceId: string; readonly messageId: string; readonly payloadBody: string },
  ): Promise<'reserved' | 'pending' | 'rejected'> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // The task row is the common serialization point shared with
      // cancellation. Holding it while creating the durable reservation makes
      // one of them the winner before any external consumer is called.
      const selected = await client.query<TaskRow>(
        `SELECT ${TASK_SELECT_COLUMNS} FROM task
          WHERE tenant_id = $1 AND task_id = $2 FOR UPDATE`,
        [tenant, input.taskId],
      );
      const attempt = selected.rows[0];
      // Check the immutable admission only after taking the task lock. A
      // concurrent first reservation may commit immediately before a
      // cancellation; once this waiter owns the lock it must observe that
      // exact pending fact before applying the task's newer lifecycle state.
      const existing = await client.query<{ message_id: string; payload_body: string }>(
        `SELECT message_id, payload_body FROM agent_message_admission
          WHERE tenant_id = $1 AND device_id = $2 AND task_id = $3`,
        [tenant, input.deviceId, input.taskId],
      );
      const admission = existing.rows[0];
      if (admission !== undefined) {
        await client.query('COMMIT');
        return admission.message_id === input.messageId && admission.payload_body === input.payloadBody
          ? 'pending'
          : 'rejected';
      }
      if (
        attempt === undefined ||
        attempt.device_id !== input.deviceId ||
        attempt.cancel_requested_at !== null ||
        !['offered', 'claimed', 'running'].includes(attempt.status)
      ) {
        await client.query('COMMIT');
        return 'rejected';
      }
      const inserted = await client.query<{ payload_body: string }>(
        `INSERT INTO agent_message_admission (
           tenant_id, device_id, task_id, message_id, payload_body
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, device_id, task_id) DO NOTHING
         RETURNING payload_body`,
        [tenant, input.deviceId, input.taskId, input.messageId, input.payloadBody],
      );
      if (inserted.rows[0] !== undefined) {
        // The first output after the claim is stamped in the reservation's own
        // transaction, under the task lock taken above.
        await client.query(
          `UPDATE task SET first_output_at = $3
            WHERE tenant_id = $1 AND task_id = $2 AND owner_device_id IS NOT NULL AND first_output_at IS NULL`,
          [tenant, input.taskId, this.#now()],
        );
        await client.query('COMMIT');
        return 'reserved';
      }
      const raced = await client.query<{ message_id: string; payload_body: string }>(
        `SELECT message_id, payload_body FROM agent_message_admission
          WHERE tenant_id = $1 AND device_id = $2 AND task_id = $3`,
        [tenant, input.deviceId, input.taskId],
      );
      const racedAdmission = raced.rows[0];
      await client.query('COMMIT');
      return racedAdmission?.message_id === input.messageId && racedAdmission.payload_body === input.payloadBody
        ? 'pending'
        : 'rejected';
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async recordFirstOutput(
    tenant: TenantId, input: { readonly taskId: string; readonly deviceId: string },
  ): Promise<TaskAttempt | undefined> {
    const stamped = await this.#pool.query<TaskRow>(
      `UPDATE task SET first_output_at = $4
        WHERE tenant_id = $1 AND task_id = $2 AND device_id = $3
          AND owner_device_id IS NOT NULL AND first_output_at IS NULL
          AND status NOT IN ('complete', 'failed', 'cancelled')
      RETURNING ${TASK_SELECT_COLUMNS}`,
      [tenant, input.taskId, input.deviceId, this.#now()],
    );
    const row = stamped.rows[0];
    return row === undefined ? this.get(tenant, input.taskId) : taskRowToAttempt(row);
  }

  async readTaskAgentMessage(
    tenant: TenantId, input: { readonly taskId: string; readonly deviceId: string },
  ): Promise<AgentMessageAdmission | undefined> {
    const result = await this.#pool.query<AgentMessageAdmissionRow>(
      `SELECT ${AGENT_MESSAGE_ADMISSION_SELECT_COLUMNS}
         FROM agent_message_admission
        WHERE tenant_id = $1 AND device_id = $2 AND task_id = $3`,
      [tenant, input.deviceId, input.taskId],
    );
    return result.rows[0] === undefined ? undefined : admissionRowToRecord(result.rows[0]);
  }

  async readAgentMessage(
    tenant: TenantId,
    input: { readonly taskId: string; readonly deviceId: string; readonly messageId: string; readonly payloadBody: string },
  ): Promise<AgentMessageAdmission | undefined> {
    const result = await this.#pool.query<AgentMessageAdmissionRow>(
      `SELECT ${AGENT_MESSAGE_ADMISSION_SELECT_COLUMNS}
         FROM agent_message_admission
        WHERE tenant_id = $1 AND device_id = $2 AND task_id = $3`,
      [tenant, input.deviceId, input.taskId],
    );
    const row = result.rows[0];
    return row !== undefined && row.message_id === input.messageId && row.payload_body === input.payloadBody
      ? admissionRowToRecord(row)
      : undefined;
  }

  async finalizeAgentMessage(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly deviceId: string;
      readonly messageId: string;
      readonly payloadBody: string;
      readonly terminalBody: string;
    },
  ): Promise<AgentMessageAdmission | undefined> {
    const terminalized = await this.#pool.query<AgentMessageAdmissionRow>(
      `UPDATE agent_message_admission
          SET terminal_body = $6
        WHERE tenant_id = $1 AND device_id = $2 AND task_id = $3
          AND message_id = $4 AND payload_body = $5 AND terminal_body IS NULL
      RETURNING ${AGENT_MESSAGE_ADMISSION_SELECT_COLUMNS}`,
      [tenant, input.deviceId, input.taskId, input.messageId, input.payloadBody, input.terminalBody],
    );
    const row = terminalized.rows[0];
    return row === undefined ? this.readAgentMessage(tenant, input) : admissionRowToRecord(row);
  }

  async get(tenant: TenantId, taskId: string): Promise<TaskAttempt | undefined> {
    const result = await this.#pool.query<TaskRow>(
      `SELECT ${TASK_SELECT_COLUMNS} FROM task WHERE tenant_id = $1 AND task_id = $2`,
      [tenant, taskId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : taskRowToAttempt(row);
  }

  async getMany(tenant: TenantId, taskIds: readonly string[]): Promise<readonly TaskAttempt[]> {
    if (taskIds.length === 0) return [];
    const result = await this.#pool.query<TaskRow>(
      `SELECT ${TASK_SELECT_COLUMNS} FROM task WHERE tenant_id = $1 AND task_id = ANY($2::text[])`,
      [tenant, [...new Set(taskIds)]],
    );
    return result.rows.map(taskRowToAttempt);
  }

  async list(tenant: TenantId, query: TaskAttemptListQuery): Promise<TaskAttemptPage> {
    assertTaskAttemptListLimit(query.limit, query.active);
    // Keyset, not OFFSET: the bound is carried in the WHERE clause, so page N
    // starts after the previous key and an insertion behind it cannot shift
    // the walk. One row over the limit answers "is there more" without another
    // query. The primary key orders the unfiltered walk; an active filter can
    // still scan settled history on Postgres (no stats-specific index yet).
    const result = await this.#pool.query<TaskRow>(
      `SELECT ${TASK_SELECT_COLUMNS}
         FROM task
        WHERE tenant_id = $1 AND ($2::text IS NULL OR task_id > $2)
        ${query.active === true ? 'AND status = ANY($4::text[]) AND cancel_requested_at IS NULL' : ''}
        ORDER BY task_id
        LIMIT $3`,
      [tenant, query.cursor ?? null, query.limit + 1, ...(query.active === true ? [[...TASK_ATTEMPT_ACTIVE_STATUSES]] : [])],
    );
    const rows = result.rows.slice(0, query.limit);
    const attempts = rows.map(taskRowToAttempt);
    const hasMore = result.rows.length > rows.length;
    const last = attempts.at(-1);
    return {
      attempts,
      ...(hasMore && last !== undefined ? { nextCursor: last.taskId } : {}),
    };
  }

  async countByStatus(tenant: TenantId): Promise<TaskAttemptCounts> {
    const result = await this.#pool.query<{ status: string; cancelled: boolean; n: string }>(
      `SELECT status, (cancel_requested_at IS NOT NULL) AS cancelled, count(*)::text AS n
       FROM task WHERE tenant_id = $1 GROUP BY status, (cancel_requested_at IS NOT NULL)`,
      [tenant],
    );
    const byStatus = Object.fromEntries(TASK_ATTEMPT_STATUSES.map((status) => [status, 0])) as Record<TaskAttemptStatus, number>;
    let cancellationRequested = 0;
    for (const row of result.rows) {
      if (!TASK_ATTEMPT_STATUSES.some((status) => status === row.status)) throw new Error('Unknown stored task attempt status');
      const count = Number(row.n);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid task attempt aggregate count');
      if (row.cancelled) cancellationRequested += count;
      else byStatus[row.status as TaskAttemptStatus] += count;
    }
    return { byStatus, cancellationRequested };
  }

  async applyCommand(
    tenant: TenantId,
    input: TaskAttemptCommandInput,
  ): Promise<TaskAttemptCommandResult | undefined> {
    const client = await this.#pool.connect();
    let committed = false;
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
      const receiptResult = await client.query<{ readonly body: string }>(
        `SELECT body FROM device_request_receipts
          WHERE tenant_id = $1 AND key = $2`,
        [tenant, terminalReceiptKey(input.taskId)],
      );
      const receiptBody = receiptResult.rows[0]?.body;
      const parser = input.parseTerminalReceipt ?? this.#parseTerminalReceipt;
      const decisionOptions = {
        ...(parser === undefined ? {} : { parseTerminalReceipt: parser }),
        ...(input.type === 'settle'
          ? {
              proposedTerminalReceiptBody: input.terminalReceiptBody,
              ...(input.terminalCause === undefined ? {} : { installationTerminalCause: input.terminalCause }),
              ...(input.terminalBodySha256 === undefined ? {} : { terminalBodySha256: input.terminalBodySha256 }),
              ...(input.reportSha256 === undefined ? {} : { reportSha256: input.reportSha256 }),
            }
          : {}),
      };
      const decided = decideStoredAttempt(existing, receiptBody, input, decisionOptions);
      if (decided.decision === 'corrupt_receipt') {
        await client.query('COMMIT');
        return { decision: 'corrupt_receipt', attempt: existing };
      }
      if (decided.decision === 'refuse') {
        await client.query('COMMIT');
        return { decision: 'refuse', refusal: decided.refusal, attempt: existing };
      }
      if (decided.decision === 'replay') {
        await client.query('COMMIT');
        return {
          decision: 'replay',
          attempt: existing,
          ...(decided.redacted === true ? { redacted: true as const } : {}),
        };
      }

      const now = this.#now();
      let updated: TaskRow;
      switch (input.type) {
        case 'claim': {
          const result = await client.query<TaskRow>(
            `UPDATE task
                SET owner_device_id = $3,
                    status = 'claimed',
                    claimed_harness_id = $5,
                    claimed_runtime_capabilities = $6::jsonb,
                    claimed_at = $4,
                    updated_at = $4
              WHERE tenant_id = $1 AND task_id = $2
                AND owner_device_id IS NULL
                AND cancel_requested_at IS NULL
                AND status IN ('offered', 'cancel_requested')
            RETURNING ${TASK_SELECT_COLUMNS}`,
            [
              tenant,
              input.taskId,
              input.by,
              now,
              input.executor,
              input.capabilities === undefined ? null : JSON.stringify(input.capabilities),
            ],
          );
          if (result.rows[0] === undefined) {
            await client.query('COMMIT');
            return { decision: 'refuse', refusal: 'AlreadyClaimed', attempt: existing };
          }
          updated = result.rows[0];
          break;
        }
        case 'start': {
          const result = await client.query<TaskRow>(
            `UPDATE task
                SET status = 'running',
                    updated_at = $3
              WHERE tenant_id = $1 AND task_id = $2
            RETURNING ${TASK_SELECT_COLUMNS}`,
            [tenant, input.taskId, now],
          );
          updated = result.rows[0]!;
          break;
        }
        case 'settle': {
          const inserted = await client.query<{ readonly key: string }>(
            `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (tenant_id, key) DO NOTHING
             RETURNING key`,
            [tenant, terminalReceiptKey(input.taskId), input.terminalReceiptBody, now],
          );
          let effective = decided;
          if (receiptBody === undefined && inserted.rows.length === 0) {
            // A concurrent writer committed a receipt (or tombstone) between our
            // read and INSERT. Re-read and re-decide under the still-held task
            // lock before updating the task row.
            const winning = await client.query<{ readonly body: string }>(
              `SELECT body FROM device_request_receipts
                WHERE tenant_id = $1 AND key = $2`,
              [tenant, terminalReceiptKey(input.taskId)],
            );
            const winningBody = winning.rows[0]?.body;
            if (winningBody === undefined) {
              await client.query('COMMIT');
              return { decision: 'corrupt_receipt', attempt: existing };
            }
            const redecided = decideStoredAttempt(existing, winningBody, input, decisionOptions);
            if (redecided.decision === 'corrupt_receipt') {
              await client.query('COMMIT');
              return { decision: 'corrupt_receipt', attempt: existing };
            }
            if (redecided.decision === 'refuse') {
              await client.query('COMMIT');
              return { decision: 'refuse', refusal: redecided.refusal, attempt: existing };
            }
            if (redecided.decision === 'replay') {
              await client.query('COMMIT');
              return {
                decision: 'replay',
                attempt: existing,
                ...(redecided.redacted === true ? { redacted: true as const } : {}),
              };
            }
            effective = redecided;
          }
          const wroteNewReceipt = receiptBody === undefined && inserted.rows.length === 1;
          if (wroteNewReceipt && input.ciphertextRef !== undefined) {
            const pinned = await pinValidatedReferenceInTransaction(
              client,
              tenant,
              input.ciphertextRef,
              input.taskId,
              now,
            );
            if (!pinned) {
              await client.query('ROLLBACK');
              return { decision: 'invalid_ciphertext', attempt: existing };
            }
          }
          const result = await client.query<TaskRow>(
            `UPDATE task
                SET status = $3,
                    terminal_cause = $4,
                    terminal_at = COALESCE(terminal_at, $5),
                    archive_after = COALESCE(archive_after, terminal_at, $5),
                    updated_at = $5
              WHERE tenant_id = $1 AND task_id = $2
            RETURNING ${TASK_SELECT_COLUMNS}`,
            [tenant, input.taskId, effective.status, effective.terminalCause, now],
          );
          await client.query(
            'DELETE FROM agent_message_draft WHERE tenant_id = $1 AND task_id = $2',
            [tenant, input.taskId],
          );
          updated = result.rows[0]!;
          break;
        }
      }
      await client.query('COMMIT');
      committed = true;
      if (input.type === 'settle') {
        // Post-commit Dekker barrier: an in-tx 0-row DELETE takes no gap lock
        // under READ COMMITTED, so a concurrent `agent.message.draft` that
        // applied and checked the receipt before COMMIT could survive without
        // this post-commit sweep (`T_commit < T_delete_post`).
        await client.query(
          'DELETE FROM agent_message_draft WHERE tenant_id = $1 AND task_id = $2',
          [tenant, input.taskId],
        );
      }
      return { decision: 'commit', attempt: taskRowToAttempt(updated) };
    } catch (cause) {
      if (!committed) await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  settleAttempt(
    tenant: TenantId,
    input: TaskAttemptSettleInput,
  ): Promise<TaskAttemptSettleResult | undefined> {
    return this.applyCommand(tenant, { ...input, type: 'settle' });
  }

  async claim(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly deviceId: string;
      readonly executor: StoredClaimedExecutor;
      readonly capabilities?: StoredRuntimeCapabilities;
    },
  ): Promise<TaskAttempt | undefined> {
    const result = await this.applyCommand(tenant, {
      taskId: input.taskId,
      type: 'claim',
      by: input.deviceId,
      executor: input.executor.id,
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
    });
    return result?.attempt;
  }

  async recordStatus(
    tenant: TenantId,
    input: {
      readonly taskId: string;
      readonly status: TaskAttemptStatus;
      readonly agentRef: StoreAgentRef;
      readonly terminalCause?: string;
      readonly parseTerminalReceipt?: TerminalReceiptParser;
    },
  ): Promise<TaskAttempt | undefined> {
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
      const receiptResult = await client.query<{ readonly body: string }>(
        `SELECT body FROM device_request_receipts
          WHERE tenant_id = $1 AND key = $2`,
        [tenant, terminalReceiptKey(input.taskId)],
      );
      const parser = input.parseTerminalReceipt ?? this.#parseTerminalReceipt;
      const decided = decideStoredRecordStatus(existing, receiptResult.rows[0]?.body, {
        status: input.status,
        agentRef: input.agentRef,
        ...(input.terminalCause === undefined ? {} : { terminalCause: input.terminalCause }),
        ...(parser === undefined ? {} : { parseTerminalReceipt: parser }),
      });
      if (decided.decision === 'noop') {
        await client.query('COMMIT');
        return existing;
      }
      const now = this.#now();
      const updated = await client.query<TaskRow>(
        `UPDATE task
            SET status = $3,
                terminal_cause = $4,
                terminal_at = CASE WHEN $3 IN ('complete', 'failed', 'cancelled') THEN COALESCE(terminal_at, $5) ELSE terminal_at END,
                archive_after = CASE WHEN $3 IN ('complete', 'failed', 'cancelled') THEN COALESCE(archive_after, terminal_at, $5) ELSE archive_after END,
                updated_at = $5
          WHERE tenant_id = $1 AND task_id = $2
        RETURNING ${TASK_SELECT_COLUMNS}`,
        [tenant, input.taskId, decided.status, decided.terminalCause, now],
      );
      await client.query('COMMIT');
      return taskRowToAttempt(updated.rows[0]!);
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}
