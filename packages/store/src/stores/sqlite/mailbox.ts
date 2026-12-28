import {
  ByokCoreError,
  type CollectExpiredResult,
  type ContentHash,
  CoreConflictError,
  type TenantId,
  assertCollectExpiredInput,
} from '@byok-sdk/kernel';
import { assertCanonicalTimestamp } from '@byok-sdk/kernel/internal';
import {
  type MailboxAdvanceCursorInput,
  type MailboxAppendInput,
  type MailboxCloseStreamInput,
  type MailboxCollectExpiredInput,
  type MailboxCursorState,
  type MailboxExpirePendingInput,
  type MailboxMessage,
  type MailboxPage,
  type MailboxReadQuery,
  type MailboxRecordDeliveryInput,
  type MailboxReopenStreamInput,
  type MailboxStore,
  type MailboxStreamCloseCause,
  MailboxStreamClosedError,
  type MailboxUsage,
} from '../../mailbox.js';
import type { QuotaStore } from '../../quota.js';
import type { Clock } from '../../stores.js';
import type { DatabaseSync } from 'node:sqlite';
import type { SqliteCoordinator } from './coordinator.js';
import { closeMailboxStream, expirePendingMailbox, reopenMailboxStream } from './task-retirement.js';

const DEFAULT_MAILBOX_READ_LIMIT = 50;

export interface MailboxRow extends Record<string, unknown> {
  tenant_id: string;
  device_id: string;
  seq: number;
  message_id: string;
  body: string;
  body_hash: string;
  byte_size: string;
  state: 'pending' | 'acked' | 'expired';
  appended_at: string;
}

export function mailboxMessage(row: MailboxRow): MailboxMessage {
  return {
    tenantId: row.tenant_id as TenantId,
    deviceId: row.device_id,
    seq: Number(row.seq),
    messageId: row.message_id,
    body: row.body,
    bodyHash: row.body_hash as ContentHash,
    byteSize: BigInt(row.byte_size),
    state: row.state,
    appendedAt: row.appended_at,
  };
}

function ensureMailboxCursor(db: DatabaseSync, clock: Clock, tenant: TenantId, deviceId: string): void {
  if (deviceId.length === 0) {
    throw new ByokCoreError('mailbox_message_not_found', 'Device id must not be empty.');
  }
  db.prepare(
    `INSERT OR IGNORE INTO mailbox_cursor (tenant_id, device_id, updated_at) VALUES (?, ?, ?)`,
  ).run(tenant, deviceId, clock.now().toISOString());
}

function readCursor(db: DatabaseSync, clock: Clock, tenant: TenantId, deviceId: string): MailboxCursorState {
  const row = db.prepare(
    `SELECT delivered_seq, acked_seq, updated_at FROM mailbox_cursor WHERE tenant_id = ? AND device_id = ?`,
  ).get(tenant, deviceId) as { delivered_seq: number; acked_seq: number; updated_at: string } | undefined;
  return row === undefined
    ? { tenantId: tenant, deviceId, deliveredSeq: 0, ackedSeq: 0, updatedAt: clock.now().toISOString() }
    : {
        tenantId: tenant,
        deviceId,
        deliveredSeq: Number(row.delivered_seq),
        ackedSeq: Number(row.acked_seq),
        updatedAt: row.updated_at,
      };
}

/** The mailbox reads its limit from quota; quota never reads the mailbox. */
export type MailboxQuota = Pick<QuotaStore, 'readEntitlement'>;

/**
 * Mailbox bytes are the retained `pending` rows, so usage is recomputed from
 * the durable table on every read and stays correct across a restart. Acked and
 * dead-lettered rows are retained but hold no quota (#1115). `byte_size` is
 * TEXT; the sum is rendered back to TEXT so it never passes through a JS number.
 */
function mailboxUsedBytes(db: DatabaseSync, tenant: TenantId): bigint {
  const row = db.prepare(
    `SELECT CAST(COALESCE(SUM(CAST(byte_size AS INTEGER)), 0) AS TEXT) AS bytes
       FROM mailbox_message WHERE tenant_id = ? AND state = 'pending'`,
  ).get(tenant) as { bytes: string };
  return BigInt(row.bytes);
}

/**
 * The one SQLite mailbox row writer. It runs inside the coordinator's
 * transaction, which serializes every writer globally, so reading the
 * entitlement, summing and inserting cannot be interleaved by another append.
 */
