import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AnthropicMessagesClient } from './anthropic-client';
import { ByokKeysError } from '@byok-sdk/platform';
import { OpenAiCompatibleChatClient } from './openai-client';
import { InMemoryProviderProfileStore } from './profile-store';
import type { ProviderProfileStore } from './profile-store';
import { ProviderRegistry, type ProviderConfiguration } from './registry';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import type { ModelProviderSecretName } from './provider-credential-store';

const CANARY = 'sk-canary-registry-0001';

const OPENAI: ProviderConfiguration = {
  adapter: 'openai_compatible',
  auth_mode: 'bearer',
  base_url: 'https://api.openai.com/v1',
  capabilities: [],
  display_name: 'OpenAI',
  model: 'gpt-5.2',
  profile_ref: 'openai',
  provider_kind: 'openai',
};

const ANTHROPIC: ProviderConfiguration = {
  adapter: 'anthropic',
  auth_mode: 'x_api_key',
  base_url: 'https://api.anthropic.com',
  capabilities: [],
  display_name: 'Anthropic',
  model: 'claude-sonnet-5',
  profile_ref: 'anthropic',
  provider_kind: 'anthropic',
};

let secrets: InMemoryKeyStore<ModelProviderSecretName>;
let profiles: InMemoryProviderProfileStore;
let clock: number;

const registry = () =>
  new ProviderRegistry({
    now: () => new Date(clock),
    profileStore: profiles,
    secretStore: secrets,
  });

beforeEach(() => {
  secrets = new InMemoryKeyStore<ModelProviderSecretName>();
  profiles = new InMemoryProviderProfileStore();
  clock = Date.parse('2026-08-05T00:00:00.000Z');
});

describe('ProviderRegistry credential namespace binding', () => {
  it('rejects an invalid custom store identity before calling scope', () => {
    Object.defineProperty(profiles, 'credentialNamespaceId', { value: 'invalid' });
    const scope = vi.spyOn(secrets, 'scope');
    expect(registry).toThrow(expect.objectContaining({ code: 'SECRET_NAMESPACE_INVALID' }));
    expect(scope).not.toHaveBeenCalled();
  });

  it('sanitizes a synchronous scope failure', () => {
    vi.spyOn(secrets, 'scope').mockImplementation(() => { throw new Error(CANARY, { cause: CANARY }); });
    expect(registry).toThrow(expect.objectContaining({ code: 'PROVIDER_SECRET_STORE_FAILED', message: 'Provider credential store operation failed' }));
    try { registry(); } catch (error) { expect((error as Error).cause).toBeUndefined(); }
  });
});

