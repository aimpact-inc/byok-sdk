import { AnthropicMessagesClient } from './anthropic-client.js';
import {
  type ProviderCustodyCommit,
  type ProviderCustodyPending,
  configurationPendingError,
  withConfigurationLock,
} from './custody.js';
import { ByokKeysError } from '@byok-sdk/platform';
import { BYOK_KEYS_ERROR_CODES, type ByokKeysErrorCode } from '@byok-sdk/platform/internal';
import type { ProviderFetch } from './http.js';
import { OpenAiCompatibleChatClient } from './openai-client.js';
import { type ProviderProfileStore, providerNotConfigured } from './profile-store.js';
import type { PiModelConfig } from '@byok-sdk/runtime';
import {
  type ModelProviderAdapter,
  type ModelProviderKind,
  type ModelProviderProfile,
  type ProviderAuthMode,
  type ProviderModelCapability,
  type ProviderProfileRef,
  parseModelProviderProfile,
} from '@byok-sdk/runtime';
import {
  bindProviderCredentialStore,
  modelProviderSecretName,
  type ModelProviderSecretName,
} from './provider-credential-store.js';
import { exactProviderProfileBinding } from '@byok-sdk/runtime';
import type { KeyStore } from '@byok-sdk/platform';
import { secretStoreCall } from '@byok-sdk/platform/internal';
import { MAX_SECRET_BYTES } from '@byok-sdk/platform';
import { isPortableSecretValue } from '@byok-sdk/platform/internal';

/** A transport client for whichever dialect the resolved profile declares. */
export type ModelProviderClient =
  | AnthropicMessagesClient
  | OpenAiCompatibleChatClient;

/**
 * What a caller supplies to {@link ProviderRegistry.configure}: the profile
 * minus the fields the registry owns (`kind`, both timestamps) and minus the
 * secret, which travels as a separate argument so it cannot be mistaken for
 * persisted data.
 */
export interface ProviderConfiguration {
  /** Required for Pi execution; omitted profiles remain direct-transport-only. */
  pi_model?: PiModelConfig;
  adapter: ModelProviderAdapter;
  auth_mode: ProviderAuthMode;
  base_url: string;
  /**
   * Bounded model capabilities this exact profile supports. Declared, never
   * inferred: an omitted capability means the endpoint does not offer it.
   */
  capabilities: readonly ProviderModelCapability[];
  display_name: string;
  /** Defaults to `true`: configuring a provider makes it the default. */
  enabled?: boolean;
  model: string;
  /** This profile's own local identity; several profiles may share one kind. */
  profile_ref: ProviderProfileRef;
  provider_kind: ModelProviderKind;
}

/**
 * The registry's outward projection of a profile.
 *
 * It reports **whether** a secret exists (`secret_configured`) and never the
 * secret itself — the property `registry.golden.test.ts` asserts, mirroring
 * `docs/researches/HANDOFF-byok-keys.md` §4.3's "status JSON contains no
 * plaintext key".
 */
export interface ProviderStatus {
  pi_model?: PiModelConfig;
  adapter: ModelProviderAdapter;
  auth_mode: ProviderAuthMode;
  base_url: string;
  capabilities: readonly ProviderModelCapability[];
  created_at: string;
  display_name: string;
  enabled: boolean;
  model: string;
  profile_ref: ProviderProfileRef;
  /** Canonical credential-free revision used by exact task admission. */
  profile_revision: string;
  /** SHA-256 of the normalized non-secret local record. */
  profile_hash: string;
  provider_kind: ModelProviderKind;
  /**
   * Whether the credential store holds this profile's key. From `get` and
   * `list` it is read under the configuration lock; from `configure`,
   * `replaceSecret` and `setDefaultModelProvider` it is the state the call
   * committed. Either way it may be stale once the lock is released.
   */
  secret_configured: boolean;
  /**
   * Whether an unfinished credential change is recorded for this profile. While
   * true no reader may use the key; only a change that supplies a new key (or
   * a delete) clears it.
   */
  configuration_pending: boolean;
  updated_at: string;
}

export interface ProviderRegistryOptions {
  fetchImpl?: ProviderFetch;
  /** Injected clock, so tests get deterministic timestamps. */
  now?: () => Date;
  profileStore: ProviderProfileStore;
  /** Base credential store. The registry adds the profile store’s namespace. */
  secretStore: KeyStore<ModelProviderSecretName>;
}

