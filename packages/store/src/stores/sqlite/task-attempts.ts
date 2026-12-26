import { type TerminalReceiptParser, terminalReceiptKey } from '../../attempt-report.js';
import { decideStoredAttempt, decideStoredRecordStatus } from '../../attempt-transition.js';
import { assertTaskAttemptListLimit } from '../../coordination.js';
import {
  type AgentMessageAdmission,
  TASK_ATTEMPT_ACTIVE_STATUSES,
  TASK_ATTEMPT_STATUSES,
  type TaskAttempt,
  type TaskAttemptCommandInput,
  type TaskAttemptCommandResult,
  type TaskAttemptCounts,
  type TaskAttemptListQuery,
  type TaskAttemptPage,
  type TaskAttemptSettleInput,
  type TaskAttemptSettleResult,
  type TaskAttemptSettlementKind,
  type TaskAttemptStatus,
  type TaskAttemptStore,
  type TaskOfferAcceptInput,
  type TaskOfferAcceptResult,
} from '../ports.js';
import type { TenantId } from '@byok-sdk/kernel';
import type { Clock } from '../../stores.js';
import type { DatabaseSync } from 'node:sqlite';
import { closeHeadApprovalInTx } from './approvals.js';
import type { SqliteCoordinator } from './coordinator.js';
import { appendMailbox, type MailboxQuota } from './mailbox.js';
import { pinValidatedReferenceInTransaction } from './objects.js';

/** Internal sentinel used inside `coordinator.transaction` to force SQLite ROLLBACK while returning a typed refusal. */
class RollbackOutcome<T> {
  constructor(readonly outcome: T) {}
}

type StoreAgentRef = TaskAttempt['agentRef'];
type StoredClaimedExecutor = NonNullable<TaskAttempt['claimedExecutor']>;
type StoredRuntimeCapabilities = NonNullable<TaskAttempt['claimedRuntimeCapabilities']>;

interface TaskRow extends Record<string, unknown> {
  tenant_id: string;
  task_id: string;
  device_id: string;
  agent_ref_json: string;
  owner_device_id: string | null;
  claimed_harness_id: string | null;
  claimed_runtime_capabilities_json: string | null;
  status: string;
  terminal_cause: string | null;
  settlement_kind: string | null;
  cancellation_requested_at: string | null;
  cancellation_reason: string | null;
  cancellation_message_id: string | null;
  offered_at: string | null;
  claimed_at: string | null;
  first_output_at: string | null;
  terminal_at: string | null;
  archived_at: string | null;
  updated_at: string;
}

function taskRow(row: TaskRow): TaskAttempt {
  return {
    tenantId: row.tenant_id as TenantId,
    taskId: row.task_id,
    deviceId: row.device_id,
    agentRef: JSON.parse(row.agent_ref_json) as StoreAgentRef,
    ...(row.owner_device_id === null ? {} : { ownerDeviceId: row.owner_device_id }),
    ...(row.claimed_harness_id === null ? {} : { claimedExecutor: { id: row.claimed_harness_id } }),
    ...(row.claimed_runtime_capabilities_json === null
      ? {}
      : { claimedRuntimeCapabilities: JSON.parse(row.claimed_runtime_capabilities_json) as StoredRuntimeCapabilities }),
    status: row.status as TaskAttemptStatus,
    ...(row.terminal_cause === null ? {} : { terminalCause: row.terminal_cause }),
    ...(row.settlement_kind === null ? {} : { settlementKind: row.settlement_kind as TaskAttemptSettlementKind }),
    ...(row.cancellation_requested_at === null
      ? {}
      : {
          cancellation: {
            requestedAt: row.cancellation_requested_at,
            ...(row.cancellation_reason === null ? {} : { reason: row.cancellation_reason }),
          },
        }),
    ...(row.offered_at === null ? {} : { offeredAt: row.offered_at }),
    ...(row.claimed_at === null ? {} : { claimedAt: row.claimed_at }),
    ...(row.first_output_at === null ? {} : { firstOutputAt: row.first_output_at }),
    ...(row.terminal_at === null ? {} : { terminalAt: row.terminal_at }),
    ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
    updatedAt: row.updated_at,
  };
}