export async function appendMailbox(
  db: DatabaseSync,
  clock: Clock,
  quota: MailboxQuota,
  tenant: TenantId,
  input: MailboxAppendInput,
): Promise<MailboxMessage> {
  ensureMailboxCursor(db, clock, tenant, input.deviceId);
  // A closed stream refuses before the idempotency read: a retry for a
  // retired device learns of the retirement instead of getting its old row.
  const stream = db.prepare(
    `SELECT closed_cause FROM mailbox_cursor WHERE tenant_id = ? AND device_id = ?`,
  ).get(tenant, input.deviceId) as { closed_cause: MailboxStreamCloseCause | null };
  if (stream.closed_cause !== null) throw new MailboxStreamClosedError(input.deviceId, stream.closed_cause);
  const existing = db.prepare(
    `SELECT * FROM mailbox_message WHERE tenant_id = ? AND device_id = ? AND message_id = ?`,
  ).get(tenant, input.deviceId, input.messageId) as MailboxRow | undefined;
  if (existing !== undefined) return mailboxMessage(existing);
  // Anything but the one exempt class is limited: an unknown admission fails
  // closed instead of skipping the check.
  let limit: bigint | undefined;
  if (input.admission !== 'cancellation') {
    const entitlement = await quota.readEntitlement(tenant);
    if (entitlement === undefined) {
      throw new ByokCoreError(
        'storage_entitlement_missing',
        'No storage entitlement has been issued for this tenant.',
      );
    }
    limit = entitlement.mailboxLimitBytes;
  }
  const cursor = db.prepare(
    `SELECT next_seq FROM mailbox_cursor WHERE tenant_id = ? AND device_id = ?`,
  ).get(tenant, input.deviceId) as { next_seq: number };
  const seq = Number(cursor.next_seq);
  const materialized = await input.materialize(seq);
  if (limit !== undefined) {
    const used = mailboxUsedBytes(db, tenant);
    if (used + materialized.byteSize > limit) {
      throw new ByokCoreError(
        'storage_quota_exceeded',
        `Mailbox would reach ${String(used + materialized.byteSize)} bytes, over the limit of ${String(limit)} bytes.`,
      );
    }
  }
  db.prepare(
    `INSERT INTO mailbox_message
     (tenant_id, device_id, seq, message_id, body, body_hash, byte_size, state, appended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(
    tenant,
    input.deviceId,
    seq,
    input.messageId,
    materialized.body,
    materialized.bodyHash,
    String(materialized.byteSize),
    clock.now().toISOString(),
  );
  db.prepare(
    `UPDATE mailbox_cursor SET next_seq = ? WHERE tenant_id = ? AND device_id = ?`,
  ).run(seq + 1, tenant, input.deviceId);
  return mailboxMessage(db.prepare(
    `SELECT * FROM mailbox_message WHERE tenant_id = ? AND device_id = ? AND seq = ?`,
  ).get(tenant, input.deviceId, seq) as MailboxRow);
}

export class SqliteMailboxStore implements MailboxStore {
  constructor(
    private readonly coordinator: SqliteCoordinator,
    private readonly clock: Clock,
    private readonly quota: MailboxQuota,
  ) {}

  append(tenant: TenantId, input: MailboxAppendInput): Promise<MailboxMessage> {
    return this.coordinator.transaction((db) => appendMailbox(db, this.clock, this.quota, tenant, input));
  }

  readUsage(tenant: TenantId): Promise<MailboxUsage> {
    return this.coordinator.run((db) => ({ bytes: mailboxUsedBytes(db, tenant) }));
  }

  readMessage(tenant: TenantId, input: { readonly deviceId: string; readonly messageId: string }): Promise<MailboxMessage | undefined> {
    return this.coordinator.run((db) => {
      const row = db.prepare('SELECT * FROM mailbox_message WHERE tenant_id = ? AND device_id = ? AND message_id = ?')
        .get(tenant, input.deviceId, input.messageId) as MailboxRow | undefined;
      return row === undefined ? undefined : mailboxMessage(row);
    });
  }

  readAfter(tenant: TenantId, query: MailboxReadQuery): Promise<MailboxPage> {
    return this.coordinator.run((db) => {
      const limit = query.limit ?? DEFAULT_MAILBOX_READ_LIMIT;
      const rows = db.prepare(
        `SELECT * FROM mailbox_message
         WHERE tenant_id = ? AND device_id = ? AND state = 'pending' AND seq > ?
         ORDER BY seq LIMIT ?`,
      ).all(tenant, query.deviceId, query.afterSeq, limit + 1) as unknown as MailboxRow[];
      const page = rows.slice(0, limit).map(mailboxMessage);
      const last = page.at(-1);
      const lost = db.prepare(
        `SELECT MAX(seq) AS lost FROM mailbox_message
         WHERE tenant_id = ? AND device_id = ? AND state = 'expired'`,
      ).get(tenant, query.deviceId) as { lost: number | null };
      return {
        messages: page,
        nextSeq: last?.seq ?? query.afterSeq,
        hasMore: rows.length > limit,
        recoverableFrom: Number(lost.lost ?? 0) + 1,
      };
    });
  }

  recordDelivery(tenant: TenantId, input: MailboxRecordDeliveryInput): Promise<MailboxCursorState> {
    return this.coordinator.run((db) => {
      ensureMailboxCursor(db, this.clock, tenant, input.deviceId);
      db.prepare(
        `UPDATE mailbox_cursor SET delivered_seq = MAX(delivered_seq, ?)
         WHERE tenant_id = ? AND device_id = ?`,
      ).run(input.deliveredSeq, tenant, input.deviceId);
      return readCursor(db, this.clock, tenant, input.deviceId);
    });
  }

  advanceCursor(tenant: TenantId, input: MailboxAdvanceCursorInput): Promise<MailboxCursorState> {
    return this.coordinator.transaction((db) => {
      ensureMailboxCursor(db, this.clock, tenant, input.deviceId);
      const current = readCursor(db, this.clock, tenant, input.deviceId);
      const observedAt = this.clock.now().toISOString();
      if (input.ackedSeq < current.ackedSeq) {
        throw new CoreConflictError(
          'mailbox_cursor_regression',
          `Cursor for device ${input.deviceId} is at ${current.ackedSeq}; refusing to move it back to ${input.ackedSeq}.`,
          current,
          observedAt,
        );
      }
      if (input.ackedSeq > current.deliveredSeq) {
        throw new CoreConflictError(
          'mailbox_cursor_ahead_of_delivery',
          `Cursor for device ${input.deviceId} was delivered through ${current.deliveredSeq}; refusing to acknowledge future cursor ${input.ackedSeq}.`,
          current,
          observedAt,
        );
      }
      db.prepare(
        `UPDATE mailbox_cursor SET acked_seq = ?, updated_at = ? WHERE tenant_id = ? AND device_id = ?`,
      ).run(input.ackedSeq, observedAt, tenant, input.deviceId);
      db.prepare(
        `UPDATE mailbox_message SET state = 'acked'
         WHERE tenant_id = ? AND device_id = ? AND state = 'pending' AND seq <= ?`,
      ).run(tenant, input.deviceId, input.ackedSeq);
      return readCursor(db, this.clock, tenant, input.deviceId);
    });
  }

  readCursor(tenant: TenantId, deviceId: string): Promise<MailboxCursorState> {
    return this.coordinator.run((db) => readCursor(db, this.clock, tenant, deviceId));
  }

  async collectExpired(tenant: TenantId, input: MailboxCollectExpiredInput): Promise<CollectExpiredResult> {
    assertCollectExpiredInput(input);
    assertCanonicalTimestamp(input.ackedBefore, 'ackedBefore');
    assertCanonicalTimestamp(input.expireUnackedBefore, 'expireUnackedBefore');
    assertCanonicalTimestamp(input.reapDeadLettersBefore, 'reapDeadLettersBefore');
    // A dead letter is reapable only below a higher `expired` sibling: the
    // device's highest-seq dead letter is the recoverableFrom floor and stays.
    const reapable = `m.tenant_id = ? AND m.state = 'expired' AND m.appended_at < ?
      AND EXISTS (SELECT 1 FROM mailbox_message h WHERE h.tenant_id = m.tenant_id AND h.device_id = m.device_id
        AND h.state = 'expired' AND h.seq > m.seq)`;
    return this.coordinator.transaction((db) => {
      const deleted = Number(db.prepare(`DELETE FROM mailbox_message WHERE rowid IN
        (SELECT rowid FROM mailbox_message WHERE tenant_id = ? AND state = 'acked' AND appended_at < ? ORDER BY appended_at, rowid LIMIT ?)`)
        .run(tenant, input.ackedBefore, input.limit).changes);
      // Reaped before this call's expiry, so only rows already `expired` qualify.
      const reaped = Number(db.prepare(`DELETE FROM mailbox_message WHERE rowid IN
        (SELECT m.rowid FROM mailbox_message m WHERE ${reapable} ORDER BY m.appended_at, m.rowid LIMIT ?)`)
        .run(tenant, input.reapDeadLettersBefore, input.limit - deleted).changes);
      const remaining = input.limit - deleted - reaped;
      const expired = Number(db.prepare(`UPDATE mailbox_message SET state = 'expired' WHERE rowid IN
        (SELECT rowid FROM mailbox_message WHERE tenant_id = ? AND state = 'pending' AND appended_at < ? ORDER BY appended_at, rowid LIMIT ?)`)
        .run(tenant, input.expireUnackedBefore, remaining).changes);
      const more = db.prepare(`SELECT 1 FROM mailbox_message WHERE tenant_id = ? AND
        ((state = 'acked' AND appended_at < ?) OR (state = 'pending' AND appended_at < ?)) LIMIT 1`)
        .get(tenant, input.ackedBefore, input.expireUnackedBefore) !== undefined
        || db.prepare(`SELECT 1 FROM mailbox_message m WHERE ${reapable} LIMIT 1`)
          .get(tenant, input.reapDeadLettersBefore) !== undefined;
      return { removed: deleted + reaped, expired, releasedBytes: 0n, more };
    });
  }

  expirePending(tenant: TenantId, input: MailboxExpirePendingInput): Promise<{ readonly expired: number }> {
    return this.coordinator.transaction((db) => ({
      expired: expirePendingMailbox(db, tenant, input.deviceId, input.seqs),
    }));
  }

  closeStream(tenant: TenantId, input: MailboxCloseStreamInput): Promise<{ readonly expired: number }> {
    return this.coordinator.transaction((db) => ({
      expired: closeMailboxStream(db, tenant, input.deviceId, input.cause, this.clock.now().toISOString()),
    }));
  }

  reopenStream(tenant: TenantId, input: MailboxReopenStreamInput): Promise<void> {
    return this.coordinator.transaction((db) => reopenMailboxStream(db, tenant, input.deviceId));
  }
}
