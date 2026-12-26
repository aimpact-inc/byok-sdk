import {
  type ProviderConfigurationLock,
  type ProviderCustodyCommit,
  type ProviderCustodyPending,
  ProcessLocalMutex,
} from './custody.js';
import { createCredentialNamespaceId } from './credential-namespace.js';
import { ByokKeysError } from '@byok-sdk/platform';
import {
  type ModelProviderProfile,
  type ProviderProfileRef,
  parseModelProviderProfile,
} from '@byok-sdk/runtime';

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
 * `custody.ts`: the configuration lock and the pending markers. The custody
 * methods other than `acquireConfigurationLock` must be called while holding
 * that lock; the registry and the launcher are the only callers.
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
  /** Durably record a pending marker, replacing any existing one for the same ref. */
  markPending(pending: ProviderCustodyPending): Promise<void>;
  /**
   * Apply a custody commit atomically (see {@link ProviderCustodyCommit}).
   * A store whose write landed but cannot be confirmed applies the rest of
   * the commit and throws `PROVIDER_CHANGE_COMMITTED`, never another code.
   */
  commitCustody(commit: ProviderCustodyCommit): Promise<void>;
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

  async close(): Promise<void> {
    this.#profiles.clear();
  }

  acquireConfigurationLock(): Promise<ProviderConfigurationLock> {
    return this.#mutex.acquire();
  }

  async getPending(profileRef: ProviderProfileRef): Promise<ProviderCustodyPending | undefined> {
    return this.#pending.get(profileRef);
  }

  async markPending(pending: ProviderCustodyPending): Promise<void> {
    this.#pending.set(pending.profileRef, { ...pending });
  }

  async commitCustody(commit: ProviderCustodyCommit): Promise<void> {
    if (commit.mutation.kind === 'save') await this.save(commit.mutation.profile);
    if (commit.mutation.kind === 'delete') this.#profiles.delete(commit.profileRef);
    if (commit.clearPending) this.#pending.delete(commit.profileRef);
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
