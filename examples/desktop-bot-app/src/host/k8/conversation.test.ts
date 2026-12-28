import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { type Daemon, type DaemonConfig, createDaemonWithAdapters } from '@byok-sdk/device';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import {
  type ByokServer,
  type LoopbackListener,
  createByokServer,
  listenLoopback,
} from '@byok-sdk/host/node';
import type { ExecutionTemplate, Json } from '@byok-sdk/host';
import {
  type BotRuntimeAccess,
  type ProviderConfiguration,
  botLedgerOptions,
} from '@byok-sdk/bot-collaboration';
import { type AgentMessageInput, BotCollaboration } from '@byok-sdk/bot-collaboration/node';
import { inspectLedger } from '@byok-sdk/bot-collaboration/node';
import { TeamModeError } from '@byok-sdk/bot-collaboration';
import { createBotPersonaProjection } from '@byok-sdk/device';
import { HostLedger, HostStoreFormatError } from '@byok-sdk/host/node';
import { readSqliteFileUnchanged } from '@byok-sdk/store/sqlite';
import { MOST_RESIDENT_BYTES } from '@byok-sdk/wire';
import { BridgeError } from '../../bridge/protocol.ts';
import type { BotToolsetRefusal } from '../../bridge/domains/bot.ts';
import { agentHomesDir } from '../../recovery/stores.ts';
import { desktopStubDescriptor, DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import type { BasePropsMap, WidgetItemId } from '../../widgets/spec.ts';
import { executionCatalog } from '../conversation/catalog.ts';
import { REMOTE_SETUP_BRANCH } from '../connect/remote-onboarding.ts';
import { CREATE_BOT_BRANCH, createBotConnector, createBotDraftChoices } from '../conversation/create-bot.ts';
import { CREATE_BOT_ACTION, CREATE_BOT_GUIDANCE } from '../conversation/create-bot-guidance.ts';
import { INSTALL_PLUGIN_ACTION, INSTALL_PLUGIN_BRANCH, INSTALL_PLUGIN_GUIDANCE } from '../plugins/creator-protocol.ts';
import { WIDGET_GUIDANCE } from '../widgets/protocol.ts';
import { writeRenderedWidget } from '../widgets/service.ts';
import appBrand from '../../../brand.config.ts';
import { ConversationService } from '../conversation/service.ts';
import { botViews, conversationItems, turnEnd } from '../conversation/view.ts';
import { HostStore, StoreConflictError, StoreFormatError, WidgetActionInputError } from '../store/store.ts';
import type { WidgetActionSubmission } from '../store/types.ts';
import type { PendingApprovals } from '../task-links.ts';
import { mainThreadId, reactionMessageKey } from '@byok-sdk/bot-collaboration/rules';
import { TOPIC_STALE_DAYS, TopicService } from '../channels/service.ts';
import { channelProfile, hashtags, similarParams, topicTitle } from '../channels/view.ts';
import { lifecycleParams, routineViews } from '../routines/view.ts';
import { autonomyParams, autonomyView } from '../autonomy/view.ts';
import { retainInLedger, stateOf } from '@byok-sdk/bot-collaboration';
import {
  type ConfirmableSpec,
  NO_ACCOUNT_TARGET,
  PROPOSE_RULE_ACTION,
  ThreadError,
  autonomyOf,
  confirmableActionDigest,
  wouldDoRows,
} from '@byok-sdk/bot-collaboration/host-kit';
import { InMemorySecretStore } from '@byok-sdk/platform';
import { createWatchHitController, newWatchId, watchBranches, watchContextPack, WatchPluginStore, watchPromptGuidance } from '@byok-sdk/watch-worker/host';
import { watchTemplateDigest, type WatchTemplate } from '@byok-sdk/watch-worker/custody';
import { WATCH_CATALOG } from '../../watch/sources.ts';
import { parseCloudflareCustodyRequest, runCloudflareCustody } from '../../watch/custody/role.ts';
import { WATCH_CREDENTIAL_NAMESPACE } from '../../watch/custody/protocol.ts';
import { watchBindingFile, watchBindingStore } from '../watch/binding.ts';
import { HostStoreRefusedError, precheckHostStores } from '../precheck.ts';
import { WatchService } from '../watch/service.ts';
import { StandingRulesService } from '../rules/service.ts';
import { forwardParts } from '../threads/forward.ts';
import { Conversation, hostOffer, validateConfirmableExtensions, type ConversationWatches } from './conversation.ts';
import { waitForTurnEnd } from '../../test/host-turn.test-support.ts';

const productId = 'desktop-k8-test';
const policy: AgentEgressPolicy = {
  policyRevision: 'k4-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
const checkToolsets = () => { throw new Error('Unexpected toolset selection'); };
const checkSkills = () => { throw new Error('Unexpected skill selection'); };
const noApprovals = async (): Promise<PendingApprovals> => ({ byBot: new Map(), byTask: new Map() });
const noArchive = async () => {};
const noLabels = () => new Map<string, string>();
const defaultBotCreator = (store: HostStore, models: readonly string[]): Parameters<typeof Conversation.open>[0]['botCreator'] =>
  (port, live) => createBotConnector({
    store,
    models: () => models.map(id => ({ id, label: id, runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false })),
    toolsets: { exclusive: async run => await run(), checkBotToolsets: checkToolsets },
    skills: { exclusive: async run => await run(checkSkills) },
    hasResources: () => false,
    changed: () => {},
    closed: () => false,
    newBotId: randomUUID,
  }, port, live);
const WRITER = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'default' };
const DEFAULT_PROVIDERS: ProviderConfiguration = {
  coordinator: 'default',
  overlays: { default: { classification: { tier: 'fast', capabilities: ['coding'] } } },
};

function testRuntime(deviceId: string, daemon?: Pick<Daemon, 'pinReaderSessions'>,
  onPin?: (agentRef: Parameters<Daemon['pinReaderSessions']>[0], refs: readonly string[]) => void): BotRuntimeAccess {
  return {
    describe: (id, runtimeId) => id === deviceId && runtimeId === desktopStubDescriptor.id ? desktopStubDescriptor : undefined,
    turnAdmitted: template => template.deviceId === deviceId && template.payload.target.lane === 'harness' && template.payload.target.harnessId === 'pi',
    pinReaderSessions: (id, agentRef, refs) => {
      if (id !== deviceId) return;
      onPin?.(agentRef, refs);
      daemon?.pinReaderSessions(agentRef, refs);
    },
  };
}

interface Fixture {
  root: string; server: ByokServer; listener: LoopbackListener; daemon: Daemon; adapter: DesktopResultRuntime; store: HostStore;
  conversation: Conversation; execution: ExecutionTemplate; deviceCredentials: InMemoryDeviceCredentialBackend; runtime: BotRuntimeAccess;
}
let f: Fixture | undefined;
afterEach(async () => {
  if (!f) return;
  await f.conversation.close(); await f.daemon.stop(); await f.listener.close(); await f.server.close(); f.store.close();
  await rm(f.root, { recursive: true, force: true });
  f = undefined;
});

/** The daemon's own ready fact: the server accepted this run's hello. */
const ready = (daemon: Daemon) => daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
function newDaemon(fx: Pick<Fixture, 'root' | 'listener' | 'adapter' | 'deviceCredentials'>,
  resolveOfferOptions?: DaemonConfig['resolveOfferOptions']): Daemon {
  return createDaemonWithAdapters({ productId, productName: 'Desktop K8 Test', deviceName: 'ci-smoke', localAgentRelease: { version: '0.0.0-test' },
    serverUrl: fx.listener.serverUrl, storeDir: path.join(fx.root, 'sdk'), resolveOfferOptions,
    agentHome: { hostStorageRoot: fx.root, projection: createBotPersonaProjection() }, agentEgress: { policy },
  }, [fx.adapter], { deviceCredentials: fx.deviceCredentials });
}
const openConversation = (fx: Pick<Fixture, 'root' | 'server' | 'store' | 'execution' | 'runtime'>, dreaming: { models: string[] } | false = false,
  extra?: Partial<Pick<Parameters<typeof Conversation.open>[0], 'models' | 'providers' | 'runtime' | 'resourceFolders' | 'turnUsageSink' | 'draftChoices' | 'botCreator' | 'watches' | 'isSkillDisabled' | 'hasPlugins'>>) => {
  const models = extra?.models ?? { default: fx.execution };
  const modelIds = Object.keys(models);
  return Conversation.open({ server: fx.server, productId, ledgerFile: path.join(fx.root, 'host', 'k8.sqlite'), store: fx.store, execution: fx.execution,
    models, providers: extra?.providers ?? DEFAULT_PROVIDERS, runtime: extra?.runtime ?? fx.runtime,
    ...(extra?.resourceFolders ? { resourceFolders: extra.resourceFolders } : {}),
    draftChoices: extra?.draftChoices ?? (() => createBotDraftChoices({ models: modelIds, tools: [], skills: [] })),
    botCreator: extra?.botCreator ?? defaultBotCreator(fx.store, modelIds),
    ...(extra?.watches ? { watches: extra.watches } : {}),
    ...(extra?.isSkillDisabled ? { isSkillDisabled: extra.isSkillDisabled } : {}),
    ...(extra?.hasPlugins ? { hasPlugins: extra.hasPlugins } : {}),
    turnUsageSink: extra?.turnUsageSink, dreaming, timeZones: ['UTC'] });
};
const openDreams = (fx: Fixture) => Object.values(fx.conversation.bot.ledger.snapshot().routines)
  .filter(row => row.definition.id.startsWith('dream:') && row.lifecycle !== 'completed');

/** K8's synthetic adapter on a real embedded server, loopback listener and daemon; the store and K8 ledger are files. */
async function open(dreaming: { models: string[] } | false = false,
  extra?: {
    models?: (execution: ExecutionTemplate) => Record<string, ExecutionTemplate>;
    onPin?: (agentRef: Parameters<Daemon['pinReaderSessions']>[0], refs: readonly string[]) => void;
    resourceFolders?: NonNullable<Parameters<typeof Conversation.open>[0]['resourceFolders']>;
    turnUsageSink?: Parameters<typeof Conversation.open>[0]['turnUsageSink'];
    draftChoices?: Parameters<typeof Conversation.open>[0]['draftChoices'];
    botCreator?: (store: HostStore) => NonNullable<Parameters<typeof Conversation.open>[0]['botCreator']>;
    watches?: ConversationWatches;
    storeNow?: () => number;
  }): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-k8-'));
  await mkdir(path.join(root, 'host'));
  let conversation: Conversation | undefined;
  const live = () => { if (!conversation) throw new Error('No conversation'); return conversation; };
  const server = createByokServer({ productId, storage: { kind: 'sqlite', path: path.join(root, 'host', 'server.sqlite') }, longPollHoldMs: 100,
    agentMessage: { consume: input => live().consumeMessage(input) }, wake: { consume: (wake, signal) => live().consume(wake, signal) } });
  let port: number | null = null;
  const listener = await listenLoopback({ portStore: { read: async () => port, claim: async candidate => (port = candidate) },
    createHandler: () => request => server.hono.fetch(request) });
  const adapter = new DesktopResultRuntime(), deviceCredentials = new InMemoryDeviceCredentialBackend();
  const daemon = newDaemon({ root, listener, adapter, deviceCredentials });
  const { deviceId } = await daemon.pair((await server.pairing.createPairingCode({ productId })).code);
  await daemon.start(); await ready(daemon);
  const execution: ExecutionTemplate = { deviceId, agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'desktop' }, payload: {
    target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session: { mode: 'fresh' }, instruction: 'Answer the user.', agentRef: { agentId: 'host', profileRevision: '1' }, egressPolicy: policy,
    messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
    terminalProjection: { mode: 'result-document', contract: 'desktop-test-v1', schema: { type: 'object' } },
  } };
  const runtime = testRuntime(deviceId, daemon, extra?.onPin);
  const store = HostStore.open(path.join(root, 'host', 'store.sqlite'), extra?.storeNow);
  conversation = await openConversation({ root, server, store, execution, runtime }, dreaming, {
    ...(extra?.models ? { models: extra.models(execution) } : {}),
    ...(extra?.resourceFolders ? { resourceFolders: extra.resourceFolders } : {}),
    ...(extra?.draftChoices ? { draftChoices: extra.draftChoices } : {}),
    ...(extra?.botCreator ? { botCreator: extra.botCreator(store) } : {}),
    ...(extra?.watches ? { watches: extra.watches } : {}),
    turnUsageSink: extra?.turnUsageSink,
  });
  f = { root, server, listener, daemon, adapter, store, conversation, execution, deviceCredentials, runtime };
  return f;
}
async function reopen(fx: Fixture, dreaming?: false): Promise<void> {
  await fx.conversation.close();
  fx.conversation = await openConversation(fx, dreaming);
}
async function running(fx: Fixture, turnId: string) {
  return vi.waitFor(async () => {
    await fx.conversation.bot.drain();
    const session = fx.adapter.sessions.get(fx.conversation.bot.core.intent(turnId)?.taskId ?? '');
    if (!session) throw new Error(`Turn ${turnId} is not running`);
    return session;
  }, { timeout: 10_000 });
}
async function ended(fx: Fixture, turnId: string, botId = WRITER.id) {
  return vi.waitFor(async () => {
    await fx.conversation.bot.drain();
    const turn = fx.store.turns(botId).find(row => row.turnId === turnId);
    if (turn?.projection.conclusion === undefined) throw new Error(`Turn ${turnId} has not ended in the store`);
    return turn;
  }, { timeout: 10_000 });
}
function historyOf(fx: Fixture, turnId: string): Array<{ lines: Array<{ speaker: string; text: string }> }> {
  const instruction = String(fx.conversation.bot.core.intent(turnId)!.execution.payload.instruction);
  return JSON.parse(instruction.split('\nContextPack:\n')[1]!).history.recent;
}

it('delivers committed terminal usage through the retried Turn projection', async () => {
  const recordTurnUsage = vi.fn()
    .mockRejectedValueOnce(new Error('Meter unavailable'))
    .mockResolvedValue(undefined);
  const fx = await open(false, { turnUsageSink: { recordTurnUsage } });
  const threadId = mainThreadId(WRITER.id);
  await fx.conversation.saveBot(WRITER);
  const turnId = await fx.conversation.send('usage-retry', WRITER.id, threadId, 'Count this turn');
  const session = await running(fx, turnId);
  const taskId = fx.conversation.bot.core.intent(turnId)?.taskId;
  session.emit({ type: 'usage', inputTokens: 12, outputTokens: 7 });
  await session.finish({}, true, 'Answer');
  await vi.waitFor(() => expect(recordTurnUsage).toHaveBeenCalledOnce(), { timeout: 10_000 });
  expect(Object.values(fx.conversation.bot.ledger.snapshot().outbox))
    .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'projection', id: expect.stringMatching(/^bot-turn:/) })]));
  await fx.conversation.close();
  fx.conversation = await openConversation(fx, false, { turnUsageSink: { recordTurnUsage } });
  await ended(fx, turnId);
  expect(recordTurnUsage.mock.calls.length).toBeGreaterThanOrEqual(2);
  const report = { botId: WRITER.id, threadId, turnId, taskId, terminalState: 'complete',
    usage: expect.objectContaining({ promptTokens: 12, completionTokens: 7 }) };
  for (const invocation of recordTurnUsage.mock.calls) expect(invocation).toEqual([expect.objectContaining(report)]);
}, 30_000);

it('writes the reply after the outcome, carries it into the next history, and clears the epoch', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const first = await fx.conversation.send('a1', WRITER.id, mainThreadId(WRITER.id), 'Hello');
  expect(await fx.conversation.send('a1', WRITER.id, mainThreadId(WRITER.id), 'Hello')).toBe(first);
  await (await running(fx, first)).finish({}, true, 'Hi there');
  expect(await ended(fx, first)).toMatchObject({ reply: 'Hi there', projection: { status: 'succeeded' } });
  expect(fx.store.transcript(mainThreadId(WRITER.id)).map(entry => [entry.kind, 'text' in entry ? entry.text : ''])).toEqual([['input', 'Hello'], ['reply', 'Hi there']]);

  const second = await fx.conversation.send('a2', WRITER.id, mainThreadId(WRITER.id), 'Again');
  await running(fx, second);
  expect(historyOf(fx, second).map(turn => turn.lines)).toEqual([[{ speaker: 'user', text: 'Hello' }, { speaker: 'bot', text: 'Hi there' }]]);
  await (await running(fx, second)).finish({}, true, 'Second answer');
  await ended(fx, second);

  fx.conversation.clear('c1', WRITER.id, mainThreadId(WRITER.id));
  const third = await fx.conversation.send('a3', WRITER.id, mainThreadId(WRITER.id), 'Fresh start');
  await running(fx, third);
  expect(historyOf(fx, third)).toEqual([]);
}, 30_000);

it('persists provider configuration in K8, refuses an unqualified coordinator, and clears exhaustion (ADR-064 D3/D5/D6)', async () => {
  const fx = await open(false, {
    models: base => ({
      default: base,
      plain: { ...base, payload: { ...base.payload, target: { lane: 'harness', harnessId: 'plain', selection: { mode: 'device-default' } } } },
    }),
  });
  await expect(fx.conversation.setProviderConfiguration({ coordinator: 'plain' })).rejects.toThrow(/Invalid coordinator model: plain/);
  const saved: ProviderConfiguration = {
    coordinator: 'default',
    overlays: { default: { priority: 1, note: 'Primary', classification: { tier: 'fast', capabilities: ['coding'] } } },
  };
  await fx.conversation.setProviderConfiguration(saved);
  expect(fx.conversation.bot.snapshot().providers?.configuration).toEqual(saved);
  await reopen(fx);
  expect(fx.conversation.bot.snapshot().providers?.configuration).toEqual(saved);
  await fx.conversation.clearProviderExhaustion(fx.execution.deviceId, 'default');
  expect(fx.conversation.bot.snapshot().providers?.exhausted ?? {}).toEqual({});
}, 30_000);

it('surfaces desktopQueueReason, thread.rename, optional provider on thread.open, and completes thread cleanups after unpin', async () => {
  const pins: Array<readonly string[]> = [];
  const fx = await open(false, { onPin: (_agentRef, refs) => pins.push([...refs]) });
  await fx.conversation.saveBot(WRITER);
  let queuedReason: string | undefined;
  const service = new ConversationService({
    deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels,
    desktopQueueReason: () => queuedReason, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [], changed: vi.fn(),
  });
  onTestFinished(() => service.close());

  const { threadId } = await service.openThread({ requestId: 'open-1', botId: WRITER.id, title: 'Initial', provider: 'default' });
  await service.renameThread({ threadId, title: 'Renamed' });
  queuedReason = 'Waiting behind another desktop operation';
  const view = (await service.view({ botId: WRITER.id, threadId })).thread!.thread;
  expect(view).toMatchObject({ title: 'Renamed', provider: 'default', desktopQueueReason: queuedReason });

  const turn = (await service.send({ actionId: 'p1', botId: WRITER.id, threadId, text: 'Pin session' })).turnId;
  await (await running(fx, turn)).finish({}, true, 'Done');
  await ended(fx, turn);
  await service.closeThread({ threadId });
  expect(pins.at(-1)).toEqual([]);
  expect(fx.conversation.bot.readyThreadCleanups()).toEqual([]);
}, 30_000);

it('finishes sends at reopen: inputRoot for one K8 committed, input for one it never saw', async () => {
  const fx = await open({ models: [] });
  await fx.conversation.saveBot(WRITER);
  // A crash after the store write and before K8's input.
  fx.store.recordInput('unseen', WRITER.id, mainThreadId(WRITER.id), 'Never reached K8');
  // A crash after K8's input and before the store recorded its Turn.
  fx.store.recordInput('committed', WRITER.id, mainThreadId(WRITER.id), 'Reached K8');
  const committed = await fx.conversation.bot.input('committed', 'Reached K8', { threadId: fx.conversation.bot.mainThreadId(WRITER.id) });
  expect(openDreams(fx)).toHaveLength(1);
  // Dreaming turned off in settings: the next open ends the Bot's dream routine.
  await reopen(fx, false);
  expect(openDreams(fx)).toEqual([]);
  const inputs = fx.store.transcript(mainThreadId(WRITER.id)).filter(entry => entry.kind === 'input');
  expect(inputs.map(entry => entry.turnId)).toEqual([expect.any(String), committed]);
  expect(Object.keys(fx.conversation.bot.snapshot().turns).sort()).toEqual(inputs.map(entry => entry.turnId).sort());
});

const choice: BasePropsMap['choice'] = {
  mode: 'single', prompt: 'Which?', options: [{ id: 'a', label: 'Alpha' }], submit: { actionId: 'choose', label: 'Choose' },
};
const choiceText = 'Widget action "Choose" ("choose")\nPrompt: "Which?"\nSelected "Alpha" ("a")';

function writeChoice(store: HostStore, props = choice, replaces?: WidgetItemId): WidgetItemId {
  const result = writeRenderedWidget(store, {
    activeTurn: () => ({ id: 'widget-turn', botId: WRITER.id, source: 'answer', threadId: mainThreadId(WRITER.id) }), inputRoot: () => undefined,
  }, { component: 'choice', props, ...(replaces === undefined ? {} : { replaces }) });
  if (!result.ok) throw new Error(result.failure.reason);
  return result.value.id;
}

function choiceSubmission(store: HostStore, actionKey: string) {
  return { botId: WRITER.id, widgetId: writeChoice(store), action: choice.submit.actionId, actionKey, values: { choice: 'a' } };
}

it('routes item actions to the question answer or widget submit path', async () => {
  const fx = await open();
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [], changed: vi.fn() });
  const answer = vi.spyOn(fx.conversation.bot, 'answer').mockResolvedValueOnce(undefined);
  const submit = vi.spyOn(fx.conversation, 'submitWidgetAction').mockResolvedValueOnce('widget-turn');
  try {
    await expect(service.act({ botId: WRITER.id, itemKey: 'qquestion-1', action: 'answer', actionKey: 'answer-1', values: { answer: 'Alpha' } }))
      .resolves.toBeNull();
    expect(answer).toHaveBeenCalledExactlyOnceWith('question-1', 'Alpha');

    const { widgetId, ...action } = { botId: WRITER.id, widgetId: 'w7', action: 'choose', actionKey: 'choice-1', values: { choice: 'a' } };
    await expect(service.act({ ...action, itemKey: widgetId })).resolves.toEqual({ turnId: 'widget-turn' });
    expect(submit).toHaveBeenCalledExactlyOnceWith({ ...action, widgetId });
  } finally { service.close(); answer.mockRestore(); submit.mockRestore(); }
});

it('refuses an unknown item kind or widget with invalid_params', async () => {
  const fx = await open();
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [], changed: vi.fn() });
  const action = { botId: WRITER.id, action: 'choose', actionKey: 'choice-1', values: { choice: 'a' } };
  try {
    await expect(service.act({ ...action, itemKey: 'x7' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(service.act({ ...action, itemKey: 'w7' })).rejects.toMatchObject({ code: 'invalid_params' });
  } finally { service.close(); }
});

it('sends a new action on a folded widget and projects acceptance only after binding the Turn', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const submission = choiceSubmission(fx.store, 'choice-1');
  fx.conversation.clear('clear-1', WRITER.id, mainThreadId(WRITER.id));
  const promise = fx.conversation.submitWidgetAction(submission);
  expect(fx.store.unboundInputs()).toEqual([expect.objectContaining({ actionId: 'choice-1', text: choiceText })]);
  expect(fx.store.widgets(WRITER.id)[0]?.acceptedActions).toEqual([]);
  const turnId = await promise;
  expect(fx.conversation.bot.snapshot().turns[turnId]?.request).toBe(choiceText);
  expect(fx.store.transcript(mainThreadId(WRITER.id)).at(-1)).toMatchObject({ kind: 'input', actionId: 'choice-1', turnId, text: choiceText });
  expect(fx.store.widgets(WRITER.id)[0]).toMatchObject({ id: submission.widgetId, record: { rev: 1 }, acceptedActions: ['choose'] });
  // The same submission again replays the first acceptance at the same rev.
  const input = vi.spyOn(fx.conversation.bot, 'input');
  try {
    await expect(fx.conversation.submitWidgetAction(submission)).resolves.toBe(turnId);
    expect(input).not.toHaveBeenCalled();
    expect(fx.store.widgets(WRITER.id)[0]).toMatchObject({ record: { rev: 1 }, acceptedActions: ['choose'] });
  } finally { input.mockRestore(); }
});

it('replays the original input after a revision removes the action and option', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const submission = choiceSubmission(fx.store, 'choice-1');
  const turnId = await fx.conversation.submitWidgetAction(submission);
  writeChoice(fx.store, { ...choice, options: [{ id: 'b', label: 'Beta' }], submit: { actionId: 'choose-again', label: 'Choose again' } }, submission.widgetId);
  const input = vi.spyOn(fx.conversation.bot, 'input');
  try {
    await expect(fx.conversation.submitWidgetAction(submission)).resolves.toBe(turnId);
    expect(input).not.toHaveBeenCalled();
    expect(fx.store.transcript(mainThreadId(WRITER.id))).toEqual([expect.objectContaining({ turnId, text: choiceText })]);
    expect(fx.store.widgets(WRITER.id)[0]).toMatchObject({ record: { rev: 2 }, acceptedActions: ['choose'] });
  } finally { input.mockRestore(); }
});

it('refuses lone surrogate widget action IDs at WASM admission while HostStore keeps pre-existing surrogate action bindings distinct from replacement characters', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const original = 'a\ud800';
  const revised = 'a\ufffd';
  const props = { ...choice, submit: { ...choice.submit, actionId: original } };
  const caller = {
    activeTurn: () => ({ id: 'widget-turn', botId: WRITER.id, source: 'answer' as const, threadId: mainThreadId(WRITER.id) }),
    inputRoot: () => undefined,
  };

  // Rust/WASM gen-ui-host enforces RFC 8259 UTF-8 JSON and fails closed on lone UTF-16 surrogates.
  expect(writeRenderedWidget(fx.store, caller, { component: 'choice', props })).toMatchObject({
    ok: false,
    failure: { error: 'WIDGET_INVALID', reason: 'schema-mismatch' },
  });

  // HostStore's widget_actions JSON encoding still keeps a pre-existing lone-surrogate action ID distinct from U+FFFD across a revision.
  const validId = writeChoice(fx.store, { ...choice, submit: { ...choice.submit, actionId: revised } });
  const baseRecord = fx.store.widgets(WRITER.id).find(widget => widget.id === validId)!.record;
  const legacyWidget = (itemId: WidgetItemId, rev: number, actionId: string) => ({
    record: {
      ...baseRecord,
      itemId,
      rev,
      components: baseRecord.components.map(component =>
        component.component === 'Form'
          ? { ...component, action: { ...(component.action as Record<string, unknown>), event: { ...(component.action as { event: Record<string, unknown> }).event, name: actionId } } }
          : component,
      ),
    },
    actions: { [actionId]: { label: choice.submit.label } },
    request: null,
  });
  const seeded = fx.store.writeWidget(caller, { component: 'choice' }, id => ({ ok: true, value: legacyWidget(id, 1, original) }));
  if (!seeded.ok) throw new Error(seeded.failure.reason);
  const widgetId = seeded.value.id;
  const submission = { botId: WRITER.id, widgetId, values: { choice: 'a' } };

  await fx.conversation.submitWidgetAction({ ...submission, action: original, actionKey: 'choice-1' });
  expect(fx.store.widgets(WRITER.id).find(widget => widget.id === widgetId)?.acceptedActions).toEqual([original]);
  const replaced = fx.store.writeWidget(caller, { component: 'choice', replaces: widgetId }, id => ({ ok: true, value: legacyWidget(id, 2, revised) }));
  if (!replaced.ok) throw new Error(replaced.failure.reason);
  expect(fx.store.widgets(WRITER.id).find(widget => widget.id === widgetId)?.acceptedActions).toEqual([original]);

  await fx.conversation.submitWidgetAction({ ...submission, action: revised, actionKey: 'choice-2' });
  expect(fx.store.widgets(WRITER.id).find(widget => widget.id === widgetId)?.acceptedActions).toEqual([original, revised]);
});

it('leaves an input pending after a K8 refusal and retries with its stored text', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const submission = choiceSubmission(fx.store, 'choice-1');
  const refused = new Error('K8 refused the input');
  const input = vi.spyOn(fx.conversation.bot, 'input').mockRejectedValueOnce(refused);
  try {
    await expect(fx.conversation.submitWidgetAction(submission)).rejects.toBe(refused);
    expect(fx.store.unboundInputs()).toEqual([expect.objectContaining({ actionId: 'choice-1', text: choiceText })]);
    expect(fx.store.widgets(WRITER.id)[0]?.acceptedActions).toEqual([]);
    const turnId = await fx.conversation.submitWidgetAction({ ...submission, values: null });
    expect(input).toHaveBeenNthCalledWith(2, 'choice-1', choiceText, { threadId: fx.conversation.bot.mainThreadId(WRITER.id) });
    expect(fx.store.transcript(mainThreadId(WRITER.id))).toEqual([expect.objectContaining({ turnId, text: choiceText })]);
    expect(fx.store.widgets(WRITER.id)[0]?.acceptedActions).toEqual(['choose']);
  } finally { input.mockRestore(); }
});

it('recovers widget inputs that stopped before K8 or before bindInput and projects them after restart', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const unseen = fx.store.recordWidgetAction(choiceSubmission(fx.store, 'unseen'));
  const committed = fx.store.recordWidgetAction(choiceSubmission(fx.store, 'committed'));
  const committedTurn = await fx.conversation.bot.input(committed.actionId, committed.text, { threadId: fx.conversation.bot.mainThreadId(committed.botId) });
  expect(fx.store.unboundInputs()).toEqual([unseen, committed]);
  expect(fx.store.widgets(WRITER.id).map(({ acceptedActions }) => acceptedActions)).toEqual([[], []]);

  await fx.conversation.close();
  fx.store.close();
  fx.store = HostStore.open(path.join(fx.root, 'host', 'store.sqlite'));
  fx.conversation = await openConversation(fx);
  const unseenTurn = fx.conversation.bot.inputRoot(unseen.actionId, { threadId: fx.conversation.bot.mainThreadId(unseen.botId) });
  expect(unseenTurn).toEqual(expect.any(String));
  expect(fx.store.unboundInputs()).toEqual([]);
  expect(fx.store.transcript(mainThreadId(WRITER.id))).toEqual([{ ...unseen, turnId: unseenTurn }, { ...committed, turnId: committedTurn }]);
  expect(Object.keys(fx.conversation.bot.snapshot().turns).sort()).toEqual([unseenTurn, committedTurn].sort());
  expect(fx.store.widgets(WRITER.id).map(({ record, acceptedActions }) => [record.rev, acceptedActions])).toEqual([[1, ['choose']], [1, ['choose']]]);
});