export function readTask(db: DatabaseSync, tenant: TenantId, taskId: string): TaskAttempt | undefined {
  const row = db.prepare('SELECT * FROM task_attempt WHERE tenant_id = ? AND task_id = ?').get(tenant, taskId) as
    | TaskRow
    | undefined;
  return row === undefined ? undefined : taskRow(row);
}

export function readTerminalReceiptBody(db: DatabaseSync, tenant: TenantId, taskId: string): string | undefined {
  const row = db.prepare('SELECT body FROM request_receipt WHERE tenant_id = ? AND key = ?')
    .get(tenant, terminalReceiptKey(taskId)) as { body: string } | undefined;
  return row?.body;
}

export class SqliteTaskAttemptStore implements TaskAttemptStore {
  readonly #deleteAgentMessageDraft: ((tenant: TenantId, taskId: string) => void) | undefined;

  constructor(
    private readonly coordinator: SqliteCoordinator,
    private readonly clock: Clock,
    private readonly quota: MailboxQuota,
    private readonly parseTerminalReceipt?: TerminalReceiptParser,
    deleteAgentMessageDraft?: (tenant: TenantId, taskId: string) => void,
  ) {
    this.#deleteAgentMessageDraft = deleteAgentMessageDraft;
  }

  async acceptOffer(tenant: TenantId, input: TaskOfferAcceptInput): Promise<TaskOfferAcceptResult> {
    try {
      return await this.coordinator.transaction(async (db): Promise<TaskOfferAcceptResult> => {
        const now = this.#now();
        const inserted = db.prepare(
          `INSERT OR IGNORE INTO task_attempt
           (tenant_id, task_id, device_id, agent_ref_json, status, offered_at, updated_at)
           VALUES (?, ?, ?, ?, 'offered', ?, ?)`,
        ).run(tenant, input.taskId, input.deviceId, JSON.stringify(input.agentRef), now, now);
        if (Number(inserted.changes) === 0) {
          const existing = readTask(db, tenant, input.taskId)!;
          const mismatch =
            existing.deviceId !== input.deviceId ||
            existing.agentRef.agentId !== input.agentRef.agentId ||
            existing.agentRef.profileRevision !== input.agentRef.profileRevision;
          throw new RollbackOutcome<TaskOfferAcceptResult>({
            outcome: 'conflict',
            reason: mismatch ? 'agent_ref_mismatch' : 'already_exists',
            attempt: existing,
          });
        }
        if (
          input.ciphertextRef !== undefined &&
          !pinValidatedReferenceInTransaction(db, tenant, input.ciphertextRef, input.taskId, now)
        ) {
          throw new RollbackOutcome<TaskOfferAcceptResult>({ outcome: 'invalid_ciphertext' });
        }
        db.prepare(
          `INSERT INTO request_receipt (tenant_id, key, body, recorded_at) VALUES (?, ?, ?, ?)`,
        ).run(tenant, input.offerReceipt.key, input.offerReceipt.body, now);
        if (input.agentMessageOfferReceipt !== undefined) {
          db.prepare(
            `INSERT INTO request_receipt (tenant_id, key, body, recorded_at) VALUES (?, ?, ?, ?)`,
          ).run(tenant, input.agentMessageOfferReceipt.key, input.agentMessageOfferReceipt.body, now);
        }
        const existed = db.prepare(
          `SELECT 1 FROM mailbox_message WHERE tenant_id = ? AND device_id = ? AND message_id = ?`,
        ).get(tenant, input.deviceId, input.messageId) !== undefined;
        const message = await appendMailbox(db, this.clock, this.quota, tenant, {
          admission: 'limited',
          deviceId: input.deviceId,
          messageId: input.messageId,
          materialize: input.materialize,
        });
        if (existed) {
          throw new Error(`Mailbox already holds offer message ${input.messageId} for new task ${input.taskId}.`);
        }
        return { outcome: 'accepted', attempt: readTask(db, tenant, input.taskId)!, message };
      });
    } catch (error) {
      if (error instanceof RollbackOutcome) return error.outcome as TaskOfferAcceptResult;
      throw error;
    }
  }

