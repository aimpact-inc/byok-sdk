import type { CollectExpiredInput, CollectExpiredResult } from '@byok-sdk/kernel';
/**
 * Hosted mailbox contract (§12.7.3).
 *
 * The load-bearing rule of this file: **reading is not acknowledging.**
 * `readAfter` never mutates the cursor. The only ack is the cursor the daemon
 * brings back on its next poll, after it has durably appended the envelope to
 * its local journal. "领走即弃" means *cursor-advanced-then-deleted*, not
 * *read-then-deleted* — read-deletes would break the frozen at-least-once
 * semantics the client's stall recovery is built on (§8.3).
 *
 * The mailbox transports opaque envelope bytes and is **not** an
 * execution-state authority. `body` is a string here rather than a parsed
 * message because core is protocol-free: the frozen v1 shape lives in
 * `@byok-sdk/protocol`, and core must not grow an edge to it (§12.1 invariant).
 */
import type { ContentHash } from '@byok-sdk/kernel';
import { ByokCoreError } from '@byok-sdk/kernel';
import type { TenantId } from '@byok-sdk/kernel';

/**
 * Row lifecycle. `pending` and `acked` are derived from the device cursor;
 * `expired` is the dead-letter state for rows that aged out before ever being
 * acked — §12.7.5 requires those to be visible, not silently dropped.
 */
export const MAILBOX_MESSAGE_STATES = ['pending', 'acked', 'expired'] as const;
export type MailboxMessageState = (typeof MAILBOX_MESSAGE_STATES)[number];

/** One mailbox row. `seq` is monotonic per (tenant, device) — never global. */
export interface MailboxMessage {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  readonly seq: number;
  readonly messageId: string;
  /** Opaque encoded envelope. Core never parses it. */
  readonly body: string;
  readonly bodyHash: ContentHash;
  readonly byteSize: bigint;
  readonly state: MailboxMessageState;
  readonly appendedAt: string;
}

/** Opaque bytes produced after the mailbox has atomically reserved their delivery sequence. */
export interface MailboxBody {
  readonly body: string;
  readonly bodyHash: ContentHash;
  readonly byteSize: bigint;
}

/**
 * How an append is admitted against the tenant's `mailboxLimitBytes`.
 *
 * Mailbox bytes have one authority: the retained rows. Usage is the tenant's
 * `SUM(byteSize)` over its `pending` rows, and the limit is checked in the same
 * serialized unit that inserts the row — there is no counter for a writer to
 * forget, so acking, dead-lettering or deleting a row needs no accounting.
 * `acked` and `expired` rows stay retained for retention and §12.7.5
 * visibility but hold no quota, so undelivered-and-lost work can never wedge
 * a tenant at its limit.
 *
 * - `limited`: refused with `storage_quota_exceeded` when `used + byteSize`
 *   exceeds the limit, and with `storage_entitlement_missing` when the tenant
 *   has no entitlement. A refused append consumes no `seq`.
 * - `cancellation`: always admitted and still counted. Reserved for the one
 *   cancellation row a task can own, so a full mailbox never blocks
 *   `cancelTask`.
 */
export type MailboxAdmission = 'limited' | 'cancellation';

export interface MailboxAppendInput {
  readonly deviceId: string;
  /**
   * Producer-supplied idempotency key. A second append with the same
   * `messageId` returns the existing row instead of enqueuing a duplicate.
   */
  readonly messageId: string;
  /**
   * Builds the opaque body around the sequence reserved by this append.
   *
   * The store invokes this only for a new row and commits the returned bytes
   * at exactly that `seq`. Allocation, materialization, and insertion are one
   * per-device serialized operation; otherwise concurrent offers could commit
   * out of order and let an ack skip a late lower sequence.
   */
  readonly materialize: (seq: number) => MailboxBody | Promise<MailboxBody>;
  /**
   * Limit admission for a NEW row. An existing `messageId` returns its row
   * before any capacity check, so a retry is never refused for capacity. A
   * closed stream refuses before even that (see {@link MailboxStore.closeStream}).
   */
  readonly admission: MailboxAdmission;
}

/** Tenant mailbox usage, derived from the retained rows on every read. */
export interface MailboxUsage {
  /** `SUM(byteSize)` over the retained `pending` rows. */
  readonly bytes: bigint;
}

