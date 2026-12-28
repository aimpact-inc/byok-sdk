import { describe, expect, it } from 'vitest';
import { MODEL_PROFILES } from '../../../examples/desktop-bot-app/src/host/keys/model-profiles.js';
import type { CollaborationState } from './model.js';
import { recordQuotaRead, assignThreadProviders, availableProviderModels, selectThreadProviders, threadChoices, threadModelPick, threadWithheld, validateProviderConfiguration, type BotExecutionTemplate, type BotRuntimeAccess } from './providers.js';
import { composeBotExecution } from './team.js';
import { hash } from '@byok-sdk/kernel';
import { daemonRuntimeAccess } from '../../../examples/desktop-bot-app/src/host/personal-host.js';

const template = (harnessId: string, modelId: string, deviceId = 'device-1') => ({
  deviceId,
  payload: { target: { lane: 'harness', harnessId, selection: { mode: 'subscription', modelId } } },
}) as unknown as BotExecutionTemplate;

const models = {
  'claude:opus': template('claude', 'opus'),
  'claude:sonnet': template('claude', 'sonnet'),
  'codex:gpt': template('codex', 'gpt'),
};
const runtime = (effort: boolean): BotRuntimeAccess => ({
  turnAdmitted: () => true,
  describe: () => ({ coordinator: 'native', supportsEffort: effort }) as never,
});
const stateWith = (threadModel?: { model: string; effort?: string }) => ({
  providers: { configuration: { coordinator: 'claude:opus', bots: threadModel ? { 'bot-1': { threadModel } } : {} } },
}) as unknown as CollaborationState;