function actionStore(): HostStore {
  const store = HostStore.open(':memory:');
  onTestFinished(() => { store.close(); });
  store.saveBot(WRITER, () => {});
  return store;
}

it('refuses a different action key for the same binding', () => {
  const store = actionStore();
  const submission = choiceSubmission(store, 'choice-1');
  const first = store.recordWidgetAction(submission);
  expect(() => store.recordWidgetAction({ ...submission, actionKey: 'choice-2' })).toThrow(StoreConflictError);
  expect(store.transcript(mainThreadId(WRITER.id))).toEqual([first]);
  expect(store.recordWidgetAction(submission)).toEqual(first);
});

it.each(['input', 'clear'] as const)('refuses an action key already used by an ordinary %s', kind => {
  const store = actionStore();
  const submission = choiceSubmission(store, 'taken');
  if (kind === 'input') store.recordInput('taken', WRITER.id, mainThreadId(WRITER.id), choiceText);
  else store.recordClear('taken', WRITER.id, mainThreadId(WRITER.id));
  const before = store.transcript(mainThreadId(WRITER.id));
  expect(() => store.recordWidgetAction(submission)).toThrow(StoreConflictError);
  expect(store.transcript(mainThreadId(WRITER.id))).toEqual(before);
  expect(store.recordWidgetAction({ ...submission, actionKey: 'unused' }).actionId).toBe('unused');
});

const invalidWidgetActions: { name: string; changes: Partial<WidgetActionSubmission> }[] = [
  { name: 'an unknown widget', changes: { widgetId: 'w99' } },
  { name: 'a widget held by another Bot', changes: { botId: 'reader' } },
  { name: 'an invalid selection', changes: { values: { choice: 'not-offered' } } },
];
it.each(invalidWidgetActions)('refuses $name without leaving an input or binding', ({ changes }) => {
  const store = actionStore();
  store.saveBot({ ...WRITER, id: 'reader' }, () => {});
  const submission = choiceSubmission(store, 'refused');
  expect(() => store.recordWidgetAction({ ...submission, ...changes })).toThrow(WidgetActionInputError);
  expect(store.unboundInputs()).toEqual([]);
  expect(store.recordWidgetAction({ ...submission, actionKey: 'valid' }).actionId).toBe('valid');
});

it('uses the ordinary send admission rule for an archived Bot and preserves its existing replay', () => {
  const store = actionStore();
  const accepted = choiceSubmission(store, 'accepted'), fresh = choiceSubmission(store, 'fresh');
  store.recordWidgetAction(accepted);
  store.bindInput(accepted.actionKey, 'turn-1');
  store.archiveBot(WRITER.id);
  expect(() => store.recordWidgetAction(fresh)).toThrow(StoreConflictError);
  expect(store.unboundInputs()).toEqual([]);
  expect(store.recordWidgetAction(accepted).turnId).toBe('turn-1');
});

it('keeps a reply out of the transcript when the daemon stops between its acceptance and the outcome (R1)', async ({ signal }) => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const turnId = await fx.conversation.send('a1', WRITER.id, mainThreadId(WRITER.id), 'Hello');
  await running(fx, turnId);
  const intent = fx.conversation.bot.core.intent(turnId)!, body = 'Early reply';
  const message = { tenant: fx.conversation.bot.ledger.tenant, taskId: intent.taskId, deviceId: intent.execution.deviceId,
    context: intent.execution.agentMessageContext!, payload: { agentRef: intent.execution.payload.agentRef, sessionRef: randomUUID(),
      contract: 'conversation-turn/v1', messageId: randomUUID(), cursor: 1, contentType: 'text/markdown', body,
      contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`, byteCount: Buffer.byteLength(body) } } as unknown as AgentMessageInput;
  expect(await fx.conversation.consumeMessage(message)).toEqual({ outcome: 'accepted' });
  expect(fx.store.transcript(mainThreadId(WRITER.id)).map(entry => entry.kind)).toEqual(['input']);
  await fx.daemon.stop();
  fx.daemon = newDaemon(fx);
  await fx.daemon.start(); await ready(fx.daemon);
  await waitForTurnEnd(fx.conversation.bot, turnId, signal);
  expect(await ended(fx, turnId)).toMatchObject({ projection: { status: 'failed' } });
  expect(fx.store.turns(WRITER.id)[0]!.reply).toBeUndefined();
  expect(fx.store.transcript(mainThreadId(WRITER.id)).map(entry => entry.kind)).toEqual(['input']);
}, 30_000);

it('saves a Bot without a persona, which then runs its Turns, and refuses a persona that is not a string (#2704)', async () => {
  const fx = await open();
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }], changed: vi.fn() });
  try {
    await expect(service.saveBot({ ...WRITER, persona: 5, autonomy: 'auto' }, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await service.saveBot({ ...WRITER, persona: '', autonomy: 'auto' }, checkSkills)).toBeNull();
    expect(fx.store.roster().bots).toEqual([{ ...WRITER, persona: '' }]);
    const { turnId } = await service.send({ actionId: 'a1', botId: WRITER.id, threadId: mainThreadId(WRITER.id), text: 'Hello' });
    const session = await running(fx, turnId);
    await session.close();
  } finally { service.close(); }
}, 30_000);

it('shows a failed Turn with the server\'s task reason, and marks a Pi background refusal (R2)', async () => {
  const fx = await open();
  const changed = vi.fn();
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }], changed });
  await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills);
  // A command the view reads signals the Host's view change.
  expect(changed).toHaveBeenCalled();
  const { turnId } = await service.send({ actionId: 'a1', botId: WRITER.id, threadId: mainThreadId(WRITER.id), text: 'Run it in the background' });
  expect((await service.view({ botId: WRITER.id, threadId: null })).thread!.cancellable).toEqual([turnId]);
  const session = await running(fx, turnId);
  session.emit({ type: 'error', message: 'runtime refused' });
  await session.close();
  const record = await ended(fx, turnId);
  const { result } = (await fx.server.tasks.get(record.taskId!))!;
  const view = await service.view({ botId: WRITER.id, threadId: null });
  expect(view.bots).toMatchObject([{ id: WRITER.id, state: 'idle' }]);
  expect(view.deviceName).toBe('test-mac');
  // A failed Turn puts the thread in `needs_you` with its structural `failed` reason (ADR-057 D9).
  expect(view.thread).toEqual({ botId: WRITER.id, threadId: mainThreadId(WRITER.id), thread: expect.objectContaining({
    origin: 'main', status: 'needs_you', reason: expect.objectContaining({ kind: 'failed', turnId, conclusion: 'failed' }),
  }),
    artifacts: [], cancellable: [], forwardTargets: [], items: [
      expect.objectContaining({ kind: 'input', text: 'Run it in the background' }),
      expect.objectContaining({ kind: 'ended', end: { turnId, conclusion: 'failed', reason: result!.reason } }),
    ] });
  const refusal = 'pi_background_unavailable: Node SEA cannot run background Pi subagents or workflows.';
  expect(turnEnd(record, refusal)).toEqual({ turnId, conclusion: 'failed', reason: refusal, backgroundUnavailable: true });
  service.close();
}, 30_000);

it.each([
  Object.assign(new Error('Host job failed at /private/host/jobs', { cause: new Error('/private/host/cause') }), { path: '/private/host/jobs' }),
  new AggregateError([new Error('/private/host/job')], 'Host jobs failed'),
  { message: 'Host job failed', path: '/private/host/jobs', cause: { path: '/private/host/cause' } },
  undefined,
])('reports a committed cancellation drain error without rejecting (%s)', async drainError => {
  const fx = await open(), changed = vi.fn();
  const result = { turnId: 'cancelled-turn', result: 'cancelled' as const, conclusion: 'cancelled', wakePending: true as const, drainError };
  const cancel = vi.spyOn(fx.conversation.bot, 'cancelTurn').mockResolvedValueOnce(result);
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [], changed });
  try {
    const reply = await service.cancel({ turnId: result.turnId });
    expect(JSON.parse(JSON.stringify(reply))).toEqual({
      turnId: result.turnId, result: 'cancelled', conclusion: 'cancelled',
      drainError: { message: 'Cancellation completed. Some background work will be retried.' },
    });
    expect(report).toHaveBeenCalledOnce();
    expect(report.mock.calls[0]![1]).toBe(drainError);
    expect(changed).toHaveBeenCalledOnce();
  } finally { service.close(); cancel.mockRestore(); report.mockRestore(); }
});

it('returns the cancellation outcome without a warning when the drain succeeds', async () => {
  const fx = await open(), changed = vi.fn();
  const result = { turnId: 'cancelled-turn', result: 'cancelled' as const };
  const cancel = vi.spyOn(fx.conversation.bot, 'cancelTurn').mockResolvedValueOnce(result);
  const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [], changed });
  try {
    expect(await service.cancel({ turnId: result.turnId })).toEqual(result);
    expect(report).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
  } finally { service.close(); cancel.mockRestore(); report.mockRestore(); }
});

it('projects the rail preview, pending approvals and the working Turn\'s task, device, start and inline approvals (#2697, #2698)', async () => {
  const fx = await open();
  const other = { ...WRITER, id: 'other', name: 'Other' };
  let approvals: PendingApprovals = { byBot: new Map(), byTask: new Map() };
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: async () => approvals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store,
    server: fx.server, brand: { roles: [] }, agentHomes: path.join(fx.root, 'homes'), changed: vi.fn(),
    models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }] });
  try {
    await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills);
    await service.saveBot({ ...other, autonomy: 'auto' }, checkSkills);
    expect((await service.view({ botId: null, threadId: null })).bots.map(bot => [bot.id, bot.last, bot.pendingApprovals])).toEqual([[WRITER.id, undefined, 0], ['other', undefined, 0]]);

    const long = `First line\n\n${'x'.repeat(200)}`;
    const { turnId } = await service.send({ actionId: 'a1', botId: WRITER.id, threadId: mainThreadId(WRITER.id), text: long });
    await running(fx, turnId);
    const intent = fx.conversation.bot.core.intent(turnId)!;
    // D3: the Turn id and the task id are different ids; the activity methods take the task id.
    expect(intent.taskId).not.toBe(turnId);
    expect(fx.conversation.taskOwners([intent.taskId]).get(intent.taskId)).toEqual({ botId: WRITER.id, turnId, turnOrdinal: 1 });
    approvals = { byBot: new Map([[WRITER.id, 2]]), byTask: new Map([[intent.taskId, [{ approvalId: 'ap-1', undoability: 'unknown' as const, summary: 'Merge #7?' }]]]) };

    const view = await service.view({ botId: WRITER.id, threadId: null });
    const writer = view.bots.find(bot => bot.id === WRITER.id)!;
    expect(writer.pendingApprovals).toBe(2);
    expect(view.bots.find(bot => bot.id === 'other')!.pendingApprovals).toBe(0);
    expect(writer.last).toMatchObject({ kind: 'input', at: expect.any(Number) });
    const preview = writer.last as { text: string };
    expect([...preview.text]).toHaveLength(120);
    expect(preview.text).toMatch(/^First line x+…$/);
    const created = Date.parse((await fx.server.tasks.get(intent.taskId))!.createdAt);
    expect(view.thread!.items.find(item => item.kind === 'working')).toEqual({
      kind: 'working', key: `t${turnId}`, turnId, taskId: intent.taskId, deviceId: intent.execution.deviceId, startedAt: created,
      approvals: [{ approvalId: 'ap-1', undoability: 'unknown' as const, summary: 'Merge #7?' }],
    });
    // The thread lists the approval with its task, so the overview's inbox decides it in place.
    expect(view.thread!.thread.approvals).toEqual([{ taskId: intent.taskId, approvalId: 'ap-1', undoability: 'unknown', summary: 'Merge #7?' }]);

    approvals = { byBot: new Map(), byTask: new Map() };
    await (await running(fx, turnId)).finish({}, true, 'All done');
    await ended(fx, turnId);
    const done = await service.view({ botId: WRITER.id, threadId: null });
    expect(done.bots.find(bot => bot.id === WRITER.id)!.last).toMatchObject({ kind: 'reply', text: 'All done' });
    expect(done.thread!.items.some(item => item.kind === 'working')).toBe(false);

    // A Turn that ends without a reply previews as `ended`, at its task's end.
    const second = (await service.send({ actionId: 'a2', botId: WRITER.id, threadId: mainThreadId(WRITER.id), text: 'Stop this' })).turnId;
    await running(fx, second);
    await service.cancel({ turnId: second });
    await ended(fx, second);
    const last = await vi.waitFor(async () => {
      const bot = (await service.view({ botId: null, threadId: null })).bots.find(row => row.id === WRITER.id)!;
      if (bot.last?.kind !== 'ended') throw new Error('The ended Turn has no end time yet');
      return bot.last;
    }, { timeout: 10_000 });
    const task = (await fx.server.tasks.get(fx.store.turn(second)!.taskId!))!;
    expect(last).toEqual({ kind: 'ended', conclusion: 'cancelled', at: Date.parse(task.terminalAt!) });

    fx.conversation.clear('c1', WRITER.id, mainThreadId(WRITER.id));
    expect((await service.view({ botId: null, threadId: null })).bots.find(row => row.id === WRITER.id)!.last).toEqual({ kind: 'clear', at: expect.any(Number) });
  } finally { service.close(); }
}, 30_000);

it('preserves terminal facts, progress, decline reason, taskOwners, and topicOfTask across K4 compaction and restart (#3361)', async () => {
  const fx = await open();
  const makeService = () => new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }], changed: () => {} });
  let service = makeService();
  const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
  const main = mainThreadId(WRITER.id);
  const declineReason = 'Policy blocked this turn';
  try {
    await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills);

    // 1. Topic Turn on `main` emits Pi todo progress (2/3) and succeeds.
    topics.saveChannel(channelProfile({ id: 'ops', name: 'Ops', announcement: '' }));
    const topicId = await topics.post({ actionId: 'compact-topic', channelId: 'ops', text: 'Track rollout', mentions: [WRITER.id] });
    const todoTurn = fx.store.transcript(main).find(entry => entry.kind === 'input' && entry.turnId !== undefined);
    if (!todoTurn || todoTurn.kind !== 'input' || todoTurn.turnId === undefined) throw new Error('Topic Turn was not recorded');
    const todoTurnId = todoTurn.turnId;
    const todoSession = await running(fx, todoTurnId);
    const todoTaskId = fx.conversation.bot.core.intent(todoTurnId)!.taskId;
    todoSession.emit({ type: 'tool_use', tool: 'todo', toolCallId: 'todo-compact', input: { action: 'update' } });
    todoSession.emit({
      type: 'tool_result',
      tool: 'todo',
      toolCallId: 'todo-compact',
      isError: false,
      output: { result: { content: [{ type: 'text', text: 'Updated' }], details: { action: 'update', params: {}, tasks: [
        { id: 1, subject: 'Draft', status: 'completed' },
        { id: 2, subject: 'Verify', status: 'completed' },
        { id: 3, subject: 'Ship', status: 'in_progress' },
      ], nextId: 4 } } },
    });
    await todoSession.finish({}, true, 'Two of three steps done.');
    await ended(fx, todoTurnId);

    // 2. Failed Turn on its own thread keeps server task reason.
    const failedThread = (await service.openThread({ botId: WRITER.id, requestId: 'req-failed', title: 'Failed' })).threadId;
    const failedTurn = (await service.send({ actionId: 'compact-fail', botId: WRITER.id, threadId: failedThread, text: 'Fail this' })).turnId;
    const failedSession = await running(fx, failedTurn);
    const failedTaskId = fx.conversation.bot.core.intent(failedTurn)!.taskId;
    failedSession.emit({ type: 'error', message: 'runtime exploded' });
    await failedSession.close();
    await ended(fx, failedTurn);
    const failedTaskReason = (await fx.server.tasks.get(failedTaskId))!.result!.reason!;

    // 3. Declined Turn on its own thread keeps K4 `task.decline` reason.
    const declinedThread = (await service.openThread({ botId: WRITER.id, requestId: 'req-declined', title: 'Declined' })).threadId;
    const originalPrepare = fx.adapter.prepare.bind(fx.adapter);
    const declinePrepare = vi.spyOn(fx.adapter, 'prepare').mockImplementation(async input => {
      if (typeof input.offer.instruction === 'string' && input.offer.instruction.includes('Decline this')) {
        return { kind: 'reject', reason: declineReason, retryable: false };
      }
      return originalPrepare(input);
    });
    let declinedTurn: string;
    let declinedTaskId: string;
    try {
      declinedTurn = (await service.send({ actionId: 'compact-decline', botId: WRITER.id, threadId: declinedThread, text: 'Decline this' })).turnId;
      declinedTaskId = await vi.waitFor(async () => {
        await fx.conversation.bot.drain();
        const found = fx.conversation.bot.core.intent(declinedTurn)?.taskId ?? fx.store.turn(declinedTurn)?.taskId;
        if (!found) throw new Error('Declined task id not recorded');
        return found;
      }, { timeout: 10_000 });
      await ended(fx, declinedTurn);
    } finally {
      declinePrepare.mockRestore();
    }

    // 4. Cancelled Turn ends last without a reply so `bot.last` uses its stored terminal timestamp.
    const cancelledThread = (await service.openThread({ botId: WRITER.id, requestId: 'req-cancelled', title: 'Cancelled' })).threadId;
    const cancelledTurn = (await service.send({ actionId: 'compact-cancel', botId: WRITER.id, threadId: cancelledThread, text: 'Cancel this' })).turnId;
    await running(fx, cancelledTurn);
    const cancelledTaskId = fx.conversation.bot.core.intent(cancelledTurn)!.taskId;
    await service.cancel({ turnId: cancelledTurn });
    await ended(fx, cancelledTurn);
    const cancelledTerminalAt = Date.parse((await fx.server.tasks.get(cancelledTaskId))!.terminalAt!);

    // Settled intents are compacted out of K4 by `Conversation#settle()`.
    await vi.waitFor(async () => {
      await fx.conversation.bot.drain();
      for (const turnId of [todoTurnId, failedTurn, declinedTurn, cancelledTurn]) {
        expect(fx.conversation.bot.core.intent(turnId)).toBeUndefined();
      }
    }, { timeout: 10_000 });

    // Close and reopen Conversation, HostStore, and ConversationService.
    service.close();
    await fx.conversation.close();
    fx.store.close();
    fx.store = HostStore.open(path.join(fx.root, 'host', 'store.sqlite'));
    fx.conversation = await openConversation(fx);
    service = makeService();

    for (const turnId of [todoTurnId, failedTurn, declinedTurn, cancelledTurn]) {
      expect(fx.conversation.bot.core.intent(turnId)).toBeUndefined();
    }

    const eventsSpy = vi.spyOn(fx.server.tasks, 'events');
    try {
      const todoView = await service.view({ botId: WRITER.id, threadId: main });
      expect(todoView.thread!.thread.progress).toEqual({ done: 2, total: 3 });
      expect(todoView.bots.find(bot => bot.id === WRITER.id)?.last).toEqual({
        kind: 'ended',
        conclusion: 'cancelled',
        at: cancelledTerminalAt,
      });

      const failedView = await service.view({ botId: WRITER.id, threadId: failedThread });
      expect(failedView.thread!.items.find(item => item.kind === 'ended')).toMatchObject({
        kind: 'ended',
        end: { turnId: failedTurn, conclusion: 'failed', reason: failedTaskReason },
      });

      const declinedView = await service.view({ botId: WRITER.id, threadId: declinedThread });
      expect(declinedView.thread!.thread).toMatchObject({
        status: 'needs_you',
        reason: { kind: 'blocked', code: declineReason },
      });

      expect(eventsSpy).not.toHaveBeenCalledWith(todoTaskId);
    } finally {
      eventsSpy.mockRestore();
    }

    const owners = fx.conversation.taskOwners([todoTaskId, failedTaskId, declinedTaskId, cancelledTaskId]);
    expect(owners.get(todoTaskId)).toMatchObject({ botId: WRITER.id, turnId: todoTurnId });
    expect(owners.get(failedTaskId)).toMatchObject({ botId: WRITER.id, turnId: failedTurn });
    expect(owners.get(declinedTaskId)).toMatchObject({ botId: WRITER.id, turnId: declinedTurn });
    expect(owners.get(cancelledTaskId)).toMatchObject({ botId: WRITER.id, turnId: cancelledTurn });

    // `topicOfTask` resolves the compacted topic Turn from `turns.task_id`.
    expect(fx.conversation.recordToolApprovalDecision({
      taskId: todoTaskId,
      approvalId: 'ap-post-compact',
      kind: 'approve',
      question: 'Ship compacted topic turn?',
      at: cancelledTerminalAt,
    })).toBe(true);
    expect(fx.store.topicDecisions(topicId)).toEqual([
      { at: cancelledTerminalAt, botId: WRITER.id, kind: 'approve', question: 'Ship compacted topic turn?', answer: 'approve', by: 'owner' },
    ]);
  } finally {
    service.close();
  }
}, 60_000);

it('scopes board.view task ownership lookups to pending approval task IDs across retained history (#3361)', async () => {
  const fx = await open();
  let approvals: PendingApprovals = { byBot: new Map(), byTask: new Map() };
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: async () => approvals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }], changed: () => {} });
  try {
    await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills);
    for (let i = 0; i < 120; i += 1) {
      const turnId = `retained-turn-${i}`;
      fx.store.recordTurn({
        id: turnId, root: turnId, botId: WRITER.id, threadId: mainThreadId(WRITER.id), ordinal: i + 1,
        owner: WRITER.id, source: 'user', request: `Historical ${i}`, status: 'succeeded', conclusion: 'succeeded',
      }, undefined, { taskId: `retained-task-${i}` });
      fx.store.markRetained(turnId);
    }

    const turnTaskOwnersSpy = vi.spyOn(fx.store, 'turnTaskOwners');
    try {
      // Zero pending approvals: HostStore ownership lookup is skipped completely.
      await service.view({ botId: WRITER.id, threadId: null });
      expect(turnTaskOwnersSpy).not.toHaveBeenCalled();

      // One pending approval on a retained/compacted task: queries only that task ID and preserves attribution.
      approvals = {
        byBot: new Map([[WRITER.id, 1]]),
        byTask: new Map([['retained-task-7', [{ approvalId: 'ap-7', undoability: 'unknown', summary: 'Approve?' }]]]),
      };
      await service.view({ botId: WRITER.id, threadId: null });
      expect(turnTaskOwnersSpy).toHaveBeenCalledTimes(1);
      expect(turnTaskOwnersSpy).toHaveBeenCalledWith(['retained-task-7']);
      expect(fx.conversation.taskOwners(['retained-task-7']).get('retained-task-7')).toEqual({
        botId: WRITER.id,
        turnId: 'retained-turn-7',
        turnOrdinal: 8,
      });
    } finally {
      turnTaskOwnersSpy.mockRestore();
    }
  } finally {
    service.close();
  }
}, 30_000);

it('reads a Bot\'s memory files, last dream and next dream slot, and marks a MEMORY.md over the SDK limit', async () => {
  const fx = await open({ models: [] }), homes = path.join(fx.root, 'homes'), home = path.join(homes, WRITER.id);
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: homes, models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }], changed: vi.fn() });
  await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills);
  await mkdir(path.join(home, 'notes', 'people'), { recursive: true });
  await writeFile(path.join(home, 'MEMORY.md'), 'm'.repeat(100));
  await writeFile(path.join(home, 'notes', 'index.md'), 'n'.repeat(10));
  await writeFile(path.join(home, 'notes', 'people', 'ada.md'), 'a'.repeat(20));
  const at = Date.UTC(2026, 10, 27, 19);
  const state = fx.conversation.bot.snapshot();
  const snapshot = vi.spyOn(fx.conversation.bot, 'snapshot').mockReturnValue({ ...state, dreams: { open: {}, bots: {
    [WRITER.id]: { since: at, last: { occurrenceKey: 'dream:writer:1@1', at, outcome: 'succeeded', template: 'cheap', fallback: true } },
  } } });
  try {
    expect(await service.memory({ botId: WRITER.id })).toEqual({
      resident: { byteCount: 100, limitBytes: MOST_RESIDENT_BYTES, overLimit: false, modifiedAt: expect.any(String), text: 'm'.repeat(100) },
      notes: { count: 2, bytes: 30, files: expect.arrayContaining([
        { name: 'index.md', bytes: 10, modifiedAt: expect.any(String) },
        { name: 'people/ada.md', bytes: 20, modifiedAt: expect.any(String) },
      ]) },
      lastDream: { outcome: 'succeeded', template: 'cheap', fallback: true, at: '2026-11-27T19:00:00.000Z' },
      nextDream: new Date(openDreams(fx)[0]!.next!.availableAt).toISOString(),
    });
    // The memory tab reads one note by a name the list holds; any other name, a path out of notes/ included, is refused.
    expect((await service.memory({ botId: WRITER.id, note: 'people/ada.md' })).note).toEqual({ name: 'people/ada.md', text: 'a'.repeat(20) });
    await expect(service.memory({ botId: WRITER.id, note: '../MEMORY.md' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(service.memory({ botId: WRITER.id, note: 'missing.md' })).rejects.toMatchObject({ code: 'invalid_params' });
    // The shell opens or shows this path (shell.openMemory); the renderer never names one.
    expect(await service.memoryFile({ botId: WRITER.id })).toEqual({ path: path.join(home, 'MEMORY.md') });
    await writeFile(path.join(home, 'MEMORY.md'), 'm'.repeat(MOST_RESIDENT_BYTES + 1));
    expect((await service.memory({ botId: WRITER.id })).resident).toMatchObject({
      byteCount: MOST_RESIDENT_BYTES + 1, limitBytes: MOST_RESIDENT_BYTES, overLimit: true, text: 'm'.repeat(MOST_RESIDENT_BYTES + 1),
    });
  } finally { service.close(); snapshot.mockRestore(); }
}, 30_000);

it('saves a Bot\'s dreaming opt-out, keeps it when a save omits it, and clears it (#2549)', async () => {
  const fx = await open({ models: [] });
  const serviceOf = () => new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: path.join(fx.root, 'homes'), models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }], changed: vi.fn() });
  let service = serviceOf();
  try {
    await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills);
    const [first] = openDreams(fx);
    await service.saveBot({ ...WRITER, dreaming: false }, checkSkills);
    expect(fx.store.roster().bots).toEqual([{ ...WRITER, dreaming: false }]);
    expect(openDreams(fx)).toEqual([]);

    const edited = { ...WRITER, name: 'Editor' };
    await service.saveBot(edited, checkSkills);
    service.close();
    await fx.conversation.close();
    fx.conversation = await openConversation(fx, { models: [] });
    service = serviceOf();
    expect(fx.store.roster().bots).toEqual([{ ...edited, dreaming: false }]);
    expect(openDreams(fx)).toEqual([]);

    await expect(service.saveBot({ ...edited, dreaming: 'on' }, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
    await service.saveBot({ ...edited, dreaming: true }, checkSkills);
    expect(fx.store.roster().bots).toEqual([edited]);
    const [second, ...rest] = openDreams(fx);
    expect(rest).toEqual([]);
    expect(second!.definition.id).not.toBe(first!.definition.id);
  } finally { service.close(); }
}, 30_000);

it('answers a Bot without a home, a dream or a dream slot as unavailable, and refuses an unknown Bot', async () => {
  const fx = await open();
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: path.join(fx.root, 'homes'), models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }], changed: vi.fn() });
  try {
    await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills);
    // Dreaming is off on this device, so there is no slot either.
    expect(await service.memory({ botId: WRITER.id })).toEqual({ resident: null, notes: null, lastDream: null, nextDream: null });
    await expect(service.memory({ botId: 'nobody' })).rejects.toThrow('Unknown Bot nobody');
    await expect(service.memoryFile({ botId: WRITER.id })).rejects.toMatchObject({ code: 'method_failed' });
    await expect(service.memoryFile({ botId: 'nobody' })).rejects.toThrow('Unknown Bot nobody');
  } finally { service.close(); }
}, 30_000);

