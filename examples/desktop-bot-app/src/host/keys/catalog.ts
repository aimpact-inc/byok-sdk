import { SqliteProviderProfileStore, inspectProviderProfileStore } from '@byok-sdk/device';
import { type ModelProviderProfile, exactProviderProfileBinding } from '@byok-sdk/runtime';
import type { ModelTarget } from '../conversation/catalog.ts';
import { MODEL_PROFILES, type ModelProfile, isLogicalModelId } from './model-profiles.ts';

/** What the desktop knows about the model of a key, when it knows it. */
export function profileOfKeyModel(model: string): ModelProfile | undefined {
  if (isLogicalModelId(model)) return MODEL_PROFILES[model];
  return Object.values(MODEL_PROFILES)
    .find(profile => profile.routes.some(route => route.runtimeId === 'pi' && route.model === model));
}

/**
 * How Pi runs with one saved key. `undefined` for a key without `pi_model`, which Pi cannot use. Every later edit of the
 * key changes the target, and the device refuses the old one.
 */
export function keyTarget(profile: ModelProviderProfile): ModelTarget | undefined {
  if (profile.pi_model === undefined) return undefined;
  const binding = exactProviderProfileBinding(profile);
  return {
    lane: 'harness',
    harnessId: 'pi',
    selection: { mode: 'byok-profile', providerProfile: { ...binding, requiredCapabilities: [...binding.requiredCapabilities] } },
  };
}

/**
 * The Host's read-only view of the keys store. The catalog builds from `load()`
 * at Host start and rebuilds through `changed()` after custody receipts and lists.
 */
export class ProviderProfiles {
  readonly #keysDb: string;
  readonly #listeners = new Set<(profiles: readonly ModelProviderProfile[]) => unknown>();

  constructor(keysDb: string) {
    this.#keysDb = keysDb;
  }

  /**
   * The store's profiles: none before custody first writes the store (the store's own verdict `absent`). Any verdict
   * but `absent` or `accepted` refuses, with the store's reason.
   */
  async load(): Promise<readonly ModelProviderProfile[]> {
    const inspected = await inspectProviderProfileStore(this.#keysDb);
    if (inspected.verdict === 'absent') return [];
    if (inspected.verdict !== 'accepted') throw new Error(`Keys store ${this.#keysDb} is ${inspected.verdict}: ${inspected.reason}`);
    const store = new SqliteProviderProfileStore({ path: this.#keysDb, readOnly: true });
    try {
      return await store.list();
    } finally {
      await store.close();
    }
  }

  subscribe(listener: (profiles: readonly ModelProviderProfile[]) => unknown): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Rereads the store and hands every listener the current profiles; a listener's failure rejects. Safe without a change. */
  async changed(): Promise<void> {
    const profiles = await this.load();
    for (const listener of this.#listeners) await listener(profiles);
  }
}