  reserveAgentOffer(
    tenant: TenantId,
    input: { taskId: string; deviceId: string; agentRef: StoreAgentRef },
  ): Promise<{ attempt: TaskAttempt; created: boolean }> {
    return this.coordinator.run((db) => {
      const now = this.#now();
      const result = db.prepare(
        `INSERT OR IGNORE INTO task_attempt
         (tenant_id, task_id, device_id, agent_ref_json, status, offered_at, updated_at)
         VALUES (?, ?, ?, ?, 'offered', ?, ?)`,
      ).run(tenant, input.taskId, input.deviceId, JSON.stringify(input.agentRef), now, now);
      return { attempt: readTask(db, tenant, input.taskId)!, created: Number(result.changes) === 1 };
    });
  }

  reserveAgentMessage(
    tenant: TenantId,
    input: { taskId: string; deviceId: string; messageId: string; payloadBody: string },
  ): Promise<'reserved' | 'pending' | 'rejected'> {
    return this.coordinator.transaction((db) => {
      const attempt = readTask(db, tenant, input.taskId);
      if (attempt === undefined || attempt.deviceId !== input.deviceId) return 'rejected';
      const existing = db.prepare(
        'SELECT message_id, payload_body FROM agent_message_admission WHERE tenant_id = ? AND task_id = ?',
      ).get(tenant, input.taskId) as { message_id: string; payload_body: string } | undefined;
      if (existing !== undefined) {
        return existing.message_id === input.messageId && existing.payload_body === input.payloadBody
          ? 'pending'
          : 'rejected';
      }
      // The shared coordinator serializes cancellation and admission. An
      // existing exact message can reconcile its product outcome after the
      // task changes state; only a new reservation needs a live task.
      if (
        attempt.cancellation !== undefined ||
        !['offered', 'claimed', 'running'].includes(attempt.status)
      ) return 'rejected';
      db.prepare(
        `INSERT INTO agent_message_admission (tenant_id, task_id, message_id, payload_body)
         VALUES (?, ?, ?, ?)`,
      ).run(tenant, input.taskId, input.messageId, input.payloadBody);
      // The first output after the claim lands in the reservation's transaction.
      db.prepare(
        `UPDATE task_attempt SET first_output_at = ?
         WHERE tenant_id = ? AND task_id = ? AND owner_device_id IS NOT NULL AND first_output_at IS NULL`,
      ).run(this.#now(), tenant, input.taskId);
      return 'reserved';
    });
  }

  recordFirstOutput(tenant: TenantId, input: { taskId: string; deviceId: string }): Promise<TaskAttempt | undefined> {
    return this.coordinator.run((db) => {
      db.prepare(
        `UPDATE task_attempt SET first_output_at = ?
         WHERE tenant_id = ? AND task_id = ? AND device_id = ? AND owner_device_id IS NOT NULL AND first_output_at IS NULL
           AND status NOT IN ('complete', 'failed', 'cancelled')`,
      ).run(this.#now(), tenant, input.taskId, input.deviceId);
      return readTask(db, tenant, input.taskId);
    });
  }

  readTaskAgentMessage(
    tenant: TenantId, input: { taskId: string; deviceId: string },
  ): Promise<AgentMessageAdmission | undefined> {
    return this.coordinator.run((db) => {
      if (readTask(db, tenant, input.taskId)?.deviceId !== input.deviceId) return undefined;
      const row = db.prepare(
        `SELECT message_id, payload_body, terminal_body FROM agent_message_admission
         WHERE tenant_id = ? AND task_id = ?`,
      ).get(tenant, input.taskId) as { message_id: string; payload_body: string; terminal_body: string | null } | undefined;
      return row === undefined ? undefined : { messageId: row.message_id, payloadBody: row.payload_body,
        ...(row.terminal_body === null ? {} : { terminalBody: row.terminal_body }) };
    });
  }

  readAgentMessage(
    tenant: TenantId,
    input: { taskId: string; deviceId: string; messageId: string; payloadBody: string },
  ): Promise<AgentMessageAdmission | undefined> {
    return this.coordinator.run((db) => {
      const attempt = readTask(db, tenant, input.taskId);
      if (attempt?.deviceId !== input.deviceId) return undefined;
      const row = db.prepare(
        `SELECT message_id, payload_body, terminal_body FROM agent_message_admission
         WHERE tenant_id = ? AND task_id = ? AND message_id = ? AND payload_body = ?`,
      ).get(tenant, input.taskId, input.messageId, input.payloadBody) as
        | { message_id: string; payload_body: string; terminal_body: string | null }
        | undefined;
      return row === undefined
        ? undefined
        : {
            messageId: row.message_id,
            payloadBody: row.payload_body,
            ...(row.terminal_body === null ? {} : { terminalBody: row.terminal_body }),
          };
    });
  }

  finalizeAgentMessage(
    tenant: TenantId,
    input: { taskId: string; deviceId: string; messageId: string; payloadBody: string; terminalBody: string },
  ): Promise<AgentMessageAdmission | undefined> {
    return this.coordinator.run((db) => {
      const attempt = readTask(db, tenant, input.taskId);
      if (attempt?.deviceId !== input.deviceId) return undefined;
      db.prepare(
        `UPDATE agent_message_admission SET terminal_body = ?
         WHERE tenant_id = ? AND task_id = ? AND message_id = ? AND payload_body = ? AND terminal_body IS NULL`,
      ).run(input.terminalBody, tenant, input.taskId, input.messageId, input.payloadBody);
      const row = db.prepare(
        `SELECT message_id, payload_body, terminal_body FROM agent_message_admission
         WHERE tenant_id = ? AND task_id = ? AND message_id = ? AND payload_body = ?`,
      ).get(tenant, input.taskId, input.messageId, input.payloadBody) as
        | { message_id: string; payload_body: string; terminal_body: string | null }
        | undefined;
      return row === undefined
        ? undefined
        : {
            messageId: row.message_id,
            payloadBody: row.payload_body,
            ...(row.terminal_body === null ? {} : { terminalBody: row.terminal_body }),
          };
    });
  }

  get(tenant: TenantId, taskId: string): Promise<TaskAttempt | undefined> {
    return this.coordinator.run((db) => readTask(db, tenant, taskId));
  }

  getMany(tenant: TenantId, taskIds: readonly string[]): Promise<readonly TaskAttempt[]> {
    return this.coordinator.run((db) => taskIds.flatMap((taskId) => {
      const attempt = readTask(db, tenant, taskId);
      return attempt === undefined ? [] : [attempt];
    }));
  }

  async list(tenant: TenantId, query: TaskAttemptListQuery): Promise<TaskAttemptPage> {
    assertTaskAttemptListLimit(query.limit, query.active);
    return this.coordinator.run((db) => {
      const rows = db.prepare(
        `SELECT * FROM task_attempt ${query.active === true ? 'INDEXED BY task_attempt_status_idx' : ''}
         WHERE tenant_id = ? ${query.active === true ? `AND status IN (${TASK_ATTEMPT_ACTIVE_STATUSES.map(() => '?').join(', ')}) AND cancellation_requested_at IS NULL` : ''} AND task_id > ?
         ORDER BY task_id COLLATE BINARY LIMIT ?`,
      ).all(tenant, ...(query.active === true ? TASK_ATTEMPT_ACTIVE_STATUSES : []), query.cursor ?? '', query.limit + 1) as unknown as TaskRow[];
      const hasMore = rows.length > query.limit;
      const attempts = rows.slice(0, query.limit).map(taskRow);
      const last = attempts.at(-1);
      return { attempts, ...(hasMore && last !== undefined ? { nextCursor: last.taskId } : {}) };
    });
  }

  countByStatus(tenant: TenantId): Promise<TaskAttemptCounts> {
    return this.coordinator.run((db) => {
      const rows = db.prepare(
        `SELECT status, cancellation_requested_at IS NOT NULL AS cancelled, COUNT(*) AS n
         FROM task_attempt WHERE tenant_id = ? GROUP BY status, cancelled`,
      ).all(tenant) as unknown as { status: string; cancelled: number; n: number }[];
      const byStatus = Object.fromEntries(TASK_ATTEMPT_STATUSES.map((status) => [status, 0])) as Record<TaskAttemptStatus, number>;
      let cancellationRequested = 0;
      for (const row of rows) {
        if (!TASK_ATTEMPT_STATUSES.some((status) => status === row.status)) throw new Error('Unknown stored task attempt status');
        if (!Number.isSafeInteger(row.n) || row.n < 0) throw new Error('Invalid task attempt aggregate count');
        if (row.cancelled === 1) cancellationRequested += row.n;
        else byStatus[row.status as TaskAttemptStatus] += row.n;
      }
      return { byStatus, cancellationRequested };
    });
  }

  async applyCommand(
    tenant: TenantId,
    input: TaskAttemptCommandInput,
  ): Promise<TaskAttemptCommandResult | undefined> {
    try {
      return await this.coordinator.transaction(
        (db): TaskAttemptCommandResult | undefined => {
          const existing = readTask(db, tenant, input.taskId);
          if (existing === undefined) return undefined;
          const receiptBody = readTerminalReceiptBody(db, tenant, input.taskId);
          const parser = input.parseTerminalReceipt ?? this.parseTerminalReceipt;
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
          if (decided.decision === 'corrupt_receipt') return { decision: 'corrupt_receipt', attempt: existing };
          if (decided.decision === 'refuse') return { decision: 'refuse', refusal: decided.refusal, attempt: existing };
          if (decided.decision === 'replay') {
            return {
              decision: 'replay',
              attempt: existing,
              ...(decided.redacted === true ? { redacted: true as const } : {}),
            };
          }

          const now = this.#now();
          switch (input.type) {
            case 'claim': {
              const updated = db.prepare(
                `UPDATE task_attempt SET owner_device_id = ?, claimed_harness_id = ?, claimed_runtime_capabilities_json = ?,
                  status = 'claimed', claimed_at = ?, updated_at = ?
                 WHERE tenant_id = ? AND task_id = ?
                   AND owner_device_id IS NULL
                   AND cancellation_requested_at IS NULL
                   AND status IN ('offered', 'cancel_requested')`,
              ).run(
                input.by,
                input.executor,
                input.capabilities === undefined ? null : JSON.stringify(input.capabilities),
                now,
                now,
                tenant,
                input.taskId,
              );
              if (Number(updated.changes) === 0) {
                return { decision: 'refuse', refusal: 'AlreadyClaimed', attempt: readTask(db, tenant, input.taskId)! };
              }
              break;
            }
            case 'start':
              db.prepare(
                `UPDATE task_attempt SET status = 'running', updated_at = ?
                 WHERE tenant_id = ? AND task_id = ?`,
              ).run(now, tenant, input.taskId);
              break;
            case 'settle': {
              const inserted = db.prepare(
                `INSERT INTO request_receipt (tenant_id, key, body, recorded_at) VALUES (?, ?, ?, ?)
                 ON CONFLICT (tenant_id, key) DO NOTHING`,
              ).run(tenant, terminalReceiptKey(input.taskId), input.terminalReceiptBody, now);
              let effective = decided;
              if (receiptBody === undefined && Number(inserted.changes) === 0) {
                const winningBody = readTerminalReceiptBody(db, tenant, input.taskId);
                if (winningBody === undefined) return { decision: 'corrupt_receipt', attempt: existing };
                const redecided = decideStoredAttempt(existing, winningBody, input, decisionOptions);
                if (redecided.decision === 'corrupt_receipt') return { decision: 'corrupt_receipt', attempt: existing };
                if (redecided.decision === 'refuse') {
                  return { decision: 'refuse', refusal: redecided.refusal, attempt: existing };
                }
                if (redecided.decision === 'replay') {
                  return {
                    decision: 'replay',
                    attempt: existing,
                    ...(redecided.redacted === true ? { redacted: true as const } : {}),
                  };
                }
                effective = redecided;
              }
              const wroteNewReceipt = receiptBody === undefined && Number(inserted.changes) === 1;
              if (
                wroteNewReceipt &&
                input.ciphertextRef !== undefined &&
                !pinValidatedReferenceInTransaction(db, tenant, input.ciphertextRef, input.taskId, now)
              ) {
                throw new RollbackOutcome<TaskAttemptCommandResult>({
                  decision: 'invalid_ciphertext',
                  attempt: existing,
                });
              }
              db.prepare(
                `UPDATE task_attempt SET status = ?, terminal_cause = ?, settlement_kind = ?, terminal_at = COALESCE(terminal_at, ?),
                   archive_after = COALESCE(archive_after, terminal_at, ?), updated_at = ?
                 WHERE tenant_id = ? AND task_id = ?`,
              ).run(effective.status, effective.terminalCause, effective.settlementKind, now, now, now, tenant, input.taskId);
              closeHeadApprovalInTx(db, tenant, input.taskId);
              break;
            }
          }
          return { decision: 'commit', attempt: readTask(db, tenant, input.taskId)! };
        },
        (result) => {
          if (input.type === 'settle' && result?.decision === 'commit') {
            this.#deleteAgentMessageDraft?.(tenant, input.taskId);
          }
        },
      );
    } catch (error) {
      if (error instanceof RollbackOutcome) return error.outcome as TaskAttemptCommandResult;
      throw error;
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
    input: { taskId: string; deviceId: string; executor: StoredClaimedExecutor; capabilities?: StoredRuntimeCapabilities },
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

  recordStatus(
    tenant: TenantId,
    input: {
      taskId: string;
      status: TaskAttemptStatus;
      agentRef: StoreAgentRef;
      terminalCause?: string;
      parseTerminalReceipt?: TerminalReceiptParser;
    },
  ): Promise<TaskAttempt | undefined> {
    return this.coordinator.transaction((db) => {
      const existing = readTask(db, tenant, input.taskId);
      if (existing === undefined) return undefined;
      const receiptBody = readTerminalReceiptBody(db, tenant, input.taskId);
      const parser = input.parseTerminalReceipt ?? this.parseTerminalReceipt;
      const decided = decideStoredRecordStatus(existing, receiptBody, {
        status: input.status,
        agentRef: input.agentRef,
        ...(input.terminalCause === undefined ? {} : { terminalCause: input.terminalCause }),
        ...(parser === undefined ? {} : { parseTerminalReceipt: parser }),
      });
      if (decided.decision === 'noop') return existing;
      const now = this.#now();
      const terminalAt = ['complete', 'failed', 'cancelled'].includes(decided.status) ? now : null;
      db.prepare(
        `UPDATE task_attempt SET status = ?, terminal_cause = ?, settlement_kind = COALESCE(?, settlement_kind),
           terminal_at = COALESCE(terminal_at, ?),
           archive_after = COALESCE(archive_after, terminal_at, ?), updated_at = ?
         WHERE tenant_id = ? AND task_id = ?`,
      ).run(decided.status, decided.terminalCause, decided.settlementKind, terminalAt, terminalAt, now, tenant, input.taskId);
      if (terminalAt !== null || decided.status === 'cancel_requested') {
        closeHeadApprovalInTx(db, tenant, input.taskId);
      }
      return readTask(db, tenant, input.taskId);
    });
  }

  #now(): string {
    return this.clock.now().toISOString();
  }
}
