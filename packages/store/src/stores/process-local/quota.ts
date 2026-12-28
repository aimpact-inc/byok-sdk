import {
  ByokCoreError,
  CollectExpiredFailure,
  type CollectExpiredResult,
  CoreConflictError,
  type TenantId,
  assertCollectExpiredInput,
} from '@byok-sdk/kernel';
import { assertCanonicalTimestamp, tenantKey } from '@byok-sdk/kernel/internal';
import type { ObjectStore } from '../../blob.js';
import type {
  QuotaCollectExpiredInput,
  QuotaStore,
  StorageFinalizeInput,
  StorageFinalizeResult,
  StorageReservation,
  StorageReservationInput,
  StorageStatus,
  StorageWritePosture,
  TenantStorageEntitlement,
  TenantStorageEntitlementInput,
  TenantStorageUsage,
} from '../../quota.js';
import type { Clock } from '../../stores.js';
import { ProcessLocalStorageLedger, type ReservationRecord } from './storage-ledger.js';

/**
 * Process-local {@link QuotaStore} (§12.7.6-12.7.7); a restart loses the
 * entitlements, reservations and object accounting.
 *
 * The invariant this file exists to hold is
 * `committed + reserved + expected <= hardLimitBytes`, checked inside
 * {@link ProcessLocalQuotaStore.reserve} before any bytes are handed out. A
 * Postgres composition does the same check inside a row-locked transaction;
 * both must reject the same set of concurrent reservations, which is what the
 * conformance suite asserts.
 *
 * Per-tenant hash deduplication lives here rather than in the object manifest
 * because usage accounting is what deduplication is *for* (§12.7.6: same
 * tenant, same hash, counted once). In SQL this set is a join against
 * `object_manifest`; here it is an explicit set, and the observable behavior is
 * identical: finalizing an already-committed hash releases the reservation and
 * adds nothing.
 */

/** Warning threshold from §12.7.8: 80% of the hard limit. */
const WARNING_NUMERATOR = 80n;
const WARNING_DENOMINATOR = 100n;

export class ProcessLocalQuotaStore implements QuotaStore {
  readonly #entitlements = new Map<string, TenantStorageEntitlement>();
  readonly #clock: Clock;
  readonly #objects: ObjectStore;

  constructor(clock: Clock, objects: ObjectStore, private readonly ledger: ProcessLocalStorageLedger) {
    this.#clock = clock;
    this.#objects = objects;
  }

  async readEntitlement(tenant: TenantId): Promise<TenantStorageEntitlement | undefined> {
    return this.#entitlements.get(tenant);
  }

  async writeEntitlement(
    tenant: TenantId,
    input: TenantStorageEntitlementInput,
  ): Promise<TenantStorageEntitlement> {
    // Validated before the version CAS: an unusable deadline is a bad write
    // regardless of which version wins, and `readStatus` compares this field as
    // a string (canonical form is what makes that equal a time comparison).
    if (input.downgradeGraceUntil !== undefined) {
      assertCanonicalTimestamp(input.downgradeGraceUntil, 'downgradeGraceUntil');
    }
    const existing = this.#entitlements.get(tenant);
    if (existing !== undefined && input.version <= existing.version) {
      throw new CoreConflictError(
        'storage_entitlement_version_conflict',
        `Entitlement is at version ${String(existing.version)}; refusing to apply version ${String(input.version)}.`,
        existing,
        this.#now(),
      );
    }
    const entitlement: TenantStorageEntitlement = {
      tenantId: tenant,
      version: input.version,
      hardLimitBytes: input.hardLimitBytes,
      maxObjectBytes: input.maxObjectBytes,
      maxInlineBytes: input.maxInlineBytes,
      mailboxLimitBytes: input.mailboxLimitBytes,
      retentionPolicyId: input.retentionPolicyId,
      ...(input.downgradeGraceUntil === undefined
        ? {}
        : { downgradeGraceUntil: input.downgradeGraceUntil }),
    };
    this.#entitlements.set(tenant, entitlement);
    return entitlement;
  }