export interface MailboxReadQuery {
  readonly deviceId: string;
  /** Exclusive lower bound. `0` reads from the beginning of the retained window. */
  readonly afterSeq: number;
  readonly limit?: number;
}

export interface MailboxPage {
  readonly messages: readonly MailboxMessage[];
  /**
   * The seq to poll after next. Equal to `afterSeq` when the page is empty —
   * reading never moves the ack cursor, so a caller that only reads can replay
   * the same page forever without losing anything.
   */
  readonly nextSeq: number;
  readonly hasMore: boolean;
  /**
   * The earliest seq a reader can still recover from: one past the highest row
   * this device LOST. A caller at `recoverableFrom - 1` can still be handed
   * the first row it has any claim to; a caller below that has a gap it cannot
   * see, and resuming it would hand back a partial tail indistinguishable from
   * a complete one.
   *
   * Lost means `expired` — a row that aged out before anyone acked it. An
   * `acked` row is consumed, not lost, so acking never moves this and never
   * turns a re-poll from an old cursor into a failure; that distinction is the
   * whole point of the field.
   *
   * `1` for a mailbox that has lost nothing, so a fresh device's cursor `0` is
   * always inside the window. Monotonic: `collectExpired` reaps old dead
   * letters but always keeps each device's highest-seq one, which is the
   * evidence this floor is read from.
   *
   * This is a READ of the retained window, never a second retention authority:
   * `collectExpired` decides what is retained, this reports what it cost.
   */
  readonly recoverableFrom: number;
}

export interface MailboxAdvanceCursorInput {
  readonly deviceId: string;
  /** Highest seq the device has durably journaled. */
  readonly ackedSeq: number;
}

/** Server-owned proof that a cursor was returned to this device. */
export interface MailboxRecordDeliveryInput {
  readonly deviceId: string;
  /** Highest cursor the server has returned to this device. */
  readonly deliveredSeq: number;
}

/** The device's durable delivery and acknowledgement positions. */
export interface MailboxCursorState {
  readonly tenantId: TenantId;
  readonly deviceId: string;
  /** Highest cursor the server has returned to this device. */
  readonly deliveredSeq: number;
  readonly ackedSeq: number;
  readonly updatedAt: string;
}

/**
 * Retention cutoffs.
 *
 * All three instants must be **canonical ISO-8601 UTC** (`YYYY-MM-DDTHH:mm:ss.sssZ`);
 * anything else is rejected with `timestamp_not_canonical`. A retention sweep
 * deletes rows, so an offset-bearing string that a string comparison and a SQL
 * `timestamptz` comparison read differently is the worst place to guess — see
 * `time.ts`.
 */
export interface MailboxCollectExpiredInput extends CollectExpiredInput {
  /** Acked rows appended before this instant are deleted. */
  readonly ackedBefore: string;
  /** Unacked rows appended before this instant move to `expired`. */
  readonly expireUnackedBefore: string;
  /**
   * Dead letters (`expired` rows) appended before this instant are deleted,
   * except each device's highest-seq dead letter: that row is the evidence for
   * `recoverableFrom`, so a reap never moves the floor. Only rows that were
   * already `expired` when the call started are eligible; a row this call
   * expires waits for the next call. Reaped rows count in `removed`.
   */
  readonly reapDeadLettersBefore: string;
}

/**
 * Which of one device's `pending` rows {@link MailboxStore.expirePending}
 * dead-letters. A listed seq that is not `pending` (acked, already expired, or
 * never written) is skipped.
 */
export interface MailboxExpirePendingInput {
  readonly deviceId: string;
  readonly seqs: readonly number[];
}

/** Why a device's stream was closed: the device it addressed was retired. */
export const MAILBOX_STREAM_CLOSE_CAUSES = ['device_revoked', 'device_superseded'] as const;
export type MailboxStreamCloseCause = (typeof MAILBOX_STREAM_CLOSE_CAUSES)[number];

/** An append refused because its device's stream was closed when the device was retired. */
export class MailboxStreamClosedError extends ByokCoreError {
  public readonly deviceId: string;
  public readonly closeCause: MailboxStreamCloseCause;