it('places drafts, questions, outcome-less and cancelled Turns, folds above the clear, and derives each rail state', () => {
  const turn = (id: string, fields: Record<string, unknown> = {}) => ({ id, root: id, botId: 'b', source: 'user', request: '', status: 'processing', ...fields }) as never;
  const ended = (id: string, seq: number, conclusion: string, reply?: string) => ({ turnId: id, botId: 'b', root: id, seq,
    projection: { ...turn(id, { status: conclusion === 'succeeded' ? 'succeeded' : 'failed', conclusion }) as object, owner: 'b' }, ...(reply ? { reply } : {}) }) as never;
  const mainB = { id: mainThreadId('b'), botId: 'b', origin: 'main' as const, title: null, state: 'open' as const, status: 'idle' as const, approvals: [], at: 0 };
  const view = conversationItems(mainB, {
    entries: [
      { seq: 1, kind: 'input', botId: 'b', threadId: mainB.id, actionId: 'a1', text: 'one', turnId: 't1', at: 0 },
      { seq: 2, kind: 'reply', botId: 'b', threadId: mainB.id, turnId: 't1', taskId: 'k1', text: 'reply one', at: 0 },
      { seq: 3, kind: 'clear', botId: 'b', threadId: mainB.id, actionId: 'c1', at: 0 },
      { seq: 4, kind: 'input', botId: 'b', threadId: mainB.id, actionId: 'a2', text: 'two', turnId: 't2', at: 0 },
      { seq: 5, kind: 'input', botId: 'b', threadId: mainB.id, actionId: 'a3', text: 'three', turnId: 't3', at: 0 },
      { seq: 6, kind: 'input', botId: 'b', threadId: mainB.id, actionId: 'a4', text: 'four', turnId: 't4', at: 0 },
      { seq: 7, kind: 'input', botId: 'b', threadId: mainB.id, actionId: 'a5', text: 'five', turnId: 't5', at: 0 },
    ],
    ended: [ended('t1', 1, 'succeeded', 'reply one'), ended('t2', 4, 'succeeded'), ended('t3', 5, 'cancelled'), ended('t4', 6, 'succeeded')],
    open: [turn('t5')], questions: [{ id: 'q1', turnId: 't4', value: { question: 'Which?', answerKind: 'text' } }],
    drafts: new Map([['t5', { text: 'typing', state: 'open' as const }]]), taskReasons: new Map(), widgets: [], reports: [], cards: [], confirmations: [], prompts: new Map(), forwardTargets: [],
    liveTurns: new Set(['t2', 't3', 't4', 't5']),
    reactions: new Map([
      [reactionMessageKey({ turnId: 't1', inputId: 't1' }), ['👍']],
      [reactionMessageKey({ turnId: 't2', inputId: 't2' }), ['👍', '🎉']],
    ]),
    tasks: new Map([['t5', { taskId: 'k5', deviceId: 'dev', startedAt: 1_000, approvals: [{ approvalId: 'ap-1', undoability: 'unknown' as const, summary: 'Merge #1?' }] }]]),
  });
  expect(view.items.map(item => [item.kind, 'folded' in item ? item.folded : undefined])).toEqual([
    ['input', true], ['reply', true], ['clear', undefined], ['input', false], ['ended', false], ['input', false], ['ended', false],
    ['input', false], ['question', undefined], ['input', false], ['working', undefined],
  ]);
  expect(view.items.filter(item => item.kind === 'ended').map(item => item.end.conclusion)).toEqual(['no_reply', 'cancelled']);
  // A message whose Turn K8 retained out of its live state (t1) cannot be quoted and holds no live Bot reactions (D4b, #2751).
  expect(view.items.filter(item => item.kind === 'input').map(item => [item.key, item.forwardable, item.reactions]))
    .toEqual([
      ['e1', false, []],
      ['e4', true, ['👍', '🎉']],
      ['e5', true, []],
      ['e6', true, []],
      ['e7', true, []],
    ]);
  expect(view.items.filter(item => item.kind === 'reply').map(item => [item.key, item.forwardable])).toEqual([['e2', false]]);
  for (const item of view.items) {
    expect(item).not.toHaveProperty('reactable');
    if (item.kind === 'reply') expect(item).not.toHaveProperty('reactions');
  }
  // #2697 D3/D4: the working row carries its Turn's current task, device, start time and inline approvals.
  expect(view.items.at(-1)).toEqual({ kind: 'working', key: 'tt5', turnId: 't5', draft: { text: 'typing', state: 'open' }, taskId: 'k5', deviceId: 'dev',
    startedAt: 1_000, approvals: [{ approvalId: 'ap-1', undoability: 'unknown' as const, summary: 'Merge #1?' }] });

  // Widgets keep their anchor and key: after the status row and before the question, in numeric order, and folded by the anchor alone.
  // A report of the same anchor follows them (ADR-056 D5) and folds the same way.
  const widget = (key: `w${number}`, anchor: number, rev = 1) => ({ anchor, turnId: `t${anchor}`, item: {
    kind: 'widget' as const, key, rev, component: 'progress', surface: {} as never, actions: {},
  } });
  const report = (key: `r${number}`, anchor: number, rev = 1) => ({ anchor, turnId: `t${anchor}`, cites: [], item: {
    kind: 'report' as const, key, rev, title: key, layout: 'report' as const, subjects: [], envelope: null,
  } });
  const placedWithWidgets = (rev: number) => conversationItems(mainB, {
    entries: [
      { seq: 1, kind: 'input', botId: 'b', threadId: mainB.id, actionId: 'a1', text: 'one', turnId: 't1', at: 0 },
      { seq: 3, kind: 'clear', botId: 'b', threadId: mainB.id, actionId: 'c1', at: 0 },
      { seq: 4, kind: 'input', botId: 'b', threadId: mainB.id, actionId: 'a2', text: 'two', turnId: 't2', at: 0 },
      { seq: 5, kind: 'reply', botId: 'b', threadId: mainB.id, turnId: 't2', taskId: 'k2', text: 'reply two', at: 0 },
    ],
    ended: [ended('t9', 4, 'succeeded')], open: [turn('t2')], questions: [{ id: 'q9', turnId: 't9', value: { question: 'Which?', answerKind: 'text' } }],
    drafts: new Map(), taskReasons: new Map(), tasks: new Map(), cards: [], confirmations: [], prompts: new Map(), forwardTargets: [], liveTurns: new Set(),
    widgets: [widget('w1', 0), widget('w2', 1), widget('w9', 4, rev), widget('w10', 4)], reports: [report('r1', 1), report('r2', 4, rev)],
  });
  const withWidgets = (rev: number) => placedWithWidgets(rev).items.map(item => [item.key, 'folded' in item ? item.folded : undefined, 'rev' in item ? item.rev : undefined]);
  // #2733: the carousel's artifacts are the transcript's widgets and reports in reverse, folded ones included.
  expect(placedWithWidgets(1).artifacts).toEqual(['r2', 'w10', 'w9', 'r1', 'w2', 'w1']);
  expect(placedWithWidgets(1).artifacts).toEqual(placedWithWidgets(1).items.flatMap(item => item.kind === 'widget' || item.kind === 'report' ? [item.key] : []).reverse());
  expect(withWidgets(1)).toEqual([
    ['w1', true, 1], ['e1', true, undefined], ['w2', true, 1], ['r1', true, 1], ['e3', undefined, undefined],
    ['e4', false, undefined], ['tt2', undefined, undefined], ['w9', false, 1], ['w10', false, 1], ['r2', false, 1], ['qq9', undefined, undefined],
    ['e5', false, undefined],
  ]);
  expect(withWidgets(2)).toEqual(withWidgets(1).map(([key, folded, rev]) => [key, folded, key === 'w9' || key === 'r2' ? 2 : rev]));

  const row = (id: string, archived = false) => ({ ...WRITER, id, archived });
  const ready = { revision: '1', readyRevision: '1' }, bots = { a: ready, b: { revision: '2', readyRevision: '1' }, c: ready, d: ready, e: ready, f: ready };
  const states = botViews([row('z', true), row('a'), row('b'), row('c'), row('d'), row('e')], { team: { bots: bots as never }, questions: {
    q: { id: 'q', turnId: 'tc', value: { question: '?', answerKind: 'text' } },
  }, turns: { ta: turn('ta', { botId: 'a', status: 'blocked', blockedReason: 'model_unavailable' }), tc: turn('tc', { botId: 'c', status: 'succeeded', conclusion: 'succeeded' }),
    td: turn('td', { botId: 'd' }) } }, {
    previews: new Map([['a', { kind: 'reply' as const, text: 'Done', at: 5 }]]), pendingApprovals: new Map([['d', 2], ['z', 1]]),
    mainThreadIds: new Map(['z', 'a', 'b', 'c', 'd', 'e'].map(id => [id, mainThreadId(id)])), activities: new Map(),
  });
  expect(states.map(bot => [bot.id, bot.state, bot.reason])).toEqual([['z', 'archived', undefined], ['a', 'runtime_unavailable', 'model_unavailable'],
    ['b', 'profile_updating', undefined], ['c', 'waiting', undefined], ['d', 'working', undefined], ['e', 'idle', undefined]]);
  // #2698 D1/D2: every Bot carries its count, 0 by default; a preview only when it has one.
  expect(states.map(bot => [bot.id, bot.pendingApprovals, bot.last])).toEqual([['z', 1, undefined], ['a', 0, { kind: 'reply', text: 'Done', at: 5 }],
    ['b', 0, undefined], ['c', 0, undefined], ['d', 2, undefined], ['e', 0, undefined]]);
});

/** A refused Bot leaves the store and its revision unchanged, so the next open still sends a roster that K8 accepts. */
async function refused(fx: Fixture, profile: typeof WRITER, message: RegExp): Promise<void> {
  const before = fx.store.roster();
  await expect(fx.conversation.saveBot(profile)).rejects.toThrow(message);
  expect(fx.store.roster()).toEqual(before);
  await reopen(fx);
  expect(fx.conversation.bot.snapshot().team.external!.revision).toBe(before.revision);
}

it('refuses a Bot beyond K8\'s team limit before the store commits it', async () => {
  const fx = await open();
  for (let n = 1; n <= 24; n++) await fx.conversation.saveBot({ ...WRITER, id: `bot-${n}` });
  await refused(fx, { ...WRITER, id: 'bot-25' }, /Team Bot limit/);
}, 30_000);

it('refuses a created or re-pointed Bot whose model is not in the catalog before the store commits it', async () => {
  const fx = await open();
  await refused(fx, { ...WRITER, model: 'missing' }, /Unavailable model: missing/);
  await fx.conversation.saveBot(WRITER);
  await refused(fx, { ...WRITER, model: 'missing' }, /Unavailable model: missing/);
});

it('opens again when a plugin was turned off but its roster was not sent', async () => {
  const fx = await open();
  let off = false;
  const plugins = { isSkillDisabled: (id: string) => off && id === 'greet', hasPlugins: () => true };
  const restart = async () => {
    await fx.conversation.close();
    fx.conversation = await openConversation(fx, false, plugins);
  };
  await restart();
  await fx.conversation.saveBot({ ...WRITER, skills: ['greet'] });
  const payload = () => fx.conversation.bot.snapshot().team.bots[WRITER.id]!.execution.payload;
  expect(payload()).toMatchObject({ requiredSkills: ['greet'] });
  off = true;
  await restart();
  expect(payload()).not.toHaveProperty('requiredSkills');
  expect(fx.store.bots().find(bot => bot.id === WRITER.id)?.skills).toEqual(['greet']);
});

/** A composed adapter with the descriptor fields that the catalog reads. */
const composed = (id: string, selectionModes: string[], mcpToolsets?: boolean, skills?: boolean,
  extra?: { readerResourceFolders?: boolean; coordinator?: 'prompt-only' | 'tools-off' }) =>
  ({ descriptor: { id, selectionModes, ...extra, capabilities: { mcpToolsets, skills } } }) as unknown as Pick<RuntimeAdapter, 'descriptor'>;
const BRAND = { instruction: 'reply', models: { pi: { label: 'Pi' }, claude: { label: 'Claude Code' }, codex: { label: 'Codex' } } };

// Detection is no input: a composed runtime that is missing, signed out or version-blocked keeps its template (#2546).
it.each([
  ['orders branded runtimes first, then unbranded ones in composition order, and leaves out one without device-default', BRAND,
    [composed('grok', ['device-default']), composed('codex', ['device-default'], false), composed('agy', ['byok'], true),
      composed('claude', ['device-default'], true, false, { readerResourceFolders: true, coordinator: 'tools-off' }),
      composed('pi', ['device-default'], true, true, { readerResourceFolders: true, coordinator: 'prompt-only' })],
    [{ id: 'pi', label: 'Pi', runtime: 'pi', mcpToolsets: true, skills: true, resources: true, coordinator: 'prompt-only', keyProfile: false },
      { id: 'claude', label: 'Claude Code', runtime: 'claude', mcpToolsets: true, skills: false, resources: true, coordinator: 'tools-off', keyProfile: false },
      { id: 'codex', label: 'Codex', runtime: 'codex', mcpToolsets: false, skills: false, resources: false, keyProfile: false },
      { id: 'grok', label: 'grok', runtime: 'grok', mcpToolsets: false, skills: false, resources: false, keyProfile: false }]],
  ['defaults to the first composed runtime in brand order, skipping a branded one the Host did not compose',
    { instruction: 'reply', models: { codex: { label: 'Codex' }, claude: { label: 'Claude Code' } } },
    [composed('pi', ['device-default']), composed('claude', ['device-default'])],
    [{ id: 'claude', label: 'Claude Code', runtime: 'claude', mcpToolsets: false, skills: false, resources: false, keyProfile: false }, { id: 'pi', label: 'pi', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }]],
])('catalog: %s', (_label, brand, adapters, choices) => {
  const catalog = executionCatalog(brand, 'device', adapters, []);
  expect(catalog.choices).toEqual(choices);
  expect(Object.keys(catalog.models)).toEqual(choices.map(choice => choice.id));
  expect(catalog.execution.payload.target).toEqual({ lane: 'harness', harnessId: choices[0]!.runtime, selection: { mode: 'device-default' } });
});

it('catalog: refuses a Host whose composed adapters take no device-default selection', () => {
  expect(() => executionCatalog(BRAND, 'device', [composed('agy', ['byok'])], []))
    .toThrow('The Host composed no runtime adapter that takes a device-default selection');
});

const storeFixture = new URL('../store/fixtures/store-v2.sqlite', import.meta.url);

/**
 * ADR-057 D9: a store of an older schema pairs with a K8 ledger that K8 refuses, so the Host refuses it too. Nothing
 * upgrades it and nothing is written; the owner starts fresh.
 */
it.each([
  ['a real v2 store', async (file: string) => { await copyFile(storeFixture, file); }],
  ['a v6 store, the last one without threads', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 6 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v7 store, the last one without rooms', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 7 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v8 store, the last one without external-operation screenshots or Bot resources', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; DROP TABLE effect_shots; DROP TABLE bot_connectors; DROP TABLE bot_resources; UPDATE meta SET value = 8 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v9 store, the last one without Bot resources', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; DROP TABLE bot_connectors; DROP TABLE bot_resources; UPDATE meta SET value = 9 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v10 store, the last one without Bot connector switches', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; DROP TABLE bot_connectors; UPDATE meta SET value = 10 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v12 store, the last one without thread and provider tables', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 12 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v13 store, without the #2856 P1 thread and provider layout', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 13 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v14 store, the last one without bots.preset', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 14 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v15 store, the previous desktop store schema with rooms and without pages', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 15 WHERE key = 'schema';`);
    old.close();
  }],
  ['a pre-release v16 store (a5f1d593), without oauth_accounts, artifact_saves, notion tables, or pages', async (file: string) => {
    const old = new DatabaseSync(file);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
      INSERT INTO meta (key, value) VALUES ('schema', 16), ('team_revision', 0);
      CREATE TABLE google_account (id INTEGER PRIMARY KEY CHECK (id = 1), subject TEXT NOT NULL, email TEXT NOT NULL, scopes TEXT NOT NULL, locale TEXT NOT NULL, expired INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE drive_saves (bot_id TEXT NOT NULL, artifact_key TEXT NOT NULL, kind TEXT NOT NULL, drive_id TEXT NOT NULL, url TEXT NOT NULL, saved_at INTEGER NOT NULL, PRIMARY KEY (bot_id, artifact_key, kind)) STRICT;
    `);
    old.close();
  }],
  ['a v17 store without routine_grants', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; DROP TABLE routine_grants; UPDATE meta SET value = 17 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v18 store without routine_grants', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; DROP TABLE routine_grants; UPDATE meta SET value = 18 WHERE key = 'schema';`);
    old.close();
  }],
  ['a v19 store without turns execution columns', async (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; DROP INDEX turns_task; DROP TABLE turns; CREATE TABLE turns (turn_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, thread_id TEXT, root TEXT NOT NULL, seq INTEGER NOT NULL, projection TEXT NOT NULL, concluded INTEGER NOT NULL DEFAULT 0, retained INTEGER NOT NULL DEFAULT 0) STRICT; CREATE INDEX turns_bot ON turns (bot_id, seq); UPDATE meta SET value = 19 WHERE key = 'schema';`);
    old.close();
  }],
])('refuses %s with a start-fresh reason and leaves it unchanged', async (_label, write) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-old-'));
  try {
    const file = path.join(root, 'store.sqlite');
    await write(file);
    const before = await readFile(file);
    expect(() => HostStore.open(file)).toThrow(/reads schema 20\. Start fresh/);
    expect(await readFile(file)).toEqual(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses a newer committed WAL schema without checkpointing it', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-wal-'));
  try {
    const file = path.join(root, 'store.sqlite');
    HostStore.open(file).close();
    // Exit without closing the writer so its commit remains in the WAL.
    execFileSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; UPDATE meta SET value = 21 WHERE key = 'schema'; COMMIT;");
      process.exit(0);
    `, file]);
    const version = (db: DatabaseSync) => db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value;
    expect(readSqliteFileUnchanged(file, version)).toBe(20);
    const wal = `${file}-wal`;
    const mainBefore = await readFile(file);
    const walBefore = await readFile(wal);
    expect(() => HostStore.open(file)).toThrow(/schema 21/);
    expect(await readFile(file)).toEqual(mainBefore);
    expect(await readFile(wal)).toEqual(walBefore);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['an older Host store', (file: string) => {
    HostStore.open(file).close();
    const old = new DatabaseSync(file);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 0 WHERE key = 'schema';`);
    old.close();
  }],
  ['a future Host store', (file: string) => {
    HostStore.open(file).close();
    const next = new DatabaseSync(file);
    next.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 21 WHERE key = 'schema';`);
    next.close();
  }],
  ['a heterogeneous schema-20 store (#3172 deliveries shape)', (file: string) => {
    HostStore.open(file).close();
    const next = new DatabaseSync(file);
    next.exec(`PRAGMA journal_mode = DELETE; DROP TABLE routine_grants; CREATE TABLE deliveries (id TEXT PRIMARY KEY) STRICT;`);
    next.close();
  }],
  // `_` is a LIKE wildcard: NOT LIKE 'sqlite_%' would count this file as new (#2318).
  ['a file whose only table is named like an SQLite one', (file: string) => {
    const old = new DatabaseSync(file);
    old.exec('CREATE TABLE sqliteX_notes (v TEXT)');
    old.close();
  }],
])('refuses %s before any write, leaving the file and its directory unchanged', async (_label, write) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-store-'));
  try {
    const file = path.join(root, 'store.sqlite');
    write(file);
    const sha = async () => createHash('sha256').update(await readFile(file)).digest('hex');
    const before = await sha(), entries = await readdir(root);
    expect(() => HostStore.open(file)).toThrow(StoreFormatError);
    expect(await sha()).toBe(before);
    expect(await readdir(root)).toEqual(entries);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** The user's selection of one Bot's MCP toolsets is limited to 16, whatever the Host reserves for itself. */
it('accepts 16 user toolsets for a Bot and refuses 17', async () => {
  const candidates = Array.from({ length: 17 }, (_, index) => `toolset-${index}`);
  const fx = await open();
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets: () => undefined, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }),
    models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: true, skills: false, resources: false, keyProfile: false }], changed: vi.fn() });
  try {
    const toolsets = candidates.slice(0, 16);
    await service.saveBot({ ...WRITER, toolsets, toolsetsRevision: '1', autonomy: 'auto' }, checkSkills);
    expect(fx.store.roster().bots.map(bot => bot.toolsets)).toEqual([[...toolsets].sort()]);
    const before = fx.store.roster();
    await expect(service.saveBot({ ...WRITER, toolsets: candidates, toolsetsRevision: '1' }, checkSkills)).rejects.toThrow(BridgeError);
    expect(fx.store.roster()).toEqual(before);
  } finally { service.close(); }
}, 30_000);

it('rejects malformed skills and a missing revision on an explicit clear before checking the library', async () => {
  const fx = await open();
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }),
    models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: true, resources: false, keyProfile: false }], changed: vi.fn() });
  try {
    const before = fx.store.roster();
    await expect(service.saveBot({ ...WRITER, skills: ['review', 'review'], skillsRevision: '1', autonomy: 'auto' }, checkSkills))
      .rejects.toMatchObject({ code: 'invalid_params' });
    await expect(service.saveBot({ ...WRITER, skills: [], autonomy: 'auto' }, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
    expect(fx.store.roster()).toEqual(before);
  } finally { service.close(); }
});

it('keeps a Bot with resources on a model that can take them (#2713)', async () => {
  const fx = await open();
  const models = () => [
    { id: 'default', label: 'Pi', runtime: 'pi', mcpToolsets: false, skills: false, resources: true, keyProfile: false },
    { id: 'codex', label: 'Codex', runtime: 'codex', mcpToolsets: false, skills: false, resources: false, keyProfile: false },
  ];
  let has = false;
  const service = new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => has, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models, changed: vi.fn() });
  try {
    expect(await service.saveBot({ ...WRITER, autonomy: 'auto' }, checkSkills)).toBeNull();
    has = true;
    const before = fx.store.roster();
    expect(await service.saveBot({ ...WRITER, model: 'codex' }, checkSkills)).toMatchObject({ ok: false, code: 'resource_model_unsupported' });
    expect(fx.store.roster()).toEqual(before);
    // A profile edit on the same model is not a model change.
    expect(await service.saveBot({ ...WRITER, persona: 'Longer answers.' }, checkSkills)).toBeNull();
  } finally { service.close(); }
});

