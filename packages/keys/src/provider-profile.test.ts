import { describe, expect, it } from 'vitest';

import { ProviderProfileError } from './provider-profile-error';
import {
  ModelProviderProfileSchema,
  parseModelProviderProfile,
  type ModelProviderProfileInput,
} from './provider-profile';

const openAiProfile = (
  overrides: Partial<ModelProviderProfileInput> = {},
): ModelProviderProfileInput => ({
  adapter: 'openai_compatible',
  auth_mode: 'bearer',
  base_url: 'https://api.openai.com/v1',
  capabilities: [],
  created_at: '2026-08-05T00:00:00.000Z',
  display_name: 'OpenAI',
  enabled: true,
  kind: 'model',
  model: 'gpt-4o-mini',
  profile_ref: 'openai',
  provider_kind: 'openai',
  updated_at: '2026-08-05T00:00:00.000Z',
  ...overrides,
});

const anthropicProfile = (
  overrides: Partial<ModelProviderProfileInput> = {},
): ModelProviderProfileInput =>
  openAiProfile({
    adapter: 'anthropic',
    auth_mode: 'x_api_key',
    base_url: 'https://api.anthropic.com/v1',
    display_name: 'Anthropic',
    model: 'claude-sonnet-4-5',
    profile_ref: 'anthropic',
    provider_kind: 'anthropic',
    ...overrides,
  });