describe('composer thread model pick (ADR-064 D6, #2856 W7)', () => {
  it('admits a model inside the coordinator harness, with an effort only where the runtime takes one', () => {
    const config = (threadModel: { model: string; effort?: string }) => ({ coordinator: 'claude:opus', bots: { 'bot-1': { threadModel } } });
    expect(() => validateProviderConfiguration(config({ model: 'claude:sonnet', effort: 'high' }), models, runtime(true))).not.toThrow();
    expect(() => validateProviderConfiguration(config({ model: 'codex:gpt' }), models, runtime(true))).toThrow('Invalid thread model: codex:gpt');
    expect(() => validateProviderConfiguration(config({ model: 'gone' }), models, runtime(true))).toThrow('Invalid thread model: gone');
    expect(() => validateProviderConfiguration(config({ model: 'claude:sonnet', effort: 'high' }), models, runtime(false)))
      .toThrow('Invalid thread model effort: high');
    expect(() => validateProviderConfiguration(config({ model: 'claude:sonnet', effort: 'two words' }), models, runtime(true)))
      .toThrow('Invalid thread model effort');
    expect(() => validateProviderConfiguration({ bots: { 'bot-1': { threadModel: { model: 'claude:sonnet' } } } }, models, runtime(true)))
      .toThrow('Invalid thread model: claude:sonnet');
    // Without an override or App default, main runs on the Bot's own model (`coordinatorKey`): the pick follows it.
    const bare = { bots: { 'bot-1': { threadModel: { model: 'claude:sonnet' } } } };
    expect(() => validateProviderConfiguration(bare, models, runtime(true), (botId) => (botId === 'bot-1' ? 'claude:opus' : undefined))).not.toThrow();
    expect(() => validateProviderConfiguration(bare, models, runtime(true), () => 'codex:gpt')).toThrow('Invalid thread model: claude:sonnet');
  });

  it('offers only the picked model while it can take work, and the whole list (auto) otherwise', () => {
    const providers = [{ key: 'codex:gpt' }, { key: 'claude:sonnet' }];
    expect(threadChoices(stateWith({ model: 'claude:sonnet' }), 'bot-1', models, providers)).toEqual([{ key: 'claude:sonnet' }]);
    expect(threadChoices(stateWith({ model: 'claude:opus' }), 'bot-1', models, providers)).toEqual(providers);
    expect(threadChoices(stateWith(), 'bot-1', models, providers)).toEqual(providers);
    expect(threadChoices(stateWith({ model: 'claude:sonnet' }), 'bot-2', models, providers)).toEqual(providers);
    expect(threadModelPick(stateWith({ model: 'removed' }), 'bot-1', models)).toBeUndefined();
  });

  it('keeps unknown quota eligible for automatic and picked models, reports unavailable/reauth_required/provider_exhausted fallbacks, and records them in assignThreadProviders (#3464)', () => {
    const classified = {
      'claude:opus': { ...template('claude', 'opus'), logicalModelId: 'opus', modelProfile: MODEL_PROFILES.opus },
      'claude:sonnet': { ...template('claude', 'sonnet'), logicalModelId: 'sonnet', modelProfile: MODEL_PROFILES.sonnet },
      'codex:sol': { ...template('codex', 'sol'), logicalModelId: 'sol', modelProfile: MODEL_PROFILES.sol },
    } as Record<string, BotExecutionTemplate>;
    const rt: BotRuntimeAccess = {
      turnAdmitted: () => true,
      describe: () => ({ coordinator: 'native', readerResourceFolders: true, capabilities: { resume: true, durableLane: false } }) as never,
    };
    const makeState = (claudeRead: unknown, threadModel?: { model: string }) => ({
      team: { bots: { 'bot-1': { execution: { deviceId: 'device-1' } } } },
      threads: {
        t1: { id: 't1', botId: 'bot-1', title: 'R', origin: 'routine', state: 'open', lastTurnOrdinal: 0, createdAt: 0 },
      },
      providers: {
        configuration: { coordinator: 'claude:opus', bots: threadModel ? { 'bot-1': { threadModel } } : {} },
        usage: {
          ...(claudeRead === undefined ? {} : { [hash(['device-1', 'claude', null])]: claudeRead }),
          [hash(['device-1', 'codex', null])]: { kind: 'available', readAt: 0, rateLimited: false, windows: [{ usedRatio: 0.1 }] },
        },
      },
    }) as unknown as CollaborationState;

    const unread = makeState(undefined, { model: 'claude:sonnet' });
    expect(availableProviderModels(unread, 'bot-1', classified, rt, 100, () => true).map(p => p.key)).toEqual(['claude:opus', 'claude:sonnet', 'codex:sol']);
    expect(selectThreadProviders(unread, 'bot-1', classified, rt, 100, () => true).fallback).toBeUndefined();

    const autoReadFailed = makeState({ kind: 'read_failed', readAt: 0 });
    expect(availableProviderModels(autoReadFailed, 'bot-1', classified, rt, 100, () => true).map(p => p.key)).toEqual(['claude:opus', 'claude:sonnet', 'codex:sol']);

    // A generic throttle cannot turn a partially used week into a week-long ban.
    const limited = makeState({ kind: 'available', readAt: 0, rateLimited: true,
      windows: [5, 168].map(h => ({ usedRatio: 0.3, resetsAt: new Date(h * 3_600_000).toISOString() })) });
    const choices = (at: number) => availableProviderModels(limited, 'bot-1', classified, rt, at, () => true).map(p => p.key);
    expect(choices(100)).toEqual(['codex:sol']);
    expect(choices(30_000)).toEqual(['claude:opus', 'claude:sonnet', 'codex:sol']);

    const id = hash(['device-1', 'claude', null]);
    const hour = 3_600_000;
    recordQuotaRead(limited, id, { kind: 'available', rateLimited: false,
      windows: [{ label: 'week', usedRatio: 1, resetsAt: new Date(2 * hour).toISOString() }] }, 0);
    recordQuotaRead(limited, id, undefined, hour);
    expect(choices(hour)).toEqual(['codex:sol']);
    expect(choices(2 * hour)).toContain('claude:opus');
    recordQuotaRead(limited, id, { kind: 'reauth_required' }, 2 * hour);
    recordQuotaRead(limited, id, undefined, 3 * hour);
    expect(choices(3 * hour)).toEqual(['codex:sol']);
    recordQuotaRead(limited, id, { kind: 'available', rateLimited: true,
      windows: [{ label: 'expired', usedRatio: 1, resetsAt: new Date(hour).toISOString() }] }, 4 * hour);
    expect(choices(4 * hour)).toEqual(['codex:sol']);
    expect(choices(4 * hour + 30_000)).toContain('claude:opus');

    // unavailable pick: falls back with reason 'unavailable' and assignThreadProviders records it.
    const unavailable = makeState({ kind: 'unavailable', readAt: 0 }, { model: 'claude:sonnet' });
    expect(selectThreadProviders(unavailable, 'bot-1', classified, rt, 100, () => true).fallback).toEqual({ picked: 'claude:sonnet', reason: 'unavailable' });
    assignThreadProviders(unavailable, botId => selectThreadProviders(unavailable, botId, classified, rt, 100, () => true));
    expect(unavailable.threads.t1).toMatchObject({ provider: 'codex:sol', providerFallback: { picked: 'claude:sonnet', reason: 'unavailable' } });
  });

  it('gives a thread no runtime that the user lets run only without asking, and says why the pick was not used, until the user turns that on', () => {
    const rows = {
      'agy:pro': { ...template('agy', 'pro'), logicalModelId: 'opus', modelProfile: MODEL_PROFILES.opus },
      'codex:sol': { ...template('codex', 'sol'), logicalModelId: 'sol', modelProfile: MODEL_PROFILES.sol },
    } as Record<string, BotExecutionTemplate>;
    const adapter = (id: string, onlyWithoutAsking: boolean) => ({ descriptor: {
      id, onlyWithoutAsking, coordinator: 'tools-off', selectionModes: ['subscription'], readerResourceFolders: true, capabilities: { resume: true },
    } });
    let runWithoutAsking = false;
    const access = daemonRuntimeAccess({
      status: () => ({ deviceId: 'device-1', runWithoutAsking, runtimes: ['agy', 'codex'].map(id => ({ id, present: true, outcome: 'available' })) }),
    } as never, [adapter('agy', true), adapter('codex', false)] as never);
    const read = { kind: 'available', readAt: 0, rateLimited: false, windows: [{ usedRatio: 0.1 }] };
    const state = {
      team: { bots: { 'bot-1': { execution: { deviceId: 'device-1' } } } }, threads: {},
      providers: {
        configuration: { coordinator: 'agy:pro', bots: { 'bot-1': { threadModel: { model: 'agy:pro' } } } },
        usage: { [hash(['device-1', 'agy', null])]: read, [hash(['device-1', 'codex', null])]: read },
      },
    } as unknown as CollaborationState;
    const select = () => {
      const { providers, fallback } = selectThreadProviders(state, 'bot-1', rows, access, 100, () => true);
      return { keys: providers.map(({ key }) => key), fallback };
    };
    expect(select()).toEqual({ keys: ['codex:sol'], fallback: { picked: 'agy:pro', reason: 'unavailable' } });
    expect(threadWithheld(state, 'bot-1', 'agy:pro', rows, access, () => true)).toBe(true);
    // Without a model of its own the thread waits for codex, not for the setting.
    expect(threadWithheld(state, 'bot-1', undefined, rows, access, () => true)).toBe(false);
    // The main chat of agy on macOS denies its own tools, so it stays.
    expect(access.describe('device-1', 'agy')?.coordinator).toBe('tools-off');
    runWithoutAsking = true;
    expect(select()).toEqual({ keys: ['agy:pro'], fallback: undefined });
    expect(threadWithheld(state, 'bot-1', 'agy:pro', rows, access, () => true)).toBe(false);
  });

  it('classifies a template from Host-supplied modelProfile with overlays and strips modelProfile from composed executions (#3523)', () => {
    const custom: BotExecutionTemplate = {
      ...template('pi', 'custom-v9'),
      logicalModelId: 'custom-v9',
      modelProfile: {
        tier: 'deep',
        capabilities: ['coding', 'reasoning'],
        quotaAccount: 'api_key',
        bestFor: '  Custom product routing  ',
      },
    };
    const rt: BotRuntimeAccess = {
      turnAdmitted: () => true,
      describe: () => ({ coordinator: 'tools-off', readerResourceFolders: true, capabilities: { resume: true, durableLane: false } }),
    };
    const state = {
      team: { bots: { 'bot-1': { execution: { deviceId: 'device-1' } } } },
      threads: {},
      providers: {
        configuration: {
          overlays: {
            custom: { tier: 'fast', addCapabilities: ['vision'], removeCapabilities: ['reasoning'], note: '  Prefer custom  ' },
          },
        },
      },
    } as unknown as CollaborationState;

    const [provider] = availableProviderModels(state, 'bot-1', { custom }, rt, 100, () => true);
    expect(provider?.profile).toMatchObject({
      status: 'classified',
      logicalModelId: 'custom-v9',
      baseSource: 'sdk',
      tier: { value: 'fast', source: 'user' },
      quotaAccount: { value: 'api_key', source: 'sdk' },
      bestFor: { value: 'Custom product routing', source: 'sdk' },
      note: { value: 'Prefer custom', source: 'user' },
      capabilities: [
        { value: 'coding', source: 'sdk' },
        { value: 'vision', source: 'user' },
      ],
    });

    const composed = composeBotExecution(custom, {});
    expect('modelProfile' in composed).toBe(false);
    expect('logicalModelId' in composed).toBe(false);
  });
});