  constructor(deviceId: string, closeCause: MailboxStreamCloseCause, options?: ErrorOptions) {
    super('mailbox_stream_closed', `The mailbox stream of device ${deviceId} is closed (${closeCause}).`, options);
    this.name = 'MailboxStreamClosedError';
    this.deviceId = deviceId;
    this.closeCause = closeCause;
  }
}

export interface MailboxCloseStreamInput {
  readonly deviceId: string;
  readonly cause: MailboxStreamCloseCause;
}

export interface MailboxReopenStreamInput {
  readonly deviceId: string;
}

/**
 * Mailbox port. Tenant-first, async.
 *
 * Raises: `mailbox_cursor_regression` (an ack that moves the cursor backwards,
 * which would silently re-deliver already-journaled work),
 * `mailbox_cursor_ahead_of_delivery` (an ack beyond the highest cursor the
 * server has returned to that device),
 * `timestamp_not_canonical` (a retention cutoff that is not a canonical
 * ISO-8601 UTC instant), `storage_quota_exceeded` and
 * `storage_entitlement_missing` (a `limited` append refused at admission), and
 * `mailbox_stream_closed` ({@link MailboxStreamClosedError}, any append to a
 * closed stream).
 */
export interface MailboxStore {
  append(tenant: TenantId, input: MailboxAppendInput): Promise<MailboxMessage>;
  /** The tenant's mailbox bytes, summed from the retained `pending` rows. */
  readUsage(tenant: TenantId): Promise<MailboxUsage>;
  /** Pure read. Never advances the cursor, never deletes, never marks acked. */
  readAfter(tenant: TenantId, query: MailboxReadQuery): Promise<MailboxPage>;
  /**
   * Pure read of one retained row by its message id on this device's stream,
   * in any state, or `undefined` when no such row is retained (never
   * appended, or already removed by retention). Exact lookup, no scan. The
   * cloud proves a `task.steer_refused` names a steer it sent this device
   * (wire v7, #2009).
   */
  readMessage(tenant: TenantId, input: { readonly deviceId: string; readonly messageId: string }): Promise<MailboxMessage | undefined>;
  /** Records the highest cursor a device-facing response is about to return. */
  recordDelivery(
    tenant: TenantId,
    input: MailboxRecordDeliveryInput,
  ): Promise<MailboxCursorState>;
  /** The one and only ack. Monotonic and bounded by the recorded delivery watermark. */
  advanceCursor(
    tenant: TenantId,
    input: MailboxAdvanceCursorInput,
  ): Promise<MailboxCursorState>;
  readCursor(tenant: TenantId, deviceId: string): Promise<MailboxCursorState>;
  /** Retention hook: delete acked rows, reap old dead letters below the floor, dead-letter unacked ones. */
  collectExpired(
    tenant: TenantId,
    input: MailboxCollectExpiredInput,
  ): Promise<CollectExpiredResult>;
  /**
   * Dead-letters the listed undelivered rows of a task the Host abandoned,
   * without waiting for retention. Only `pending` rows move, and only to
   * `expired`: nothing is deleted, no row returns to `pending`, the cursor is
   * untouched, and the device's `seq` allocator keeps counting. The moved rows
   * stop holding mailbox quota and raise `recoverableFrom` exactly as a
   * retention sweep would. Serialized with the device's appends and acks.
   */
  expirePending(tenant: TenantId, input: MailboxExpirePendingInput): Promise<{ readonly expired: number }>;
  /**
   * Closes a retired device's stream and dead-letters every `pending` row on
   * it, as one step serialized with the device's appends: an append ordered
   * before it has its row expired here, and every append ordered after it is
   * refused with `mailbox_stream_closed`, whatever its admission and even for
   * a known `messageId`. The stream need not exist yet; closing creates it
   * closed. Closing a closed stream keeps its first close instant, records the
   * new cause and still expires pending rows. Cursor, `seq` and
   * `recoverableFrom` move exactly as {@link expirePending} moves them.
   */
  closeStream(tenant: TenantId, input: MailboxCloseStreamInput): Promise<{ readonly expired: number }>;
  /**
   * Reopens a stream for a device registered again under the same id. Rows,
   * cursor, `seq` and `recoverableFrom` are untouched, so delivery stays
   * monotonic across the close. A no-op on an open or absent stream.
   */
  reopenStream(tenant: TenantId, input: MailboxReopenStreamInput): Promise<void>;
}