const expectRejected = (
  value: unknown,
  code = 'PROVIDER_PROFILE_INVALID',
): ProviderProfileError => {
  let thrown: unknown;
  try {
    parseModelProviderProfile(value);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(ProviderProfileError);
  expect((thrown as ProviderProfileError).code).toBe(code);
  return thrown as ProviderProfileError;
};

describe('ModelProviderProfileSchema', () => {
  it('admits the explicit opencode-go provider kind', () => {
    expect(parseModelProviderProfile({ ...openAiProfile(), provider_kind: 'opencode-go' }).provider_kind).toBe('opencode-go');
  });
  it('rejects an unauthenticated OpenCode Go profile', () => {
    const error = expectRejected(openAiProfile({
      provider_kind: 'opencode-go', auth_mode: 'none',
    }));
    expect(error.message).toBe('OpenCode Go requires bearer authentication');
  });
  it('accepts a bearer OpenAI-compatible profile', () => {
    expect(parseModelProviderProfile(openAiProfile())).toEqual({
      adapter: 'openai_compatible',
      auth_mode: 'bearer',
      base_url: 'https://api.openai.com/v1',
      capabilities: [],
      created_at: '2026-08-05T00:00:00.000Z',
      display_name: 'OpenAI',
      enabled: true,
      kind: 'model',
      model: 'gpt-4o-mini',
      profile_ref: 'openai',
      provider_kind: 'openai',
      updated_at: '2026-08-05T00:00:00.000Z',
    });
  });

  it('accepts an x_api_key Anthropic profile', () => {
    expect(parseModelProviderProfile(anthropicProfile()).adapter).toBe(
      'anthropic',
    );
  });

  it('accepts auth_mode none on an OpenAI-compatible loopback provider', () => {
    const parsed = parseModelProviderProfile(
      openAiProfile({
        auth_mode: 'none',
        base_url: 'http://localhost:11434/v1',
        profile_ref: 'local-ollama',
        provider_kind: 'custom',
      }),
    );
    expect(parsed.auth_mode).toBe('none');
  });

  it('normalizes the base URL and trims surrounding whitespace on strings', () => {
    const parsed = parseModelProviderProfile(
      openAiProfile({
        base_url: 'https://api.openai.com/v1/',
        display_name: '  OpenAI  ',
      }),
    );
    expect(parsed.base_url).toBe('https://api.openai.com/v1');
    expect(parsed.display_name).toBe('OpenAI');
  });

  it('rejects an anthropic adapter that is not x_api_key', () => {
    const error = expectRejected(anthropicProfile({ auth_mode: 'bearer' }));
    expect(error.message).toBe('Anthropic requires x_api_key authentication');
  });

  it('rejects an openai_compatible adapter using x_api_key', () => {
    const error = expectRejected(openAiProfile({ auth_mode: 'x_api_key' }));
    expect(error.message).toBe(
      'OpenAI-compatible providers support bearer or no authentication',
    );
  });

  it('rejects an unknown provider kind', () => {
    expectRejected(openAiProfile({ provider_kind: 'mistral' as never }));
  });

  it('accepts a catalog vendor kind paired with its own adapter', () => {
    const parsed = parseModelProviderProfile(
      openAiProfile({
        base_url: 'https://api.groq.com/openai/v1',
        display_name: 'Groq',
        profile_ref: 'groq',
        provider_kind: 'groq',
      }),
    );
    expect(parsed.provider_kind).toBe('groq');
    expect(parsed.adapter).toBe('openai_compatible');
  });

  it('rejects a catalog vendor kind paired with the other adapter', () => {
    const error = expectRejected(
      openAiProfile({
        base_url: 'https://api.anthropic.com/v1',
        profile_ref: 'anthropic',
        provider_kind: 'anthropic',
      }),
    );
    expect(error.message).toContain('anthropic adapter');

    expectRejected(
      anthropicProfile({
        base_url: 'https://api.deepseek.com',
        profile_ref: 'deepseek',
        provider_kind: 'deepseek',
      }),
    );
  });

  it('leaves the custom kind free to pick either adapter', () => {
    expect(
      parseModelProviderProfile(openAiProfile({ provider_kind: 'custom' }))
        .adapter,
    ).toBe('openai_compatible');
    expect(
      parseModelProviderProfile(anthropicProfile({ provider_kind: 'custom' }))
        .adapter,
    ).toBe('anthropic');
  });

  it('lets a vendor kind point at a self-hosted gateway, so the catalog is not a URL constraint', () => {
    expect(
      parseModelProviderProfile(
        openAiProfile({
          base_url: 'https://gateway.example.com/v1',
          profile_ref: 'deepseek',
          provider_kind: 'deepseek',
        }),
      ).base_url,
    ).toBe('https://gateway.example.com/v1');
  });

  it('accepts two independent custom profiles under one provider kind', () => {
    const primary = parseModelProviderProfile(
      openAiProfile({
        base_url: 'https://openrouter.ai/api/v1',
        profile_ref: 'openrouter-primary',
        provider_kind: 'custom',
      }),
    );
    const backup = parseModelProviderProfile(
      openAiProfile({
        base_url: 'https://openrouter.ai/api/v1',
        profile_ref: 'openrouter-backup',
        provider_kind: 'custom',
      }),
    );
    expect([primary.profile_ref, backup.profile_ref]).toEqual([
      'openrouter-primary',
      'openrouter-backup',
    ]);
    expect(primary.provider_kind).toBe(backup.provider_kind);
  });

  it('rejects a profile ref that is not a lowercase portable identifier', () => {
    expectRejected(openAiProfile({ profile_ref: '../escape' }));
    expectRejected(openAiProfile({ profile_ref: 'Upper' }));
    expectRejected(openAiProfile({ profile_ref: 'a'.repeat(65) }));
  });

  it('rejects an unknown or repeated capability', () => {
    expectRejected(openAiProfile({ capabilities: ['video-input'] as never }));
    const error = expectRejected(
      openAiProfile({ capabilities: ['image-input', 'image-input'] }),
    );
    expect(error.message).toBe('Provider capabilities cannot repeat');
  });

  it('rejects an unknown auth mode', () => {
    expectRejected(openAiProfile({ auth_mode: 'oauth' as never }));
  });

  it('rejects the market_data kind that stayed in the source repo', () => {
    expectRejected({ ...openAiProfile(), kind: 'market_data' });
  });

  it('reports a bad base URL with the URL error code, not the profile code', () => {
    expectRejected(
      openAiProfile({ base_url: 'http://api.openai.com/v1' }),
      'PROVIDER_URL_INVALID',
    );
  });

  it('rejects updated_at preceding created_at', () => {
    const error = expectRejected(
      openAiProfile({ updated_at: '2026-08-04T00:00:00.000Z' }),
    );
    expect(error.message).toBe('Provider updated_at cannot precede created_at');
  });

  it('rejects a non-ISO timestamp', () => {
    expectRejected(openAiProfile({ created_at: 'yesterday' }));
  });

  it('rejects an empty display name', () => {
    expectRejected(openAiProfile({ display_name: '   ' }));
  });

  it('rejects a display name over 100 characters', () => {
    expectRejected(openAiProfile({ display_name: 'a'.repeat(101) }));
  });

  it('rejects a model name over 160 characters', () => {
    expectRejected(openAiProfile({ model: 'm'.repeat(161) }));
  });

  it('rejects header-injection characters in the model name', () => {
    expectRejected(openAiProfile({ model: 'gpt-4o\r\nx-injected: 1' }));
  });

  it('rejects a non-boolean enabled flag', () => {
    expectRejected(openAiProfile({ enabled: 'true' as never }));
  });

  it('carries no secret field on the schema', () => {
    const parsed = ModelProviderProfileSchema.parse(openAiProfile());
    expect(Object.keys(parsed).sort()).toEqual([
      'adapter',
      'auth_mode',
      'base_url',
      'capabilities',
      'created_at',
      'display_name',
      'enabled',
      'kind',
      'model',
      'profile_ref',
      'provider_kind',
      'updated_at',
    ]);
  });

  it('strips unknown fields rather than carrying them through', () => {
    const parsed = ModelProviderProfileSchema.parse({
      ...openAiProfile(),
      api_key: 'sk-should-not-survive',
    });
    expect(JSON.stringify(parsed)).not.toContain('sk-should-not-survive');
  });
});