/**
 * Build the normalized profile `configure` would persist: registry-owned
 * `kind`, a monotonic `updated_at` revision strictly after the previous one,
 * and the previous `created_at`.
 */
function buildConfiguredProfile(
  previous: ModelProviderProfile | undefined,
  configuration: ProviderConfiguration,
  now: () => Date,
): ModelProviderProfile {
  const observedNow = now().getTime();
  const previousRevision = previous === undefined ? undefined : Date.parse(previous.updated_at);
  const revision = previousRevision === undefined
    ? observedNow
    : Math.max(observedNow, previousRevision + 1);
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new ByokKeysError('PROVIDER_PROFILE_INVALID', 'Provider clock cannot produce a monotonic profile revision');
  }
  const timestamp = new Date(revision).toISOString();
  return parseModelProviderProfile({
    ...configuration,
    capabilities: [...configuration.capabilities],
    created_at: previous?.created_at ?? timestamp,
    enabled: configuration.enabled ?? true,
    kind: 'model',
    updated_at: timestamp,
  });
}

function secretNotAllowedError(): ByokKeysError {
  return new ByokKeysError(
    'PROVIDER_SECRET_NOT_ALLOWED',
    'A provider without authentication cannot accept a secret',
  );
}

function secretEmptyError(): ByokKeysError {
  return new ByokKeysError('PROVIDER_SECRET_EMPTY', 'Provider secret cannot be empty');
}

function isChangeCommitted(error: unknown): boolean {
  return error instanceof ByokKeysError && error.code === 'PROVIDER_CHANGE_COMMITTED';
}

/**
 * The status a credential write returns, built from facts the call itself
 * established under the lock (the committed profile, whether it holds a key,
 * and the marker its commit cleared) instead of a read after the commit, so a
 * failed read can never report a committed change as failed.
 */
function committedStatus(profile: ModelProviderProfile, secretConfigured: boolean): ProviderStatus {
  return providerStatusOf(profile, { secretConfigured, configurationPending: false });
}

/** The credential-free status projection of a profile. */
export function providerStatusOf(
  profile: ModelProviderProfile,
  state: { secretConfigured: boolean; configurationPending: boolean },
): ProviderStatus {
  const binding = exactProviderProfileBinding(profile, []);
  return {
    adapter: profile.adapter,
    auth_mode: profile.auth_mode,
    base_url: profile.base_url,
    capabilities: profile.capabilities,
    configuration_pending: state.configurationPending,
    created_at: profile.created_at,
    display_name: profile.display_name,
    enabled: profile.enabled,
    model: profile.model,
    ...(profile.pi_model === undefined ? {} : { pi_model: profile.pi_model }),
    profile_ref: profile.profile_ref,
    profile_revision: binding.profileRevision,
    profile_hash: binding.profileHash,
    provider_kind: profile.provider_kind,
    secret_configured: state.secretConfigured,
    updated_at: profile.updated_at,
  };
}

/**
 * The configure/resolve boundary, ported from `providers.ts:1180-1229`
 * (`configure`) and `providers.ts:1331-1354` (`resolveDefaultModelProvider`).
 *
 * Both halves of a provider's configuration are written here and nowhere
 * else: the non-secret profile goes to the injected
 * {@link ProviderProfileStore}, the API key goes to the injected
 * {@link KeyStore}.
 *
 * Every writer and every credential reader holds the store's configuration
 * lock (`custody.ts`). Writers record a secret-free pending marker before the
 * OS credential write and clear it in the same store transaction that commits
 * the profile, so a crash between the two leaves a marker instead of an
 * "old profile + new key" pair, and readers refuse to read a key while a
 * marker exists.
 *
 * Two departures from the source, both required by
 * `docs/researches/HANDOFF-byok-keys.md` §4.5:
 *
 * - `resolveDefaultModelProvider` returns a transport client or `undefined`,
 *   and throws on a broken configuration. The source returned an
 *   `UnavailableNarrativeProvider` null-object carrying an error code, which is
 *   a narrative-domain symbol that stays in aip-main-open — and a degradation
 *   fallback this package's fail-closed rule does not permit. A caller that
 *   wants aip's behaviour catches `ByokKeysError` and reads `.code`, which is
 *   the same information the null-object carried.
 * - The source's `#migrateLegacyModelSecret` is not ported (legacy secret
 *   migration is out of scope per the plan).
 */
