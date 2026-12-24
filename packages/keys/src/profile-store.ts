import {
  type ProviderConfigurationLock,
  type ProviderCustodyCommit,
  type ProviderCustodyPending,
  type ProviderCustodyReceipt,
  type ProviderCustodyReservation,
  PROVIDER_CUSTODY_RECEIPT_LIMIT,
  ProcessLocalMutex,
} from './custody.js';
import { createCredentialNamespaceId } from './credential-namespace.js';
import { ByokKeysError } from './errors.js';
import type { ProviderKeyCheckOutcome } from './provider-key-check.js';
import {
  type ModelProviderProfile,
  type ProviderProfileRef,
  parseModelProviderProfile,
} from './provider-profile.js';

/**
 * Storage contract for provider profiles — everything needed to address a
 * provider except the API key, which lives in a {@link SecretStore}.
 *
 * Shaped after `@byok-sdk/server`'s `TaskStore` (`packages/server/src/task-store.ts`)
 * as a *pattern*, not a dependency: `keys` must not import `server`, and
 * `server` must not import `keys` (the plan's Security Boundary keeps the
 * agent-dispatch packages free of any credential-adjacent code).
 *
 * Two invariants every implementation MUST enforce, not just
 * {@link InMemoryProviderProfileStore}:
 *
 * 1. **At most one enabled profile.** The source expressed this as a partial
 *    unique index (`providers.ts:140-144`); saving an enabled profile disables
 *    every other one. {@link resolveDefaultModelProvider} relies on it to
 *    answer "which provider is the default" with a single row.
 * 2. **Validate on write.** `save` runs {@link parseModelProviderProfile}, so an
 *    invalid profile is refused at the boundary rather than discovered later by
 *    a reader.
 *
 * Every store also owns the credential-custody state described in
 * `custody.ts`: the configuration lock, pending markers, operation
 * watermarks, and receipts. The custody methods other than
 * `acquireConfigurationLock` must be called while holding that lock; the
 * registry, the provisioning applier, and the launcher are the only callers.
 */
export interface ProviderProfileStore {
  /** Stable store identity, `ps_` followed by 32 lowercase hexadecimal digits. Persist it at creation. */
  readonly credentialNamespaceId: string;
  /**
   * Take the exclusive configuration lock. Cross-process for a file-backed
   * SQLite store; process-local otherwise. Fails closed with
   * `PROVIDER_CONFIGURATION_BUSY` when it cannot be acquired in time.
   */
  acquireConfigurationLock(): Promise<ProviderConfigurationLock>;
  /** The pending marker for `profileRef`, if a credential change is unfinished. */
  getPending(profileRef: ProviderProfileRef): Promise<ProviderCustodyPending | undefined>;
  /**
   * Durably record a pending marker (replacing any existing one for the same
   * ref). A marker that carries an operation generation raises the ref's
   * watermark to it in the same atomic step (the generation is consumed from
   * the moment it starts).
   */
  markPending(pending: ProviderCustodyPending): Promise<void>;
  /**
   * The store-wide reservation for a started provisioning request id, if it
   * has not yet been replaced by a receipt. Written by `markPending` (a marker
   * with a `requestId` reserves it with its digest in the same atomic step)
   * and removed by the commit that writes the request's receipt.
   */
  getReservation(requestId: string): Promise<ProviderCustodyReservation | undefined>;
  /** Highest operation generation `profileRef` has consumed; survives delete. */
  getOperationWatermark(profileRef: ProviderProfileRef): Promise<number | undefined>;
  /** Stored receipt for a provisioning request id, if still retained. */
  getReceipt(requestId: string): Promise<ProviderCustodyReceipt | undefined>;
  /**
   * Apply a custody commit atomically (see {@link ProviderCustodyCommit}).
   * A store whose write landed but cannot be confirmed applies the rest of
   * the commit and throws `PROVIDER_CHANGE_COMMITTED`, never another code.
   */
  commitCustody(commit: ProviderCustodyCommit): Promise<void>;
  /**
   * Record a key-check outcome on a receipt, only if that receipt's
   * generation is still the profile's watermark. Returns whether it was
   * recorded; a stale check never overwrites newer state.
   */
  recordKeyCheck(requestId: string, operationGeneration: number, keyCheck: ProviderKeyCheckOutcome): Promise<boolean>;
  /** Release the underlying resource. Safe to call more than once. */
  close(): Promise<void>;
  /** Remove `profileRef`; `false` when it was not configured. */
  delete(profileRef: ProviderProfileRef): Promise<boolean>;
  /** Read one profile, configured or not enabled alike. */
  get(profileRef: ProviderProfileRef): Promise<ModelProviderProfile | undefined>;
  /** The single enabled profile, or `undefined` when none is enabled. */
  getEnabled(): Promise<ModelProviderProfile | undefined>;
  /** Every configured profile, ordered by profile ref. */
  list(): Promise<ModelProviderProfile[]>;
  /** Insert or update `profile`, enforcing both invariants above. */
  save(profile: ModelProviderProfile): Promise<ModelProviderProfile>;
  /**
   * Make `profileRef` the enabled profile. Throws `PROVIDER_NOT_CONFIGURED`
   * when it has no profile — a fail-closed port of `providers.ts:1243-1250`.
   */
  setEnabled(profileRef: ProviderProfileRef): Promise<ModelProviderProfile>;
}