describe('ProviderRegistry.configure', () => {
  it('persists the profile and the secret in their separate stores', async () => {
    const status = await registry().configure(OPENAI, CANARY);
    expect(status).toMatchObject({
      enabled: true,
      model: 'gpt-5.2',
      profile_ref: 'openai',
      secret_configured: true,
    });
    expect((await profiles.get('openai'))?.model).toBe('gpt-5.2');
    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openai-api-key')).resolves.toBe(CANARY);
  });

  it('never puts the secret into the profile store', async () => {
    await registry().configure(OPENAI, CANARY);
    expect(JSON.stringify(await profiles.list())).not.toContain(CANARY);
  });

  it('never puts the secret into the returned status', async () => {
    const status = await registry().configure(OPENAI, CANARY);
    expect(JSON.stringify(status)).not.toContain(CANARY);
  });

  it('stamps created_at and updated_at from the injected clock', async () => {
    const status = await registry().configure(OPENAI, CANARY);
    expect(status).toMatchObject({
      created_at: '2026-08-05T00:00:00.000Z',
      updated_at: '2026-08-05T00:00:00.000Z',
    });
  });

  it('preserves created_at but advances updated_at on reconfigure', async () => {
    await registry().configure(OPENAI, CANARY);
    clock = Date.parse('2026-08-06T00:00:00.000Z');
    const status = await registry().configure(
      { ...OPENAI, model: 'gpt-5.3' },
      CANARY,
    );
    expect(status).toMatchObject({
      created_at: '2026-08-05T00:00:00.000Z',
      updated_at: '2026-08-06T00:00:00.000Z',
      model: 'gpt-5.3',
    });
  });

  it('advances the exact profile revision even when the host clock does not move', async () => {
    const subject = registry();
    const first = await subject.configure(OPENAI, CANARY);
    const second = await subject.configure({ ...OPENAI, model: 'gpt-5.3' });

    expect(BigInt(second.profile_revision)).toBe(BigInt(first.profile_revision) + 1n);
    expect(second.profile_hash).not.toBe(first.profile_hash);
  });

  it('reuses an already-stored secret when none is supplied', async () => {
    await registry().configure(OPENAI, CANARY);
    const status = await registry().configure({ ...OPENAI, model: 'gpt-5.3' });
    expect(status.secret_configured).toBe(true);
    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openai-api-key')).resolves.toBe(CANARY);
  });

  it('fails closed when an authenticating provider has no secret at all', async () => {
    await expect(registry().configure(OPENAI)).rejects.toThrowError(
      expect.objectContaining({ code: 'PROVIDER_SECRET_MISSING' }),
    );
  });

  it('does not persist a profile it had to reject for a missing secret', async () => {
    await expect(registry().configure(OPENAI)).rejects.toThrow();
    await expect(profiles.get('openai')).resolves.toBeUndefined();
  });

  it('rejects an empty secret rather than storing it', async () => {
    await expect(registry().configure(OPENAI, '')).rejects.toThrowError(
      expect.objectContaining({ code: 'PROVIDER_SECRET_EMPTY' }),
    );
    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openai-api-key')).resolves.toBeUndefined();
  });

  it('refuses a secret for an unauthenticated provider', async () => {
    await expect(
      registry().configure(
        { ...OPENAI, auth_mode: 'none', base_url: 'http://localhost:11434/v1' },
        CANARY,
      ),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'PROVIDER_SECRET_NOT_ALLOWED' }),
    );
  });

  it('clears any stale secret when a provider becomes unauthenticated', async () => {
    await registry().configure(OPENAI, CANARY);
    const status = await registry().configure({
      ...OPENAI,
      auth_mode: 'none',
      base_url: 'http://localhost:11434/v1',
    });
    expect(status.secret_configured).toBe(false);
    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openai-api-key')).resolves.toBeUndefined();
  });

  it('propagates profile validation failures', async () => {
    await expect(
      registry().configure({ ...OPENAI, base_url: 'http://evil.example.com' }, CANARY),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'PROVIDER_URL_INVALID' }),
    );
  });

  it('does not alter the credential when a profile write conflicts', async () => {
    await registry().configure(OPENAI, CANARY);
    const rejectingProfiles: ProviderProfileStore = {
      credentialNamespaceId: profiles.credentialNamespaceId,
      close: () => profiles.close(),
      delete: (profileRef) => profiles.delete(profileRef),
      get: (profileRef) => profiles.get(profileRef),
      getEnabled: () => profiles.getEnabled(),
      list: () => profiles.list(),
      save: async () => {
        throw new ByokKeysError('PROVIDER_PROFILE_CONFLICT', 'stale profile revision');
      },
      setEnabled: (profileRef) => profiles.setEnabled(profileRef),
      acquireConfigurationLock: () => profiles.acquireConfigurationLock(),
      getPending: (profileRef) => profiles.getPending(profileRef),
      markPending: (pending) => profiles.markPending(pending),
      commitCustody: async (commit) => {
        if (commit.mutation.kind === 'save') {
          throw new ByokKeysError('PROVIDER_PROFILE_CONFLICT', 'stale profile revision');
        }
        await profiles.commitCustody(commit);
      },
    };
    const subject = new ProviderRegistry({
      profileStore: rejectingProfiles,
      secretStore: secrets,
    });

    await expect(subject.configure(OPENAI, 'replacement-secret')).rejects.toMatchObject({
      code: 'PROVIDER_PROFILE_CONFLICT',
    });
    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openai-api-key')).resolves.toBe(CANARY);
    // The failed call restored the previous pair and cleared its own marker.
    await expect(profiles.getPending('openai')).resolves.toBeUndefined();
  });

  it('keeps only one provider enabled across configures', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    await subject.configure(ANTHROPIC, 'sk-ant-canary');
    const statuses = await subject.list();
    expect(statuses.filter((entry) => entry.enabled)).toHaveLength(1);
    expect(statuses.find((entry) => entry.enabled)?.profile_ref).toBe(
      'anthropic',
    );
  });

  it('honours an explicit enabled:false without displacing the default', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    await subject.configure({ ...ANTHROPIC, enabled: false }, 'sk-ant-canary');
    expect((await subject.get('openai'))?.enabled).toBe(true);
    expect((await subject.get('anthropic'))?.enabled).toBe(false);
  });
});

