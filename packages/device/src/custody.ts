import { ByokKeysError } from '@byok-sdk/platform';
import type { ModelProviderProfile, ProviderProfileRef } from '@byok-sdk/runtime';

/**
 * Credential custody coordination.
 *
 * The provider key lives in the OS credential store and the profile lives in
 * the profile database; there is no transaction spanning both. Custody makes
 * the pair crash-safe and race-free with one lock and one piece of state, both
 * owned by the profile store:
 *
 * 1. **Configuration lock** — exclusive and, for a file-backed SQLite store,
 *    cross-process. Every credential writer holds it across "mark pending →
 *    OS write → commit", and every credential reader holds it across
 *    "re-read + exact-validate profile → pending check → key read". A reader
 *    can therefore never pair a profile with a key from a different
 *    configuration.
 * 2. **Pending marker** — durable and secret-free, written before the OS
 *    write and cleared only by the final profile transaction. While it exists
 *    no reader may read the key. A marker left behind by a crash is never
 *    resolved by guessing: only a new operation that supplies a key (or a
 *    delete) replaces it.
 */

/**
 * The operations a stored marker can name. The list is part of the stored
 * table definition, which a store must match exactly to open, so it keeps
 * `update_model` although no writer uses it.
 */
export const PROVIDER_CUSTODY_OPERATIONS = ['configure', 'update_model', 'replace_secret', 'delete'] as const;
export type ProviderCustodyOperation = (typeof PROVIDER_CUSTODY_OPERATIONS)[number];

/** How long a caller waits for the configuration lock before failing closed. */
export const PROVIDER_CONFIGURATION_LOCK_WAIT_MS = 10_000;

/** A secret-free marker that an OS credential write may be in flight or was interrupted. */
export interface ProviderCustodyPending {
  readonly profileRef: ProviderProfileRef;
  readonly operation: ProviderCustodyOperation;
  readonly since: string;
}

/**
 * The single final write of a custody operation. A store applies all of it
 * atomically: the profile mutation and — only when `clearPending` — removal of
 * the pending marker.
 */
export interface ProviderCustodyCommit {
  readonly profileRef: ProviderProfileRef;
  readonly mutation:
    | { readonly kind: 'save'; readonly profile: ModelProviderProfile }
    | { readonly kind: 'delete' }
    | { readonly kind: 'none' };
  readonly clearPending: boolean;
}

/** A held configuration lock. `release` is idempotent. */
export interface ProviderConfigurationLock {
  release(): Promise<void>;
}

/**
 * FIFO async mutex for exclusion inside one process. File-backed SQLite
 * stores put their cross-process lock behind it; in-memory and TruthStore
 * stores use it alone, because their custody state is process-local.
 */
export class ProcessLocalMutex {
  #tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<ProviderConfigurationLock> {
    let releaseNext!: () => void;
    const next = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    const previous = this.#tail;
    this.#tail = previous.then(() => next);
    await previous;
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        releaseNext();
      },
    };
  }
}

/** Run `body` while holding `store`'s configuration lock. */
export async function withConfigurationLock<T>(
  store: { acquireConfigurationLock(): Promise<ProviderConfigurationLock> },
  body: () => Promise<T>,
): Promise<T> {
  const lock = await store.acquireConfigurationLock();
  try {
    return await body();
  } finally {
    await lock.release();
  }
}

export function configurationPendingError(): ByokKeysError {
  return new ByokKeysError(
    'PROVIDER_CONFIGURATION_PENDING',
    'Provider configuration has an unfinished credential change; re-submit the provider key before using this profile',
  );
}