/** Shared by both implementations so their error text cannot drift apart. */
export function providerNotConfigured(
  profileRef: ProviderProfileRef,
): ByokKeysError {
  return new ByokKeysError(
    'PROVIDER_NOT_CONFIGURED',
    `${profileRef} model provider is not configured`,
  );
}

/**
 * Profile store held in process memory: the default, and the one every test
 * that does not specifically exercise SQLite should use.
 *
 * Mirrors `InMemoryTaskStore`'s role in `@byok-sdk/server` — a real implementation
 * of the contract, not a stub, so behaviour proven here is the behaviour the
 * SQLite store must match (`profile-store.test.ts` runs one suite against both).
 */
export class InMemoryProviderProfileStore implements ProviderProfileStore {
  readonly credentialNamespaceId = createCredentialNamespaceId();
  readonly #profiles = new Map<ProviderProfileRef, ModelProviderProfile>();
  readonly #mutex = new ProcessLocalMutex();
  readonly #pending = new Map<ProviderProfileRef, ProviderCustodyPending>();
  readonly #watermarks = new Map<ProviderProfileRef, number>();
  readonly #receipts = new Map<string, ProviderCustodyReceipt>();
  readonly #reservations = new Map<string, ProviderCustodyReservation>();

  async close(): Promise<void> {
    this.#profiles.clear();
  }

  async getReservation(requestId: string): Promise<ProviderCustodyReservation | undefined> {
    return this.#reservations.get(requestId);
  }

  acquireConfigurationLock(): Promise<ProviderConfigurationLock> {
    return this.#mutex.acquire();
  }

  async getPending(profileRef: ProviderProfileRef): Promise<ProviderCustodyPending | undefined> {
    return this.#pending.get(profileRef);
  }