describe('ProviderRegistry multi-profile custody', () => {
  it('gives two custom profiles of one kind their own profile and credential', async () => {
    const subject = registry();
    const primary: ProviderConfiguration = {
      adapter: 'openai_compatible',
      auth_mode: 'bearer',
      base_url: 'https://openrouter.ai/api/v1',
      capabilities: ['image-input'],
      display_name: 'OpenRouter primary',
      model: 'anthropic/claude-sonnet-4',
      profile_ref: 'openrouter-primary',
      provider_kind: 'custom',
    };
    const backup: ProviderConfiguration = {
      ...primary,
      display_name: 'OpenRouter backup',
      enabled: false,
      profile_ref: 'openrouter-backup',
    };

    await subject.configure(primary, 'sk-primary-canary');
    await subject.configure(backup, 'sk-backup-canary');

    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openrouter-primary-api-key')).resolves.toBe(
      'sk-primary-canary',
    );
    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openrouter-backup-api-key')).resolves.toBe(
      'sk-backup-canary',
    );
    expect((await subject.get('openrouter-primary'))?.capabilities).toEqual([
      'image-input',
    ]);
    expect((await subject.list()).map((entry) => entry.profile_ref)).toEqual([
      'openrouter-backup',
      'openrouter-primary',
    ]);
  });
});

describe('ProviderRegistry.resolveDefaultModelProvider', () => {
  it('returns undefined when nothing is configured', async () => {
    await expect(
      registry().resolveDefaultModelProvider(),
    ).resolves.toBeUndefined();
  });

  it('returns undefined when every profile is disabled', async () => {
    const subject = registry();
    await subject.configure({ ...OPENAI, enabled: false }, CANARY);
    await expect(subject.resolveDefaultModelProvider()).resolves.toBeUndefined();
  });

  it('builds an OpenAI-compatible client for the openai_compatible adapter', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    const client = await subject.resolveDefaultModelProvider();
    expect(client).toBeInstanceOf(OpenAiCompatibleChatClient);
    expect(client?.model).toBe('gpt-5.2');
  });

  it('builds an Anthropic client for the anthropic adapter', async () => {
    const subject = registry();
    await subject.configure(ANTHROPIC, 'sk-ant-canary');
    const client = await subject.resolveDefaultModelProvider();
    expect(client).toBeInstanceOf(AnthropicMessagesClient);
    expect(client?.model).toBe('claude-sonnet-5');
  });

  it('flags remote data transfer for a non-loopback provider', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    expect((await subject.resolveDefaultModelProvider())?.remoteDataTransfer).toBe(
      true,
    );
  });

  it('clears the remote-data-transfer flag for a loopback provider', async () => {
    const subject = registry();
    await subject.configure({
      ...OPENAI,
      auth_mode: 'none',
      base_url: 'http://localhost:11434/v1',
    });
    expect((await subject.resolveDefaultModelProvider())?.remoteDataTransfer).toBe(
      false,
    );
  });

  it('throws rather than returning a degraded client when the secret vanished', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    await secrets.scope(profiles.credentialNamespaceId).delete('model-openai-api-key');
    await expect(subject.resolveDefaultModelProvider()).rejects.toThrowError(
      expect.objectContaining({ code: 'PROVIDER_SECRET_MISSING' }),
    );
  });
});

describe('ProviderRegistry lifecycle', () => {
  it('switches the default provider', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    await subject.configure(ANTHROPIC, 'sk-ant-canary');
    const status = await subject.setDefaultModelProvider('openai');
    expect(status.profile_ref).toBe('openai');
    expect((await subject.resolveDefaultModelProvider())?.model).toBe('gpt-5.2');
  });

  it('fails closed when switching to an unconfigured provider', async () => {
    await expect(
      registry().setDefaultModelProvider('custom'),
    ).rejects.toThrowError(
      expect.objectContaining({ code: 'PROVIDER_NOT_CONFIGURED' }),
    );
  });

  it('deletes the profile and its secret together', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    await expect(subject.delete('openai')).resolves.toBe(true);
    await expect(profiles.get('openai')).resolves.toBeUndefined();
    await expect(secrets.scope(profiles.credentialNamespaceId).read('model-openai-api-key')).resolves.toBeUndefined();
  });

  it('reports false when deleting a provider that was never configured', async () => {
    await expect(registry().delete('custom')).resolves.toBe(false);
  });

  it('reports secret_configured per provider', async () => {
    const subject = registry();
    await subject.configure(OPENAI, CANARY);
    await subject.configure({ ...ANTHROPIC, enabled: false }, 'sk-ant-canary');
    await secrets.scope(profiles.credentialNamespaceId).delete('model-anthropic-api-key');
    const statuses = await subject.list();
    expect(
      statuses.map((entry) => [entry.profile_ref, entry.secret_configured]),
    ).toEqual([
      ['anthropic', false],
      ['openai', true],
    ]);
  });

  it('returns undefined for an unconfigured provider', async () => {
    await expect(registry().get('custom')).resolves.toBeUndefined();
  });
});
