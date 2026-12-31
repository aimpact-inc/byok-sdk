import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PI_MODEL_FIXTURE } from './fixtures/pi-model-config';
import { parseModelProviderProfile } from './provider-profile';
import { exactProviderProfileBinding, assertExactProviderProfileBinding } from './provider-profile-binding';
import { buildPiProviderProjection } from '@byok-sdk/worker';
import { assertPiLaunchArgs, buildPiProviderArgs } from '@byok-sdk/worker/internal';
import { assertPiPreparedProviderProfile } from '@byok-sdk/cli';
import { DeviceRoot, InMemoryProviderProfileStore, Providers, SqliteProviderProfileStore } from '@byok-sdk/device';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { ModelProviderProfileSchema } from './provider-profile';

const profileInput = {
  adapter: 'openai_compatible', auth_mode: 'none', base_url: 'http://127.0.0.1:9191/v1',
  capabilities: [], created_at: '2026-09-10T00:00:00.000Z', updated_at: '2026-09-10T00:00:00.000Z',
  display_name: 'Explicit test model', enabled: true, kind: 'model', model: 'glm-5.3-flash',
  profile_ref: 'test-zai', provider_kind: 'custom', pi_model: PI_MODEL_FIXTURE,
};

describe('explicit Pi model authority', () => {
  it('projects exact settings and chooses the declared thinking level', () => {
    const profile = parseModelProviderProfile(profileInput);
    const projection = buildPiProviderProjection(profile, 'pi-rpc') as any;
    const { thinkingLevel, ...settings } = PI_MODEL_FIXTURE;
    expect(projection.providers['byok-sdk-test-zai'].models).toEqual([
      { id: profile.model, name: profile.display_name, input: ['text'], ...settings },
    ]);
    expect(buildPiProviderArgs(profile, ['--mode', 'rpc'])).toEqual([
      '--mode', 'rpc', '--provider', 'byok-sdk-test-zai', '--model', profile.model, '--thinking', thinkingLevel,
    ]);
  });

  it('rejects Pi admission without explicit settings rather than applying native defaults', () => {
    const { pi_model: _, ...directProfile } = profileInput;
    const profile = parseModelProviderProfile(directProfile);
    expect(() => buildPiProviderProjection(profile, 'pi-rpc')).toThrow(/requires explicit pi_model/);
    expect(() => buildPiProviderArgs(profile, ['--mode', 'rpc'])).toThrow(/requires explicit pi_model/);
  });

  it.each([
    { ...PI_MODEL_FIXTURE, contextWindow: 0 },
    { ...PI_MODEL_FIXTURE, maxTokens: 1_000_001 },
    { ...PI_MODEL_FIXTURE, thinkingLevel: 'off' },
    { ...PI_MODEL_FIXTURE, providerId: 'opencode' },
    { ...PI_MODEL_FIXTURE, providerId: 'opencode-go' },
    { ...PI_MODEL_FIXTURE, api: 'openai-responses', providerId: 'opencode-go', compat: {} },
    { ...PI_MODEL_FIXTURE, compat: { ...PI_MODEL_FIXTURE.compat, headers: { Authorization: 'forbidden' } } },
    { ...PI_MODEL_FIXTURE, thinkingLevelMap: { low: 'low' } },
  ])('rejects incomplete or conflicting model settings', (pi_model) => {
    expect(() => parseModelProviderProfile({ ...profileInput, pi_model })).toThrow();
  });

  // pi-ai 1.2.0 `providers/data/xai.json` grok-4.7, minus the catalog-only identity, endpoint and cost fields.
  const XAI_RESPONSES_MODEL = {
    api: 'openai-responses', contextWindow: 500_000, maxTokens: 500_000, reasoning: true, thinkingLevel: 'low',
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
    compat: { supportsLongCacheRetention: false },
    inputLimits: { images: { resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 } } },
  } as const;

  it('projects a declared openai-responses api on the provider and the catalog settings on the model', () => {
    const profile = parseModelProviderProfile({ ...profileInput, auth_mode: 'bearer', pi_model: XAI_RESPONSES_MODEL });
    const provider = (buildPiProviderProjection(profile, 'pi-rpc') as any).providers['byok-sdk-test-zai'];
    const { api, thinkingLevel: _, ...settings } = XAI_RESPONSES_MODEL;
    expect(provider.api).toBe(api);
    expect(provider.models).toEqual([{ id: profile.model, name: profile.display_name, input: ['text'], ...settings }]);
  });

  it('projects a declared OpenCode Go identity and binds argv without emitting providerId as a model setting', () => {
    const profile = parseModelProviderProfile({ ...profileInput,
      pi_model: { ...PI_MODEL_FIXTURE, api: 'openai-completions', providerId: 'opencode-go' } });
    const projection = buildPiProviderProjection(profile, 'pi-rpc') as any;
    expect(Object.keys(projection.providers)).toEqual(['opencode-go']);
    expect(projection.providers['opencode-go'].models[0]).not.toHaveProperty('providerId');
    expect(buildPiProviderArgs(profile, ['--mode', 'rpc']).slice(2, 4)).toEqual(['--provider', 'opencode-go']);
    expect(() => assertPiLaunchArgs(profile)).not.toThrow();
    expect(() => assertPiPreparedProviderProfile({ ...profile, auth_mode: 'bearer' }))
      .toThrow(/declares Pi providerId; the prepared model wire does not carry these fields/);
    expect(exactProviderProfileBinding(profile).profileHash).not.toBe(exactProviderProfileBinding(parseModelProviderProfile(profileInput)).profileHash);
  });

  it.each(['http://127.0.0.1:9191/v1', 'https://opencode.ai/inference/go'])('keeps the profile namespace without a declared id at %s', (base_url) => {
    const provider = (buildPiProviderProjection(parseModelProviderProfile({ ...profileInput, base_url, model: 'opencode-go/deepseek-v4.1-flash' }), 'pi-rpc') as any).providers['byok-sdk-test-zai'];
    expect(provider.api).toBe('openai-completions');
    expect(provider.models[0]).not.toHaveProperty('api');
  });

  it('admits supportsLongCacheRetention for openai-completions', () => {
    const pi_model = { ...PI_MODEL_FIXTURE, compat: { ...PI_MODEL_FIXTURE.compat, supportsLongCacheRetention: false } };
    expect(parseModelProviderProfile({ ...profileInput, pi_model }).pi_model).toEqual(pi_model);
  });

  it.each([
    ['a Completions-only compat key under openai-responses', { ...XAI_RESPONSES_MODEL, compat: { thinkingFormat: 'openai' } }, /thinkingFormat does not apply to openai-responses/],
    ['an api Pi does not serve for this adapter', { ...XAI_RESPONSES_MODEL, api: 'anthropic-messages' }, /expected one of "openai-completions"\|"openai-responses"/],
    ['an inputLimits key outside Pi\'s schema', { ...XAI_RESPONSES_MODEL, inputLimits: { images: { maxPixels: 1 } } }, /maxPixels/],
    ['a JPEG quality outside 1..100', { ...XAI_RESPONSES_MODEL, inputLimits: { images: { resize: { jpegQuality: 101 } } } }, /expected number to be <=100/],
  ])('rejects %s', (_, pi_model, message) => {
    expect(() => parseModelProviderProfile({ ...profileInput, pi_model })).toThrow(message);
  });

  it('rejects a Pi api on an anthropic profile, whose adapter decides it', () => {
    expect(() => parseModelProviderProfile({
      ...profileInput, adapter: 'anthropic', auth_mode: 'x_api_key', base_url: 'https://api.anthropic.com/v1',
      pi_model: { ...PI_MODEL_FIXTURE, api: 'openai-completions' },
    })).toThrow(/declare no Pi api/);
  });

  it.each(['api', 'contextWindow', 'maxTokens', 'thinkingLevel', 'compat', 'inputLimits'] as const)('fences changed %s before launch', (field) => {
    const original = parseModelProviderProfile(profileInput);
    const changedValues = { api: 'openai-completions', contextWindow: 900_000, maxTokens: 16_384, thinkingLevel: 'high',
      compat: { ...PI_MODEL_FIXTURE.compat, zaiToolStream: false }, inputLimits: { maxRequestBytes: 1_048_576 } };
    const changed = parseModelProviderProfile({ ...profileInput, pi_model: { ...PI_MODEL_FIXTURE, [field]: changedValues[field] } });
    const binding = exactProviderProfileBinding(original);
    expect(exactProviderProfileBinding(changed).profileHash).not.toBe(binding.profileHash);
    expect(() => assertExactProviderProfileBinding(changed, binding)).toThrow(/hash mismatch/);
  });

  it.each(['memory', 'sqlite'] as const)('persists and returns Pi configuration through %s registry', async (kind) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'byok-pi-model-'));
    const root = await DeviceRoot.open(dir);
    const store = kind === 'memory' ? new InMemoryProviderProfileStore() : new SqliteProviderProfileStore({ path: ':memory:' });
    try {
      const providers = Providers.open(root, { profileStore: store, secretStore: new InMemoryKeyStore(), now: () => new Date(profileInput.updated_at) });
      const original = parseModelProviderProfile(profileInput);
      const toProvider = (p: typeof original) => ({
        protocol: 'openai_chat' as const,
        baseUrl: p.base_url,
        model: p.model,
        contextTokens: p.pi_model?.contextWindow ?? 0,
        outputTokens: p.pi_model?.maxTokens ?? 0,
        displayName: p.display_name,
        enabled: p.enabled,
        ...(p.pi_model === undefined ? {} : { piModel: p.pi_model }),
      });
      const saved = await providers.put(original.profile_ref, toProvider(original), [], { kind: 'not_needed' });
      expect(saved.provider.piModel).toEqual(PI_MODEL_FIXTURE);
      expect((await store.get(original.profile_ref) as any).pi_model).toEqual(PI_MODEL_FIXTURE);
      const updated = parseModelProviderProfile({ ...profileInput, pi_model: { ...PI_MODEL_FIXTURE, maxTokens: 16_384 } });
      const changed = await providers.put(updated.profile_ref, toProvider(updated), [], { kind: 'not_needed' });
      expect(changed.binding.profileHash).not.toBe(saved.binding.profileHash);
      expect(BigInt(changed.binding.profileRevision)).toBeGreaterThan(BigInt(saved.binding.profileRevision));
    } finally {
      await store.close();
      await root.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Pi compat keys added for the pinned pi-ai catalog', () => {
  const anthropicProfile = {
    ...profileInput, adapter: 'anthropic', auth_mode: 'x_api_key', base_url: 'https://api.anthropic.com/v1',
  } as const;

  it.each([
    ['openai-completions', 'supportsStrictMode'],
    ['openai-completions', 'requiresReasoningContentOnAssistantMessages'],
    ['openai-completions', 'sendSessionAffinityHeaders'],
    ['openai-responses', 'supportsStrictMode'],
  ] as const)('admits %s compat.%s and projects it to Pi', (api, key) => {
    const pi_model = { ...PI_MODEL_FIXTURE, ...(api === 'openai-responses' ? { api } : {}),
      compat: api === 'openai-responses' ? { [key]: true } : { ...PI_MODEL_FIXTURE.compat, [key]: true } };
    const profile = parseModelProviderProfile({ ...profileInput, pi_model });
    const model = (buildPiProviderProjection(profile, 'pi-rpc') as any).providers['byok-sdk-test-zai'].models[0];
    expect(model.compat).toEqual(pi_model.compat);
  });

  it('admits compat.forceAdaptiveThinking on an anthropic profile and projects it to Pi', () => {
    const pi_model = { ...PI_MODEL_FIXTURE, compat: { forceAdaptiveThinking: true } };
    const profile = parseModelProviderProfile({ ...anthropicProfile, pi_model });
    const provider = (buildPiProviderProjection(profile, 'pi-rpc') as any).providers['byok-sdk-test-zai'];
    expect(provider.api).toBe('anthropic-messages');
    expect(provider.models[0].compat).toEqual({ forceAdaptiveThinking: true });
  });

  it('admits compat.sendSessionAffinityHeaders and compat.allowEmptySignature on an anthropic profile and projects both to Pi', () => {
    const compat = { sendSessionAffinityHeaders: true, allowEmptySignature: false };
    const profile = parseModelProviderProfile({ ...anthropicProfile, pi_model: { ...PI_MODEL_FIXTURE, compat } });
    const provider = (buildPiProviderProjection(profile, 'pi-rpc') as any).providers['byok-sdk-test-zai'];
    expect(provider.api).toBe('anthropic-messages');
    expect(provider.models[0].compat).toEqual(compat);
  });

  it.each([
    ['sendSessionAffinityHeaders', 'true'],
    ['sendSessionAffinityHeaders', 1],
    ['allowEmptySignature', 'false'],
    ['allowEmptySignature', null],
  ] as const)('rejects compat.%s set to %j, which Pi types as a boolean', (key, value) => {
    const result = ModelProviderProfileSchema.safeParse({ ...anthropicProfile, pi_model: { ...PI_MODEL_FIXTURE, compat: { [key]: value } } });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => [issue.path.join('.'), issue.code]))
      .toEqual([[`pi_model.compat.${key}`, 'invalid_type']]);
  });

  it('refuses sendSessionAffinityHeaders on the prepared entry, whose frozen wire does not carry it', () => {
    const pi_model = { ...PI_MODEL_FIXTURE, compat: { ...PI_MODEL_FIXTURE.compat, sendSessionAffinityHeaders: true } };
    const profile = parseModelProviderProfile({ ...profileInput, auth_mode: 'bearer', pi_model });
    expect(() => assertPiPreparedProviderProfile(profile))
      .toThrow(/declares Pi compat\.sendSessionAffinityHeaders; the prepared model wire does not carry these fields/);
  });

  it('refuses an allowEmptySignature profile on the prepared entry, which compiles no anthropic-messages request', () => {
    const profile = parseModelProviderProfile({ ...anthropicProfile, pi_model: { ...PI_MODEL_FIXTURE, compat: { allowEmptySignature: true } } });
    expect(() => assertPiPreparedProviderProfile(profile)).toThrow(/anthropic adapter; the prepared runtime entry compiles openai-completions only/);
  });

  it.each([
    ['openai-completions forceAdaptiveThinking', profileInput, { compat: { forceAdaptiveThinking: true } }, /forceAdaptiveThinking does not apply to openai-completions/],
    ['openai-responses forceAdaptiveThinking', profileInput, { api: 'openai-responses', compat: { forceAdaptiveThinking: true } }, /forceAdaptiveThinking does not apply to openai-responses/],
    ['openai-responses requiresReasoningContentOnAssistantMessages', profileInput, { api: 'openai-responses', compat: { requiresReasoningContentOnAssistantMessages: true } }, /requiresReasoningContentOnAssistantMessages does not apply to openai-responses/],
    ['openai-completions allowEmptySignature', profileInput, { compat: { allowEmptySignature: true } }, /allowEmptySignature does not apply to openai-completions/],
    ['openai-responses allowEmptySignature', profileInput, { api: 'openai-responses', compat: { allowEmptySignature: true } }, /allowEmptySignature does not apply to openai-responses/],
    ['openai-responses sendSessionAffinityHeaders', profileInput, { api: 'openai-responses', compat: { sendSessionAffinityHeaders: true } }, /sendSessionAffinityHeaders does not apply to openai-responses/],
  ] as const)('rejects %s', (_, base, override, message) => {
    expect(() => parseModelProviderProfile({ ...base, pi_model: { ...PI_MODEL_FIXTURE, ...override } })).toThrow(message);
  });
});

