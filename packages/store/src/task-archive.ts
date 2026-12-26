/**
 * Host retention for terminal tasks (#1120).
 *
 * A terminal task whose `archive_after` instant is older than the policy's
 * `terminalTaskArchiveMs` is archived: in one store transaction every stored
 * body of the task becomes the redaction tombstone, the task's ephemeral rows
 * and object references go, and `archived_at` is set. What stays is the
 * compact identity fence: the task row and the tombstoned receipts. A replayed
 * body still compares equal to its tombstone and a different body is still a
 * conflict, so every device answer stays what it was. Fences are never
 * deleted; only tenant deletion removes them.
 *
 * The board item lives behind its own port, so its removal follows the
 * transaction. `archived_at` drives it: a task archived but not yet settled is
 * listed again by every later run until its board item is gone.
 */
import type { TenantId } from '@byok-sdk/kernel';
import type { TaskRedactionCodec } from './task-redaction.js';

/** One unit of archive work, listed by {@link TaskArchiveStore.listWork}. */
export interface TaskArchiveWork {
  readonly taskId: string;
  readonly deviceId: string;
  readonly agentRef: { agentId: string; profileRevision: string };
  /** `archive`: not archived yet. `settle`: archived, and its board item may remain. */
  readonly phase: 'archive' | 'settle';
}

export interface TaskArchiveListInput {
  /** Only tasks whose `archive_after` is before this instant are listed for `archive`. */
  readonly archiveBefore: string;
  readonly limit: number;
}

export interface TaskArchiveStoreInput {
  readonly taskId: string;
  /** Every receipt key that holds this task's content. Cloud derives them; the store does not. */
  readonly receiptKeys: readonly string[];
  /** The device terminal receipt key, one of `receiptKeys`. When it is absent, the store writes `codec.absent` there. */
  readonly terminalReceiptKey: string;
  /** The object references this task holds. The store removes them in the same transaction. */
  readonly releaseObjectReferences: readonly { readonly refKind: string; readonly refId: string }[];
  readonly archivedAt: string;
  readonly codec: TaskRedactionCodec;
}

export interface TaskArchiveCounts {
  readonly receiptsRedacted: number;
  readonly admissionsRedacted: number;
  readonly outboxRedacted: number;
  readonly ephemeralRowsDeleted: number;
  readonly referencesReleased: number;
}

export type TaskArchiveStoreResult =
  | { readonly outcome: 'archived'; readonly counts: TaskArchiveCounts }
  | { readonly outcome: 'already_archived' | 'not_found' }
  /** Not archived. `pending_delivery` cannot happen under the policy floor; it is still refused, never overwritten. */
  | { readonly outcome: 'refused'; readonly reason: 'task_not_terminal' | 'pending_delivery' };

/**
 * Durable archive authority. Tenant-closed and safe to call again after any
 * failure. `archive` is one transaction holding the task row lock: it refuses a
 * task that is not terminal or still has a pending mailbox row, writes
 * `codec.absent` under an absent `terminalReceiptKey`, replaces each body that
 * is not a tombstone yet (receipts in `receiptKeys`, Agent message admission
 * payload and terminal, acked and expired mailbox rows), clears the task's
 * free-text terminal cause and cancel reason, deletes the ephemeral rows the
 * transaction holds and the listed object references, and sets `archived_at`.
 * Rows outside the transaction go in `settle`. It never deletes a
 * mailbox row, so a device's recovery-floor dead letter stays (#1115).
 */
export interface TaskArchiveStore {
  /** Up to `limit` units: archived tasks not yet settled first, then archivable tasks by `archive_after` ascending. */
  listWork(tenant: TenantId, input: TaskArchiveListInput): Promise<readonly TaskArchiveWork[]>;
  archive(tenant: TenantId, input: TaskArchiveStoreInput): Promise<TaskArchiveStoreResult>;
  /**
   * Runs after the board item is gone. Removes any task row the store keeps
   * outside the archive transaction, which a rollback could not restore, then
   * records settlement. Idempotent, and a no-op for a task not archived.
   */
  settle(tenant: TenantId, taskId: string, settledAt: string): Promise<void>;
}

/** Counts in the maintenance report's `tasks` step. */
export interface TaskArchiveStepCounts {
  readonly archived: number;
  readonly settled: number;
  /** Tasks the store refused this run; they are listed again next run. */
  readonly refused: number;
  readonly more: boolean;
}
