import { describe, expect, it } from 'vitest';
import {
  MODEL_CAPABILITIES,
  MODEL_FAMILIES,
  type ModelProfileOverlay,
  QUOTA_ACCOUNTS,
} from '@byok-sdk/bot-collaboration';
import { RUNTIME_IDS } from '@byok-sdk/wire';
import {
  LOGICAL_MODEL_IDS,
  MODEL_PROFILES,
  isLogicalModelId,
  mergeModelProfile,
} from './model-profiles.ts';

describe('MODEL_PROFILES built-in catalog (ADR-064 D2)', () => {
  it('ships all 14 ADR-064 logical models, deeply frozen, with valid SDK runtime routes', () => {
    expect(LOGICAL_MODEL_IDS).toEqual([
      'opus',
      'sonnet',
      'agy-opus',
      'fable',
      'haiku',
      'carbon',
      'neon',
      'helium',
      'astra',
      'sol',
      'luna',
      'glm-5.3-flash',
      'glm-5.4',
      'deepseek-v4.1-flash',
    ]);
    expect(Object.keys(MODEL_PROFILES)).toEqual([...LOGICAL_MODEL_IDS]);
    expect(Object.isFrozen(MODEL_PROFILES)).toBe(true);
    expect(Object.isFrozen(LOGICAL_MODEL_IDS)).toBe(true);
    expect(Object.isFrozen(MODEL_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(MODEL_FAMILIES)).toBe(true);
    expect(Object.isFrozen(QUOTA_ACCOUNTS)).toBe(true);

    const runtimeSet = new Set<string>(RUNTIME_IDS);
    const capabilitySet = new Set<string>(MODEL_CAPABILITIES);
    for (const id of LOGICAL_MODEL_IDS) {
      const profile = MODEL_PROFILES[id];
      expect(profile.id).toBe(id);
      expect(Object.isFrozen(profile)).toBe(true);
      expect(Object.isFrozen(profile.routes)).toBe(true);
      expect(Object.isFrozen(profile.capabilities)).toBe(true);
      expect(profile.routes.length).toBeGreaterThan(0);
      expect(profile.bestFor.trim().length).toBeGreaterThan(0);
      for (const r of profile.routes) {
        expect(Object.isFrozen(r)).toBe(true);
        expect(runtimeSet.has(r.runtimeId)).toBe(true);
        expect(r.model.length).toBeGreaterThan(0);
      }
      for (const cap of profile.capabilities) expect(capabilitySet.has(cap)).toBe(true);
    }

    expect(MODEL_PROFILES.sonnet).toEqual({
      id: 'sonnet',
      family: 'anthropic',
      quotaAccount: 'claude',
      routes: [{ runtimeId: 'claude', model: 'sonnet', effort: 'high' }],
      tier: 'deep',
      capabilities: ['coding', 'frontend', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
      relativeSpeed: 'medium',
      relativeCost: 'medium',
      bestFor: 'Everyday coding, writing, and analysis at balanced speed and cost',
    });
    // Spot-check ADR-064 settled details: glm-5.4 is fast + api_key; agy-opus uses agy_other; sol has codex + pi routes.
    expect(MODEL_PROFILES['glm-5.4']).toMatchObject({
      family: 'zhipu',
      quotaAccount: 'api_key',
      tier: 'fast',
      capabilities: ['coding', 'reasoning', 'tool_reliability'],
      relativeSpeed: 'fast',
      relativeCost: 'low',
    });
    expect(MODEL_PROFILES['agy-opus']).toMatchObject({
      family: 'anthropic',
      quotaAccount: 'agy_other',
      tier: 'deep',
      routes: [{ runtimeId: 'agy', model: 'claude-opus-5-5-high' }],
    });
    expect(MODEL_PROFILES.sol.routes).toEqual([
      { runtimeId: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
      { runtimeId: 'pi', model: 'magpie/codex/gpt-6.2-sol', effort: 'high' },
    ]);
    expect(MODEL_PROFILES.helium).toMatchObject({
      id: 'helium',
      family: 'google',
      quotaAccount: 'agy_gemini',
      tier: 'fast',
      relativeSpeed: 'fast',
      relativeCost: 'low',
      capabilities: ['coding', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
      routes: [
        { runtimeId: 'agy', model: 'gemini-helium', effort: 'xhigh' },
        { runtimeId: 'pi', model: 'google-ai-ultra/gemini-helium', effort: 'xhigh' },
      ],
    });
    expect(MODEL_PROFILES['deepseek-v4.1-flash']).toMatchObject({
      tier: 'fast',
      capabilities: ['coding', 'long_context', 'reasoning', 'tool_reliability'],
      routes: [{ runtimeId: 'pi', model: 'magpie/group/deepseek-v4.1-flash', effort: 'high' }],
    });
  });

  it('guards built-in lookup against unknown and prototype property names', () => {
    expect(isLogicalModelId('opus')).toBe(true);
    expect(isLogicalModelId('helium')).toBe(true);
    expect(isLogicalModelId('hydrogen')).toBe(false);
    expect(isLogicalModelId('unknown-model')).toBe(false);
    expect(isLogicalModelId('toString')).toBe(false);
    expect(isLogicalModelId('__proto__')).toBe(false);
  });
});

describe('mergeModelProfile (ADR-064 D2–D4)', () => {
  it('returns the SDK profile with sdk provenance when no overlay is given', () => {
    const merged = mergeModelProfile('sol');
    expect(merged.status).toBe('classified');
    if (merged.status !== 'classified') throw new Error('unreachable');
    expect(merged.logicalModelId).toBe('sol');
    expect(merged.baseSource).toBe('sdk');
    expect(merged.tier).toEqual({ value: 'deep', source: 'sdk' });
    expect(merged.family).toEqual({ value: 'openai', source: 'sdk' });
    expect(merged.quotaAccount).toEqual({ value: 'chatgpt', source: 'sdk' });
    expect(merged.relativeSpeed).toEqual({ value: 'medium', source: 'sdk' });
    expect(merged.relativeCost).toEqual({ value: 'medium', source: 'sdk' });
    expect(merged.bestFor).toEqual({ value: MODEL_PROFILES.sol.bestFor, source: 'sdk' });
    expect(merged.capabilities).toEqual([
      { value: 'coding', source: 'sdk' },
      { value: 'vision', source: 'sdk' },
      { value: 'reasoning', source: 'sdk' },
      { value: 'tool_reliability', source: 'sdk' },
    ]);
    expect(merged.note).toBeUndefined();
    expect(merged.enabled).toBe(true);
    expect(merged.unavailable).toBe(false);
    expect(merged.priority).toBeUndefined();
    expect(merged.routes).toBe(MODEL_PROFILES.sol.routes);
  });

  it('overrides tier with user provenance while keeping untouched fields sdk-sourced', () => {
    const merged = mergeModelProfile('sol', { tier: 'fast', priority: 2, enabled: false, unavailable: true });
    expect(merged.status).toBe('classified');
    if (merged.status !== 'classified') throw new Error('unreachable');
    expect(merged.tier).toEqual({ value: 'fast', source: 'user' });
    expect(merged.bestFor?.source).toBe('sdk');
    expect(merged.capabilities.every(c => c.source === 'sdk')).toBe(true);
    expect(merged.priority).toBe(2);
    expect(merged.enabled).toBe(false);
    expect(merged.unavailable).toBe(true);
  });

  it('adds and removes capabilities with per-tag provenance and remove precedence', () => {
    const overlay: ModelProfileOverlay = {
      // 'coding' is already sdk; 'frontend' and 'long_context' are new user additions;
      // 'vision' removes an sdk tag; 'long_context' in both add and remove is removed.
      addCapabilities: ['coding', 'frontend', 'long_context'],
      removeCapabilities: ['vision', 'long_context'],
    };
    const merged = mergeModelProfile('sol', overlay);
    expect(merged.status).toBe('classified');
    if (merged.status !== 'classified') throw new Error('unreachable');
    expect(merged.capabilities).toEqual([
      { value: 'coding', source: 'sdk' },
      { value: 'frontend', source: 'user' },
      { value: 'reasoning', source: 'sdk' },
      { value: 'tool_reliability', source: 'sdk' },
    ]);
  });

  it('attaches a trimmed user note and drops blank notes', () => {
    const withNote = mergeModelProfile('haiku', { note: '  Prefer for quick triage  ' });
    expect(withNote.note).toEqual({ value: 'Prefer for quick triage', source: 'user' });
    const blankNote = mergeModelProfile('haiku', { note: '   \t\n ' });
    expect(blankNote.note).toBeUndefined();
  });

  it('returns unclassified when logicalModelId is missing, unknown, or a prototype key without user classification', () => {
    for (const id of [undefined, '', 'future-model-2027', 'toString', '__proto__']) {
      const merged = mergeModelProfile(id, { enabled: true, priority: 1, unavailable: true, note: 'Needs tagging' });
      expect(merged).toEqual({
        status: 'unclassified',
        ...(id === undefined ? {} : { logicalModelId: id }),
        enabled: true,
        priority: 1,
        unavailable: true,
        note: { value: 'Needs tagging', source: 'user' },
      });
    }
  });

  it('classifies an unknown or missing logicalModelId when user classification is provided', () => {
    const merged = mergeModelProfile('custom-v9', {
      priority: 0,
      classification: {
        tier: 'deep',
        capabilities: ['coding', 'reasoning'],
        bestFor: '  Internal reasoning model  ',
        quotaAccount: 'api_key',
        relativeSpeed: 'medium',
        relativeCost: 'low',
      },
      addCapabilities: ['frontend'],
      removeCapabilities: ['reasoning'],
      note: 'Use for backend refactors',
    });
    expect(merged).toEqual({
      status: 'classified',
      logicalModelId: 'custom-v9',
      baseSource: 'user',
      quotaAccount: { value: 'api_key', source: 'user' },
      routes: [],
      tier: { value: 'deep', source: 'user' },
      capabilities: [
        { value: 'coding', source: 'user' },
        { value: 'frontend', source: 'user' },
      ],
      relativeSpeed: { value: 'medium', source: 'user' },
      relativeCost: { value: 'low', source: 'user' },
      bestFor: { value: 'Internal reasoning model', source: 'user' },
      note: { value: 'Use for backend refactors', source: 'user' },
      enabled: true,
      priority: 0,
      unavailable: false,
    });
  });

  it('classifies a missing logicalModelId with minimal classification and lets overlay.tier override classification.tier', () => {
    const merged = mergeModelProfile(undefined, {
      tier: 'fast',
      classification: { tier: 'deep', capabilities: [] },
    });
    expect(merged).toEqual({
      status: 'classified',
      baseSource: 'user',
      routes: [],
      tier: { value: 'fast', source: 'user' },
      capabilities: [],
      enabled: true,
      unavailable: false,
    });
  });
});