  async markPending(pending: ProviderCustodyPending): Promise<void> {
    const reservation = reservationOf(pending, this.#reservations, this.#receipts);
    this.#pending.set(pending.profileRef, { ...pending });
    if (reservation !== undefined) this.#reservations.set(reservation.requestId, reservation);
    raiseWatermark(this.#watermarks, pending);
  }

  async getOperationWatermark(profileRef: ProviderProfileRef): Promise<number | undefined> {
    return this.#watermarks.get(profileRef);
  }

  async getReceipt(requestId: string): Promise<ProviderCustodyReceipt | undefined> {
    return this.#receipts.get(requestId);
  }

  async commitCustody(commit: ProviderCustodyCommit): Promise<void> {
    if (commit.mutation.kind === 'save') await this.save(commit.mutation.profile);
    if (commit.mutation.kind === 'delete') this.#profiles.delete(commit.profileRef);
    if (commit.receipt !== undefined) {
      applyReceipt(this.#receipts, this.#watermarks, commit.receipt);
      this.#reservations.delete(commit.receipt.requestId);
    }
    if (commit.clearPending) this.#pending.delete(commit.profileRef);
  }

  async recordKeyCheck(requestId: string, operationGeneration: number, keyCheck: ProviderKeyCheckOutcome): Promise<boolean> {
    return recordReceiptKeyCheck(this.#receipts, this.#watermarks, requestId, operationGeneration, keyCheck);
  }

  async delete(profileRef: ProviderProfileRef): Promise<boolean> {
    return this.#profiles.delete(profileRef);
  }

  async get(profileRef: ProviderProfileRef): Promise<ModelProviderProfile | undefined> {
    return this.#profiles.get(profileRef);
  }

  async getEnabled(): Promise<ModelProviderProfile | undefined> {
    return [...this.#profiles.values()].find((profile) => profile.enabled);
  }

  async list(): Promise<ModelProviderProfile[]> {
    return [...this.#profiles.values()].sort((left, right) =>
      left.profile_ref.localeCompare(right.profile_ref),
    );
  }

  async save(profile: ModelProviderProfile): Promise<ModelProviderProfile> {
    const validated = parseModelProviderProfile({
      ...profile,
      created_at:
        this.#profiles.get(profile.profile_ref)?.created_at ??
        profile.created_at,
    });
    if (validated.enabled) {
      for (const [profileRef, existing] of this.#profiles) {
        if (profileRef !== validated.profile_ref && existing.enabled) {
          this.#profiles.set(profileRef, { ...existing, enabled: false });
        }
      }
    }
    this.#profiles.set(validated.profile_ref, validated);
    return validated;
  }

  async setEnabled(profileRef: ProviderProfileRef): Promise<ModelProviderProfile> {
    const existing = this.#profiles.get(profileRef);
    if (existing === undefined) throw providerNotConfigured(profileRef);
    return this.save({ ...existing, enabled: true });
  }
}

/**
 * Shared by the process-local stores: insert a receipt, advance the ref's
 * watermark (never backwards), and evict receipts beyond the retention limit
 * in insertion order. Replay protection is the watermark's, so eviction never
 * revives a request.
 */
export function applyReceipt(
  receipts: Map<string, ProviderCustodyReceipt>,
  watermarks: Map<ProviderProfileRef, number>,
  receipt: ProviderCustodyReceipt,
): void {
  receipts.set(receipt.requestId, receipt);
  const current = watermarks.get(receipt.profileRef);
  if (current === undefined || receipt.operationGeneration > current) {
    watermarks.set(receipt.profileRef, receipt.operationGeneration);
  }
  while (receipts.size > PROVIDER_CUSTODY_RECEIPT_LIMIT) {
    const oldest = receipts.keys().next().value as string;
    receipts.delete(oldest);
  }
}

export function recordReceiptKeyCheck(
  receipts: Map<string, ProviderCustodyReceipt>,
  watermarks: Map<ProviderProfileRef, number>,
  requestId: string,
  operationGeneration: number,
  keyCheck: ProviderKeyCheckOutcome,
): boolean {
  const receipt = receipts.get(requestId);
  if (receipt === undefined || receipt.operationGeneration !== operationGeneration) return false;
  if (watermarks.get(receipt.profileRef) !== operationGeneration) return false;
  receipts.set(requestId, { ...receipt, result: { ...receipt.result, keyCheck } });
  return true;
}

/** Consume a started operation's generation (never lowers the watermark). */
export function raiseWatermark(watermarks: Map<ProviderProfileRef, number>, pending: ProviderCustodyPending): void {
  if (pending.operationGeneration === null) return;
  const current = watermarks.get(pending.profileRef);
  if (current === undefined || pending.operationGeneration > current) {
    watermarks.set(pending.profileRef, pending.operationGeneration);
  }
}

/**
 * Validate a pending marker's request identity and return the reservation it
 * must write. A request id may be reserved once, with one digest, and never
 * over an existing receipt; anything else is a caller bug the store refuses.
 */
export function reservationOf(
  pending: ProviderCustodyPending,
  reservations: ReadonlyMap<string, ProviderCustodyReservation>,
  receipts: ReadonlyMap<string, ProviderCustodyReceipt>,
): ProviderCustodyReservation | undefined {
  if ((pending.requestId === null) !== (pending.requestDigest === null)) {
    throw new ByokKeysError('PROVIDER_CUSTODY_STATE_INVALID', 'A pending marker carries a request id exactly when it carries a request digest');
  }
  if (pending.requestId === null || pending.requestDigest === null) return undefined;
  if (pending.operationGeneration === null) {
    throw new ByokKeysError('PROVIDER_CUSTODY_STATE_INVALID', 'A provisioning pending marker requires an operation generation');
  }
  const existing = reservations.get(pending.requestId);
  if (receipts.has(pending.requestId) || (existing !== undefined && existing.requestDigest !== pending.requestDigest)) {
    throw new ByokKeysError('PROVIDER_CUSTODY_STATE_INVALID', 'Provisioning request id is already reserved');
  }
  return {
    requestId: pending.requestId,
    requestDigest: pending.requestDigest,
    profileRef: pending.profileRef,
    operationGeneration: pending.operationGeneration,
  };
}