  async readUsage(tenant: TenantId): Promise<TenantStorageUsage> {
    return this.#usageOf(tenant);
  }

  async readStatus(tenant: TenantId): Promise<StorageStatus> {
    const entitlement = this.#requireEntitlement(tenant);
    const usage = this.#usageOf(tenant);
    const used = this.#usedBytes(usage);
    const graceActive =
      entitlement.downgradeGraceUntil !== undefined &&
      this.#now() < entitlement.downgradeGraceUntil;
    return {
      entitlement,
      usage,
      posture: this.#posture(entitlement, usage, graceActive),
      availableBytes:
        used >= entitlement.hardLimitBytes ? 0n : entitlement.hardLimitBytes - used,
      graceActive,
    };
  }

  async readReservation(
    tenant: TenantId,
    reservationId: string,
  ): Promise<StorageReservation | undefined> {
    return this.ledger.readReservation(tenantKey(tenant, reservationId))?.reservation;
  }

  async reserve(
    tenant: TenantId,
    input: StorageReservationInput,
  ): Promise<StorageReservation> {
    const entitlement = this.#requireEntitlement(tenant);
    // Admission is the bounded product-side reap point. A daemon may die
    // after receiving a grant and never call finalize/abort; expired holds
    // therefore have to be settled before they can deny the next write.
    // Exhaust the same expiry iterator used by the bounded maintenance pass.
    await Array.from(this.#expireReservations(tenant));
    const key = tenantKey(tenant, input.reservationId);
    const existing = this.ledger.readReservation(key);
    if (existing !== undefined) {
      if (existing.reservation.state === 'reserved') {
        if (
          existing.reservation.kind !== input.kind ||
          existing.reservation.expectedBytes !== input.expectedBytes ||
          existing.reservation.contentHash !== input.contentHash ||
          existing.reservation.contentType !== input.contentType
        ) {
          throw new ByokCoreError(
            'storage_integrity_mismatch',
            `Reservation ${input.reservationId} already binds a different storage declaration.`,
          );
        }
        return existing.reservation;
      }
      throw new ByokCoreError(
        'storage_reservation_expired',
        `Reservation ${input.reservationId} is already ${existing.reservation.state}.`,
      );
    }

    const usage = this.#usageOf(tenant);
    const graceActive =
      entitlement.downgradeGraceUntil !== undefined &&
      this.#now() < entitlement.downgradeGraceUntil;
    if (this.#posture(entitlement, usage, graceActive) === 'suspended') {
      throw new ByokCoreError(
        'storage_write_suspended',
        'Tenant is over its hard limit and its downgrade grace has ended; durable writes are suspended.',
      );
    }

    const perObjectLimit =
      input.kind === 'object' ? entitlement.maxObjectBytes : entitlement.maxInlineBytes;
    if (input.expectedBytes > perObjectLimit) {
      throw new ByokCoreError(
        'storage_object_too_large',
        `${String(input.expectedBytes)} bytes exceeds the ${input.kind} limit of ${String(perObjectLimit)} bytes.`,
      );
    }
    if (this.#usedBytes(usage) + input.expectedBytes > entitlement.hardLimitBytes) {
      throw new ByokCoreError(
        'storage_quota_exceeded',
        `Reserving ${String(input.expectedBytes)} bytes would exceed the hard limit of ${String(entitlement.hardLimitBytes)} bytes.`,
      );
    }

    const now = this.#now();
    const reservation: StorageReservation = {
      tenantId: tenant,
      reservationId: input.reservationId,
      state: 'reserved',
      kind: input.kind,
      expectedBytes: input.expectedBytes,
      contentHash: input.contentHash,
      contentType: input.contentType,
      createdAt: now,
      expiresAt: new Date(this.#clock.now().getTime() + input.ttlMs).toISOString(),
    };
    this.ledger.writeReservation(key, { reservation, deduplicated: false });
    this.#setUsage(tenant, { ...usage, reservedBytes: usage.reservedBytes + input.expectedBytes });
    return reservation;
  }

  async finalizeReservation(
    tenant: TenantId,
    input: StorageFinalizeInput,
  ): Promise<StorageFinalizeResult> {
    const key = tenantKey(tenant, input.reservationId);
    const record = this.#requireReservation(tenant, input.reservationId);
    const reservation = record.reservation;

    if (reservation.state === 'committed') {
      return {
        reservation,
        usage: this.#usageOf(tenant),
        deduplicated: record.deduplicated,
      };
    }
    if (reservation.state !== 'reserved') {
      throw new ByokCoreError(
        'storage_reservation_expired',
        `Reservation ${input.reservationId} is ${reservation.state}.`,
      );
    }
    if (this.#now() >= reservation.expiresAt) {
      this.#settle(tenant, key, record, 'expired');
      throw new ByokCoreError(
        'storage_reservation_expired',
        `Reservation ${input.reservationId} expired at ${reservation.expiresAt}.`,
      );
    }
    if (
      input.observedByteSize !== reservation.expectedBytes ||
      (input.observedContentType !== undefined && input.observedContentType !== reservation.contentType)
    ) {
      // §12.7.7 step 6: a failed finalize releases the bytes; the uploaded
      // object becomes an orphan candidate for the GC worker.
      this.#settle(tenant, key, record, 'aborted');
      throw new ByokCoreError(
        'storage_integrity_mismatch',
        `Observed object does not match reservation ${input.reservationId}.`,
      );
    }

    if (reservation.kind === 'object') {
      try {
        await this.#objects.commit(tenant, {
          hash: reservation.contentHash,
          observedByteSize: input.observedByteSize,
        });
      } catch (error) {
        this.#settle(tenant, key, record, 'aborted');
        if (
          error instanceof ByokCoreError &&
          (error.code === 'object_not_found' || error.code === 'object_state_invalid')
        ) {
          throw new ByokCoreError(
            'storage_integrity_mismatch',
            `Reservation ${input.reservationId} has no committable object manifest.`,
            { cause: error },
          );
        }
        throw error;
      }
    }

    // Same tenant, same hash, counted once (§12.7.6). `#settle` has already
    // released the reserved bytes, so a deduplicated finalize adds nothing.
    const deduplicated = this.ledger.isCounted(tenant, reservation.contentHash);
    const settled = this.#settle(tenant, key, record, 'committed', deduplicated);

    if (!deduplicated) {
      this.ledger.recordCommitted(tenant, reservation);
      const current = this.#usageOf(tenant);
      this.#setUsage(tenant, {
        ...current,
        committedObjectBytes:
          reservation.kind === 'object'
            ? current.committedObjectBytes + reservation.expectedBytes
            : current.committedObjectBytes,
        committedInlineBytes:
          reservation.kind === 'inline'
            ? current.committedInlineBytes + reservation.expectedBytes
            : current.committedInlineBytes,
        objectCount:
          reservation.kind === 'object' ? current.objectCount + 1n : current.objectCount,
      });
    }

    return { reservation: settled, usage: this.#usageOf(tenant), deduplicated };
  }

  async abortReservation(
    tenant: TenantId,
    reservationId: string,
  ): Promise<StorageReservation> {
    const key = tenantKey(tenant, reservationId);
    const record = this.#requireReservation(tenant, reservationId);
    if (record.reservation.state !== 'reserved') return record.reservation;
    return this.#settle(tenant, key, record, 'aborted');
  }

  *#expireReservations(tenant: TenantId, now = this.#now(), limit = Number.MAX_SAFE_INTEGER): IterableIterator<StorageReservation> {
    const prefix = tenantKey(tenant, '');
    let expired = 0;
    for (const [key, record] of this.ledger.reservations()) {
      if (!key.startsWith(prefix) || record.reservation.state !== 'reserved' || now < record.reservation.expiresAt) continue;
      yield this.#settle(tenant, key, record, 'expired', false, now);
      if (++expired === limit) return;
    }
  }

  async collectExpired(tenant: TenantId, input: QuotaCollectExpiredInput): Promise<CollectExpiredResult> {
    assertCollectExpiredInput(input);
    assertCanonicalTimestamp(input.settledBefore, 'settledBefore');
    let expired = 0, releasedBytes = 0n, removed = 0, more = false;
    try {
      for (const reservation of this.#expireReservations(tenant, input.now, input.limit)) {
        expired++;
        releasedBytes += reservation.expectedBytes;
      }
    } catch (cause) {
      throw new CollectExpiredFailure({ removed, expired, releasedBytes }, 1, true, { cause });
    }
    const prefix = tenantKey(tenant, '');
    try {
      for (const [key, record] of this.ledger.reservations()) {
        if (!key.startsWith(prefix)) continue;
        const row = record.reservation;
        const shouldExpire = row.state === 'reserved' && row.expiresAt <= input.now;
        const shouldRemove = (row.state === 'expired' || row.state === 'aborted') && row.settledAt !== undefined && row.settledAt < input.settledBefore;
        if (!shouldExpire && !shouldRemove) continue;
        if (shouldExpire || removed + expired === input.limit) { more = true; continue; }
        this.ledger.deleteReservation(key); removed++;
      }
    } catch (cause) {
      throw new CollectExpiredFailure({ removed, expired, releasedBytes }, 0, undefined, { cause });
    }
    return { removed, expired, releasedBytes, more };
  }

  #settle(
    tenant: TenantId,
    key: string,
    record: ReservationRecord,
    state: Exclude<StorageReservation['state'], 'reserved'>,
    deduplicated = false,
    settledAt = this.#now(),
  ): StorageReservation {
    const settled: StorageReservation = {
      ...record.reservation,
      state,
      settledAt,
    };
    const usage = this.#usageOf(tenant);
    if (usage.reservedBytes < record.reservation.expectedBytes) {
      throw new ByokCoreError('storage_integrity_mismatch', 'Reservation settlement would underflow reserved usage.');
    }
    this.ledger.writeReservation(key, { reservation: settled, deduplicated });
    this.#setUsage(tenant, { ...usage, reservedBytes: usage.reservedBytes - record.reservation.expectedBytes });
    return settled;
  }

  #posture(
    entitlement: TenantStorageEntitlement,
    usage: TenantStorageUsage,
    graceActive: boolean,
  ): StorageWritePosture {
    const used = this.#usedBytes(usage);
    if (used >= entitlement.hardLimitBytes) {
      // A tenant that was downgraded gets its configured grace window; once it
      // ends and usage is still over the limit, the tenant is read-only (423)
      // rather than merely unable to add bytes (507).
      const graceConfigured = entitlement.downgradeGraceUntil !== undefined;
      return graceConfigured && !graceActive ? 'suspended' : 'blocked';
    }
    if (
      entitlement.hardLimitBytes > 0n &&
      used * WARNING_DENOMINATOR >= entitlement.hardLimitBytes * WARNING_NUMERATOR
    ) {
      return 'warning';
    }
    return 'normal';
  }

  #usedBytes(usage: TenantStorageUsage): bigint {
    return usage.committedObjectBytes + usage.committedInlineBytes + usage.reservedBytes;
  }

  #usageOf(tenant: TenantId): TenantStorageUsage { return this.ledger.readUsage(tenant); }
  #setUsage(tenant: TenantId, usage: TenantStorageUsage): void {
    this.ledger.writeUsage(tenant, { ...usage, updatedAt: this.#now() });
  }

  #requireEntitlement(tenant: TenantId): TenantStorageEntitlement {
    const entitlement = this.#entitlements.get(tenant);
    if (entitlement === undefined) {
      throw new ByokCoreError(
        'storage_entitlement_missing',
        'No storage entitlement has been issued for this tenant.',
      );
    }
    return entitlement;
  }

  #requireReservation(tenant: TenantId, reservationId: string): ReservationRecord {
    const record = this.ledger.readReservation(tenantKey(tenant, reservationId));
    if (record === undefined) {
      throw new ByokCoreError(
        'storage_reservation_not_found',
        `Reservation ${reservationId} does not exist in this tenant.`,
      );
    }
    return record;
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}
