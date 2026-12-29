/** The Bots behind the bridge, put together as the app does it, over the Host of the stage. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ThreadId, botId } from '@byok-sdk/bot-collaboration/next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotsStage, PRODUCT, URL_OF_HOST } from '../../test/bots-stage.test-support.ts';
import type { BotsContext } from '../domains.ts';
import { defaultReportExtensions } from '../reports/defaults.ts';
import type { ToolsetUsePolicy } from '../settings/domain.ts';
import { DEFAULT_SETTINGS } from '../settings/store.ts';
import { type BotsDomain, createBotsDomain } from './domain.ts';
import { mainThread } from './contract.ts';

const BOT = botId('writer');
const MAIN = mainThread(BOT);

let stage: BotsStage;
let folder: string;
let domain: BotsDomain;
/** What happened between the Host and this computer, in its order. */
let steps: string[];
let policy: ToolsetUsePolicy;
const usage = vi.fn();
const changed = vi.fn();

/** The rest of the app, as far as the Bots ask it something here. */
function contextOf(): BotsContext {
  const alone = <T>(work: (check: () => undefined) => T) => Promise.resolve(work(() => undefined));
  const runtime = { describe: () => undefined, defaultAccountSubscription: () => undefined, turnAdmitted: () => true, turnWithheld: () => false, accounts: () => [], accountUsage: async () => ({ kind: 'unsupported' }) };
  const context = {
    store: stage.store, hostStorageRoot: folder, storeDir: folder, now: () => stage.now, shutdownSignal: new AbortController().signal, changed,
    daemon: { status: () => ({ deviceId: stage.device }) },
    daemonConfig: { productId: PRODUCT, productName: 'Desktop', serverUrl: URL_OF_HOST },
    adapters: stage.settings.models, runtime, deviceLimit: 16,
    profiles: { load: async () => [], subscribe: () => () => {} },
    runWithoutAsking: { current: () => 'off', subscribe: () => () => {} },
    mcpToolsets: {
      reservedIds: [], defaultToolsetIds: [], selectableProductIds: [], exclusive: alone, botToolsetIds: () => [], checkBotToolsets: () => undefined,
      isPluginToolsetUnavailable: () => false, savedToolsets: () => ({}), connectedServers: () => [], bindPolicy: (given: ToolsetUsePolicy) => { policy = given; },
    },
    skills: { exclusive: alone, verifiedSkills: () => [], isDisabledPluginSkill: () => false, bindPolicy: () => {} },
    plugins: { entries: () => ({ skillIds: [], toolsetIds: [] }), bindBotHooks: () => {} },
    productToolsets: { rows: [], configs: {}, mcpToolRules: [], requiredIds: [] }, productToolsetSpecs: [], toolDecisions: { current: () => ({}) },
    effects: { bind: async () => { steps.push('effects'); }, botArchived: async () => {}, desktopQueueReason: () => undefined },
    reportExtensions: defaultReportExtensions(stage.store), touchedFiles: { bind: () => {} }, bindResourceFolders: () => {}, remoteOnboarding: () => undefined,
    usage: { turnUsageSink: { recordTurnUsage: usage } },
    openHost: async ({ rows }: { rows: { over(store: unknown): unknown } }) => {
      steps.push('open');
      rows.over(stage.embedded.runs.store);
      return { ...stage.embedded, wake: () => { steps.push('wake'); } };
    },
    connectDevice: async () => { steps.push('connect'); },
  };
  return context as unknown as BotsContext;
}

beforeEach(async () => {
  steps = [];
  usage.mockReset();
  folder = await mkdtemp(path.join(tmpdir(), 'desktop-domain-'));
  stage = await BotsStage.open();
  stage.tellsEnds = false;
  domain = await createBotsDomain(contextOf());
});
afterEach(async () => {
  await domain.close();
  await stage.dispose();
  await rm(folder, { recursive: true, force: true });
});

const save = () => domain.handlers['bot.save']({ id: BOT, name: 'Writer', role: 'Writes', persona: 'Be short.', model: 'claude', autonomy: 'auto' });
const chat = async (thread: ThreadId = MAIN) => (await domain.handlers['board.view']({ botId: BOT, threadId: thread })).thread?.items ?? [];

describe('the Bots of the app', () => {
  it('work only after this computer is connected and everything else is open', async () => {
    expect(steps).toEqual(['open', 'effects', 'connect']);
    await domain.start();
    expect(steps).toEqual(['open', 'effects', 'connect', 'wake', 'wake', 'wake', 'wake']);
  });

  it('take a message from the window, tell which tools they use meanwhile, and tell what the turn used once', async () => {
    await domain.start();
    await save();
    const { turnId } = await domain.handlers['thread.send']({ actionId: 'a', botId: BOT, threadId: MAIN, text: 'Hello' });
    await stage.running(MAIN);
    expect(await policy.running()).toEqual([{ botId: BOT, toolsets: [], skills: [] }]);
    changed.mockClear();
    await stage.finish(MAIN, { text: 'Hi.', tokens: 5 });
    await vi.waitFor(() => { expect(changed).toHaveBeenCalled(); });
    expect(await chat()).toMatchObject([{ kind: 'input', text: 'Hello' }, { kind: 'reply', text: 'Hi.' }]);
    expect(await policy.running()).toEqual([]);
    await vi.waitFor(() => { expect(usage).toHaveBeenCalledTimes(1); });
    expect(usage).toHaveBeenCalledWith({
      botId: BOT, threadId: MAIN, turnId, taskId: expect.any(String), terminalState: 'complete', usage: expect.objectContaining({ promptTokens: 5 }),
    });
  });

  it('say whether a Bot starts work by itself, and what it only wanted to do', async () => {
    await domain.start();
    await save();
    expect(await domain.handlers['bot.autonomy']({ botId: BOT })).toEqual({ autonomy: 'auto', suggested: [] });
    await domain.handlers['bot.setAutonomy']({ botId: BOT, autonomy: 'observe' });
    expect(await domain.handlers['bot.autonomy']({ botId: BOT })).toEqual({ autonomy: 'observe', suggested: [] });
    await expect(domain.handlers['bot.autonomy']({ botId: 'gone' })).rejects.toThrow('Unknown Bot gone');
  });

  it('work with a changed setting from the next turn on', async () => {
    await domain.start();
    await save();
    const told = async () => (await stage.host.turns.profile(stage.embedded.tenant, BOT))?.instructions;
    const before = await told();
    await domain.parts.applySettings({ ...DEFAULT_SETTINGS, nextPrompt: { enabled: false } });
    expect(await told()).not.toBe(before);
  });
});