export class ProviderRegistry {
  readonly #fetch: ProviderFetch | undefined;
  readonly #now: () => Date;
  readonly #profiles: ProviderProfileStore;
  readonly #secrets: KeyStore<ModelProviderSecretName>;

  constructor(options: ProviderRegistryOptions) {
    this.#fetch = options.fetchImpl;
    this.#now = options.now ?? (() => new Date());
    this.#profiles = options.profileStore;
    this.#secrets = bindProviderCredentialStore(options.secretStore, options.profileStore.credentialNamespaceId);
  }

  async close(): Promise<void> {
    await this.#profiles.close();
  }

  /**
   * Persist a provider's profile and, when supplied, its secret
   * (`providers.ts:1180-1229`).
   *
   * Under the configuration lock: validate everything, require that an
   * authenticating profile will have a secret, mark pending, write the
   * secret, then commit the profile and clear the marker in one store
   * transaction. An unfinished earlier change (a pending marker) can only be
   * resolved by a call that supplies a new secret. Without a secret, the
   * stored key is reused only when the committed profile already
   * authenticates against the same `base_url`; otherwise the call rejects with
   * `PROVIDER_SECRET_MISSING`, so a key never follows a profile to a new
   * endpoint.
   *
   * The returned status is the state this call committed, built without a
   * read after the commit; once the lock is released another writer may
   * already have changed it. A rejection with `PROVIDER_CHANGE_COMMITTED` means
   * the change is in effect but a later step failed: for an `auth_mode: 'none'`
   * profile, deleting the previous key, which then stays in the store;
   * confirming the write; or releasing the lock. Its `cause` carries only the
   * failed step's code. Any other rejection means nothing was committed.
   */
  async configure(
    configuration: ProviderConfiguration,
    secret?: string,
  ): Promise<ProviderStatus> {
    return this.#write(async (committed) => {
      const profileRef = configuration.profile_ref;
      const previous = await this.#profiles.get(profileRef);
      const profile = buildConfiguredProfile(previous, configuration, this.#now);
      const secretName = modelProviderSecretName(profileRef);

      if (configuration.auth_mode === 'none' && secret !== undefined) {
        throw secretNotAllowedError();
      }
      if (secret !== undefined && secret.length === 0) {
        throw secretEmptyError();
      }
      const pendingBefore = await this.#profiles.getPending(profileRef);
      if (configuration.auth_mode !== 'none' && secret === undefined) {
        if (pendingBefore !== undefined) throw configurationPendingError();
        // A stored key is reused only for the endpoint it was supplied for: a
        // key left behind by an earlier switch to `auth_mode: 'none'` (whose
        // delete failed) or a new base_url requires the key again.
        if (
          previous === undefined
          || previous.auth_mode === 'none'
          || previous.base_url !== profile.base_url
          || (await secretStoreCall(() => this.#secrets.read(secretName))) === undefined
        ) {
          throw new ByokKeysError(
            'PROVIDER_SECRET_MISSING',
            'Provider authentication requires a secret in the operating-system credential store',
          );
        }
      }

      await this.#writeAndCommit(
        profileRef,
        'configure',
        pendingBefore,
        secret,
        { profileRef, mutation: { kind: 'save', profile }, clearPending: true },
      );
      committed();
      if (profile.auth_mode === 'none') {
        await secretStoreCall(() => this.#secrets.delete(secretName));
      }
      return committedStatus(profile, profile.auth_mode !== 'none');
    });
  }

  /**
   * Replace only the credential of an existing authenticating profile. The
   * profile record is untouched, so its revision and hash — and every exact
   * binding a Host holds — stay valid.
   *
   * Like {@link configure}, it returns the state it committed, which may be
   * stale once the lock is released, and rejects with
   * `PROVIDER_CHANGE_COMMITTED` only when the new key is in effect but
   * releasing the lock failed.
   */
  async replaceSecret(profileRef: ProviderProfileRef, secret: string): Promise<ProviderStatus> {
    return this.#write(async (committed) => {
      const profile = await this.#profiles.get(profileRef);
      if (profile === undefined) throw providerNotConfigured(profileRef);
      if (profile.auth_mode === 'none') {
        throw secretNotAllowedError();
      }
      if (secret.length === 0) {
        throw secretEmptyError();
      }
      await this.#writeAndCommit(
        profileRef,
        'replace_secret',
        await this.#profiles.getPending(profileRef),
        secret,
        { profileRef, mutation: { kind: 'none' }, clearPending: true },
      );
      committed();
      return committedStatus(profile, true);
    });
  }

  /** Remove a profile and its secret together, through the same pending/commit path. */
  async delete(profileRef: ProviderProfileRef): Promise<boolean> {
    return this.#write(async (committed) => {
      const existed = (await this.#profiles.get(profileRef)) !== undefined;
      await this.#profiles.markPending({
        profileRef,
        operation: 'delete',
        since: this.#now().toISOString(),
      });
      await secretStoreCall(() => this.#secrets.delete(modelProviderSecretName(profileRef)));
      await this.#profiles.commitCustody({ profileRef, mutation: { kind: 'delete' }, clearPending: true });
      committed();
      return existed;
    });
  }

  /**
   * Status reads hold the configuration lock like every other credential
   * reader, so `secret_configured` and `configuration_pending` describe one
   * configuration. While a writer holds the lock, a status read waits for it
   * (the store's bounded wait) and then fails closed with
   * `PROVIDER_CONFIGURATION_BUSY`; it never reports an unlocked guess.
   * `list` releases the lock only after every profile's reads have finished,
   * then throws the first failure.
   */
  async get(profileRef: ProviderProfileRef): Promise<ProviderStatus | undefined> {
    return withConfigurationLock(this.#profiles, async () => {
      const profile = await this.#profiles.get(profileRef);
      return profile === undefined ? undefined : this.#status(profile);
    });
  }

  async list(): Promise<ProviderStatus[]> {
    return withConfigurationLock(this.#profiles, async () => {
      const reads = await Promise.allSettled(
        (await this.#profiles.list()).map((profile) => this.#status(profile)),
      );
      const failed = reads.find((read): read is PromiseRejectedResult => read.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
      return reads.map((read) => (read as PromiseFulfilledResult<ProviderStatus>).value);
    });
  }

  /**
   * Build a client for the one enabled provider (`providers.ts:1331-1354`).
   *
   * `undefined` means "nothing is configured", which is a legitimate state a
   * caller must handle. A configured-but-broken provider throws instead — a
   * missing secret, an unfinished credential change, or an unusable profile is
   * a fault, not an absence. The profile, the pending check and the key are
   * read under one configuration lock.
   */
  async resolveDefaultModelProvider(): Promise<ModelProviderClient | undefined> {
    const snapshot = await withConfigurationLock(this.#profiles, async () => {
      const profile = await this.#profiles.getEnabled();
      if (profile === undefined) return undefined;
      if ((await this.#profiles.getPending(profile.profile_ref)) !== undefined) {
        throw configurationPendingError();
      }
      const secret = await secretStoreCall(() => this.#secrets.read(
        modelProviderSecretName(profile.profile_ref),
      ));
      return { profile, secret };
    });
    if (snapshot === undefined) return undefined;
    const options = { fetchImpl: this.#fetch, profile: snapshot.profile, secret: snapshot.secret };
    return snapshot.profile.adapter === 'anthropic'
      ? new AnthropicMessagesClient(options)
      : new OpenAiCompatibleChatClient(options);
  }

  /**
   * Switch which configured profile is the default. The returned status is
   * the state at the switch, which may be stale once the lock is released; a
   * rejection with `PROVIDER_CHANGE_COMMITTED` means the switch is in effect
   * but releasing the lock failed.
   */
  async setDefaultModelProvider(
    profileRef: ProviderProfileRef,
  ): Promise<ProviderStatus> {
    return this.#write(async (committed) => {
      if ((await this.#profiles.get(profileRef)) === undefined) throw providerNotConfigured(profileRef);
      // Switching the default changes neither the key nor the marker, so both
      // are read before the commit and nothing fallible runs after it.
      const state = await this.#state(profileRef);
      const profile = await this.#profiles.setEnabled(profileRef);
      committed();
      return providerStatusOf(profile, state);
    });
  }

  /**
   * Run a write under the configuration lock. Once `body` reports its commit,
   * any later failure (a follow-up write or the lock release) rejects as
   * `PROVIDER_CHANGE_COMMITTED`, so a caller can tell a change in effect from
   * one that never happened.
   */
  async #write<T>(body: (committed: () => void) => Promise<T>): Promise<T> {
    let done = false;
    try {
      return await withConfigurationLock(this.#profiles, () => body(() => { done = true; }));
    } catch (error) {
      if (!done && !isChangeCommitted(error)) throw error;
      // The failed step may be an injected store or lock echoing a key, so
      // only its known code survives, under a fixed message.
      const code = knownByokKeysCode(error);
      throw new ByokKeysError(
        'PROVIDER_CHANGE_COMMITTED',
        'The provider change was committed, but a step after the commit failed; read the provider status again',
        code === undefined ? undefined : { cause: new ByokKeysError(code, 'A step after the provider change was committed failed') },
      );
    }
  }

  /**
   * The custody write shared by `configure` and `replaceSecret`: mark pending,
   * write the key, commit. A key no supported OS store accepts is refused
   * before the marker. When the key write or the commit fails, the previous
   * key is restored and the marker is cleared only when it was this call's
   * own, so an earlier unfinished change stays unfinished.
   *
   * A previous entry the store proves the SDK wrote but cannot decode
   * (`KEYCHAIN_SECRET_CORRUPTED`) does not block the overwrite, so supplying a
   * new key repairs it; a failure then has nothing to restore. That case, like
   * a failed restore, throws `PROVIDER_SECRET_ROLLBACK_FAILED` and keeps the
   * marker, so readers keep refusing the key. Any other read failure,
   * including an entry the SDK did not write, refuses before the marker and
   * before any credential write: such an entry is never overwritten.
   */
  async #writeAndCommit(
    profileRef: ProviderProfileRef,
    operation: 'configure' | 'replace_secret',
    pendingBefore: ProviderCustodyPending | undefined,
    secret: string | undefined,
    commit: ProviderCustodyCommit,
  ): Promise<void> {
    const secretName = modelProviderSecretName(profileRef);
    if (secret !== undefined && !isPortableSecretValue(secret)) {
      throw new ByokKeysError(
        'SECRET_VALUE_INVALID',
        `Secret must contain 1 to ${MAX_SECRET_BYTES} UTF-8 bytes without null or newline characters`,
      );
    }
    let previous: { readable: true; secret: string | undefined } | { readable: false } = { readable: true, secret: undefined };
    if (secret !== undefined) {
      try {
        previous = { readable: true, secret: await secretStoreCall(() => this.#secrets.read(secretName)) };
      } catch (error) {
        if (!(error instanceof ByokKeysError && error.code === 'KEYCHAIN_SECRET_CORRUPTED')) throw error;
        previous = { readable: false };
      }
    }
    await this.#profiles.markPending({
      profileRef,
      operation,
      since: this.#now().toISOString(),
    });
    try {
      if (secret !== undefined) await secretStoreCall(() => this.#secrets.write(secretName, secret));
      await this.#profiles.commitCustody(commit);
    } catch (cause) {
      // The store reports a commit it made but could not confirm; nothing to roll back.
      if (isChangeCommitted(cause)) throw cause;
      if (secret !== undefined) {
        try {
          if (!previous.readable) throw cause;
          const restore = previous.secret;
          await secretStoreCall(() => restore === undefined
            ? this.#secrets.delete(secretName).then(() => undefined)
            : this.#secrets.write(secretName, restore));
        } catch {
          throw new ByokKeysError(
            'PROVIDER_SECRET_ROLLBACK_FAILED',
            'Provider credential change failed and the previous secret could not be restored',
          );
        }
      }
      if (pendingBefore === undefined) {
        await this.#profiles.commitCustody({ profileRef, mutation: { kind: 'none' }, clearPending: true });
      }
      throw cause;
    }
  }

  async #status(profile: ModelProviderProfile): Promise<ProviderStatus> {
    return providerStatusOf(profile, await this.#state(profile.profile_ref));
  }

  async #state(profileRef: ProviderProfileRef): Promise<{ secretConfigured: boolean; configurationPending: boolean }> {
    return {
      secretConfigured: (await secretStoreCall(() => this.#secrets.read(modelProviderSecretName(profileRef)))) !== undefined,
      configurationPending: (await this.#profiles.getPending(profileRef)) !== undefined,
    };
  }
}

/**
 * The code of `error` when it is a `ByokKeysError` with a string code from
 * {@link BYOK_KEYS_ERROR_CODES}. An injected store or lock builds its own
 * errors and the constructor does not check `code`, so a non-string whose
 * primitive form is a known code must not qualify.
 */
function knownByokKeysCode(error: unknown): ByokKeysErrorCode | undefined {
  const code: unknown = error instanceof ByokKeysError ? error.code : undefined;
  return typeof code === 'string' && Object.hasOwn(BYOK_KEYS_ERROR_CODES, code) ? code as ByokKeysErrorCode : undefined;
}