describe('Pi configuration without a thinkingLevelMap', () => {
  const { thinkingLevelMap: _, ...NO_MAP } = PI_MODEL_FIXTURE;

  it('admits a reasoning model without a map, projects no map and launches the declared level', () => {
    const profile = parseModelProviderProfile({ ...profileInput, pi_model: NO_MAP });
    expect(profile.pi_model).toEqual(NO_MAP);
    const model = (buildPiProviderProjection(profile, 'pi-rpc') as any).providers['byok-sdk-test-zai'].models[0];
    expect(Object.hasOwn(model, 'thinkingLevelMap')).toBe(false);
    expect(buildPiProviderArgs(profile, ['--mode', 'rpc']).slice(-2)).toEqual(['--thinking', NO_MAP.thinkingLevel]);
  });

  it.each(['off', 'minimal', 'low', 'medium', 'high'] as const)('admits thinking level %s', (thinkingLevel) => {
    expect(parseModelProviderProfile({ ...profileInput, pi_model: { ...NO_MAP, thinkingLevel } }).pi_model?.thinkingLevel)
      .toBe(thinkingLevel);
  });

  it.each(['xhigh', 'max'] as const)('refuses thinking level %s, which Pi offers only when the map names it', (thinkingLevel) => {
    expect(() => parseModelProviderProfile({ ...profileInput, pi_model: { ...NO_MAP, thinkingLevel } }))
      .toThrow(/Pi thinking level is not supported by the declared model/);
  });

  it('passes the prepared entry admission, because the prepared wire may leave the map out', () => {
    const profile = parseModelProviderProfile({ ...profileInput, auth_mode: 'bearer', pi_model: NO_MAP });
    expect(() => assertPiPreparedProviderProfile(profile)).not.toThrow();
  });

  it('reads a map key set to undefined as no map', () => {
    const absent = parseModelProviderProfile({ ...profileInput, pi_model: NO_MAP });
    const declaredUndefined = parseModelProviderProfile({ ...profileInput, pi_model: { ...NO_MAP, thinkingLevelMap: undefined } });
    expect(exactProviderProfileBinding(declaredUndefined).profileHash).toBe(exactProviderProfileBinding(absent).profileHash);
    expect(JSON.stringify(buildPiProviderProjection(declaredUndefined, 'pi-rpc')))
      .toBe(JSON.stringify(buildPiProviderProjection(absent, 'pi-rpc')));
  });

  it.each(['memory', 'sqlite'] as const)('persists it through %s registry unchanged, with the same hash', async (kind) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'byok-pi-model-nomap-'));
    const root = await DeviceRoot.open(dir);
    const store = kind === 'memory' ? new InMemoryProviderProfileStore() : new SqliteProviderProfileStore({ path: ':memory:' });
    try {
      const providers = Providers.open(root, { profileStore: store, secretStore: new InMemoryKeyStore(), now: () => new Date(profileInput.updated_at) });
      const original = parseModelProviderProfile({ ...profileInput, pi_model: NO_MAP });
      const saved = await providers.put(original.profile_ref, {
        protocol: 'openai_chat',
        baseUrl: original.base_url,
        model: original.model,
        contextTokens: original.pi_model?.contextWindow ?? 0,
        outputTokens: original.pi_model?.maxTokens ?? 0,
        displayName: original.display_name,
        enabled: original.enabled,
        ...(original.pi_model === undefined ? {} : { piModel: original.pi_model }),
      }, [], { kind: 'not_needed' });
      const stored = await store.get(original.profile_ref);
      expect(stored?.pi_model).toEqual(NO_MAP);
      expect(Object.hasOwn(stored!.pi_model!, 'thinkingLevelMap')).toBe(false);
      expect(exactProviderProfileBinding(stored!).profileHash).toBe(saved.binding.profileHash);
    } finally {
      await store.close();
      await root.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('assertPiLaunchArgs', () => {
  it('accepts a profile whose launch values the Pi rpc host takes', () => {
    expect(() => assertPiLaunchArgs(parseModelProviderProfile(profileInput))).not.toThrow();
  });

  it('refuses a model the Pi rpc host reads as a flag, at validation and at argv build', () => {
    const profile = parseModelProviderProfile({ ...profileInput, model: '--tools' });
    expect(() => assertPiLaunchArgs(profile)).toThrow(/Pi --model value "--tools" is not accepted by the Pi rpc host/);
    expect(() => buildPiProviderArgs(profile, ['--mode', 'rpc'])).toThrow(/is not accepted by the Pi rpc host/);
  });

  it.each(['--flag', '  ', 'model\tname', 'model\u0085name', 'x'.repeat(161)])('refuses an invalid explicit model ID (%j)', modelId => {
    expect(() => assertPiLaunchArgs(parseModelProviderProfile(profileInput), modelId)).toThrow(/Pi --model value/);
  });

  it('refuses a profile without pi_model', () => {
    const { pi_model: _, ...directProfile } = profileInput;
    expect(() => assertPiLaunchArgs(parseModelProviderProfile(directProfile))).toThrow(/requires explicit pi_model/);
  });
});