/** A saved selection is judged by the same limit, so a row above it is refused as another store format. */
it('reads 16 saved user toolsets for a Bot and refuses 17', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-toolsets-'));
  try {
    const file = path.join(root, 'store.sqlite'), toolsets = Array.from({ length: 16 }, (_, index) => `toolset-${index}`);
    HostStore.open(file).close();
    // A row written past this Host's own writers. The store's reader still judges it.
    const write = (ids: readonly string[]) => {
      const db = new DatabaseSync(file);
      try {
        db.prepare(`INSERT OR REPLACE INTO bots (id, name, role, persona, model, created, toolsets, skills) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(WRITER.id, WRITER.name, WRITER.role, WRITER.persona, WRITER.model, 0, JSON.stringify(ids), '[]');
      } finally { db.close(); }
    };
    write(toolsets);
    const store = HostStore.open(file);
    try {
      expect(store.roster().bots.map(bot => bot.toolsets)).toEqual([[...toolsets].sort()]);
    } finally { store.close(); }
    write([...toolsets, 'toolset-16']);
    const refused = HostStore.open(file);
    try {
      expect(() => refused.roster()).toThrow(StoreFormatError);
    } finally { refused.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('round-trips BotProfile.preset through save, rename and reopen while leaving preset-less Bots without it (#2983)', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-preset-'));
  try {
    const file = path.join(root, 'store.sqlite');
    const custom = { id: 'custom', name: 'Custom', role: 'Helps', persona: 'Direct.', model: 'default' };
    let at = 0;
    const store = HostStore.open(file, () => ++at);
    try {
      const created = store.saveBot({ ...WRITER, preset: 'writer' }, () => {});
      expect(created.bots).toEqual([{ ...WRITER, preset: 'writer' }]);
      store.saveBot(custom, () => {});
      expect('preset' in store.roster().bots.find(bot => bot.id === custom.id)!).toBe(false);

      // Re-saving unchanged fields (with or without preset) is a no-op and does not bump team_revision.
      const beforeNoop = store.roster().revision;
      expect(store.saveBot({ ...WRITER, preset: 'writer' }, () => {}).revision).toBe(beforeNoop);
      expect(store.saveBot(WRITER, () => {}).revision).toBe(beforeNoop);

      // Renaming without sending preset keeps the stored preset, as BotSettingsPane edits do.
      const renamed = store.saveBot({ ...WRITER, name: 'Chief Editor' }, () => {});
      expect(renamed.revision).toBe(beforeNoop + 1);
      expect(renamed.bots.find(bot => bot.id === WRITER.id)).toEqual({ ...WRITER, name: 'Chief Editor', preset: 'writer' });

      // Renaming with preset explicitly passed keeps it too.
      store.saveBot({ ...WRITER, name: 'Lead Editor', preset: 'writer' }, () => {});
      expect(store.bots().find(bot => bot.id === WRITER.id)).toMatchObject({ name: 'Lead Editor', preset: 'writer', archived: false });

      // An empty string preset is rejected and leaves the store untouched.
      const beforeReject = store.roster();
      expect(() => store.saveBot({ ...WRITER, preset: '' }, () => {})).toThrow(/preset/i);
      expect(store.roster()).toEqual(beforeReject);
    } finally { store.close(); }

    const reopened = HostStore.open(file);
    try {
      expect(reopened.roster().bots).toEqual([
        { ...WRITER, name: 'Lead Editor', preset: 'writer' },
        custom,
      ]);
      expect('preset' in reopened.bots().find(bot => bot.id === custom.id)!).toBe(false);
    } finally { reopened.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('carries preset through bot.save and board.view across rename and reopen without passing preset to K8 (#2983)', async () => {
  const fx = await open();
  const makeService = (roles: readonly { id: string }[] = [{ id: 'writer' }]) => new ConversationService({
    deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels,
    checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
    brand: { roles }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }),
    models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }],
    changed: vi.fn(),
  });
  let service = makeService();
  try {
    const custom = { id: 'custom', name: 'Custom', role: 'Helps', persona: 'Direct.', model: 'default' };
    expect(await service.saveBot({ ...WRITER, preset: 'writer', autonomy: 'auto' }, checkSkills)).toBeNull();
    expect(await service.saveBot({ ...custom, autonomy: 'auto' }, checkSkills)).toBeNull();

    // K8 receives the Bot without the Host-only preset field.
    const k8Writer = fx.conversation.bot.snapshot().team.bots[WRITER.id]!;
    expect(k8Writer).toBeDefined();
    expect('preset' in k8Writer).toBe(false);

    const view1 = await service.view({ botId: WRITER.id, threadId: null });
    expect(view1.bots.find(bot => bot.id === WRITER.id)?.preset).toBe('writer');
    expect('preset' in view1.bots.find(bot => bot.id === custom.id)!).toBe(false);

    // Invalid, unknown, or lone-surrogate preset values fail closed with invalid_params without touching the store.
    const beforeBad = fx.store.roster();
    for (const bad of ['', null, 42, ['writer'], 'unknown-preset', '\uD800', 'writer\uDC00']) {
      await expect(service.saveBot({ ...WRITER, preset: bad }, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
    }
    // Even if a role entry carried a lone surrogate, bot.save still refuses strings that cannot round-trip through SQLite TEXT.
    const surrogateService = makeService([{ id: 'bad\uD800id' }]);
    try {
      await expect(surrogateService.saveBot({ ...WRITER, preset: 'bad\uD800id' }, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
    } finally { surrogateService.close(); }
    expect(fx.store.roster()).toEqual(beforeBad);

    // Rename without passing preset keeps preset across board.view and Host reopen, even when the preset is later removed from the catalog.
    service.close();
    service = makeService([]);
    expect(await service.saveBot({ ...WRITER, name: 'Renamed Writer' }, checkSkills)).toBeNull();
    await expect(service.saveBot({ ...WRITER, name: 'Renamed Writer', preset: 'writer' }, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
    service.close();
    await reopen(fx);
    service = makeService();
    const view2 = await service.view({ botId: WRITER.id, threadId: null });
    expect(view2.bots.find(bot => bot.id === WRITER.id)).toMatchObject({ name: 'Renamed Writer', preset: 'writer' });
    expect('preset' in view2.bots.find(bot => bot.id === custom.id)!).toBe(false);
    expect('preset' in fx.conversation.bot.snapshot().team.bots[WRITER.id]!).toBe(false);
  } finally { service.close(); }
}, 30_000);

describe('Bot threads on the desktop (ADR-057, #2712)', () => {
  const serviceOf = (
    fx: Pick<Fixture, 'root' | 'conversation' | 'store' | 'server'>,
    extra: { readonly isWatchHitTurn?: (turnId: string) => boolean } = {},
  ) => new ConversationService({ deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels, checkToolsets, conversation: fx.conversation, store: fx.store, ...extra,
    server: fx.server, brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }), models: () => [], changed: vi.fn() });
  const main = mainThreadId(WRITER.id);
  const texts = (fx: Fixture, threadId: string) => fx.store.transcript(threadId).map(entry => 'text' in entry ? entry.text : entry.kind);
  async function topicOf(fx: Fixture, service: ConversationService, title = 'Topic'): Promise<string> {
    await fx.conversation.saveBot(WRITER);
    return (await service.openThread({ requestId: `open-${title}`, botId: WRITER.id, title })).threadId;
  }

  async function watchOf() {
    const watchId = 'a'.repeat(64);
    const catalog = [{ id: 'fx', label: 'USD/HKD', unit: 'HKD', params: {}, tz: 'UTC', secrets: [],
      channel: { mode: 'do_alarm_pull' as const, cadence: '1m' as const, calendar: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const, sessions: [{ from: '00:00', to: '24:00' }] } } }];
    const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-watch-view-'));
    const server = createByokServer({ productId, storage: { kind: 'sqlite', path: path.join(root, 'server.sqlite') } });
    const store = HostStore.open(path.join(root, 'store.sqlite'));
    const watchStore = new WatchPluginStore(path.join(root, 'watch.sqlite'));
    const execution: ExecutionTemplate = { deviceId: 'watch-view-device', payload: {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session: { mode: 'fresh' },
      // The app's real base instruction (#2922, #3021, #3525): plugin guidance rides in the general instruction, never core.
      instruction: `${appBrand.instruction}\n\n${CREATE_BOT_GUIDANCE}\n\n${INSTALL_PLUGIN_GUIDANCE}\n\n${WIDGET_GUIDANCE}\n\n${watchPromptGuidance('connected')}`, agentRef: { agentId: 'host', profileRevision: '1' }, egressPolicy: policy,
      terminalProjection: { mode: 'result-document', contract: 'desktop-test-v1', schema: { type: 'object' } },
    } };
    const conversation = await Conversation.open({ server, productId, ledgerFile: path.join(root, 'k8.sqlite'), store, execution,
      models: { default: execution }, providers: DEFAULT_PROVIDERS, runtime: testRuntime('watch-view-device'), dreaming: false, timeZones: ['UTC'],
      draftChoices: () => createBotDraftChoices({ models: ['default'], tools: [], skills: [] }),
      botCreator: defaultBotCreator(store, ['default']),
      watches: { connected: () => true, confirmable: () => [], connector: () => () => false } });
    onTestFinished(async () => { watchStore.close(); await conversation.close(); await server.close(); store.close(); await rm(root, { recursive: true, force: true }); });
    const fx = { root, server, store, conversation };
    await fx.conversation.saveBot(WRITER);
    watchStore.applyWatchWrite(WRITER.id, {
      watchId, version: 1, state: 'active',
      config: { title: 'Peg', source: { id: 'fx', params: {} }, condition: { op: 'gt', value: 7.85 }, every: '1m', window: 'source', sustain: 1, cooldown: '15m' },
    }, 0);
    const controller = createWatchHitController({
      store: watchStore,
      catalog,
      host: {
        startBotTurn: async ({ botId, key, request, authority }) =>
          fx.conversation.bot.input(key, request, { threadId: mainThreadId(botId), authority }),
        isBotActive: botId => {
          const bot = fx.conversation.bot.snapshot().team.bots[botId];
          return bot !== undefined && bot.archived !== true;
        },
      },
    });
    const service = serviceOf(fx, { isWatchHitTurn: turnId => watchStore.hasHitTurn(turnId) });
    onTestFinished(() => service.close());
    return { fx, service, watchStore, controller, watchId };
  }

  it('delivers a watch hit into main with authority=bot through the plugin store, with zero watch state in K8 (ADR-059 D7, #3525)', async () => {
    const { fx, service, watchStore, controller, watchId } = await watchOf();
    const hit = { generation: 1, seq: 1, watchId, version: 1, checkedAt: 1_799_999_940_000, asOf: 1_799_999_940_000, value: 8, previous: 7.8 };
    await controller.ingestPage('binding01', [hit]);
    // Crash-safe replay before Worker ack produces the exact same single turn (never 0, never 2).
    await controller.ingestPage('binding01', [hit]);
    const turns = Object.values(fx.conversation.bot.snapshot().turns);
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.threadId).toBe(main);
    expect(turn.source).toBe('user');
    expect(turn.authority).toBe('bot');
    expect(turn.request).toContain('Data as of ');
    expect('watches' in fx.conversation.bot.snapshot()).toBe(false);
    expect(watchStore.hasHitTurn(turn.id)).toBe(true);
    const view = (await service.view({ botId: WRITER.id, threadId: main })).thread!;
    expect(view.items.find(item => item.kind === 'prompt')).toMatchObject({ origin: 'watch', text: turn.request });
    // No standing watch thread exists; only the Bot's main thread.
    const threadIds = Object.keys(fx.conversation.bot.snapshot().threads);
    expect(threadIds).toEqual([main]);
  });

  it('composes and runs Conversation + ConversationService cleanly with no watch plugin attached (#3525)', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      await fx.conversation.saveBot(WRITER);
      const sent = await service.send({ actionId: 'no-watch-1', botId: WRITER.id, threadId: main, text: 'Hello without watches' });
      const run = await running(fx, sent.turnId);
      await run.finish({}, true, 'Works without watch plugin');
      await ended(fx, sent.turnId);
      expect(texts(fx, main)).toEqual(['Hello without watches', 'Works without watch plugin']);
    } finally {
      service.close();
    }
  });

  it('keeps two owner threads apart: transcript, history and clear', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      const topic = await topicOf(fx, service);
      expect(await service.openThread({ requestId: 'open-Topic', botId: WRITER.id, title: 'Topic' })).toEqual({ threadId: topic });
      const a = (await service.send({ actionId: 'a1', botId: WRITER.id, threadId: main, text: 'In main' })).turnId;
      await (await running(fx, a)).finish({}, true, 'Main answer');
      await ended(fx, a);
      const b = (await service.send({ actionId: 'b1', botId: WRITER.id, threadId: topic, text: 'In topic' })).turnId;
      expect(historyOf(fx, b)).toEqual([]);
      const firstTopicSession = await running(fx, b);
      await firstTopicSession.finish({}, true, 'Topic answer');
      await ended(fx, b);
      const c = (await service.send({ actionId: 'b2', botId: WRITER.id, threadId: topic, text: 'Again' })).turnId;
      expect(historyOf(fx, c)).toEqual([]);
      const resumed = await running(fx, c);
      expect(fx.conversation.bot.core.intent(c)?.execution.payload.session).toEqual({ mode: 'resume', sessionRef: firstTopicSession.sessionRef });
      expect(resumed.sessionRef).toBe(firstTopicSession.sessionRef);
      await resumed.finish({}, true, 'Again answer');
      await ended(fx, c);
      expect(texts(fx, main)).toEqual(['In main', 'Main answer']);
      expect(texts(fx, topic)).toEqual(['In topic', 'Topic answer', 'Again', 'Again answer']);

      const view = await service.view({ botId: WRITER.id, threadId: topic });
      expect(view.thread).toMatchObject({ threadId: topic, thread: { origin: 'owner', title: 'Topic', state: 'open', status: 'ready_for_review', reviewSeq: expect.any(Number) } });
      expect(view.thread!.items.filter(item => item.kind === 'input' || item.kind === 'reply').map(item => 'text' in item && item.text))
        .toEqual(['In topic', 'Topic answer', 'Again', 'Again answer']);
      expect(view.thread!.forwardTargets).toEqual([{ botId: WRITER.id, threadId: main, title: null }]);
      expect(view.bot!.groups.flatMap(group => group.threads.map(thread => thread.id)).sort()).toEqual([main, topic].sort());

      // A clear of the topic leaves main's history alone.
      fx.conversation.clear('clear-topic', WRITER.id, topic);
      const d = (await service.send({ actionId: 'b3', botId: WRITER.id, threadId: topic, text: 'Fresh' })).turnId;
      expect(historyOf(fx, d)).toEqual([]);
      await (await running(fx, d)).finish({}, true, 'Fresh answer');
      await ended(fx, d);
      const e = (await service.send({ actionId: 'a2', botId: WRITER.id, threadId: main, text: 'Main again' })).turnId;
      expect(historyOf(fx, e).map(turn => turn.lines)).toEqual([[{ speaker: 'user', text: 'In main' }, { speaker: 'bot', text: 'Main answer' }]]);
    } finally { service.close(); }
  }, 60_000);

  it('runs main and executor threads in parallel and surfaces concurrency_full beyond the Bot cap (ADR-057 D1/D9)', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      await fx.conversation.saveBot(WRITER);
      const a = (await service.send({ actionId: 'a1', botId: WRITER.id, threadId: main, text: 'Coordinator job' })).turnId;
      const mainSession = await running(fx, a);
      const sessions = [mainSession];
      for (let i = 0; i < 8; i++) {
        const id = (await service.openThread({ requestId: `slot-${i}`, botId: WRITER.id, title: `Worker ${i}` })).threadId;
        const turnId = (await service.send({ actionId: `w-${i}`, botId: WRITER.id, threadId: id, text: `Job ${i}` })).turnId;
        sessions.push(await running(fx, turnId));
      }
      const ninth = (await service.openThread({ requestId: 'slot-8', botId: WRITER.id, title: 'Worker 8' })).threadId;
      await service.send({ actionId: 'w-8', botId: WRITER.id, threadId: ninth, text: 'Job 8' });
      const view = await service.view({ botId: WRITER.id, threadId: ninth });
      expect(view.thread!.thread).toMatchObject({ status: 'waiting', reason: { kind: 'concurrency_full', scope: 'bot' } });
      expect(view.bot!.groups.find(group => group.status === 'working')!.threads.map(thread => thread.id)).toContain(main);
      expect(view.bots[0]!.activity).toEqual({ status: 'working', threadId: main, title: null });
      for (const session of sessions) await session.finish({}, true, 'Done');
    } finally { service.close(); }
  }, 60_000);

  it('closes a thread with its queued work, refuses input to it, and reopens it (D4a)', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      const topic = await topicOf(fx, service);
      const a = (await service.send({ actionId: 'b0', botId: WRITER.id, threadId: topic, text: 'Long job' })).turnId;
      const session = await running(fx, a);
      const queued = (await service.send({ actionId: 'b1', botId: WRITER.id, threadId: topic, text: 'Queued' })).turnId;
      await service.closeThread({ threadId: topic });
      expect((await ended(fx, queued)).projection.conclusion).toBe('cancelled');
      expect((await service.view({ botId: WRITER.id, threadId: topic })).thread!.thread).toMatchObject({ state: 'closed', status: 'resolved' });
      const before = fx.store.transcript(topic);
      await expect(service.send({ actionId: 'b2', botId: WRITER.id, threadId: topic, text: 'Too late' }))
        .rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/^thread_closed/) });
      expect(fx.store.transcript(topic)).toEqual(before);
      await expect(service.closeThread({ threadId: main })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/^main_thread/) });
      await service.reopenThread({ threadId: topic });
      expect((await service.view({ botId: WRITER.id, threadId: topic })).thread!.thread.state).toBe('open');
      await expect(service.send({ actionId: 'b3', botId: WRITER.id, threadId: topic, text: 'Back' })).resolves.toEqual({ turnId: expect.any(String) });
      await session.finish({}, true, 'Done');
    } finally { service.close(); }
  }, 30_000);

  it('keeps an input that K8 refused after the store wrote it, and opens (D4a)', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      const topic = await topicOf(fx, service);
      fx.store.recordInput('late', WRITER.id, topic, 'Written before the close');
      await fx.conversation.closeThread(topic);
      await reopen(fx);
      expect(fx.store.unboundInputs()).toEqual([]);
      expect(fx.store.transcript(topic)).toEqual([expect.objectContaining({ actionId: 'late', refused: 'thread_closed' })]);
    } finally { service.close(); }
  }, 30_000);

  it('forwards an owner input and a Bot reply by reference, with the source thread and the note (D4b)', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      const topic = await topicOf(fx, service);
      const a = (await service.send({ actionId: 'a1', botId: WRITER.id, threadId: main, text: 'Please research X' })).turnId;
      await (await running(fx, a)).finish({}, true, 'X is large\n\n<!-- next: Dig into X -->');
      await ended(fx, a);
      const board = await service.view({ botId: WRITER.id, threadId: null });
      const items = board.thread!.items;
      const input = items.find(item => item.kind === 'input')!, reply = items.find(item => item.kind === 'reply')!;
      expect([input.kind === 'input' && input.forwardable, reply.kind === 'reply' && reply.forwardable]).toEqual([true, true]);
      expect(reply).toMatchObject({ kind: 'reply', text: 'X is large', suggestions: ['Dig into X'] });
      expect(board.bots.find(bot => bot.id === WRITER.id)!.last).toMatchObject({ kind: 'reply', text: 'X is large' });
      const forward = { botId: WRITER.id, threadId: main, toBotId: WRITER.id, toThreadId: topic };
      const first = (await service.forward({ ...forward, itemKey: input.key, note: 'Do it here' })).turnId;
      expect(await service.forward({ ...forward, itemKey: input.key, note: 'Do it here' })).toEqual({ turnId: first });
      await (await running(fx, first)).finish({}, true, 'On it');
      await ended(fx, first);
      const second = (await service.forward({ ...forward, itemKey: reply.key })).turnId;
      expect(fx.conversation.bot.snapshot().turns[second]).toMatchObject({ authority: 'bot', forwardedFrom: { turnId: a } });
      const view = (await service.view({ botId: WRITER.id, threadId: topic })).thread!;
      expect(view.items.filter(item => item.kind === 'prompt')).toEqual([
        { kind: 'prompt', key: `p${first}`, origin: 'forward', text: 'Please research X', folded: false,
          forward: { author: 'owner', from: { botId: WRITER.id, threadId: main, title: null }, note: 'Do it here' } },
        { kind: 'prompt', key: `p${second}`, origin: 'forward', text: 'X is large', folded: false,
          forward: { author: 'bot', from: { botId: WRITER.id, threadId: main, title: null } } },
      ]);
      // A clear is not a message.
      fx.conversation.clear('clear-main', WRITER.id, main);
      const clearKey = `e${fx.store.transcript(main).at(-1)!.seq}`;
      await expect(service.forward({ ...forward, itemKey: clearKey })).rejects.toMatchObject({ code: 'invalid_params' });
    } finally { service.close(); }
  }, 60_000);

  it('offers react on human inputs, projects Bot reactions only on inputs, and keeps resumed context incremental (#2751)', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      const topic = await topicOf(fx, service);
      const first = (await service.send({ actionId: 'r1', botId: WRITER.id, threadId: topic, text: 'Draft the release note' })).turnId;
      const firstSession = await running(fx, first);
      expect(fx.conversation.bot.snapshot().schemas[first]!.properties!.react!.items!.properties!.messageRef!.enum).toEqual([first]);

      await firstSession.finish({ react: [{ messageRef: first, emoji: '👍' }, { messageRef: first, emoji: '🎉' }] }, true, 'Release note ready for review');
      await ended(fx, first);

      const projected = (await service.view({ botId: WRITER.id, threadId: topic })).thread!.items;
      const input = projected.find(item => item.kind === 'input')!;
      const reply = projected.find(item => item.kind === 'reply')!;
      expect(input).toMatchObject({ kind: 'input', forwardable: true, reactions: ['👍', '🎉'] });
      expect(input).not.toHaveProperty('reactable');
      expect(reply).toMatchObject({ kind: 'reply', forwardable: true });
      expect(reply).not.toHaveProperty('reactable');
      expect(reply).not.toHaveProperty('reactions');
      // Owner-direct topic inputs have Root::of_main = false (Settled #15) and emit no thread_report Turn on main.
      await fx.conversation.bot.drain();
      expect(Object.values(fx.conversation.bot.snapshot().turns).some(turn => turn.source === 'thread_report' && turn.root === first)).toBe(false);

      // A resumed Turn can react to either human input and omits the exchange already in its session.
      const second = (await service.send({ actionId: 'r2', botId: WRITER.id, threadId: topic, text: 'Publish it' })).turnId;
      const secondSession = await running(fx, second);
      expect(fx.conversation.bot.snapshot().schemas[second]!.properties!.react!.items!.properties!.messageRef!.enum).toEqual([first, second]);
      const intent = fx.conversation.bot.core.intent(second)!;
      const instruction = String(fx.conversation.bot.ledger.snapshot().executions[intent.taskId]!.input.payload.instruction);
      const context = JSON.parse(instruction.split('\n\nContextPack:\n')[1]!) as {
        reactions?: unknown; messageRefs?: string[]; history: { recent: Array<{ lines: Array<{ speaker: string; text: string }> }> };
      };
      expect(context.reactions).toBeUndefined();
      expect(context.messageRefs).toEqual([second]);
      expect(context.history.recent).toEqual([]);
      expect(secondSession.sessionRef).toBe(firstSession.sessionRef);

      // Idempotent repeat on `first` plus a reaction on `second`.
      await secondSession.finish({ react: [{ messageRef: first, emoji: '👍' }, { messageRef: second, emoji: '❤️' }] }, true, 'Published.');
      await ended(fx, second);

      const afterSecond = (await service.view({ botId: WRITER.id, threadId: topic })).thread!.items;
      const inputs = afterSecond.filter(item => item.kind === 'input');
      expect(inputs.map(item => item.reactions)).toEqual([['👍', '🎉'], ['❤️']]);
      await fx.conversation.bot.drain();
      expect(Object.values(fx.conversation.bot.snapshot().turns).some(turn => turn.source === 'thread_report' && turn.root === second)).toBe(false);

      // After clear, earlier human inputs above the clear are not offered in react.
      fx.conversation.clear('clear-topic', WRITER.id, topic);
      const third = (await service.send({ actionId: 'r3', botId: WRITER.id, threadId: topic, text: 'Fresh start' })).turnId;
      const thirdSession = await running(fx, third);
      expect(fx.conversation.bot.snapshot().schemas[third]!.properties!.react!.items!.properties!.messageRef!.enum).toEqual([third]);
      await thirdSession.finish({}, true, 'Ready.');
      await ended(fx, third);

      // Retention on the closed thread drops the Turn and its reactions; reopening shows empty reactions on the retained row.
      await service.closeThread({ threadId: topic });
      // Use a compact history window to exercise an aged-out root with only two coordinator Turns.
      expect(retainInLedger(fx.conversation.bot.ledger,
        { acknowledgedRoots: [first], now: Date.now(), retentionMs: 7 * 86_400_000 },
        { contextTurnLimit: 1, handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 } },
      )).toMatchObject({ archivedRoots: 1 });
      await service.reopenThread({ threadId: topic });
      const afterRetain = (await service.view({ botId: WRITER.id, threadId: topic })).thread!.items;
      expect(afterRetain.find(item => item.key === input.key)).toMatchObject({ kind: 'input', forwardable: false, reactions: [] });

      // #3144: the first offer after the reopen starts fresh, and its digest still respects the clear.
      const fourth = (await service.send({ actionId: 'r4', botId: WRITER.id, threadId: topic, text: 'After reopen' })).turnId;
      const fourthSession = await running(fx, fourth);
      const reopened = fx.conversation.bot.core.intent(fourth)!;
      expect(reopened.execution.payload.session).toEqual({ mode: 'fresh' });
      expect(fx.conversation.bot.snapshot().turns[fourth]?.sessionReset).toBe('reopen');
      const digest = JSON.parse(String(reopened.execution.payload.instruction).split('\n\nContextPack:\n')[1]!).threadDigest as { conclusions: Array<{ turnId: string }> };
      expect(digest.conclusions.map(row => row.turnId)).toEqual([third]);
      await fourthSession.finish({}, true, 'Back.');
      await ended(fx, fourth);
    } finally { service.close(); }
  }, 60_000);

  it('shows the threads one Turn opened as one dispatch receipt under that Turn\'s reply in their parent, each with its first request (D3)', async () => {
    const fx = await open(), service = serviceOf(fx);
    try {
      await fx.conversation.saveBot(WRITER);
      const a = (await service.send({ actionId: 'a1', botId: WRITER.id, threadId: main, text: 'Big job' })).turnId;
      await (await running(fx, a)).finish({ open_thread: [
        { localId: 'new_thread_1', title: 'Part one', request: 'Do part one', provider: 'default', reason: 'Split task' },
        { localId: 'new_thread_2', title: 'Part two', request: 'Do part two', provider: 'default', reason: 'Split task' },
      ] }, true, 'Split it');
      await ended(fx, a);
      const children = fx.conversation.bot.threads(WRITER.id).filter(thread => thread.origin === 'bot');
      const child = children.find(thread => thread.title === 'Part one')!;
      expect(child).toMatchObject({ parentThreadId: main, provider: 'default', reason: 'Split task' });
      const parent = (await service.view({ botId: WRITER.id, threadId: null })).thread!;
      expect(parent.items.filter(item => item.kind === 'threads')).toEqual([
        { kind: 'threads', key: `s${a}`, folded: false, threads: [
          expect.objectContaining({ id: child.id, origin: 'bot', title: 'Part one', provider: 'default', providerReason: 'Split task' }),
          expect.objectContaining({ origin: 'bot', title: 'Part two' }),
        ] },
      ]);
      // The tasks hang under the reply that handed them out (owner 2026-12-12).
      const kinds = parent.items.map(item => item.kind);
      expect(kinds.indexOf('threads')).toBe(kinds.indexOf('reply') + 1);
      const opened = (await service.view({ botId: WRITER.id, threadId: child.id })).thread!;
      expect(opened.thread.parent).toEqual({ threadId: main, title: null });
      expect(opened.items.find(item => item.kind === 'prompt')).toMatchObject({ origin: 'thread_open', text: 'Do part one' });
    } finally { service.close(); }
  }, 30_000);

  it('projects thread todo progress from the newest Turn: the running one live, else the last ended one while retained (#2751)', async () => {
    const fx = await open(), service = serviceOf(fx);
    const emitPiTodo = (session: Awaited<ReturnType<typeof running>>, callId: string, tasks: readonly { id: number; subject: string; status: string }[]) => {
      session.emit({ type: 'tool_use', tool: 'todo', toolCallId: callId, input: { action: 'update' } });
      session.emit({
        type: 'tool_result',
        tool: 'todo',
        toolCallId: callId,
        isError: false,
        output: { result: { content: [{ type: 'text', text: 'Updated' }], details: { action: 'update', params: {}, tasks, nextId: tasks.length + 1 } } },
      });
    };
    try {
      const topic = await topicOf(fx, service, 'No todos');
      // Thread with no Turns has no progress.
      const initial = await service.view({ botId: WRITER.id, threadId: topic });
      expect(Object.hasOwn(initial.thread!.thread, 'progress')).toBe(false);

      // Running Turn live: 1/3 (deleted item excluded), then 2/3.
      const first = (await service.send({ actionId: 'p1', botId: WRITER.id, threadId: main, text: 'Multi-step job' })).turnId;
      const firstSession = await running(fx, first);
      expect(Object.hasOwn((await service.view({ botId: WRITER.id, threadId: null })).thread!.thread, 'progress')).toBe(false);

      emitPiTodo(firstSession, 'todo-1', [
        { id: 1, subject: 'Step 1', status: 'completed' },
        { id: 2, subject: 'Step 2', status: 'in_progress' },
        { id: 3, subject: 'Step 3', status: 'pending' },
        { id: 4, subject: 'Removed', status: 'deleted' },
      ]);
      await vi.waitFor(async () => {
        const view = await service.view({ botId: WRITER.id, threadId: null });
        expect(view.thread!.thread).toMatchObject({ status: 'working', progress: { done: 1, total: 3 } });
        expect(view.groups.find(group => group.status === 'working')!.threads[0]!.progress).toEqual({ done: 1, total: 3 });
        expect(view.bot!.groups.find(group => group.status === 'working')!.threads[0]!.progress).toEqual({ done: 1, total: 3 });
        expect(view.bots[0]!.activity).toEqual({ status: 'working', threadId: main, title: null, progress: { done: 1, total: 3 } });
      }, { timeout: 10_000 });

      emitPiTodo(firstSession, 'todo-2', [
        { id: 1, subject: 'Step 1', status: 'completed' },
        { id: 2, subject: 'Step 2', status: 'completed' },
        { id: 3, subject: 'Step 3', status: 'in_progress' },
        { id: 4, subject: 'Removed', status: 'deleted' },
      ]);
      await vi.waitFor(async () => {
        const view = await service.view({ botId: WRITER.id, threadId: null });
        expect(view.thread!.thread.progress).toEqual({ done: 2, total: 3 });
      }, { timeout: 10_000 });

      // Ended Turn on `main` keeps its retained progress with `unread: true` (ADR-057 D9: `main` never enters `ready_for_review`).
      await firstSession.finish({}, true, 'Finished first pass');
      await ended(fx, first);
      const afterEnd = await service.view({ botId: WRITER.id, threadId: null });
      expect(afterEnd.thread!.thread).toMatchObject({ status: 'idle', unread: true, progress: { done: 2, total: 3 } });
      await service.markViewed({ threadId: main });
      const idleView = await service.view({ botId: WRITER.id, threadId: null });
      expect(idleView.thread!.thread).toMatchObject({ status: 'idle', progress: { done: 2, total: 3 } });
      expect(idleView.thread!.thread.unread).toBeUndefined();
      // Idle threads stay omitted from the board groups even when they carry retained progress.
      expect(idleView.groups).toEqual([]);

      // Only the newest Turn's plan counts: a new running Turn shows none until it writes its own list.
      const second = (await service.send({ actionId: 'p2', botId: WRITER.id, threadId: main, text: 'Second pass' })).turnId;
      const secondSession = await running(fx, second);
      const before = (await service.view({ botId: WRITER.id, threadId: null })).thread!.thread;
      expect(before.status).toBe('working');
      expect(Object.hasOwn(before, 'progress')).toBe(false);
      emitPiTodo(secondSession, 'todo-3', [
        { id: 1, subject: 'New step 1', status: 'in_progress' },
        { id: 2, subject: 'New step 2', status: 'pending' },
      ]);
      await vi.waitFor(async () => {
        const view = await service.view({ botId: WRITER.id, threadId: null });
        expect(view.thread!.thread.progress).toEqual({ done: 0, total: 2 });
        expect(view.bots[0]!.activity).toEqual({ status: 'working', threadId: main, title: null, progress: { done: 0, total: 2 } });
      }, { timeout: 10_000 });
      await secondSession.finish({}, true, 'Second pass done');
      await ended(fx, second);
      expect((await service.view({ botId: WRITER.id, threadId: null })).thread!.thread.progress).toEqual({ done: 0, total: 2 });

      // A Turn in another thread that never emits a todo leaves progress absent.
      const plain = (await service.send({ actionId: 't1', botId: WRITER.id, threadId: topic, text: 'Quick reply' })).turnId;
      await (await running(fx, plain)).finish({}, true, 'Sure');
      await ended(fx, plain);
      const topicView = await service.view({ botId: WRITER.id, threadId: topic });
      expect(topicView.thread!.thread.status).toBe('ready_for_review');
      expect(Object.hasOwn(topicView.thread!.thread, 'progress')).toBe(false);
    } finally { service.close(); }
  }, 60_000);
});

const ROUTINE_SCHEDULE = { minute: 0, hour: (new Date().getUTCHours() + 12) % 24, tz: 'UTC' };

it('lets a Bot schedule a routine in its own thread, and the owner pause and end it (#2713)', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const turnId = await fx.conversation.send('r1', WRITER.id, mainThreadId(WRITER.id), 'Every day, summarise the news');
  await (await running(fx, turnId)).finish({ create_routine: [{ localId: 'new_routine_1', schedule: ROUTINE_SCHEDULE, prompt: 'Summarise the news\nKeep it short' }] },
    true, 'Scheduled');
  await ended(fx, turnId);
  const [routine] = fx.conversation.routines(WRITER.id);
  expect(routine).toMatchObject({ owner: WRITER.id, lifecycle: 'active', nextRunAt: expect.any(Number) });
  const titles = new Map(fx.conversation.bot.threads(WRITER.id).map(thread => [thread.id, thread.title] as const));
  expect(routineViews(fx.conversation.routines(WRITER.id), titles)).toEqual([{
    id: routine!.id, botId: WRITER.id, threadId: routine!.threadId, title: 'Summarise the news', prompt: 'Summarise the news\nKeep it short',
    schedule: ROUTINE_SCHEDULE, lifecycle: 'active', nextRunAt: routine!.nextRunAt,
  }]);
  expect(fx.conversation.bot.threadStatus(routine!.threadId)).toMatchObject({ status: 'idle', reason: { kind: 'scheduled', nextRunAt: routine!.nextRunAt } });

  await fx.conversation.setRoutineLifecycle(WRITER.id, routine!.id, 'paused');
  expect(routineViews(fx.conversation.routines(WRITER.id), titles)).toMatchObject([{ lifecycle: 'paused', nextRunAt: null }]);
  await fx.conversation.setRoutineLifecycle(WRITER.id, routine!.id, 'completed');
  expect(routineViews(fx.conversation.routines(WRITER.id), titles)).toEqual([]);
  // An ended routine's thread can be closed.
  await fx.conversation.bot.closeThread(routine!.threadId);
  expect(() => lifecycleParams({ botId: WRITER.id, routineId: routine!.id, lifecycle: 'deleted' })).toThrow(BridgeError);
}, 30_000);

it('shows an observing Bot\'s routine as a suggestion until the owner turns on autonomy (#2713)', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  const view = () => {
    const state = fx.conversation.bot.snapshot();
    return autonomyView(autonomyOf(state.team.bots[WRITER.id]!), wouldDoRows(state, WRITER.id));
  };
  // ADR-057 D10: Bots default to `auto`; switching to `observe` records autonomous actions as would-do rows.
  expect(view()).toEqual({ autonomy: 'auto', suggested: [] });
  await fx.conversation.bot.setBotAutonomy(WRITER.id, 'observe');
  expect(view()).toEqual({ autonomy: 'observe', suggested: [] });
  const turnId = await fx.conversation.send('o1', WRITER.id, mainThreadId(WRITER.id), 'Every day, summarise the news');
  await (await running(fx, turnId)).finish({ create_routine: [{ localId: 'new_routine_1', schedule: ROUTINE_SCHEDULE, prompt: 'Summarise the news' }] },
    true, 'Would schedule');
  await ended(fx, turnId);
  expect(fx.conversation.routines(WRITER.id)).toEqual([]);
  expect(view()).toEqual({ autonomy: 'observe', suggested: [{
    id: expect.any(String), turnId, at: expect.any(Number), action: 'create_routine', prompt: 'Summarise the news', schedule: ROUTINE_SCHEDULE,
  }] });
  await fx.conversation.bot.setBotAutonomy(WRITER.id, 'auto');
  expect(view().autonomy).toBe('auto');
  expect(() => autonomyParams({ botId: WRITER.id, autonomy: 'yolo' })).toThrow(BridgeError);
}, 30_000);

const READER = { id: 'reader', name: 'Reader', role: 'Reads sources', persona: 'Cites sources.', model: 'default' };
/** The latest Bot call forwarded into `botId`'s `main`: its Turn and its request. */
const lastCall = (fx: Fixture, botId: string) => {
  const turn = Object.values(fx.conversation.bot.snapshot().turns).filter(row => row.botId === botId && row.forwardedFrom !== undefined).at(-1);
  if (turn === undefined) throw new Error(`No call forwarded to ${botId}`);
  return { turnId: turn.id, text: turn.request, authority: turn.authority };
};
const lastInput = (fx: Fixture, botId: string) => {
  const input = fx.store.transcript(mainThreadId(botId)).filter(entry => entry.kind === 'input').at(-1);
  if (input?.kind !== 'input' || input.turnId === undefined) throw new Error(`No bound input on ${botId}`);
  return { turnId: input.turnId, text: input.text };
};

it('works a channel topic from the called Bots\' main, and a Bot calls another by name in its reply (ADR-0080)', async () => {
  const fx = await open();
  await fx.conversation.saveBot(WRITER);
  await fx.conversation.saveBot(READER);
  const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
  expect(topics.mainBotId()).toBe(WRITER.id);
  expect(() => channelProfile({ id: 'desk', name: ' ' })).toThrow(BridgeError);
  topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: 'Be brief.' }));
  expect(hashtags('Markets #港股 and #Macro, not a#tag')).toEqual(['港股', 'macro']);
  expect(topicTitle('\n  First line  \nsecond')).toBe('First line');

  const chat = await fx.conversation.send('c1', WRITER.id, mainThreadId(WRITER.id), 'Plain chat before the topic');
  await (await running(fx, chat)).finish({}, true, 'Plain reply');
  await ended(fx, chat);

  // A post that calls nobody goes to the Main Bot's main, with the channel and the post.
  const topicId = await topics.post({ actionId: 'p1', channelId: 'desk', text: 'What happened today? #markets', mentions: [] });
  expect(await topics.post({ actionId: 'p1', channelId: 'desk', text: 'What happened today? #markets', mentions: [] })).toBe(topicId);
  await expect(topics.post({ actionId: 'p1', channelId: 'desk', text: 'Something else', mentions: [] })).rejects.toBeInstanceOf(StoreConflictError);
  const first = lastInput(fx, WRITER.id);
  expect(first.text).toContain('Channel "News desk", topic "What happened today? #markets"');
  expect(first.text).toContain('Channel announcement: Be brief.');
  expect(first.text).toContain('as the Main Bot');
  expect(fx.store.transcript(mainThreadId(READER.id))).toEqual([]);

  // Its reply is the topic's reply; naming another Bot calls that Bot's main with the topic so far.
  await (await running(fx, first.turnId)).finish({}, true, 'Markets were calm. @Reader please check the sources.\n\n<!-- next: Check bond yields -->');
  await ended(fx, first.turnId);
  await topics.recover();
  // The call forwards the reply with bot authority: a Bot never speaks as the owner.
  const called = lastCall(fx, READER.id);
  expect(called.authority).toBe('bot');
  expect(called.text).toContain('Writer called you by name in its reply.');
  expect(called.text).toContain('- Owner: What happened today? #markets');
  expect(called.text).toContain('Markets were calm. @Reader please check the sources.');
  expect(fx.store.transcript(mainThreadId(READER.id)).filter(entry => entry.kind === 'input')).toEqual([]);
  const view = await topics.topic(topicId);
  expect(view.items.map(item => item.kind)).toEqual(['post', 'reply', 'call']);
  expect(view.items.find(item => item.kind === 'reply')).toMatchObject({ text: 'Markets were calm. @Reader please check the sources.' });
  expect(view.workers.map(worker => [worker.botId, worker.calledBy])).toEqual([[WRITER.id, 'user'], [READER.id, WRITER.id]]);
  expect(topics.view('desk').topics[0]).toMatchObject({
    id: topicId, tags: ['markets'], toMain: true, replies: 1, unread: false, bots: [WRITER.id, READER.id],
    latest: { from: WRITER.id, text: 'Markets were calm. @Reader please check the sources.' },
  });

  // Bot calls are capped per owner post: the second one goes through, a third waits for the owner.
  await (await running(fx, called.turnId)).finish({}, true, 'Sources check out. @Writer\n\n<!-- next: Ask for summary -->');
  await ended(fx, called.turnId, READER.id);
  await topics.recover();
  const back = lastCall(fx, WRITER.id);
  expect(back.text).toContain('Reader called you by name');
  expect(back.text).not.toContain('- Owner:');
  // On main, a topic Turn reads only the topic's earlier Turns; plain chat reads none of them.
  const seen = JSON.stringify(historyOf(fx, back.turnId));
  expect(seen).toContain('Markets were calm.');
  expect(seen).not.toContain('<!-- next:');
  expect(seen).not.toContain('Plain');
  await (await running(fx, back.turnId)).finish({}, true, 'Thanks @Reader\n\n<!-- next: Wrap up -->');
  await ended(fx, back.turnId);
  await topics.recover();
  expect(lastCall(fx, READER.id).turnId).toBe(called.turnId);
  expect(topics.view('desk').topics[0]!.unread).toBe(true);
  // Once all workers settle after a non-lead reply, synthesis forwards once to the lead's main.
  const synth = lastCall(fx, WRITER.id);
  expect(synth.turnId).not.toBe(back.turnId);
  expect(forwardParts(synth.text)!.note).not.toContain('<!-- next:');
  await (await running(fx, synth.turnId)).finish({}, true, 'Summary: markets were calm and sources check out.');
  await ended(fx, synth.turnId);

  const later = await fx.conversation.send('c2', WRITER.id, mainThreadId(WRITER.id), 'Plain chat after');
  const plain = JSON.stringify(historyOf(fx, later));
  expect(plain).toContain('Plain reply');
  expect(plain).not.toContain('Markets were calm.');
  await (await running(fx, later)).finish({}, true, 'Plain again');
  await ended(fx, later);

  // A follow-up that calls nobody goes to the Bots working the topic.
  await topics.post({ actionId: 'p2', topicId, text: 'Summarise for me.', mentions: [] });
  expect(lastInput(fx, READER.id).text).toContain('New post from the owner:\nSummarise for me.');
  expect(lastInput(fx, READER.id).text).not.toContain('<!-- next:');
  expect(lastInput(fx, WRITER.id).text).toContain('Summarise for me.');

  // A post the store holds but no Bot took is given again at the next start.
  fx.store.recordTopicPost({ actionId: 'p3', author: 'user', topicId, text: 'Anything else?', mentions: [READER.id], targets: [READER.id], tags: [] });
  await topics.recover();
  expect(fx.store.undeliveredTopicPosts()).toEqual([]);
  expect(lastInput(fx, READER.id).text).toContain('Anything else?');

  topics.pin(topicId, true);
  expect(topics.view('desk').topics[0]!.pinned).toBe(true);
  await topics.archiveTopic(topicId);
  expect(topics.view('desk').topics[0]).toMatchObject({ archived: true, pinned: false, status: 'resolved' });
  await expect(topics.post({ actionId: 'p4', topicId, text: 'Hello?', mentions: [] })).rejects.toBeInstanceOf(StoreConflictError);
  await topics.archiveChannel('desk');
  expect(topics.list()).toEqual([]);
}, 90_000);

describe('channel topic P2 follow-ups (#3048)', () => {
  it('closes all open child threads across archive retries without touching other topics', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));
    topics.saveChannel(channelProfile({ id: 'other', name: 'Other board', announcement: '' }));

    const topic1 = await topics.post({ actionId: 'arch-1', channelId: 'desk', text: 'Topic one', mentions: [] });
    const t1Turn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, t1Turn)).finish({ open_thread: [
      { localId: 'new_thread_1', title: 'T1 part A', request: 'Work A', provider: 'default', reason: 'Split' },
      { localId: 'new_thread_2', title: 'T1 part B', request: 'Work B', provider: 'default', reason: 'Split' },
    ] }, true, 'Opened two threads for topic 1.');
    await ended(fx, t1Turn);

    const topic2 = await topics.post({ actionId: 'arch-2', channelId: 'desk', text: 'Topic two', mentions: [] });
    const t2Turn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, t2Turn)).finish({ open_thread: [
      { localId: 'new_thread_1', title: 'T2 part A', request: 'Work T2', provider: 'default', reason: 'Split' },
    ] }, true, 'Opened one thread for topic 2.');
    await ended(fx, t2Turn);

    const otherTopic = await topics.post({ actionId: 'arch-3', channelId: 'other', text: 'Other topic', mentions: [] });
    const otherTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, otherTurn)).finish({ open_thread: [
      { localId: 'new_thread_1', title: 'Other part', request: 'Work other', provider: 'default', reason: 'Split' },
    ] }, true, 'Opened thread in other channel.');
    await ended(fx, otherTurn);

    const t1Threads = (await topics.topic(topic1)).workers[0]!.threads.map(thread => thread.threadId);
    const t2Thread = (await topics.topic(topic2)).workers[0]!.threads[0]!.threadId;
    const otherThread = (await topics.topic(otherTopic)).workers[0]!.threads[0]!.threadId;
    expect(t1Threads).toHaveLength(2);

    // Inject a failure closing the second child thread of topic1; retry must finish closing both without touching topic2.
    const realClose = fx.conversation.closeThread.bind(fx.conversation);
    let closeCalls = 0;
    const closeSpy = vi.spyOn(fx.conversation, 'closeThread').mockImplementation(async threadId => {
      closeCalls++;
      if (closeCalls === 2) throw new Error('Transient close failure');
      return realClose(threadId);
    });
    await expect(topics.archiveTopic(topic1)).rejects.toThrow('Transient close failure');
    expect(fx.conversation.bot.snapshot().threads[t1Threads[0]!]?.state).toBe('closed');
    expect(fx.conversation.bot.snapshot().threads[t1Threads[1]!]?.state).toBe('open');
    expect(fx.store.topic(topic1).archived).toBe(false);
    expect(fx.conversation.bot.snapshot().threads[t2Thread]?.state).toBe('open');

    await topics.archiveTopic(topic1);
    expect(t1Threads.map(id => fx.conversation.bot.snapshot().threads[id]?.state)).toEqual(['closed', 'closed']);
    expect(fx.store.topic(topic1).archived).toBe(true);
    expect(fx.conversation.bot.snapshot().threads[t2Thread]?.state).toBe('open');
    expect(fx.conversation.bot.snapshot().threads[otherThread]?.state).toBe('open');

    // Inject a failure during archiveChannel as well; retrying archiveChannel closes topic2's thread without touching `other`.
    closeSpy.mockRejectedValueOnce(new Error('Group close failure'));
    await expect(topics.archiveChannel('desk')).rejects.toThrow('Group close failure');
    expect(fx.conversation.bot.snapshot().threads[t2Thread]?.state).toBe('open');
    await topics.archiveChannel('desk');
    expect(fx.conversation.bot.snapshot().threads[t2Thread]?.state).toBe('closed');
    expect(fx.conversation.bot.snapshot().threads[otherThread]?.state).toBe('open');
    closeSpy.mockRestore();
  }, 90_000);

  it('rejects concurrent posts and mutations while a channel or topic is archiving, and releases the guard on close failure', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));
    topics.saveChannel(channelProfile({ id: 'other', name: 'Other board', announcement: '' }));

    const topicA = await topics.post({ actionId: 'race-a', channelId: 'desk', text: 'Topic A', mentions: [] });
    const turnA = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, turnA)).finish({ open_thread: [
      { localId: 'new_thread_1', title: 'A work', request: 'Do A', provider: 'default', reason: 'Split' },
    ] }, true, 'Opened thread for A.');
    await ended(fx, turnA);
    const threadA = (await topics.topic(topicA)).workers[0]!.threads[0]!.threadId;

    const otherTopic = await topics.post({ actionId: 'race-other', channelId: 'other', text: 'Other topic', mentions: [] });
    const otherTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, otherTurn)).finish({ open_thread: [
      { localId: 'new_thread_1', title: 'Other work', request: 'Do other', provider: 'default', reason: 'Split' },
    ] }, true, 'Opened thread in other channel.');
    await ended(fx, otherTurn);
    const otherThread = (await topics.topic(otherTopic)).workers[0]!.threads[0]!.threadId;

    const realClose = fx.conversation.closeThread.bind(fx.conversation);
    let enteredGroupClose!: () => void;
    const groupCloseEntered = new Promise<void>(resolve => { enteredGroupClose = resolve; });
    let releaseGroupClose!: (err?: Error) => void;
    const groupCloseBarrier = new Promise<void>((resolve, reject) => {
      releaseGroupClose = err => (err ? reject(err) : resolve());
    });
    const closeSpy = vi.spyOn(fx.conversation, 'closeThread').mockImplementation(async threadId => {
      if (threadId === threadA) {
        enteredGroupClose();
        await groupCloseBarrier;
      }
      return realClose(threadId);
    });

    const archivingGroup = topics.archiveChannel('desk');
    const duplicateArchive = topics.archiveChannel('desk');
    await groupCloseEntered;

    // Concurrent writes to the archiving channel and its topic are explicitly rejected; another channel stays writable.
    await expect(topics.post({ actionId: 'race-b', channelId: 'desk', text: 'Sneak topic B', mentions: [] })).rejects.toBeInstanceOf(StoreConflictError);
    await expect(topics.post({ actionId: 'race-a-fu', topicId: topicA, text: 'Sneak follow-up', mentions: [] })).rejects.toBeInstanceOf(StoreConflictError);
    expect(() => topics.saveChannel(channelProfile({ id: 'desk', name: 'Renamed mid-archive', announcement: '' }))).toThrow(StoreConflictError);
    expect(() => topics.pin(topicA, true)).toThrow(StoreConflictError);
    expect(fx.store.topics('desk').map(topic => topic.id)).toEqual([topicA]);
    expect(fx.store.topicPosts(topicA).map(post => post.actionId)).toEqual(['race-a']);

    const otherTopic2 = await topics.post({ actionId: 'race-other-2', channelId: 'other', text: 'Still writable', mentions: [] });
    expect(fx.store.topics('other').map(topic => topic.id)).toEqual([otherTopic, otherTopic2]);

    // Failing the barriered close releases the guard so retrying archiveChannel closes threadA cleanly.
    releaseGroupClose(new Error('Close barrier failed'));
    await expect(archivingGroup).rejects.toThrow('Close barrier failed');
    await expect(duplicateArchive).rejects.toThrow('Close barrier failed');
    expect(fx.conversation.bot.snapshot().threads[threadA]?.state).toBe('open');

    closeSpy.mockImplementation(realClose);
    await topics.archiveChannel('desk');
    expect(fx.conversation.bot.snapshot().threads[threadA]?.state).toBe('closed');
    expect(fx.store.topics('desk').map(topic => [topic.id, topic.archived])).toEqual([[topicA, true]]);

    // Hold archiveTopic on a barrier as well: follow-up and pin are rejected while archiving, then archive completes cleanly.
    let enteredTopicClose!: () => void;
    const topicCloseEntered = new Promise<void>(resolve => { enteredTopicClose = resolve; });
    let releaseTopicClose!: () => void;
    const topicCloseBarrier = new Promise<void>(resolve => { releaseTopicClose = resolve; });
    closeSpy.mockImplementation(async threadId => {
      if (threadId === otherThread) {
        enteredTopicClose();
        await topicCloseBarrier;
      }
      return realClose(threadId);
    });

    const archivingTopic = topics.archiveTopic(otherTopic);
    await topicCloseEntered;
    await expect(topics.post({ actionId: 'race-other-fu', topicId: otherTopic, text: 'Blocked follow-up', mentions: [] })).rejects.toBeInstanceOf(StoreConflictError);
    expect(() => topics.pin(otherTopic, true)).toThrow(StoreConflictError);
    expect(fx.store.topicPosts(otherTopic).map(post => post.actionId)).toEqual(['race-other']);

    releaseTopicClose();
    await archivingTopic;
    expect(fx.conversation.bot.snapshot().threads[otherThread]?.state).toBe('closed');
    expect(fx.store.topic(otherTopic).archived).toBe(true);
    closeSpy.mockRestore();
  }, 90_000);

  it('reuses persisted targets when retrying a mention-less topic post after workers or Main Bot change', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    await fx.conversation.saveBot(READER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    const topicId = await topics.post({ actionId: 'retry-p1', channelId: 'desk', text: 'Start topic', mentions: [] });
    await (await running(fx, lastInput(fx, WRITER.id).turnId)).finish({}, true, 'Working on it.');
    await ended(fx, lastInput(fx, WRITER.id).turnId);

    // Branch 1: follow-up commits while only WRITER is working, delivery fails once, READER joins before retry.
    const sendSpy = vi.spyOn(fx.conversation, 'send').mockRejectedValueOnce(new Error('Bridge lost'));
    await expect(topics.post({ actionId: 'retry-p2', topicId, text: 'Follow up one', mentions: [] })).rejects.toThrow('Bridge lost');
    sendSpy.mockRestore();
    fx.store.joinTopic(topicId, READER.id, WRITER.id);

    expect(await topics.post({ actionId: 'retry-p2', topicId, text: 'Follow up one', mentions: [] })).toBe(topicId);
    expect(lastInput(fx, WRITER.id).text).toContain('Follow up one');
    expect(fx.store.transcript(mainThreadId(READER.id))).toEqual([]);

    // Branch 2: already-delivered follow-up retried after response loss still succeeds with persisted targets, while altered text conflicts.
    expect(await topics.post({ actionId: 'retry-p2', topicId, text: 'Follow up one', mentions: [] })).toBe(topicId);
    await expect(topics.post({ actionId: 'retry-p2', topicId, text: 'Different text', mentions: [] })).rejects.toBeInstanceOf(StoreConflictError);

    // Branch 3: new-topic retry still succeeds even after the original Main Bot is archived.
    await fx.conversation.archiveBot(WRITER.id);
    expect(topics.mainBotId()).toBe(READER.id);
    expect(await topics.post({ actionId: 'retry-p1', channelId: 'desk', text: 'Start topic', mentions: [] })).toBe(topicId);
  }, 60_000);

  it('caps Bot-to-Bot calls by called Bot targets per owner post and does not double-count on retry', async () => {
    const ALPHA = { id: 'alpha', name: 'Al', role: 'Checks A', persona: 'Brief.', model: 'default' };
    const BETA = { id: 'beta', name: 'Bob', role: 'Checks B', persona: 'Brief.', model: 'default' };
    const GAMMA = { id: 'gamma', name: 'Charlotte', role: 'Checks C', persona: 'Brief.', model: 'default' };
    const fx = await open();
    for (const bot of [WRITER, ALPHA, BETA, GAMMA]) await fx.conversation.saveBot(bot);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    const topicId = await topics.post({ actionId: 'cap-1', channelId: 'desk', text: 'Check everything', mentions: [] });
    const firstTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, firstTurn)).finish({}, true, 'Looping in @Al, @Bob, and @Charlotte.');
    await ended(fx, firstTurn);

    // Fail forwarding to the second approved target on the first scan; retry delivers only the first 2 targets in appearance order.
    const realForward = fx.conversation.forward.bind(fx.conversation);
    const forwardSpy = vi.spyOn(fx.conversation, 'forward').mockImplementation(async (ref, target) => {
      if (target.botId === BETA.id) {
        forwardSpy.mockImplementation(realForward);
        throw new Error('Forward failed');
      }
      return realForward(ref, target);
    });
    await expect(topics.recover()).rejects.toThrow('Forward failed');
    await topics.recover();
    forwardSpy.mockRestore();

    expect(lastCall(fx, ALPHA.id).text).toContain('Looping in @Al, @Bob, and @Charlotte.');
    expect(lastCall(fx, BETA.id).text).toContain('Looping in @Al, @Bob, and @Charlotte.');
    expect(Object.values(fx.conversation.bot.snapshot().turns).filter(turn => turn.botId === GAMMA.id)).toEqual([]);
    expect((await topics.topic(topicId)).items.filter(item => item.kind === 'call')).toEqual([
      expect.objectContaining({ kind: 'call', botId: WRITER.id, targets: [ALPHA.id, BETA.id] }),
    ]);

    // Exhausted quota blocks a subsequent Bot call until the next owner post.
    const alphaTurn = lastCall(fx, ALPHA.id).turnId;
    await (await running(fx, alphaTurn)).finish({}, true, 'Over to @Charlotte.');
    await ended(fx, alphaTurn, ALPHA.id);
    await topics.recover();
    expect(Object.values(fx.conversation.bot.snapshot().turns).filter(turn => turn.botId === GAMMA.id)).toEqual([]);

    // Next owner post resets quota to 2: a single-target call whose delivery fails once consumes only 1 slot on retry, leaving 1 slot.
    await topics.post({ actionId: 'cap-2', topicId, text: 'Second round', mentions: [WRITER.id] });
    const secondTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, secondTurn)).finish({}, true, 'Check with @Al.');
    await ended(fx, secondTurn);
    const failOnce = vi.spyOn(fx.conversation, 'forward').mockRejectedValueOnce(new Error('Transient forward error'));
    await expect(topics.recover()).rejects.toThrow('Transient forward error');
    failOnce.mockRestore();
    await topics.recover();

    const alphaTurn2 = lastCall(fx, ALPHA.id).turnId;
    await (await running(fx, alphaTurn2)).finish({}, true, 'Ask @Bob and @Charlotte.');
    await ended(fx, alphaTurn2, ALPHA.id);
    await topics.recover();
    expect(lastCall(fx, BETA.id).text).toContain('Ask @Bob and @Charlotte.');
    expect(Object.values(fx.conversation.bot.snapshot().turns).filter(turn => turn.botId === GAMMA.id)).toEqual([]);
  }, 90_000);

  it('surfaces main-thread question, confirmation card, and blocked needs_you states only on their own topic', async () => {
    const fx = await open(false, {
      models: base => ({ default: base, spare: base }),
    });
    await fx.conversation.saveBot(WRITER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    const topicB = await topics.post({ actionId: 'att-b', channelId: 'desk', text: 'Quiet topic', mentions: [] });
    const bTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, bTurn)).finish({}, true, 'Quiet reply.');
    await ended(fx, bTurn);

    // 1. Open ask_user question on main puts topicA in needs_you and sorts it first, without affecting topicB.
    const topicA = await topics.post({ actionId: 'att-a', channelId: 'desk', text: 'Needs owner input', mentions: [] });
    const aTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, aTurn)).finish({ ask_user: { question: 'Which region?', answerKind: 'text' } }, true, 'Need region.');
    await ended(fx, aTurn);

    expect((await topics.topic(topicA)).workers[0]).toMatchObject({ botId: WRITER.id, status: 'needs_you' });
    expect((await topics.topic(topicB)).workers[0]).toMatchObject({ botId: WRITER.id, status: 'ready_for_review' });
    expect(topics.view('desk').topics.map(row => [row.id, row.status])).toEqual([[topicA, 'needs_you'], [topicB, 'ready_for_review']]);
    expect(topics.view('desk').bots).toEqual([{ botId: WRITER.id, topics: 2, needsYou: 1 }]);

    // Answer the question and finish its continuation so topicA leaves needs_you.
    const questionId = Object.keys(fx.conversation.bot.snapshot().questions)[0]!;
    await fx.conversation.bot.answer(questionId, 'APAC');
    const answerTurn = Object.values(fx.conversation.bot.snapshot().turns).find(turn => turn.source === 'answer')!.id;
    await (await running(fx, answerTurn)).finish({}, true, 'APAC covered.');
    await ended(fx, answerTurn);
    expect((await topics.topic(topicA)).workers[0]!.status).toBe('ready_for_review');

    // 2. Pending confirmation card on a main Turn of topicA reports needs_you only on topicA.
    fx.conversation.bot.ledger.transaction(s => {
      const state = stateOf(s.application);
      state.cards['card-topic-a'] = {
        id: 'card-topic-a', turnId: aTurn, action: { action: 'create_bot', summary: 'Confirm', draft: {} },
        state: 'pending', expiresAt: Date.now() + 60_000,
      };
    });
    expect((await topics.topic(topicA)).workers[0]!.status).toBe('needs_you');
    expect((await topics.topic(topicB)).workers[0]!.status).toBe('ready_for_review');
    fx.conversation.bot.ledger.transaction(s => { delete stateOf(s.application).cards['card-topic-a']; });

    // 3. Blocked main Turn on topicA reports needs_you (never working) while topicB stays ready_for_review.
    await fx.conversation.setProviderConfiguration({
      coordinator: 'default',
      overlays: { default: { classification: { tier: 'fast', capabilities: ['coding'] } }, spare: { classification: { tier: 'fast', capabilities: ['coding'] } } },
      bots: { [WRITER.id]: { coordinator: 'spare' } },
    });
    await fx.conversation.setModels({ default: fx.execution });
    await topics.post({ actionId: 'att-a-blocked', topicId: topicA, text: 'Run while blocked', mentions: [] });
    const blockedTurn = lastInput(fx, WRITER.id).turnId;
    expect(fx.conversation.bot.snapshot().turns[blockedTurn]).toMatchObject({ status: 'blocked' });
    expect((await topics.topic(topicA)).workers[0]!.status).toBe('needs_you');
    expect((await topics.topic(topicB)).workers[0]!.status).toBe('ready_for_review');
  }, 90_000);

  it('keeps bot.answer continuations inside their topic history, replies, and Bot calls', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    await fx.conversation.saveBot(READER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    const plainBefore = await fx.conversation.send('ans-plain-1', WRITER.id, mainThreadId(WRITER.id), 'Plain secret');
    await (await running(fx, plainBefore)).finish({}, true, 'Plain reply before');
    await ended(fx, plainBefore);

    const topicId = await topics.post({ actionId: 'ans-p1', channelId: 'desk', text: 'Draft Q3 memo', mentions: [] });
    const firstTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, firstTurn)).finish({ ask_user: { question: 'Include forecast?', answerKind: 'text' } }, true, 'Need forecast decision.');
    await ended(fx, firstTurn);

    const questionId = Object.keys(fx.conversation.bot.snapshot().questions)[0]!;
    await fx.conversation.bot.answer(questionId, 'Yes, include forecast');
    const answerTurn = Object.values(fx.conversation.bot.snapshot().turns).find(turn => turn.source === 'answer')!.id;
    const answerSession = await running(fx, answerTurn);
    const answerHistory = JSON.stringify(historyOf(fx, answerTurn));
    expect(answerHistory).toContain('Need forecast decision.');
    expect(answerHistory).not.toContain('Plain reply before');

    await answerSession.finish({}, true, 'Included forecast. @Reader please verify.');
    await ended(fx, answerTurn);

    // Answer reply appears in the topic and can call another Bot.
    expect((await topics.topic(topicId)).items.filter(item => item.kind === 'reply').map(item => item.text))
      .toEqual(['Need forecast decision.', 'Included forecast. @Reader please verify.']);
    await topics.recover();
    expect(lastCall(fx, READER.id).text).toContain('Included forecast. @Reader please verify.');

    // Plain chat afterwards sees none of the topic or answer Turns; a topic follow-up sees both.
    const plainAfter = await fx.conversation.send('ans-plain-2', WRITER.id, mainThreadId(WRITER.id), 'Plain chat after');
    await running(fx, plainAfter);
    const plainHistory = JSON.stringify(historyOf(fx, plainAfter));
    expect(plainHistory).toContain('Plain reply before');
    expect(plainHistory).not.toContain('Need forecast decision.');
    expect(plainHistory).not.toContain('Included forecast.');
    await (await running(fx, plainAfter)).finish({}, true, 'Plain reply after');
    await ended(fx, plainAfter);

    await topics.post({ actionId: 'ans-p2', topicId, text: 'Final polish', mentions: [WRITER.id] });
    const followUpTurn = lastInput(fx, WRITER.id).turnId;
    await running(fx, followUpTurn);
    const followUpHistory = JSON.stringify(historyOf(fx, followUpTurn));
    expect(followUpHistory).toContain('Need forecast decision.');
    expect(followUpHistory).toContain('Included forecast.');
    expect(followUpHistory).not.toContain('Plain reply before');
  }, 90_000);

  it('preserves topic ownership in history() after 7-day K8 command replay records expire', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    const plainEarly = await fx.conversation.send('exp-plain-1', WRITER.id, mainThreadId(WRITER.id), 'Early plain');
    await (await running(fx, plainEarly)).finish({}, true, 'Early plain reply');
    await ended(fx, plainEarly);

    const topicId = await topics.post({ actionId: 'exp-p1', channelId: 'desk', text: 'Aged topic note', mentions: [] });
    const topicTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, topicTurn)).finish({}, true, 'Aged topic reply');
    await ended(fx, topicTurn);

    // One newer main Turn pushes `topicTurn` outside the compact retention window so K8 can retain it and expire its command record.
    const newerPlain = await fx.conversation.send('exp-plain-2', WRITER.id, mainThreadId(WRITER.id), 'Newer plain');
    await (await running(fx, newerPlain)).finish({}, true, 'Newer plain reply');
    await ended(fx, newerPlain);

    const t0 = Date.now();
    const retentionMs = 7 * 86_400_000;
    const limits = { contextTurnLimit: 1, handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 } };
    const retained = retainInLedger(fx.conversation.bot.ledger, { acknowledgedRoots: [topicTurn], now: t0, retentionMs }, limits);
    expect(retained.archivedRoots).toBe(1);
    expect(retained.archivedCommands).toBeGreaterThanOrEqual(1);
    const expired = retainInLedger(fx.conversation.bot.ledger, { acknowledgedRoots: [], now: t0 + retentionMs + 1, retentionMs }, limits);
    expect(expired.expiredCommands).toBeGreaterThanOrEqual(1);
    expect(fx.conversation.bot.inputRoot(`exp-p1:${WRITER.id}`, { threadId: mainThreadId(WRITER.id) })).toBeUndefined();

    // Plain chat must still exclude the expired-replay topic Turn; a topic follow-up must still include it.
    const plainAfter = await fx.conversation.send('exp-plain-3', WRITER.id, mainThreadId(WRITER.id), 'Plain after expiry');
    await running(fx, plainAfter);
    const plainHistory = JSON.stringify(historyOf(fx, plainAfter));
    expect(plainHistory).toContain('Early plain reply');
    expect(plainHistory).not.toContain('Aged topic reply');
    await (await running(fx, plainAfter)).finish({}, true, 'Done plain');
    await ended(fx, plainAfter);

    await topics.post({ actionId: 'exp-p2', topicId, text: 'Topic after expiry', mentions: [] });
    const topicAfter = lastInput(fx, WRITER.id).turnId;
    await running(fx, topicAfter);
    const topicHistory = JSON.stringify(historyOf(fx, topicAfter));
    expect(topicHistory).toContain('Aged topic reply');
    expect(topicHistory).not.toContain('Early plain reply');
  }, 90_000);
});

describe('channel topic memory follow-ups (#3049)', () => {
  it('preserves TopicView.decisions for two Bots across a HostStore restart', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    await fx.conversation.saveBot(READER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    // Another topic with an answered question must never leak into `topicId`.
    const otherTopic = await topics.post({ actionId: 'dec-other', channelId: 'desk', text: 'Unrelated topic', mentions: [] });
    const otherTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, otherTurn)).finish({ ask_user: { question: 'Other question?', answerKind: 'text' } }, true, 'Other ask.');
    await ended(fx, otherTurn);
    const otherQ = Object.keys(fx.conversation.bot.snapshot().questions)[0]!;
    await fx.conversation.bot.answer(otherQ, 'Other answer');
    const otherAnsTurn = Object.values(fx.conversation.bot.snapshot().turns).find(turn => turn.source === 'answer')!.id;
    await (await running(fx, otherAnsTurn)).finish({}, true, 'Other done.');
    await ended(fx, otherAnsTurn);

    // 1. WRITER asks a single_choice question with consequence, then calls @Reader in its answer continuation.
    const topicId = await topics.post({ actionId: 'dec-main', channelId: 'desk', text: 'Plan Q4 release', mentions: [] });
    const wTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, wTurn)).finish({
      ask_user: {
        question: 'Deploy target?',
        answerKind: 'single_choice',
        options: [
          { id: 'staging', label: 'Staging', consequence: 'Zero prod risk' },
          { id: 'prod', label: 'Production', consequence: 'Live traffic' },
        ],
        recommended: 'staging',
        undoable: true,
      },
    }, true, 'Choose target.');
    await ended(fx, wTurn);
    const choiceQ = Object.values(fx.conversation.bot.snapshot().questions).find(q => q.turnId === wTurn)!;
    await fx.conversation.bot.answer(choiceQ.id, 'staging');
    const wAnsTurn = Object.values(fx.conversation.bot.snapshot().turns)
      .find(turn => turn.source === 'answer' && turn.botId === WRITER.id && turn.id !== otherAnsTurn)!.id;
    await (await running(fx, wAnsTurn)).finish({}, true, 'Staging chosen. @Reader verify checklist.');
    await ended(fx, wAnsTurn);

    // 2. READER receives the call, asks a text question, and opens a child thread.
    await topics.recover();
    const rCallTurn = lastCall(fx, READER.id).turnId;
    await (await running(fx, rCallTurn)).finish({
      ask_user: { question: 'Which region?', answerKind: 'text' },
      open_thread: [{ localId: 'new_thread_1', title: 'Audit', request: 'Inspect deploy', provider: 'default', reason: 'Check' }],
    }, true, 'Checking region and opening audit thread.');
    await ended(fx, rCallTurn, READER.id);
    const textQ = Object.values(fx.conversation.bot.snapshot().questions).find(q => q.turnId === rCallTurn)!;
    await fx.conversation.bot.answer(textQ.id, 'APAC');
    const rAnsTurn = Object.values(fx.conversation.bot.snapshot().turns)
      .find(turn => turn.source === 'answer' && turn.botId === READER.id)!.id;
    await (await running(fx, rAnsTurn)).finish({}, true, 'APAC noted.');
    await ended(fx, rAnsTurn, READER.id);

    // 3. READER's child thread records a resolved tool approval and proposes a confirmable_action card that is rejected.
    const rChildTurn = Object.values(fx.conversation.bot.snapshot().turns)
      .find(turn => turn.botId === READER.id && turn.source === 'thread_open')!.id;
    const rChildSession = await running(fx, rChildTurn);
    const rChildTaskId = fx.conversation.bot.core.intent(rChildTurn)!.taskId;
    const toolResolvedAt = new Date(Date.now() + 10_000).toISOString();
    expect(fx.conversation.recordToolApprovalDecision({
      taskId: rChildTaskId, approvalId: 'ap-1', kind: 'approve', question: 'Run release dry-run', at: Date.parse(toolResolvedAt),
    })).toBe(true);
    // Recording the same tool approval again is idempotent.
    expect(fx.conversation.recordToolApprovalDecision({
      taskId: rChildTaskId, approvalId: 'ap-1', kind: 'approve', question: 'Run release dry-run', at: Date.parse(toolResolvedAt),
    })).toBe(false);
    await rChildSession.finish({
      confirmable_action: [{
        action: CREATE_BOT_ACTION,
        summary: 'Create Analyst Bot',
        draft: {
          name: 'Analyst', role: 'Checks numbers', persona: 'Concise.',
          model: 'default', tools: [], skills: [], autonomy: 'observe',
        },
      }],
    }, true, 'Proposed Analyst Bot.');
    await ended(fx, rChildTurn, READER.id);

    const card = Object.values(fx.conversation.bot.snapshot().cards).find(entry => entry.turnId === rChildTurn)!;
    await fx.conversation.bot.decide(card.id, 'rejected');
    const cardResultTurn = await vi.waitFor(async () => {
      await fx.conversation.bot.drain();
      const turn = Object.values(fx.conversation.bot.snapshot().turns)
        .find(row => row.botId === READER.id && row.source === 'action_result');
      if (!turn) throw new Error('Waiting for action_result Turn');
      return turn.id;
    }, { timeout: 10_000 });
    await (await running(fx, cardResultTurn)).finish({}, true, 'Skipped creating Analyst.');
    await ended(fx, cardResultTurn, READER.id);

    const snap = fx.conversation.bot.snapshot();
    const choiceAt = snap.questions[choiceQ.id]!.answeredAt!;
    const textAt = snap.questions[textQ.id]!.answeredAt!;
    const cardAt = snap.cards[card.id]!.decidedAt!;
    expect(choiceAt).toBeGreaterThan(0);
    expect(textAt).toBeGreaterThanOrEqual(choiceAt);
    expect(cardAt).toBeGreaterThanOrEqual(textAt);

    const view = await topics.topic(topicId);
    expect(view.decisions).toHaveLength(4);
    for (let i = 1; i < view.decisions.length; i++) {
      expect(view.decisions[i]!.at).toBeGreaterThanOrEqual(view.decisions[i - 1]!.at);
    }
    expect(view.decisions).toEqual(expect.arrayContaining([
      { at: choiceAt, botId: WRITER.id, kind: 'choice', question: 'Deploy target?', answer: 'Staging', consequence: 'Zero prod risk', by: 'owner' },
      { at: textAt, botId: READER.id, kind: 'text', question: 'Which region?', answer: 'APAC', by: 'owner' },
      { at: cardAt, botId: READER.id, kind: 'decline', question: 'Create Analyst Bot', answer: 'decline', by: 'owner' },
      { at: Date.parse(toolResolvedAt), botId: READER.id, kind: 'approve', question: 'Run release dry-run', answer: 'approve', by: 'owner' },
    ]));
    expect((await topics.topic(otherTopic)).decisions).toEqual([
      { at: snap.questions[otherQ]!.answeredAt!, botId: WRITER.id, kind: 'text', question: 'Other question?', answer: 'Other answer', by: 'owner' },
    ]);

    // Reopen the Schema 19 store and Conversation to verify persisted decisions survive restart without migration.
    await fx.conversation.close();
    fx.store.close();
    const file = path.join(fx.root, 'host', 'store.sqlite');
    fx.store = HostStore.open(file);
    fx.conversation = await openConversation(fx);
    expect(fx.store.topicDecisions(topicId)).toEqual(view.decisions);
    expect(fx.store.topicDecisions(otherTopic)).toEqual([expect.objectContaining({ answer: 'Other answer' })]);
    expect(fx.store.topicForwards(topicId).filter(row => row.kind === 'answer')).toHaveLength(2);
    await reopen(fx);
    expect(fx.store.topicDecisions(topicId)).toEqual(view.decisions);
  }, 90_000);

  it('captures previous seen boundary in TopicView.lastSeenAt before marking replies seen', async () => {
    let clock = 1_000_000;
    const fx = await open(false, { storeNow: () => clock });
    await fx.conversation.saveBot(WRITER);
    // The Main Bot is the oldest Bot (ties broken by id), so Reader is created later to keep Writer as Main.
    clock = 1_000_001;
    await fx.conversation.saveBot(READER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    const topicId = await topics.post({ actionId: 'seen-p1', channelId: 'desk', text: 'Track rollout', mentions: [] });
    clock = 1_010_000;
    const firstTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, firstTurn)).finish({}, true, 'First update.');
    await ended(fx, firstTurn);

    // First open: null; immediate re-open with nothing new: still null.
    expect((await topics.topic(topicId)).lastSeenAt).toBeNull();
    expect((await topics.topic(topicId)).lastSeenAt).toBeNull();

    // Owner posts follow-up at 1_020_000, Bot replies at 1_030_000 calling @Reader.
    clock = 1_020_000;
    await topics.post({ actionId: 'seen-p2', topicId, text: 'Any risks?', mentions: [WRITER.id] });
    clock = 1_030_000;
    const secondTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, secondTurn)).finish({}, true, 'Looks fine. @Reader double check.');
    await ended(fx, secondTurn);

    // Previous boundary advances to owner's follow-up right before the unseen reply; re-open resets to null.
    expect((await topics.topic(topicId)).lastSeenAt).toBe(1_020_000);
    expect((await topics.topic(topicId)).lastSeenAt).toBeNull();

    // Bot-to-Bot call at 1_030_000, Reader replies at 1_050_000 -> boundary sits at 1_030_000.
    await topics.recover();
    clock = 1_050_000;
    const callTurn = lastCall(fx, READER.id).turnId;
    await (await running(fx, callTurn)).finish({}, true, 'Verified.');
    await ended(fx, callTurn, READER.id);
    expect((await topics.topic(topicId)).lastSeenAt).toBe(1_030_000);
    expect((await topics.topic(topicId)).lastSeenAt).toBeNull();
  }, 90_000);

  it('auto-archives only unpinned stale idle/ready_for_review/resolved topics and closes their threads', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    await fx.conversation.saveBot(READER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    // 1. Stale ready_for_review with an open child thread (cancelled so no 3s thread_report wakes main) -> eligible; child thread must close.
    const staleReady = await topics.post({ actionId: 'sw-ready', channelId: 'desk', text: 'Old review topic', mentions: [WRITER.id] });
    const readyTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, readyTurn)).finish({
      open_thread: [{ localId: 'new_thread_1', title: 'Old work', request: 'Do work', provider: 'default', reason: 'Split' }],
    }, true, 'Ready.');
    await ended(fx, readyTurn);
    const staleChildThread = (await topics.topic(staleReady)).workers[0]!.threads[0]!.threadId;
    const staleChildTurn = Object.values(fx.conversation.bot.snapshot().turns).find(turn => turn.threadId === staleChildThread)!.id;
    await running(fx, staleChildTurn);
    await fx.conversation.bot.cancelTurn(staleChildTurn);
    await ended(fx, staleChildTurn);

    // 2. Stale idle (owner-cancelled Turn, no reply) -> eligible.
    const staleIdle = await topics.post({ actionId: 'sw-idle', channelId: 'desk', text: 'Old idle topic', mentions: [WRITER.id] });
    const idleTurn = lastInput(fx, WRITER.id).turnId;
    await running(fx, idleTurn);
    await fx.conversation.bot.cancelTurn(idleTurn);
    await ended(fx, idleTurn);

    // 3. Stale but pinned -> kept.
    const stalePinned = await topics.post({ actionId: 'sw-pin', channelId: 'desk', text: 'Old pinned topic', mentions: [WRITER.id] });
    const pinTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, pinTurn)).finish({}, true, 'Pinned reply.');
    await ended(fx, pinTurn);
    topics.pin(stalePinned, true);

    // 4. Stale needs_you -> kept.
    const staleNeedsYou = await topics.post({ actionId: 'sw-ask', channelId: 'desk', text: 'Old question topic', mentions: [WRITER.id] });
    const askTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, askTurn)).finish({ ask_user: { question: 'Still needed?', answerKind: 'text' } }, true, 'Waiting for owner.');
    await ended(fx, askTurn);

    // 5. Stale working (running Turn) -> kept.
    const staleWorking = await topics.post({ actionId: 'sw-work', channelId: 'desk', text: 'Old working topic', mentions: [WRITER.id] });
    const workTurn = lastInput(fx, WRITER.id).turnId;
    await running(fx, workTurn);

    const byId = new Map(topics.view('desk').topics.map(row => [row.id, row.status]));
    expect(byId.get(staleReady)).toBe('ready_for_review');
    expect(byId.get(staleIdle)).toBe('idle');
    expect(byId.get(staleNeedsYou)).toBe('needs_you');
    expect(byId.get(staleWorking)).toBe('working');

    const createdAt = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Within 14 days: nothing archives.
      vi.setSystemTime(createdAt + (TOPIC_STALE_DAYS - 1) * 86_400_000);
      expect(await topics.sweepStaleTopics()).toEqual([]);

      // Past 14 days: only unpinned idle/ready_for_review topics archive and close their threads.
      vi.setSystemTime(createdAt + (TOPIC_STALE_DAYS + 1) * 86_400_000);
      const archived = await topics.sweepStaleTopics();
      expect([...archived].sort()).toEqual([staleIdle, staleReady].sort());
    } finally {
      vi.useRealTimers();
    }

    expect(fx.store.topic(staleReady).archived).toBe(true);
    expect(fx.store.topic(staleIdle).archived).toBe(true);
    expect(fx.conversation.bot.snapshot().threads[staleChildThread]?.state).toBe('closed');
    for (const kept of [stalePinned, staleNeedsYou, staleWorking]) {
      expect(fx.store.topic(kept).archived, kept).toBe(false);
    }
  }, 90_000);

  it('ranks similar topics via TopicService.similar across archived and live topics (zh + en)', async () => {
    const fx = await open();
    await fx.conversation.saveBot(WRITER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    const zhArch = await topics.post({ actionId: 'sim-1', channelId: 'desk', text: '港股财报季复盘清单', mentions: [] });
    await (await running(fx, lastInput(fx, WRITER.id).turnId)).finish({}, true, 'Done.');
    await ended(fx, lastInput(fx, WRITER.id).turnId);
    await topics.archiveTopic(zhArch);

    const zhLive = await topics.post({ actionId: 'sim-2', channelId: 'desk', text: '港股财报季复盘\n补充行业对比', mentions: [] });
    await (await running(fx, lastInput(fx, WRITER.id).turnId)).finish({}, true, 'Done.');
    await ended(fx, lastInput(fx, WRITER.id).turnId);

    const enLive = await topics.post({ actionId: 'sim-3', channelId: 'desk', text: 'Desktop release checklist\nRun build and tests', mentions: [] });
    await (await running(fx, lastInput(fx, WRITER.id).turnId)).finish({}, true, 'Done.');
    await ended(fx, lastInput(fx, WRITER.id).turnId);

    expect(topics.similar('desk', '港股 财报季 复盘清单')).toEqual([
      expect.objectContaining({ topicId: zhArch, title: '港股财报季复盘清单', archived: true, at: expect.any(Number) }),
      expect.objectContaining({ topicId: zhLive, title: '港股财报季复盘', archived: false, at: expect.any(Number) }),
    ]);
    expect(topics.similar('desk', 'desktop release checklist run build and tests').map(row => row.topicId)).toEqual([enLive]);
    expect(topics.similar('desk', '短词')).toEqual([]);
    expect(() => topics.similar('missing', 'desktop release checklist')).toThrow(StoreConflictError);
    expect(() => similarParams({ channelId: 'desk', text: 42 })).toThrow(BridgeError);
  }, 90_000);

  it('reports TopicThread.lastAt and TopicWorker.lastAt isolated from plain chat and updated on new rows', async () => {
    const base = Date.now();
    let clock = base + 1_000;
    const fx = await open(false, { storeNow: () => clock });
    await fx.conversation.saveBot(WRITER);
    // The Main Bot is the oldest Bot (ties broken by id), so Reader is created later to keep Writer as Main.
    clock = base + 2_000;
    await fx.conversation.saveBot(READER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

    clock = base + 5_000;
    const topicId = await topics.post({ actionId: 'la-1', channelId: 'desk', text: 'Check stall times', mentions: [] });
    const wTurn = lastInput(fx, WRITER.id).turnId;
    clock = base + 10_000;
    await (await running(fx, wTurn)).finish({
      open_thread: [{ localId: 'new_thread_1', title: 'Worker task', request: 'Run step', provider: 'default', reason: 'Split' }],
    }, true, 'Started task. @Reader take a look.');
    await ended(fx, wTurn);

    const beforeChildReply = await topics.topic(topicId);
    const wWorkerBefore = beforeChildReply.workers.find(worker => worker.botId === WRITER.id)!;
    expect(wWorkerBefore.lastAt).toBe(base + 10_000);
    expect(wWorkerBefore.threads).toHaveLength(1);
    const childThreadId = wWorkerBefore.threads[0]!.threadId;
    expect(wWorkerBefore.threads[0]!.lastAt).toBe(fx.conversation.bot.snapshot().threads[childThreadId]!.createdAt);

    // Plain chat on WRITER's main later must NOT advance WRITER's topic lastAt (run before childTurn finishes so no thread_report queues on main).
    clock = base + 20_000;
    const plain = await fx.conversation.send('la-plain', WRITER.id, mainThreadId(WRITER.id), 'Unrelated plain chat');
    await (await running(fx, plain)).finish({}, true, 'Plain reply.');
    await ended(fx, plain);

    // Forwarding @Reader sets READER's worker lastAt to the call time, then READER's reply advances it.
    clock = base + 30_000;
    await topics.recover();
    expect((await topics.topic(topicId)).workers.find(worker => worker.botId === READER.id)!.lastAt).toBe(base + 30_000);

    clock = base + 40_000;
    const rCallTurn = lastCall(fx, READER.id).turnId;
    await (await running(fx, rCallTurn)).finish({}, true, 'Looks good.');
    await ended(fx, rCallTurn, READER.id);

    // Child thread reply updates TopicThread.lastAt without changing WRITER's main lastAt.
    clock = base + 50_000;
    const childTurn = Object.values(fx.conversation.bot.snapshot().turns).find(turn => turn.threadId === childThreadId)!.id;
    await (await running(fx, childTurn)).finish({}, true, 'Step done.');
    await ended(fx, childTurn);

    const after = await topics.topic(topicId);
    const wWorkerAfter = after.workers.find(worker => worker.botId === WRITER.id)!;
    const rWorkerAfter = after.workers.find(worker => worker.botId === READER.id)!;
    expect(wWorkerAfter.lastAt).toBe(base + 10_000);
    expect(wWorkerAfter.threads[0]!.lastAt).toBe(base + 50_000);
    expect(rWorkerAfter.lastAt).toBe(base + 40_000);
  }, 90_000);
});

describe('hostOffer', () => {
  const cfSecretBranch: ConfirmableSpec = {
    action: 'cloudflare_put_secret',
    runDeadlineMs: 15_000,
    draft: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 64 } } },
  };
  const watches = (connectedNow: boolean): ConversationWatches => ({
    connected: () => connectedNow, confirmable: () => [cfSecretBranch], connector: () => () => false,
  });
  it('always offers confirmable_action with create_bot, and adds per-Bot Cloudflare watch branches only when botId is provided while connected (ADR-059 D9/D14, #3021, #3525)', () => {
    const offer = (connectedNow: boolean | undefined, botId?: string) =>
      hostOffer({ timeZones: ['UTC'], ...(connectedNow === undefined ? {} : { watches: watches(connectedNow) }) }, botId);
    for (const off of [offer(undefined), offer(false), offer(true), offer(false, WRITER.id)]) {
      expect(off.actions?.turn).toContain('confirmable_action');
      expect(off.actions?.turn).toEqual(expect.arrayContaining(['message_thread', 'retitle_thread', 'retarget_thread']));
      expect(off.confirmable).toEqual([CREATE_BOT_BRANCH, INSTALL_PLUGIN_BRANCH]);
      expect(off.timeZones).toEqual(['UTC']);
    }
    const on = offer(true, WRITER.id);
    expect(on.actions?.turn).toContain('confirmable_action');
    expect(on.confirmable).toEqual([CREATE_BOT_BRANCH, INSTALL_PLUGIN_BRANCH, cfSecretBranch]);
    expect(on.timeZones).toEqual(['UTC']);

    const withRemote = hostOffer({ timeZones: ['UTC'], remoteOnboarding: () => undefined });
    expect(withRemote.confirmable).toEqual([CREATE_BOT_BRANCH, INSTALL_PLUGIN_BRANCH, REMOTE_SETUP_BRANCH]);
  });
});

describe('create_bot confirmation card & #3019 autonomy', () => {
  it('enforces explicit autonomy on bot.save create, applies it in K8, and preserves it on edit (#3019)', async () => {
    const fx = await open();
    const service = new ConversationService({
      deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive, toolLabels: noLabels, skillLabels: noLabels,
      checkToolsets, conversation: fx.conversation, store: fx.store, server: fx.server,
      brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }),
      models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }],
      changed: vi.fn(),
    });
    try {
      await expect(service.saveBot(WRITER, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(service.saveBot({ ...WRITER, autonomy: 'manual' }, checkSkills)).rejects.toMatchObject({ code: 'invalid_params' });
      expect(fx.store.roster().bots).toEqual([]);

      expect(await service.saveBot({ ...WRITER, autonomy: 'observe' }, checkSkills)).toBeNull();
      expect(autonomyOf(fx.conversation.bot.snapshot().team.bots[WRITER.id])).toBe('observe');

      // Idempotent retry of create keeps the chosen autonomy.
      expect(await service.saveBot({ ...WRITER, autonomy: 'observe' }, checkSkills)).toBeNull();
      expect(autonomyOf(fx.conversation.bot.snapshot().team.bots[WRITER.id])).toBe('observe');

      // Edit omitting autonomy leaves K8's stored autonomy untouched.
      expect(await service.saveBot({ ...WRITER, name: 'Writer 2' }, checkSkills)).toBeNull();
      expect(autonomyOf(fx.conversation.bot.snapshot().team.bots[WRITER.id])).toBe('observe');
    } finally { service.close(); }
  }, 30_000);

  it('fills create_bot draftChoices from the live catalog, chains watch before Bot creation, applies autonomy, and settles { botId } (#3021)', async () => {
    let liveTools: string[] = [];
    let liveSkills: string[] = [];
    const watchHandled: string[] = [];
    let createdCount = 0;
    const cfSecretBranch: ConfirmableSpec = {
      action: 'cloudflare_put_secret',
      runDeadlineMs: 15_000,
      draft: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 64 } } },
    };
    const models = [
      { id: 'default', label: 'Pi Default', runtime: 'pi', mcpToolsets: true, skills: true, resources: false, keyProfile: false },
    ];
    const fx = await open(false, {
      draftChoices: () => createBotDraftChoices({ models: ['default'], tools: liveTools, skills: liveSkills }),
      watches: {
        connected: () => true,
        confirmable: () => [cfSecretBranch],
        connector: port => card => {
          if (card.action !== 'cloudflare_put_secret') return false;
          watchHandled.push(card.id);
          void port.settle(card.id, { result: { written: true } });
          return true;
        },
      },
      botCreator: store => (port, live) => createBotConnector({
        store,
        models: () => models,
        toolsets: { exclusive: async run => await run(), checkBotToolsets: () => undefined },
        skills: { exclusive: async run => await run(() => undefined) },
        hasResources: () => false,
        changed: () => {},
        closed: () => false,
        newBotId: () => `created-bot-${++createdCount}`,
      }, port, live),
    });
    const service = new ConversationService({
      deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive,
      checkToolsets: () => undefined, conversation: fx.conversation, store: fx.store, server: fx.server,
      brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }),
      models: () => models, changed: vi.fn(),
      toolLabels: () => new Map([['docs', 'Docs MCP']]),
      skillLabels: () => new Map([['review', 'Code Review']]),
    });
    try {
      await fx.conversation.saveBot(WRITER);
      const { threadId } = await service.openThread({ requestId: 'create-bot-flow', botId: WRITER.id, title: 'New Bot' });

      // Turn 1 with empty tool/skill catalogs narrows tools and skills to maxItems: 0.
      const t1 = (await service.send({ actionId: 'cb-1', botId: WRITER.id, threadId, text: 'Make a Bot' })).turnId;
      const s1 = await running(fx, t1);
      const schema1 = fx.conversation.bot.snapshot().schemas[t1]!;
      const createBranch1 = schema1.properties!.confirmable_action!.items!.oneOf!
        .find(branch => branch.properties?.action?.const === CREATE_BOT_ACTION)!;
      expect(createBranch1.properties!.draft!.properties!.model!.enum).toEqual(['default']);
      expect(createBranch1.properties!.draft!.properties!.tools!.maxItems).toBe(0);
      expect(createBranch1.properties!.draft!.properties!.skills!.maxItems).toBe(0);
      // Emit a Cloudflare card first to prove the watch connector runs ahead of createBotConnector.
      await s1.finish({ confirmable_action: [{ action: 'cloudflare_put_secret', summary: 'Write secret', draft: { name: 'API_KEY' } }] }, true, 'Ready to write secret.');
      await ended(fx, t1);
      const cfCardId = Object.keys(fx.conversation.bot.snapshot().cards)[0]!;
      await service.decideCard({ cardId: cfCardId, decision: 'confirmed' });
      await vi.waitFor(() => expect(fx.conversation.bot.snapshot().cards[cfCardId]?.conclusion).toBe('succeeded'));
      expect(watchHandled).toEqual([cfCardId]);
      expect(createdCount).toBe(0);
      // Settling a card schedules its action_result Turn on the same thread; finish it before the next send runs.
      const cfResultTurnId = await vi.waitFor(async () => {
        await fx.conversation.bot.drain();
        const turn = Object.values(fx.conversation.bot.snapshot().turns)
          .find(row => row.threadId === threadId && row.source === 'action_result');
        if (!turn) throw new Error('Expected action_result Turn for Cloudflare card');
        return turn.id;
      }, { timeout: 10_000 });
      await (await running(fx, cfResultTurnId)).finish({}, true, 'Secret written.');
      await ended(fx, cfResultTurnId);

      // Turn 2 with live tools & skills populates items.enum and emits a create_bot card with autonomy: observe.
      liveTools = ['docs'];
      liveSkills = ['review'];
      const t2 = (await service.send({ actionId: 'cb-2', botId: WRITER.id, threadId, text: 'Now create Researcher' })).turnId;
      const s2 = await running(fx, t2);
      const schema2 = fx.conversation.bot.snapshot().schemas[t2]!;
      const createBranch2 = schema2.properties!.confirmable_action!.items!.oneOf!
        .find(branch => branch.properties?.action?.const === CREATE_BOT_ACTION)!;
      expect(createBranch2.properties!.draft!.properties!.tools!.items!.enum).toEqual(['docs']);
      expect(createBranch2.properties!.draft!.properties!.skills!.items!.enum).toEqual(['review']);
      await s2.finish({
        confirmable_action: [{
          action: CREATE_BOT_ACTION,
          summary: 'Create Researcher',
          draft: {
            name: 'Researcher', role: 'Reads papers', persona: 'Cites every claim.',
            model: 'default', tools: ['docs'], skills: ['review'], autonomy: 'observe',
          },
        }],
      }, true, 'Confirm to create Researcher.');
      await ended(fx, t2);

      const botCard = Object.values(fx.conversation.bot.snapshot().cards).find(c => c.action.action === CREATE_BOT_ACTION)!;
      const view = await service.view({ botId: WRITER.id, threadId });
      const cardItemView = view.thread!.items.find(item => item.kind === 'card' && item.id === botCard.id);
      expect(cardItemView).toMatchObject({
        kind: 'card',
        subject: {
          kind: 'bot',
          name: 'Researcher',
          role: 'Reads papers',
          persona: 'Cites every claim.',
          model: { id: 'default', label: 'Pi Default' },
          tools: [{ id: 'docs', label: 'Docs MCP' }],
          skills: [{ id: 'review', label: 'Code Review' }],
          autonomy: 'observe',
        },
      });

      await service.decideCard({ cardId: botCard.id, decision: 'confirmed' });
      await vi.waitFor(() => expect(fx.conversation.bot.snapshot().cards[botCard.id]?.conclusion).toBe('succeeded'));
      expect(fx.conversation.bot.snapshot().cards[botCard.id]?.result).toEqual({ botId: 'created-bot-1' });
      expect(fx.store.roster().bots.find(bot => bot.id === 'created-bot-1')).toMatchObject({
        id: 'created-bot-1', name: 'Researcher', role: 'Reads papers', persona: 'Cites every claim.',
        model: 'default', toolsets: ['docs'], skills: ['review'],
      });
      expect(autonomyOf(fx.conversation.bot.snapshot().team.bots['created-bot-1'])).toBe('observe');
    } finally { service.close(); }
  }, 60_000);

  it('settles create_bot connector refusals as coded errors without writing a Bot (#3021)', async () => {
    const fx = await open();
    const cases: Array<{
      label: string;
      draft: Json;
      models?: Array<{ id: string; label: string; runtime: string; mcpToolsets: boolean; skills: boolean; resources: boolean; keyProfile: boolean }>;
      checkToolsets?: (ids: readonly string[]) => BotToolsetRefusal | undefined;
      checkSkills?: Parameters<typeof createBotConnector>[0]['skills']['exclusive'];
      code: string;
    }> = [
      {
        label: 'blank name',
        draft: { name: '   ', role: 'Role', persona: 'Persona', model: 'default', tools: [], skills: [], autonomy: 'auto' },
        code: 'invalid_bot_draft',
      },
      {
        label: 'model without MCP toolsets',
        draft: { name: 'Bot', role: 'Role', persona: 'Persona', model: 'default', tools: ['docs'], skills: [], autonomy: 'auto' },
        models: [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: true, resources: false, keyProfile: false }],
        code: 'mcp_toolset_model_unsupported',
      },
      {
        label: 'toolset server name collision',
        draft: { name: 'Bot', role: 'Role', persona: 'Persona', model: 'default', tools: ['a', 'b'], skills: [], autonomy: 'auto' },
        checkToolsets: () => ({ ok: false, code: 'mcp_toolset_server_name_collision', message: 'Duplicate server name' }),
        code: 'mcp_toolset_server_name_collision',
      },
      {
        label: 'model without skills',
        draft: { name: 'Bot', role: 'Role', persona: 'Persona', model: 'default', tools: [], skills: ['review'], autonomy: 'auto' },
        models: [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: true, skills: false, resources: false, keyProfile: false }],
        code: 'skill_model_unsupported',
      },
      {
        label: 'unverified skill',
        draft: { name: 'Bot', role: 'Role', persona: 'Persona', model: 'default', tools: [], skills: ['missing'], autonomy: 'auto' },
        checkSkills: async run => await run(() => ({ ok: false, code: 'skill_not_verified', ids: ['missing'], message: 'Skill missing is not verified' })),
        code: 'skill_not_verified',
      },
      {
        label: 'unavailable model',
        draft: { name: 'Bot', role: 'Role', persona: 'Persona', model: 'gone', tools: [], skills: [], autonomy: 'auto' },
        code: 'create_bot_failed',
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      let settled: { result: unknown } | { error: string } | undefined;
      const connector = createBotConnector({
        store: fx.store,
        models: () => testCase.models ?? [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: true, skills: true, resources: false, keyProfile: false }],
        toolsets: { exclusive: async run => await run(), checkBotToolsets: testCase.checkToolsets ?? (() => undefined) },
        skills: { exclusive: testCase.checkSkills ?? (async run => await run(() => undefined)) },
        hasResources: () => false,
        changed: () => {},
        closed: () => false,
        newBotId: () => `refused-${index}`,
      }, {
        owner: () => ({ botId: WRITER.id, turnId: 't1' }),
        settle: async (_id, outcome) => { settled = outcome; },
      }, () => fx.conversation);
      expect(connector({ id: `card-${index}`, action: CREATE_BOT_ACTION, draft: testCase.draft, deadlineAt: Date.now() + 15_000 }, new AbortController().signal)).toBe(true);
      await vi.waitFor(() => expect(settled).toBeDefined());
      expect(settled, testCase.label).toEqual({ error: expect.stringMatching(new RegExp(`^${testCase.code}: `)) });
      expect(fx.store.roster().bots).toEqual([]);
    }
  }, 30_000);

  it('standing rules: Bot proposes -> owner card -> rule auto-confirms -> removal preserves confirmed cards -> always: true adds rule (ADR-0084)', async () => {
    let createdCount = 0;
    const models = [{ id: 'default', label: 'Pi Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }];
    const fx = await open(false, {
      draftChoices: () => createBotDraftChoices({ models: ['default'], tools: [], skills: [] }),
      botCreator: store => (port, live) => createBotConnector({
        store,
        models: () => models,
        toolsets: { exclusive: async run => await run(), checkBotToolsets: () => undefined },
        skills: { exclusive: async run => await run(() => undefined) },
        hasResources: () => false,
        changed: () => {},
        closed: () => false,
        newBotId: () => `auto-bot-${++createdCount}`,
      }, port, live),
    });
    const changed = vi.fn();
    const standingRules = new StandingRulesService(fx.store, changed);
    const service = new ConversationService({
      deviceName: 'test-mac', pendingApprovals: noApprovals, hasResources: () => false, archived: noArchive,
      checkToolsets: () => undefined, conversation: fx.conversation, store: fx.store, server: fx.server,
      brand: { roles: [] }, agentHomes: agentHomesDir({ hostStorageRoot: fx.root }),
      models: () => models, changed, toolLabels: noLabels, skillLabels: noLabels, standingRules,
    });
    const drainActionResult = async (threadId: string, seen: Set<string>) => {
      const turnId = await vi.waitFor(async () => {
        await fx.conversation.bot.drain();
        const turn = Object.values(fx.conversation.bot.snapshot().turns)
          .find(row => row.threadId === threadId && row.source === 'action_result' && !seen.has(row.id));
        if (!turn) throw new Error('Expected action_result Turn');
        return turn.id;
      }, { timeout: 10_000 });
      seen.add(turnId);
      await (await running(fx, turnId)).finish({}, true, 'Noted.');
      await ended(fx, turnId);
    };
    const seenResults = new Set<string>();
    try {
      await fx.conversation.saveBot(WRITER);
      const { threadId } = await service.openThread({ requestId: 'rules-flow', botId: WRITER.id, title: 'Rules' });

      // 1. Bot emits propose_rule -> always pending owner card; Bot never writes a rule directly.
      const t1 = (await service.send({ actionId: 'sr-1', botId: WRITER.id, threadId, text: 'Propose rule' })).turnId;
      await (await running(fx, t1)).finish({
        propose_rule: { action: CREATE_BOT_ACTION, reason: 'Owner confirmed create_bot twice' },
      }, true, 'Should I auto-confirm future create_bot cards?');
      await ended(fx, t1);
      expect(standingRules.list()).toEqual([]);
      const propCard = Object.values(fx.conversation.bot.snapshot().cards).find(c => c.action.action === PROPOSE_RULE_ACTION)!;
      expect(propCard.state).toBe('pending');
      const view1 = await service.view({ botId: WRITER.id, threadId });
      expect(view1.thread!.items.find(item => item.kind === 'card' && item.id === propCard.id)).toMatchObject({
        subject: { kind: 'rule_proposal', botId: WRITER.id, action: CREATE_BOT_ACTION, reason: 'Owner confirmed create_bot twice' },
        undoability: 'undoable',
      });
      await expect(service.decideCard({ cardId: propCard.id, decision: 'confirmed', always: true }))
        .rejects.toMatchObject({ code: 'invalid_params' });

      // Owner confirms the proposal card -> standing rule added for (WRITER, create_bot).
      await service.decideCard({ cardId: propCard.id, decision: 'confirmed' });
      await vi.waitFor(() => expect(fx.conversation.bot.snapshot().cards[propCard.id]?.conclusion).toBe('succeeded'));
      expect(fx.conversation.bot.snapshot().cards[propCard.id]?.confirmedBy).toBe('owner');
      const addedRules = standingRules.list();
      expect(addedRules).toHaveLength(1);
      const rule = addedRules[0]!;
      expect(rule).toMatchObject({ botId: WRITER.id, action: CREATE_BOT_ACTION });
      await drainActionResult(threadId, seenResults);

      // 2. Next matching confirmable_action auto-confirms immediately with confirmedBy: 'rule' + confirmedRuleId.
      const draft = { name: 'AutoBot', role: 'Helper', persona: 'Concise.', model: 'default', tools: [], skills: [], autonomy: 'observe' as const };
      const t2 = (await service.send({ actionId: 'sr-2', botId: WRITER.id, threadId, text: 'Create AutoBot' })).turnId;
      await (await running(fx, t2)).finish({
        confirmable_action: [{ action: CREATE_BOT_ACTION, summary: 'Create AutoBot', draft }],
      }, true, 'Creating AutoBot.');
      await ended(fx, t2);
      const autoCard = Object.values(fx.conversation.bot.snapshot().cards).find(c => c.action.action === CREATE_BOT_ACTION)!;
      await vi.waitFor(() => expect(fx.conversation.bot.snapshot().cards[autoCard.id]?.conclusion).toBe('succeeded'));
      expect(fx.conversation.bot.snapshot().cards[autoCard.id]).toMatchObject({
        state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: rule.id, result: { botId: 'auto-bot-1' },
      });
      const view2 = await service.view({ botId: WRITER.id, threadId });
      expect(view2.thread!.items.find(item => item.kind === 'card' && item.id === autoCard.id)).toMatchObject({
        confirmedBy: 'rule', confirmedRuleId: rule.id, phase: 'succeeded',
      });
      await drainActionResult(threadId, seenResults);

      // 3. Removing the rule leaves already-confirmed cards intact; next matching card stays pending.
      expect(await standingRules.remove(rule.id)).toBe(true);
      expect(standingRules.list()).toEqual([]);
      expect(fx.conversation.bot.snapshot().cards[autoCard.id]).toMatchObject({
        state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: rule.id, conclusion: 'succeeded',
      });
      const t3 = (await service.send({ actionId: 'sr-3', botId: WRITER.id, threadId, text: 'Create SecondBot' })).turnId;
      await (await running(fx, t3)).finish({
        confirmable_action: [{ action: CREATE_BOT_ACTION, summary: 'Create SecondBot', draft: { ...draft, name: 'SecondBot' } }],
      }, true, 'Confirm to create SecondBot.');
      await ended(fx, t3);
      const manualCard = Object.values(fx.conversation.bot.snapshot().cards)
        .find(c => c.action.action === CREATE_BOT_ACTION && c.id !== autoCard.id)!;
      expect(manualCard.state).toBe('pending');
      await expect(service.decideCard({ cardId: manualCard.id, decision: 'rejected', always: true }))
        .rejects.toMatchObject({ code: 'invalid_params' });
      expect(fx.conversation.bot.snapshot().cards[manualCard.id]?.state).toBe('pending');

      // 4. Confirming with always: true confirms the card (confirmedBy: 'owner') AND adds a standing rule.
      await service.decideCard({ cardId: manualCard.id, decision: 'confirmed', always: true });
      await vi.waitFor(() => expect(fx.conversation.bot.snapshot().cards[manualCard.id]?.conclusion).toBe('succeeded'));
      expect(fx.conversation.bot.snapshot().cards[manualCard.id]?.confirmedBy).toBe('owner');
      expect(fx.conversation.bot.snapshot().cards[manualCard.id]?.confirmedRuleId).toBeUndefined();
      expect(standingRules.list()).toEqual([expect.objectContaining({ botId: WRITER.id, action: CREATE_BOT_ACTION })]);
    } finally {
      service.close();
    }
  }, 60_000);

  it('validates custom confirmableExtensions fail-closed on namespace, reserved prefixes/built-ins, duplicates, schemas, and preview/connector (#3217)', () => {
    const branch = (action: string, overrides: Partial<ConfirmableSpec> = {}): ConfirmableSpec => ({
      action,
      runDeadlineMs: 15_000,
      draft: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', minLength: 1 } } },
      ...overrides,
    });
    const ext = (extensionId: string, actions: readonly string[]) => ({
      extensionId,
      branches: actions.map(action => branch(action)),
      preview: () => ({ title: 'Act', target: 'target', fields: [{ label: 'Id', value: '1' }], risk: 'low' as const }),
      connector: () => () => false,
    });
    for (const reserved of [CREATE_BOT_ACTION, 'remote_setup', PROPOSE_RULE_ACTION, 'cloudflare_put_secret', 'watch_create', 'watch_custom']) {
      expect(() => validateConfirmableExtensions([ext('example-crm', [reserved])]))
        .toThrow(/collides with a built-in Host action/);
    }
    for (const reservedPrefix of ['byok', 'byok-acme', 'host', 'host.custom', 'system', 'watch', 'watch_custom', 'k8', 'rule', 'bot', 'remote']) {
      expect(() => validateConfirmableExtensions([ext(reservedPrefix, [`${reservedPrefix}/save`])]))
        .toThrow(/reserved Host prefix/);
    }
    expect(() => validateConfirmableExtensions([ext('example-crm', [''])])).toThrow(/non-empty string/);
    expect(() => validateConfirmableExtensions([ext('example-crm', ['crm_publish'])])).toThrow(/namespace/);
    expect(() => validateConfirmableExtensions([ext('example-crm', ['other-ext/publish'])])).toThrow(/namespace/);
    expect(() => validateConfirmableExtensions([ext('example-crm', [])])).toThrow(/at least one branch/);
    expect(() => validateConfirmableExtensions([
      ext('example-crm', ['example-crm/publish']),
      ext('example-crm', ['example-crm/publish']),
    ])).toThrow(/Duplicate confirmable extension action/);
    expect(() => validateConfirmableExtensions([{
      ...ext('example-crm', ['example-crm/publish']),
      preview: undefined as never,
    }])).toThrow(/preview function/);
    expect(() => validateConfirmableExtensions([{
      ...ext('example-crm', ['example-crm/publish']),
      connector: undefined as never,
    }])).toThrow(/connector function/);
    expect(() => validateConfirmableExtensions([{
      ...ext('example-crm', ['example-crm/publish']),
      branches: [branch('example-crm/publish', { draft: { type: 'object', properties: { id: { type: 'string' } } } })],
    }])).toThrow(/additionalProperties: false/);

    const offer = hostOffer({
      timeZones: ['UTC'],
      confirmableExtensions: [ext('example-crm', ['example-crm/publish'])],
    });
    expect(offer.confirmable?.map(spec => spec.action)).toEqual([CREATE_BOT_ACTION, INSTALL_PLUGIN_ACTION, 'example-crm/publish']);
  });

  it('injects per-Bot ContextPack.watches and confirmableForBot, runs pull prepareCard before staging, refreshes guidance, and classifies permanent refusals (#3525)', async () => {
    const watchAId = 'a'.repeat(64);
    const watchBId = 'b'.repeat(64);
    const cfg = {
      title: 'EUR/USD above 1.2',
      source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } },
      condition: { op: 'gt' as const, value: 1.2 },
      every: 'release' as const,
      window: 'source' as const,
      sustain: 1,
      cooldown: '1d' as const,
    };
    const watchStore = new WatchPluginStore(':memory:');
    watchStore.applyWatchWrite('writer', { watchId: watchAId, version: 1, config: cfg, state: 'active' }, 1);
    watchStore.applyWatchWrite('reader', { watchId: watchBId, version: 1, config: { ...cfg, title: 'Reader watch' }, state: 'active' }, 2);
    const enabled = new Set(['writer', 'reader']);
    let dryRunOk = false;
    const dryRunCalls: string[] = [];

    const fx = await open(false, {
      watches: {
        connected: () => true,
        confirmable: botId => {
          if (!enabled.has(botId)) return [];
          return watchBranches(WATCH_CATALOG, watchStore.liveWatches(botId).map(row => row.id)) as ConfirmableSpec[];
        },
        contextSection: botId => {
          if (!enabled.has(botId)) return undefined;
          return {
            watches: watchContextPack(watchStore.watchRows(), botId, {
              connection: 'connected',
              bots: [...enabled],
              catalog: WATCH_CATALOG,
              secrets: {},
              hostBranches: [],
            }) as unknown as Json,
          };
        },
        needsPrepare: action => action === 'watch_create',
        prepareCard: async pending => {
          dryRunCalls.push(pending.id);
          return dryRunOk ? { ok: true } : { ok: false, reason: 'watch_dry_run_failed:source_error' };
        },
        connector: () => () => false,
      },
    });
    try {
      await fx.conversation.saveBot(WRITER);
      await fx.conversation.saveBot({ ...WRITER, id: 'reader', name: 'Reader' });
      await fx.conversation.saveBot({ ...WRITER, id: 'plain', name: 'Plain' });

      // 1. Enabled Bot receives ContextPack.watches and ONLY its own watch IDs in confirmable_action on a work thread.
      const writerThread = await fx.conversation.openThread(WRITER.id, 'watch-w1', 'Watches');
      const tWriter = await fx.conversation.send('w-1', WRITER.id, writerThread, 'Check watches');
      const sWriter = await running(fx, tWriter);
      const writerPack = JSON.parse(String(fx.conversation.bot.core.intent(tWriter)!.execution.payload.instruction).split('\nContextPack:\n')[1]!);
      expect(writerPack.watches).toMatchObject({ connection: 'connected' });
      expect((writerPack.watches.watches as Array<{ id: string }>).map(row => row.id)).toEqual([watchAId]);
      const writerBranches = fx.conversation.bot.snapshot().schemas[tWriter]!.properties!.confirmable_action!.items!.oneOf!;
      const writerPause = writerBranches.find(branch => branch.properties?.action?.const === 'watch_pause');
      expect((writerPause?.properties?.draft as { properties?: { watchId?: { enum?: string[] } } })?.properties?.watchId?.enum).toEqual([watchAId]);

      // 2. Pull watch_create failing prepareCard stages zero Card and records watch_dry_run_failed rejection.
      await sWriter.finish({
        confirmable_action: [{ action: 'watch_create', summary: 'Create EUR/USD watch', draft: { config: cfg } }],
      }, true, 'Checking feed.');
      await ended(fx, tWriter);
      await vi.waitFor(() => expect(dryRunCalls).toHaveLength(1));
      expect(Object.values(fx.conversation.bot.snapshot().cards)).toEqual([]);
      expect(Object.values(fx.conversation.bot.snapshot().pendingCards ?? {})).toEqual([]);
      expect(fx.conversation.bot.snapshot().rejected).toEqual(expect.arrayContaining([
        expect.objectContaining({ reason: 'watch_dry_run_failed:source_error' }),
      ]));

      // 3. Pull watch_create passing prepareCard stages a pending Card.
      dryRunOk = true;
      const tWriter2 = await fx.conversation.send('w-2', WRITER.id, writerThread, 'Retry watch');
      await (await running(fx, tWriter2)).finish({
        confirmable_action: [{ action: 'watch_create', summary: 'Create EUR/USD watch', draft: { config: cfg } }],
      }, true, 'Please confirm.');
      await ended(fx, tWriter2);
      await vi.waitFor(() => expect(Object.values(fx.conversation.bot.snapshot().cards)).toHaveLength(1));
      expect(Object.values(fx.conversation.bot.snapshot().pendingCards ?? {})).toEqual([]);
      expect(Object.values(fx.conversation.bot.snapshot().cards)[0]).toMatchObject({
        state: 'pending',
        action: { action: 'watch_create' },
      });

      // 4. Disabled Bot receives neither ContextPack.watches nor any watch_* branches.
      const plainThread = await fx.conversation.openThread('plain', 'watch-p1', 'Plain work');
      const tPlain = await fx.conversation.send('p-1', 'plain', plainThread, 'Hello');
      await running(fx, tPlain);
      const plainPack = JSON.parse(String(fx.conversation.bot.core.intent(tPlain)!.execution.payload.instruction).split('\nContextPack:\n')[1]!);
      expect(plainPack.watches).toBeUndefined();
      const plainActions = fx.conversation.bot.snapshot().schemas[tPlain]!.properties!.confirmable_action!.items!.oneOf!
        .map(branch => branch.properties?.action?.const);
      expect(plainActions.filter(action => typeof action === 'string' && action.startsWith('watch_'))).toEqual([]);
      await (await running(fx, tPlain)).finish({}, true, 'Hi');
      await ended(fx, tPlain, 'plain');

      // 5. ThreadError('thread_not_found') and TeamModeError('bot_suspended') classify as permanent bot_inactive refusals.
      const classify = (error: unknown) => {
        if (error instanceof ThreadError && (error.code === 'thread_not_found' || error.code === 'thread_closed')) return 'bot_inactive' as const;
        if (error instanceof TeamModeError && error.code === 'bot_suspended') return 'bot_inactive' as const;
        return undefined;
      };
      const controller = createWatchHitController({
        store: watchStore,
        catalog: WATCH_CATALOG,
        host: {
          isBotActive: () => true,
          startBotTurn: async () => { throw new ThreadError('thread_not_found', 'main:writer'); },
          classifyPermanentRefusal: classify,
        },
      });
      await controller.ingestPage('b1', [{
        generation: 1, seq: 1, watchId: watchAId, version: 1, checkedAt: 10, asOf: 10, value: 1.3, previous: 1.1,
      }]);
      expect(watchStore.hits(watchAId)[0]).toMatchObject({ disposition: 'bot_inactive', turnCommitted: true });
      expect(classify(new TeamModeError('bot_suspended', 'suspended'))).toBe('bot_inactive');
    } finally {
      watchStore.close();
    }
  }, 60_000);

  it('recovers persisted pending pull proposals and confirmed unstarted watch cards during Conversation.open after WatchService.prepare() and scopes guidance per Bot (R3, R5, R6)', async () => {
    const account = '0123456789abcdef0123456789abcdef';
    const template: WatchTemplate = { bytes: new TextEncoder().encode('export default {};'), compatibilityDate: '2026-11-25' };
    const digest = await watchTemplateDigest(template.bytes);
    const cfg = {
      title: 'EUR/USD above 1.2',
      source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } },
      condition: { op: 'gt' as const, value: 1.2 },
      every: 'release' as const,
      window: 'source' as const,
      sustain: 1,
      cooldown: '1d' as const,
    };
    const hex = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
    const jsonResp = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

    const secrets = new InMemorySecretStore<string>();
    const workerWatches = new Map<string, { version: number; state: string }>();
    let bindingId = '';
    let inboxKeyHash = '';
    let adminKeyHash = '';
    const workerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const auth = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      const hashHex = await hex(auth);
      if (url.pathname.startsWith('/v1/watches/')) {
        if (hashHex !== adminKeyHash) return jsonResp({ error: 'unauthorized', message: 'no' }, 401);
        const watchId = url.pathname.split('/').pop()!;
        const put = JSON.parse(String(init!.body)) as { version: number; state: string };
        workerWatches.set(watchId, put);
        return jsonResp({ watchId, version: put.version, state: put.state, health: 'ok', lastCheckedAt: 1, nextCheckAt: null, lastValue: 1.2, lastAsOf: 1, lastError: null, pendingHits: 0 });
      }
      if (hashHex !== inboxKeyHash) return jsonResp({ error: 'unauthorized', message: 'no' }, 401);
      if (url.pathname === '/v1/status') {
        return jsonResp({ inboxProtocol: 1, templateDigest: digest, bindingId, generation: 1, day: '2026-12-04', usage: { checks: 0, rowWrites: 0, alarms: 0 }, watches: [] });
      }
      if (url.pathname === '/v1/inbox') {
        return jsonResp({ inboxProtocol: 1, bindingId, generation: 1, hits: [], latestSeq: 0 });
      }
      if (url.pathname === '/v1/dry-run') {
        return jsonResp({ ok: true, value: 1.23, asOf: 1_764_806_400_000, checkedAt: 1_764_850_000_000, satisfied: true, nextCheckAt: null });
      }
      return jsonResp({ error: 'not_found', message: 'no' }, 404);
    };
    const fakeCfRunner = {
      connectWorker: async (input: { bindingId: string; scriptName: string; secrets: Record<string, string> }) => {
        bindingId = input.bindingId;
        inboxKeyHash = input.secrets.BYOK_WATCH_INBOX_KEY_SHA256!;
        adminKeyHash = input.secrets.BYOK_WATCH_ADMIN_KEY_SHA256!;
        return { url: `https://${input.scriptName}.acme.workers.dev` };
      },
      upgradeWorker: async () => {},
      putSecret: async () => {},
      deleteSecret: async () => {},
    };
    const custody = async (request: unknown) => {
      const checked = parseCloudflareCustodyRequest(JSON.parse(JSON.stringify(request)));
      return runCloudflareCustody(checked, {
        secrets: secrets.scope(WATCH_CREDENTIAL_NAMESPACE), template, sourceSecrets: [], cf: fakeCfRunner, fetch: workerFetch,
      }) as never;
    };
    const fakeCfCmd = { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({ authenticated: true, email: "a@b.c", accounts: [] }))'] };
    const watchAdapter = (watches: WatchService): ConversationWatches => ({
      connected: () => watches.connected(),
      confirmable: botId => watches.confirmable(botId),
      contextSection: botId => watches.contextSection(botId),
      extraInstruction: botId => watches.guidance(botId),
      validateDraft: (action, draft, botId, openCards) => watches.validateDraft(action, draft, botId, openCards),
      needsPrepare: (action, draft) => watches.needsPrepare(action, draft),
      prepareCard: (card, signal) => watches.prepareCard(card, signal),
      connector: port => watches.connector(port),
    });
    let activeWatches: WatchService | undefined;
    const delegateWatches: ConversationWatches = {
      connected: () => activeWatches?.connected() ?? false,
      confirmable: botId => activeWatches?.confirmable(botId) ?? [],
      contextSection: botId => activeWatches?.contextSection(botId),
      extraInstruction: botId => activeWatches?.guidance(botId),
      validateDraft: (action, draft, botId, openCards) => activeWatches?.validateDraft(action, draft, botId, openCards),
      needsPrepare: (action, draft) => activeWatches?.needsPrepare(action, draft) ?? false,
      prepareCard: (card, signal) => activeWatches!.prepareCard(card, signal),
      connector: port => (card, signal) => activeWatches?.connector(port)(card, signal) ?? false,
    };

    // Boot 1: open Conversation with delegate watches, connect WatchService, verify R5 per-Bot guidance, seed crash state.
    const fx = await open(false, { watches: delegateWatches });
    const watchDb = path.join(fx.root, 'host', 'watch.sqlite');
    const bindingStore = watchBindingStore(watchBindingFile(fx.root));
    const watches1 = await WatchService.create({
      store: bindingStore, dbPath: watchDb, binding: await bindingStore.read(), template, catalog: WATCH_CATALOG,
      custody, cf: () => fakeCfCmd, changed: () => {}, fetch: workerFetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    activeWatches = watches1;
    await watches1.prepare({ enabledBots: () => [WRITER.id] });
    await watches1.bind({
      startBotTurn: ({ botId, key, request, authority }) =>
        fx.conversation.bot.input(key, request, { threadId: fx.conversation.bot.mainThreadId(botId), authority, coalesce: false }),
      isBotActive: () => true,
      mainThreadId: botId => fx.conversation.bot.mainThreadId(botId),
      enabledBots: () => [WRITER.id],
      offerChanged: () => fx.conversation.offerChanged(),
    });
    await watches1.connect(account);
    await fx.conversation.saveBot(WRITER);
    await fx.conversation.saveBot({ ...WRITER, id: 'plain', name: 'Plain' });

    // R5: per-Bot guidance injected ONLY on enabled Bot WRITER and NOT on disabled Bot 'plain'.
    const tW = await fx.conversation.send('r5-w', WRITER.id, mainThreadId(WRITER.id), 'Hi');
    await running(fx, tW);
    expect(String(fx.conversation.bot.core.intent(tW)!.execution.payload.instruction)).toContain(watchPromptGuidance('connected'));
    await (await running(fx, tW)).finish({}, true, 'Ok');
    await ended(fx, tW);

    const tP = await fx.conversation.send('r5-p', 'plain', mainThreadId('plain'), 'Hi');
    await running(fx, tP);
    expect(String(fx.conversation.bot.core.intent(tP)!.execution.payload.instruction)).not.toContain('watch_create');
    await (await running(fx, tP)).finish({}, true, 'Ok');
    await ended(fx, tP, 'plain');

    // Seed a crash state in the ledger right before restart:
    // 1) an unrecovered pull PendingCard awaiting dry-run; 2) a confirmed unstarted watch_create Card.
    const workThread = await fx.conversation.openThread(WRITER.id, 'r3-work', 'Restart work');
    const seedTurn = await fx.conversation.send('r3-seed', WRITER.id, workThread, 'Seed');
    await (await running(fx, seedTurn)).finish({}, true, 'Seeded');
    await ended(fx, seedTurn);
    fx.conversation.bot.ledger.transaction(s => {
      const st = stateOf(s.application);
      (st.pendingCards ??= {})['r3-pending-pull'] = {
        id: 'r3-pending-pull', turnId: seedTurn, botId: WRITER.id, threadId: workThread, taskId: 'r3-task-1',
        action: { action: 'watch_create', summary: 'Recovered pull watch', draft: { config: cfg } as unknown as Json },
        createdAt: Date.now(),
      };
      const watchCreateSpec = watches1.confirmable(WRITER.id).find(spec => spec.action === 'watch_create')!;
      st.cards['r3-confirmed-unstarted'] = {
        id: 'r3-confirmed-unstarted', turnId: seedTurn,
        action: { action: 'watch_create', summary: 'Recovered confirmed watch', draft: { config: { ...cfg, title: 'Confirmed watch' } } as unknown as Json },
        state: 'confirmed', expiresAt: Date.now() + 86_400_000,
        decidedAt: Date.now(), actionDigest: confirmableActionDigest(watchCreateSpec), target: NO_ACCOUNT_TARGET,
      };
    });
    await fx.conversation.close();
    await watches1.close();

    // Boot 2 (Restart): prepare() BEFORE Conversation.open() / bot.recover() BEFORE watches2.bind()!
    const watches2 = await WatchService.create({
      store: bindingStore, dbPath: watchDb, binding: await bindingStore.read(), template, catalog: WATCH_CATALOG,
      custody, cf: () => fakeCfCmd, changed: () => {}, fetch: workerFetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    try {
      await watches2.prepare({ enabledBots: () => [WRITER.id] });
      // Conversation.open calls bot.recover() BEFORE watches2.bind()!
      fx.conversation = await openConversation(fx, false, { watches: watchAdapter(watches2) });

      // Both persisted cards must have recovered cleanly WITHOUT watch_not_enabled or "no longer offers watch_create"!
      expect(fx.conversation.bot.snapshot().pendingCards).toBeUndefined();
      expect(fx.conversation.bot.snapshot().cards['r3-pending-pull']).toMatchObject({ state: 'pending' });
      expect(watches2.previewCard(fx.conversation.bot.snapshot().cards['r3-pending-pull']!)).toMatchObject({
        kind: 'watch', action: 'watch_create', preview: expect.objectContaining({ value: 1.23 }),
      });
      await vi.waitFor(() => expect(fx.conversation.bot.snapshot().cards['r3-confirmed-unstarted']?.conclusion).toBe('succeeded'), { timeout: 10_000 });
      const createdId = newWatchId('r3-confirmed-unstarted');
      expect(workerWatches.get(createdId)).toMatchObject({ version: 1, state: 'active' });
      expect(watches2.watchRows(WRITER.id).map(row => row.id)).toEqual([createdId]);

      await watches2.bind({
        startBotTurn: ({ botId, key, request, authority }) =>
          fx.conversation.bot.input(key, request, { threadId: fx.conversation.bot.mainThreadId(botId), authority, coalesce: false }),
        isBotActive: () => true,
        mainThreadId: botId => fx.conversation.bot.mainThreadId(botId),
        enabledBots: () => [WRITER.id],
        offerChanged: () => fx.conversation.offerChanged(),
      });
    } finally {
      await watches2.close();
    }
  }, 60_000);

  it('delivers distinct watch hit groups to a real busy coalescing BotCollaboration with zero loss and dedupes interrupted replay (R1)', async () => {
    const fx = await open();
    const watchA = '1'.repeat(64);
    const watchB = '2'.repeat(64);
    const cfg = {
      title: 'EUR/USD above 1.2',
      source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } },
      condition: { op: 'gt' as const, value: 1.2 },
      every: 'release' as const,
      window: 'source' as const,
      sustain: 1,
      cooldown: '1d' as const,
    };
    const watchStore = new WatchPluginStore(':memory:');
    const ledger = new HostLedger(path.join(fx.root, 'host', 'coalesce-r1.sqlite'), 'r1-tenant', botLedgerOptions);
    const botId = fx.execution.payload.agentRef.agentId;
    const bot = new BotCollaboration(fx.server, ledger, {
      botId,
      execution: fx.execution,
      models: { default: fx.execution },
      providers: DEFAULT_PROVIDERS,
      runtime: fx.runtime,
      connector: { start: () => {} },
      coalesce: {},
      dreaming: false,
    });
    try {
      watchStore.applyWatchWrite(botId, { watchId: watchA, version: 1, config: cfg, state: 'active' }, 1);
      watchStore.applyWatchWrite(botId, { watchId: watchB, version: 1, config: { ...cfg, title: 'Watch B' }, state: 'active' }, 2);

      // Keep main busy with an open owner Turn and an open coalesced owner batch.
      const busyTurn = await bot.input('owner-busy', 'Long owner task', { threadId: bot.mainThreadId(botId) });
      expect(bot.snapshot().turns[busyTurn]?.conclusion).toBeUndefined();
      const openBatchId = await bot.input('owner-queued', 'Queued while busy', { threadId: bot.mainThreadId(botId) });
      expect(bot.snapshot().inputBatches?.[openBatchId]?.state).toBe('open');

      // Inject a crash AFTER bot.input succeeds on the 2nd watch group BEFORE commitTurnGroup runs.
      let calls = 0;
      let crashSecond = true;
      const controller = createWatchHitController({
        store: watchStore,
        catalog: WATCH_CATALOG,
        host: {
          isBotActive: () => true,
          startBotTurn: async ({ botId, key, request, authority }) => {
            calls += 1;
            const turnId = await bot.input(key, request, { threadId: bot.mainThreadId(botId), authority, coalesce: false });
            if (crashSecond && calls === 2) {
              crashSecond = false;
              throw new Error('SIMULATED_CRASH_BEFORE_LOCAL_COMMIT');
            }
            return turnId;
          },
        },
      });

      await expect(controller.ingestPage('b1', [
        { generation: 1, seq: 1, watchId: watchA, version: 1, checkedAt: 100, asOf: 100, value: 1.25, previous: 1.19 },
        { generation: 1, seq: 2, watchId: watchB, version: 1, checkedAt: 101, asOf: 101, value: 1.30, previous: 1.19 },
      ])).rejects.toThrow('SIMULATED_CRASH_BEFORE_LOCAL_COMMIT');
      expect(watchStore.pendingTurnGroups()).toHaveLength(1);

      // Restart recovery replays the uncommitted 2nd group idempotently and commits the exact same durable Turn id.
      expect(await controller.recover()).toBe(1);
      expect(watchStore.pendingTurnGroups()).toEqual([]);
      const hitA = watchStore.hits(watchA)[0]!;
      const hitB = watchStore.hits(watchB)[0]!;
      expect(hitA).toMatchObject({ disposition: 'turn', turnCommitted: true });
      expect(hitB).toMatchObject({ disposition: 'turn', turnCommitted: true });
      expect(hitA.turnId).toBeDefined();
      expect(hitB.turnId).toBeDefined();
      expect(hitA.turnId).not.toBe(hitB.turnId);
      expect(bot.snapshot().turns[hitA.turnId!]).toMatchObject({ id: hitA.turnId, authority: 'bot' });
      expect(bot.snapshot().turns[hitB.turnId!]).toMatchObject({ id: hitB.turnId, authority: 'bot' });
      expect(bot.snapshot().inputBatches?.[openBatchId]).toMatchObject({ state: 'sealed', sealReason: 'boundary' });
    } finally {
      await bot.close();
      ledger.close();
      watchStore.close();
    }
  }, 60_000);

  it('fails closed during restart recovery when the Worker templateDigest mismatches (upgrade_needed), refusing both dry-run and confirmed writes (F3)', async () => {
    const account = '0123456789abcdef0123456789abcdef';
    const template: WatchTemplate = { bytes: new TextEncoder().encode('export default {};'), compatibilityDate: '2026-11-25' };
    const digest = await watchTemplateDigest(template.bytes);
    const mismatchedDigest = 'f'.repeat(64);
    const cfg = {
      title: 'EUR/USD above 1.2',
      source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } },
      condition: { op: 'gt' as const, value: 1.2 },
      every: 'release' as const,
      window: 'source' as const,
      sustain: 1,
      cooldown: '1d' as const,
    };
    const hex = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
    const jsonResp = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

    const secrets = new InMemorySecretStore<string>();
    const workerWrites: string[] = [];
    let dryRunCalls = 0;
    let servedDigest = digest;
    let bindingId = '';
    let inboxKeyHash = '';
    let adminKeyHash = '';
    const workerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const auth = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      const hashHex = await hex(auth);
      if (url.pathname.startsWith('/v1/watches/')) {
        if (hashHex !== adminKeyHash) return jsonResp({ error: 'unauthorized', message: 'no' }, 401);
        const watchId = url.pathname.split('/').pop()!;
        workerWrites.push(watchId);
        return jsonResp({ watchId, version: 1, state: 'active', health: 'ok', lastCheckedAt: 1, nextCheckAt: null, lastValue: 1.2, lastAsOf: 1, lastError: null, pendingHits: 0 });
      }
      if (hashHex !== inboxKeyHash) return jsonResp({ error: 'unauthorized', message: 'no' }, 401);
      if (url.pathname === '/v1/status') {
        return jsonResp({ inboxProtocol: 1, templateDigest: servedDigest, bindingId, generation: 1, day: '2026-12-04', usage: { checks: 0, rowWrites: 0, alarms: 0 }, watches: [] });
      }
      if (url.pathname === '/v1/inbox') {
        return jsonResp({ inboxProtocol: 1, bindingId, generation: 1, hits: [], latestSeq: 0 });
      }
      if (url.pathname === '/v1/dry-run') {
        dryRunCalls += 1;
        return jsonResp({ ok: true, value: 1.23, asOf: 1_764_806_400_000, checkedAt: 1_764_850_000_000, satisfied: true, nextCheckAt: null });
      }
      return jsonResp({ error: 'not_found', message: 'no' }, 404);
    };
    const fakeCfRunner = {
      connectWorker: async (input: { bindingId: string; scriptName: string; secrets: Record<string, string> }) => {
        bindingId = input.bindingId;
        inboxKeyHash = input.secrets.BYOK_WATCH_INBOX_KEY_SHA256!;
        adminKeyHash = input.secrets.BYOK_WATCH_ADMIN_KEY_SHA256!;
        return { url: `https://${input.scriptName}.acme.workers.dev` };
      },
      upgradeWorker: async () => {},
      putSecret: async () => {},
      deleteSecret: async () => {},
    };
    const custody = async (request: unknown) => {
      const checked = parseCloudflareCustodyRequest(JSON.parse(JSON.stringify(request)));
      return runCloudflareCustody(checked, {
        secrets: secrets.scope(WATCH_CREDENTIAL_NAMESPACE), template, sourceSecrets: [], cf: fakeCfRunner, fetch: workerFetch,
      }) as never;
    };
    const fakeCfCmd = { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({ authenticated: true, email: "a@b.c", accounts: [] }))'] };
    const watchAdapter = (watches: WatchService): ConversationWatches => ({
      connected: () => watches.connected(),
      confirmable: botId => watches.confirmable(botId),
      contextSection: botId => watches.contextSection(botId),
      extraInstruction: botId => watches.guidance(botId),
      validateDraft: (action, draft, botId, openCards) => watches.validateDraft(action, draft, botId, openCards),
      needsPrepare: (action, draft) => watches.needsPrepare(action, draft),
      prepareCard: (card, signal) => watches.prepareCard(card, signal),
      connector: port => watches.connector(port),
    });

    // Boot 1: connect matching Worker and seed persisted pull PendingCard + confirmed unstarted watch_create Card.
    const fx = await open();
    const watchDb = path.join(fx.root, 'host', 'watch.sqlite');
    const bindingStore = watchBindingStore(watchBindingFile(fx.root));
    const watches1 = await WatchService.create({
      store: bindingStore, dbPath: watchDb, binding: await bindingStore.read(), template, catalog: WATCH_CATALOG,
      custody, cf: () => fakeCfCmd, changed: () => {}, fetch: workerFetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches1.bind({
      startBotTurn: ({ botId, key, request, authority }) =>
        fx.conversation.bot.input(key, request, { threadId: fx.conversation.bot.mainThreadId(botId), authority, coalesce: false }),
      isBotActive: () => true,
      mainThreadId: botId => fx.conversation.bot.mainThreadId(botId),
      enabledBots: () => [WRITER.id],
      offerChanged: () => fx.conversation.offerChanged(),
    });
    await watches1.connect(account);
    await fx.conversation.saveBot(WRITER);

    const workThread = await fx.conversation.openThread(WRITER.id, 'f3-work', 'Upgrade gate');
    const seedTurn = await fx.conversation.send('f3-seed', WRITER.id, workThread, 'Seed');
    await (await running(fx, seedTurn)).finish({}, true, 'Seeded');
    await ended(fx, seedTurn);
    fx.conversation.bot.ledger.transaction(s => {
      const st = stateOf(s.application);
      (st.pendingCards ??= {})['f3-pending-pull'] = {
        id: 'f3-pending-pull', turnId: seedTurn, botId: WRITER.id, threadId: workThread, taskId: 'f3-task-1',
        action: { action: 'watch_create', summary: 'Pull watch on old worker', draft: { config: cfg } as unknown as Json },
        createdAt: Date.now(),
      };
      const watchCreateSpec = watches1.confirmable(WRITER.id).find(spec => spec.action === 'watch_create')!;
      st.cards['f3-confirmed-unstarted'] = {
        id: 'f3-confirmed-unstarted', turnId: seedTurn,
        action: { action: 'watch_create', summary: 'Confirmed watch on old worker', draft: { config: { ...cfg, title: 'Confirmed watch' } } as unknown as Json },
        state: 'confirmed', expiresAt: Date.now() + 86_400_000,
        decidedAt: Date.now(), actionDigest: confirmableActionDigest(watchCreateSpec), target: NO_ACCOUNT_TARGET,
      };
    });
    await fx.conversation.close();
    await watches1.close();

    // Boot 2: app upgraded (templateDigest no longer matches Worker's servedDigest!).
    servedDigest = mismatchedDigest;
    const watches2 = await WatchService.create({
      store: bindingStore, dbPath: watchDb, binding: await bindingStore.read(), template, catalog: WATCH_CATALOG,
      custody, cf: () => fakeCfCmd, changed: () => {}, fetch: workerFetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    try {
      await watches2.prepare({ enabledBots: () => [WRITER.id] });
      expect(watches2.facts().connection).toBe('upgrade_needed');
      expect(watches2.connected()).toBe(false);

      fx.conversation = await openConversation(fx, false, { watches: watchAdapter(watches2) });

      // Neither persisted card may touch the mismatched Worker!
      expect(dryRunCalls).toBe(0);
      expect(workerWrites).toEqual([]);
      expect(fx.conversation.bot.snapshot().pendingCards).toBeUndefined();
      expect(fx.conversation.bot.snapshot().cards['f3-pending-pull']).toBeUndefined();
      await vi.waitFor(() => expect(fx.conversation.bot.snapshot().cards['f3-confirmed-unstarted']?.conclusion).toBe('failed'));
      expect(workerWrites).toEqual([]);
      expect(watches2.watchRows(WRITER.id)).toEqual([]);
    } finally {
      await watches2.close();
    }
  }, 60_000);

  it('refuses Topology L -> H Switch Export while the watch plugin holds live watches, uncommitted hits, checking dry-runs, or pending writes, and succeeds once clean (R4)', async () => {
    const account = '0123456789abcdef0123456789abcdef';
    const template: WatchTemplate = { bytes: new TextEncoder().encode('export default {};'), compatibilityDate: '2026-11-25' };
    const digest = await watchTemplateDigest(template.bytes);
    const cfg = {
      title: 'EUR/USD above 1.2',
      source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } },
      condition: { op: 'gt' as const, value: 1.2 },
      every: 'release' as const,
      window: 'source' as const,
      sustain: 1,
      cooldown: '1d' as const,
    };
    const fakeCfCmd = { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({ authenticated: true, email: "a@b.c", accounts: [] }))'] };
    const bindingStore = watchBindingStore(path.join(os.tmpdir(), `switch-export-watch-${randomUUID()}.json`));
    const watches = await WatchService.create({
      store: bindingStore, dbPath: ':memory:', binding: null, template, catalog: WATCH_CATALOG,
      custody: async () => ({ sources: {} }) as never, cf: () => fakeCfCmd, changed: () => {},
      fetch: async () => new Response(JSON.stringify({
        inboxProtocol: 1, templateDigest: digest, bindingId: account.slice(0, 8), generation: 1, day: '2026-12-04',
        usage: { checks: 0, rowWrites: 0, alarms: 0 }, watches: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const fx = await open(false, {
      watches: {
        connected: () => watches.connected(),
        confirmable: botId => watches.confirmable(botId),
        switchExportRefusal: () => watches.switchExportRefusal(),
        connector: port => watches.connector(port),
      },
    });
    try {
      const deviceId = fx.execution.payload.agentRef.agentId === 'host' ? fx.execution.deviceId : 'test-device';
      await fx.conversation.bot.freezeForSwitch(deviceId, 0);
      await fx.conversation.bot.drainForSwitch(deviceId, { cancel: true });

      const watchId = newWatchId('r4-switch');
      // 1. Live watch blocks exportForSwitch.
      watches.watchStore.applyWatchWrite(WRITER.id, { watchId, version: 1, config: cfg, state: 'active' }, 1);
      await expect(fx.conversation.bot.exportForSwitch([{ deviceId, expectedRevision: 1 }]))
        .rejects.toMatchObject({ reason: 'open_work', message: expect.stringContaining('watch_topology_unsupported') });

      // 2. Pending uncommitted hit blocks exportForSwitch even after watch is removed.
      watches.watchStore.putPendingWrite({
        watchId, botId: WRITER.id, action: 'watch_remove', version: 1, config: cfg, targetState: 'removed', createdAt: 2,
      });
      watches.watchStore.recordInboxPage('b1', [
        { generation: 1, seq: 1, watchId, version: 1, checkedAt: 3, asOf: 3, value: 1.3, previous: 1.1 },
      ], { catalog: WATCH_CATALOG, isBotActive: () => true, now: 3 });
      watches.watchStore.applyWatchWrite(WRITER.id, { watchId, version: 1, config: cfg, state: 'removed' }, 4);
      await expect(fx.conversation.bot.exportForSwitch([{ deviceId, expectedRevision: 1 }]))
        .rejects.toMatchObject({ reason: 'open_work', message: expect.stringContaining('pending watch hits') });

      // Complete pending write -> hit becomes terminal 'removed' (turn_committed = 1).
      watches.watchStore.completePendingWrite(watchId, { catalog: WATCH_CATALOG, isBotActive: () => true, now: 5 });

      // 3. Checking dry-run blocks exportForSwitch.
      watches.watchStore.putWatchCheck({
        checkId: 'chk-1', botId: WRITER.id, action: 'watch_create', watchId: newWatchId('r4-chk'), version: 1,
        config: cfg, targetState: 'active', status: 'checking', createdAt: 6, updatedAt: 6,
      });
      await expect(fx.conversation.bot.exportForSwitch([{ deviceId, expectedRevision: 1 }]))
        .rejects.toMatchObject({ reason: 'open_work', message: expect.stringContaining('pending watch dry-run checks') });
      watches.watchStore.updateWatchCheck('chk-1', { status: 'failed', errorCode: 'cancelled', updatedAt: 7 });

      // 4. Pending config write blocks exportForSwitch.
      watches.watchStore.putPendingWrite({
        watchId: newWatchId('r4-pw'), botId: WRITER.id, action: 'watch_create', version: 1, config: cfg, targetState: 'active', createdAt: 8,
      });
      await expect(fx.conversation.bot.exportForSwitch([{ deviceId, expectedRevision: 1 }]))
        .rejects.toMatchObject({ reason: 'open_work', message: expect.stringContaining('pending watch config writes') });
      watches.watchStore.clearPendingWrite(newWatchId('r4-pw'), { catalog: WATCH_CATALOG, isBotActive: () => true, now: 9 });

      // 5. Once clean, exportForSwitch succeeds!
      const exported = await fx.conversation.bot.exportForSwitch([{ deviceId, expectedRevision: 1 }]);
      expect(exported.manifest.digest).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await watches.close();
    }
  }, 60_000);

  it('bundles and typechecks desktop Host composition, domains, conversation, cards, and standing-rules modules cleanly when @byok-sdk/watch-worker is absent (F4, R5, GK-004)', async () => {
    const esbuild = await import('esbuild');
    const hostRoot = path.resolve(import.meta.dirname, '..');
    const appDir = path.resolve(hostRoot, '../..');
    const repoRoot = path.resolve(appDir, '../..');
    const entryFiles = [
      'compose.ts',
      'domains.ts',
      'k8/domain.ts',
      'k8/conversation.ts',
      'conversation/service.ts',
      'conversation/cards.ts',
      'rules/service.ts',
    ];
    const forbiddenImports: string[] = [];
    const result = await esbuild.build({
      entryPoints: entryFiles.map(file => path.join(hostRoot, file)),
      outdir: path.join(os.tmpdir(), 'desktop-no-watch-check'),
      bundle: true,
      write: false,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      plugins: [{
        name: 'forbid-watch-plugin',
        setup(build) {
          build.onResolve({ filter: /watch-worker|(?:^|\/)watch\// }, args => {
            forbiddenImports.push(`${args.importer} -> ${args.path}`);
            return { errors: [{ text: `Forbidden watch dependency from core desktop Host: ${args.path}` }] };
          });
        },
      }],
    });
    expect(forbiddenImports).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.outputFiles.length).toBeGreaterThanOrEqual(7);

    // GK-004: real TypeScript compilation check (`tsc --noEmit`) across all 7 entries with @byok-sdk/watch-worker,
    // src/watch, and src/host/watch physically removed from a temp copy outside the repo tree.
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'desktop-no-watch-tsc-'));
    onTestFinished(() => rm(tmp, { recursive: true, force: true }));
    await copyFile(path.join(repoRoot, 'tsconfig.json'), path.join(tmp, 'tsconfig.json'));
    const tmpApp = path.join(tmp, 'examples/desktop-bot-app');
    await mkdir(path.join(tmpApp, 'nsh-app'), { recursive: true });
    await cp(path.join(appDir, 'src'), path.join(tmpApp, 'src'), { recursive: true });
    await rm(path.join(tmpApp, 'src/watch'), { recursive: true, force: true });
    await rm(path.join(tmpApp, 'src/host/watch'), { recursive: true, force: true });
    await copyFile(path.join(appDir, 'nsh-app/nsh.json'), path.join(tmpApp, 'nsh-app/nsh.json'));
    for (const file of ['brand.config.ts', 'tsconfig.json', 'package.json']) {
      await copyFile(path.join(appDir, file), path.join(tmpApp, file));
    }
    const nm = path.join(tmp, 'node_modules');
    await mkdir(path.join(nm, '@byok-sdk'), { recursive: true });
    const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
    for (const dir of [path.join(repoRoot, 'node_modules'), path.join(appDir, 'node_modules')]) {
      const entries = await readdir(dir).catch(() => [] as string[]);
      for (const entry of entries) {
        if (entry === '@byok-sdk' || entry === '.bin' || entry === '.bun') continue;
        const dst = path.join(nm, entry);
        await symlink(path.join(dir, entry), dst, symlinkType).catch(() => {});
      }
      const scopeDir = path.join(dir, '@byok-sdk');
      const scopedPkgs = await readdir(scopeDir).catch(() => [] as string[]);
      for (const pkg of scopedPkgs) {
        if (pkg === 'watch-worker') continue;
        const dst = path.join(nm, '@byok-sdk', pkg);
        await symlink(path.join(scopeDir, pkg), dst, symlinkType).catch(() => {});
      }
    }
    const noWatchTsconfig = path.join(tmpApp, 'tsconfig.no-watch.json');
    await writeFile(noWatchTsconfig, JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: { noEmit: true },
      files: entryFiles.map(file => `src/host/${file}`),
      include: [],
    }, null, 2));
    const tscEntry = path.join(repoRoot, 'node_modules/typescript/bin/tsc');
    const output = execFileSync(process.execPath, [tscEntry, '-p', noWatchTsconfig], { encoding: 'utf8' });
    expect(output).toBe('');
  }, 60_000);

  it('settles pre-existing checking watch_checks rows on early prepareCard rejection and bind() orphan sweep so Switch Export succeeds (W-004)', async () => {
    const account = '0123456789abcdef0123456789abcdef';
    const template: WatchTemplate = { bytes: new TextEncoder().encode('export default {};'), compatibilityDate: '2026-11-25' };
    const matchingDigest = await watchTemplateDigest(template.bytes);
    const mismatchedDigest = 'f'.repeat(64);
    let servedDigest = matchingDigest;
    const cfg = {
      title: 'EUR/USD above 1.2',
      source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } },
      condition: { op: 'gt' as const, value: 1.2 },
      every: 'release' as const,
      window: 'source' as const,
      sustain: 1,
      cooldown: '1d' as const,
    };
    const fakeCfCmd = { command: process.execPath, args: ['-e', 'console.log(JSON.stringify({ authenticated: true, email: "a@b.c", accounts: [] }))'] };
    const storeRoot = await mkdtemp(path.join(os.tmpdir(), 'w004-orphan-check-'));
    onTestFinished(() => rm(storeRoot, { recursive: true, force: true }));
    const watchDb = path.join(storeRoot, 'watch.sqlite');
    const bindingStore = watchBindingStore(watchBindingFile(storeRoot));
    let connectedBindingId = '';
    const workerFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/status') {
        return new Response(JSON.stringify({
          inboxProtocol: 1, templateDigest: servedDigest, bindingId: connectedBindingId, generation: 1, day: '2026-12-04',
          usage: { checks: 0, rowWrites: 0, alarms: 0 }, watches: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.pathname === '/v1/inbox') {
        return new Response(JSON.stringify({
          inboxProtocol: 1, bindingId: connectedBindingId, generation: 1, after: 0, hits: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected Worker fetch: ${url.pathname}`);
    };
    const custody = async (request: { op: string; bindingId?: string }) => {
      if (request.op === 'status') return { sources: {} };
      if (request.op === 'connect') {
        connectedBindingId = request.bindingId!;
        return { url: `https://byok-watch-${connectedBindingId}.test.workers.dev`, scriptName: `byok-watch-${connectedBindingId}`, generation: 1 };
      }
      throw new Error(`Unexpected custody op: ${request.op}`);
    };

    const fx = await open(false);
    const watches1 = await WatchService.create({
      store: bindingStore, dbPath: watchDb, binding: null, template, catalog: WATCH_CATALOG,
      custody: custody as never, cf: () => fakeCfCmd, changed: () => {}, fetch: workerFetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    await watches1.bind({
      startBotTurn: ({ botId, key, request, authority }) =>
        fx.conversation.bot.input(key, request, { threadId: fx.conversation.bot.mainThreadId(botId), authority, coalesce: false }),
      isBotActive: () => true,
      mainThreadId: botId => fx.conversation.bot.mainThreadId(botId),
      enabledBots: () => [WRITER.id],
      offerChanged: () => fx.conversation.offerChanged(),
    });
    await watches1.connect(account);
    await fx.conversation.saveBot(WRITER);
    const workThread = await fx.conversation.openThread(WRITER.id, 'w004-work', 'Interrupted dry-run');
    const seedTurn = await fx.conversation.send('w004-seed', WRITER.id, workThread, 'Seed');
    await (await running(fx, seedTurn)).finish({}, true, 'Seeded');
    await ended(fx, seedTurn);

    // Seed crash state: (1) persisted PendingCard + pre-existing 'checking' watch_checks row, AND (2) orphaned 'checking' row with no PendingCard.
    fx.conversation.bot.ledger.transaction(s => {
      const st = stateOf(s.application);
      (st.pendingCards ??= {})['w004-pending-pull'] = {
        id: 'w004-pending-pull', turnId: seedTurn, botId: WRITER.id, threadId: workThread, taskId: 'w004-task-1',
        action: { action: 'watch_create', summary: 'Pull watch interrupted mid-check', draft: { config: cfg } as unknown as Json },
        createdAt: Date.now(),
      };
    });
    watches1.watchStore.putWatchCheck({
      checkId: 'w004-pending-pull', botId: WRITER.id, action: 'watch_create', watchId: newWatchId('w004-pending-pull'), version: 1,
      config: cfg, targetState: 'active', status: 'checking', cardId: 'w004-pending-pull', createdAt: 10, updatedAt: 10,
    });
    watches1.watchStore.putWatchCheck({
      checkId: 'w004-orphan-chk', botId: WRITER.id, action: 'watch_create', watchId: newWatchId('w004-orphan-chk'), version: 1,
      config: cfg, targetState: 'active', status: 'checking', cardId: 'w004-orphan-chk', createdAt: 11, updatedAt: 11,
    });
    await fx.conversation.close();
    await watches1.close();

    // Boot 2 against mismatched Worker ('upgrade_needed'): prepareCard rejects w004-pending-pull early & bind() sweeps w004-orphan-chk!
    servedDigest = mismatchedDigest;
    const watches2 = await WatchService.create({
      store: bindingStore, dbPath: watchDb, binding: await bindingStore.read(), template, catalog: WATCH_CATALOG,
      custody: custody as never, cf: () => fakeCfCmd, changed: () => {}, fetch: workerFetch,
      openDoorbell: () => ({ addEventListener: () => {}, close: () => {} }),
    });
    try {
      const adapter = (service: WatchService): ConversationWatches => ({
        connected: () => service.connected(),
        confirmable: botId => service.confirmable(botId),
        needsPrepare: (action, draft) => service.needsPrepare(action, draft),
        prepareCard: (pending, signal) => service.prepareCard(pending, signal),
        validateDraft: (action, draft, botId, openCards) => service.validateDraft(action, draft, botId, openCards),
        switchExportRefusal: () => service.switchExportRefusal(),
        connector: port => service.connector(port),
      });
      await watches2.prepare({ enabledBots: () => [WRITER.id] });
      expect(watches2.facts().connection).toBe('upgrade_needed');
      fx.conversation = await openConversation(fx, false, { watches: adapter(watches2) });
      await watches2.bind({
        startBotTurn: ({ botId, key, request, authority }) =>
          fx.conversation.bot.input(key, request, { threadId: fx.conversation.bot.mainThreadId(botId), authority, coalesce: false }),
        isBotActive: () => true,
        mainThreadId: botId => fx.conversation.bot.mainThreadId(botId),
        enabledBots: () => [WRITER.id],
        openCards: () => {
          const snap = fx.conversation.bot.snapshot();
          return [
            ...Object.values(snap.cards)
              .filter(c => c.state === 'pending' || (c.state === 'confirmed' && c.conclusion === undefined))
              .map(c => ({ id: c.id, botId: snap.turns[c.turnId]?.botId ?? '', action: c.action.action, draft: c.action.draft })),
            ...Object.values(snap.pendingCards ?? {})
              .map(p => ({ id: p.id, botId: p.botId, action: p.action.action, draft: p.action.draft })),
          ];
        },
        offerChanged: () => fx.conversation.offerChanged(),
      });

      // Both 'checking' rows are now 'failed'; PendingCard was removed; Switch Export succeeds cleanly!
      expect(fx.conversation.bot.snapshot().pendingCards).toBeUndefined();
      expect(watches2.watchStore.watchCheck('w004-pending-pull')).toMatchObject({ status: 'failed', errorCode: 'watch_upgrade_needed' });
      expect(watches2.watchStore.watchCheck('w004-orphan-chk')).toMatchObject({ status: 'failed', errorCode: 'watch_check_interrupted' });
      expect(watches2.watchStore.watchChecks('checking')).toEqual([]);
      expect(watches2.switchExportRefusal()).toBeUndefined();

      const deviceId = fx.execution.payload.agentRef.agentId === 'host' ? fx.execution.deviceId : 'test-device';
      await fx.conversation.bot.freezeForSwitch(deviceId, 0);
      await fx.conversation.bot.drainForSwitch(deviceId, { cancel: true });
      const exported = await fx.conversation.bot.exportForSwitch([{ deviceId, expectedRevision: 1 }]);
      expect(exported.manifest.digest).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await watches2.close();
    }
  }, 60_000);

  it('refuses pre-extraction v11 K8 ledgers containing CollaborationState.watches at precheck and open without mutating bytes or opening watch.sqlite (W-005)', async () => {
    expect(botLedgerOptions.expectedFormats?.k8).toBe(13);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'w005-legacy-k8-v11-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const tenant = 'tenant:w005-legacy';
    const k8LedgerDb = path.join(dir, 'k8.sqlite');

    // Create a pre-extraction v11 K8 ledger carrying legacy CollaborationState.watches data.
    const legacy = new HostLedger(k8LedgerDb, tenant, { ...botLedgerOptions, expectedFormats: { k8: 11 } });
    legacy.transaction(s => {
      const st = stateOf(s.application) as unknown as Record<string, unknown>;
      st.watches = {
        rows: {
          'watch-legacy-1': {
            id: 'watch-legacy-1', botId: WRITER.id, version: 1, state: 'active', createdAt: 1,
            config: {
              title: 'Legacy EUR/USD > 1.2',
              source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } },
              condition: { op: 'gt', value: 1.2 },
              every: 'release', window: 'source', sustain: 1, cooldown: '1d',
            },
          },
        },
        hits: {},
        checks: {},
        cursors: { b1: { generation: 1, highestSeq: 4 } },
      };
    });
    legacy.close();
    const beforeBytes = await readFile(k8LedgerDb);

    // 1. inspectLedger reports rejected format without mutating bytes.
    const inspected = inspectLedger(k8LedgerDb, tenant);
    expect(inspected).toMatchObject({
      store: 'bot-collaboration-ledger',
      verdict: 'rejected',
      code: 'host_store_format_unsupported',
    });
    expect(await readFile(k8LedgerDb)).toEqual(beforeBytes);

    // 2. Desktop Host precheckHostStores refuses BEFORE watch.sqlite is opened or any Worker inbox is read/acked.
    let refusedError: unknown;
    try {
      await precheckHostStores({
        storeDir: path.join(dir, 'daemon'),
        serverDb: path.join(dir, 'server.sqlite'),
        keysDb: path.join(dir, 'keys.sqlite'),
        hostStoreDb: path.join(dir, 'store.sqlite'),
        k8LedgerDb,
        k8LedgerTenant: tenant,
      });
    } catch (error) {
      refusedError = error;
    }
    expect(refusedError).toBeInstanceOf(HostStoreRefusedError);
    expect((refusedError as HostStoreRefusedError).store).toMatchObject({
      store: 'bot-collaboration-ledger',
      verdict: 'rejected',
      code: 'host_store_format_unsupported',
    });
    expect(await readdir(dir)).not.toContain('watch.sqlite');
    expect(await readFile(k8LedgerDb)).toEqual(beforeBytes);

    // 3. Direct HostLedger open with current botLedgerOptions fails closed with HostStoreFormatError without mutating bytes.
    expect(() => new HostLedger(k8LedgerDb, tenant, botLedgerOptions)).toThrow(HostStoreFormatError);
    expect(await readFile(k8LedgerDb)).toEqual(beforeBytes);
  });
});
