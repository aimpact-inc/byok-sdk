import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotRuntimeAccess, ProviderConfiguration } from '@byok-sdk/bot-collaboration';
import { createBotPersonaProjection } from '@byok-sdk/device';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { type Daemon, createDaemonWithAdapters } from '@byok-sdk/device';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import {
  type ByokServer,
  type LoopbackListener,
  createByokServer,
  listenLoopback,
} from '@byok-sdk/host/node';
import type { ExecutionTemplate } from '@byok-sdk/host';
import { BridgeError } from '../../bridge/protocol.ts';
import { agentHomesDir } from '../../recovery/stores.ts';
import { desktopStubDescriptor, DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { createBotConnector, createBotDraftChoices } from '../conversation/create-bot.ts';
import { ConversationService } from '../conversation/service.ts';
import { Conversation } from '../k8/conversation.ts';
import { HostStore, StoreConflictError } from '../store/store.ts';
import type { PendingApprovals } from '../task-links.ts';
import {
  budgetParams,
  rootTokenLimit,
  TOPIC_BUDGET_UNIT,
  topicBudgetExhausted,
  topicBudgetNeedsYou,
  topicBudgetView,
} from './budget.ts';
import { TopicService } from './service.ts';
import { channelProfile } from './view.ts';

const productId = 'desktop-topic-budget-test';
const policy: AgentEgressPolicy = {
  policyRevision: 'k4-v1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
const checkToolsets = () => { throw new Error('Unexpected toolset selection'); };
const checkSkills = () => { throw new Error('Unexpected skill selection'); };
const noApprovals = async (): Promise<PendingApprovals> => ({ byBot: new Map(), byTask: new Map() });
const noArchive = async () => {};
const noLabels = () => new Map<string, string>();
const WRITER = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'default' };
const READER = { id: 'reader', name: 'Reader', role: 'Reads sources', persona: 'Cites sources.', model: 'default' };
const DEFAULT_PROVIDERS: ProviderConfiguration = {
  coordinator: 'default',
  overlays: { default: { classification: { tier: 'fast', capabilities: ['coding'] } } },
};

interface Fixture {
  root: string;
  server: ByokServer;
  listener: LoopbackListener;
  daemon: Daemon;
  adapter: DesktopResultRuntime;
  store: HostStore;
  conversation: Conversation;
}

let activeFixture: Fixture | undefined;
afterEach(async () => {
  if (!activeFixture) return;
  await activeFixture.conversation.close();
  await activeFixture.daemon.stop();
  await activeFixture.listener.close();
  await activeFixture.server.close();
  activeFixture.store.close();
  await rm(activeFixture.root, { recursive: true, force: true });
  activeFixture = undefined;
});

async function openFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tbudget-'));
  await mkdir(path.join(root, 'host'));
  let conversation: Conversation | undefined;
  const live = () => {
    if (!conversation) throw new Error('No conversation');
    return conversation;
  };
  const server = createByokServer({
    productId,
    storage: { kind: 'sqlite', path: path.join(root, 'host', 'server.sqlite') },
    longPollHoldMs: 100,
    agentMessage: { consume: input => live().consumeMessage(input) },
    wake: { consume: (wake, signal) => live().consume(wake, signal) },
  });
  let port: number | null = null;
  const listener = await listenLoopback({
    portStore: { read: async () => port, claim: async candidate => (port = candidate) },
    createHandler: () => request => server.hono.fetch(request),
  });
  const adapter = new DesktopResultRuntime();
  const deviceCredentials = new InMemoryDeviceCredentialBackend();
  const daemon = createDaemonWithAdapters({
    productId,
    productName: 'Desktop Topic Budget Test',
    deviceName: 'ci-smoke',
    localAgentRelease: { version: '0.0.0-test' },
    serverUrl: listener.serverUrl,
    storeDir: path.join(root, 'sdk'),
    agentHome: { hostStorageRoot: root, projection: createBotPersonaProjection() },
    agentEgress: { policy },
  }, [adapter], { deviceCredentials });
  const { deviceId } = await daemon.pair((await server.pairing.createPairingCode({ productId })).code);
  await daemon.start();
  await daemon.whenOpen({ signal: AbortSignal.timeout(5000) });

  const execution: ExecutionTemplate = {
    deviceId,
    agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'desktop' },
    payload: {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      session: { mode: 'fresh' },
      instruction: 'Answer the user.',
      agentRef: { agentId: 'host', profileRevision: '1' },
      egressPolicy: policy,
      messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
      terminalProjection: { mode: 'result-document', contract: 'desktop-test-v1', schema: { type: 'object' } },
    },
  };
  const runtime: BotRuntimeAccess = {
    describe: (id, runtimeId) => id === deviceId && runtimeId === desktopStubDescriptor.id ? desktopStubDescriptor : undefined,
    turnAdmitted: template => template.deviceId === deviceId && template.payload.target.lane === 'harness' && template.payload.target.harnessId === 'pi',
  };
  const store = HostStore.open(path.join(root, 'host', 'store.sqlite'));
  conversation = await Conversation.open({
    server,
    productId,
    ledgerFile: path.join(root, 'host', 'k8.sqlite'),
    store,
    execution,
    models: { default: execution },
    providers: DEFAULT_PROVIDERS,
    runtime,
    draftChoices: () => createBotDraftChoices({ models: ['default'], tools: [], skills: [] }),
    botCreator: (port, liveConversation) => createBotConnector({
      store,
      models: () => [{ id: 'default', label: 'default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }],
      toolsets: { exclusive: async run => await run(), checkBotToolsets: checkToolsets },
      skills: { exclusive: async run => await run(checkSkills) },
      hasResources: () => false,
      changed: () => {},
      closed: () => false,
      newBotId: randomUUID,
    }, port, liveConversation),
    dreaming: false,
    timeZones: ['UTC'],
  });
  activeFixture = { root, server, listener, daemon, adapter, store, conversation };
  return activeFixture;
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

const lastInput = (fx: Fixture, botId: string) => {
  const input = fx.store.transcript(mainThreadId(botId)).filter(entry => entry.kind === 'input').at(-1);
  if (input?.kind !== 'input' || input.turnId === undefined) throw new Error(`No bound input on ${botId}`);
  return { turnId: input.turnId, text: input.text };
};

const lastCall = (fx: Fixture, botId: string) => {
  const turn = Object.values(fx.conversation.bot.snapshot().turns)
    .filter(row => row.botId === botId && row.forwardedFrom !== undefined)
    .at(-1);
  if (turn === undefined) throw new Error(`No call forwarded to ${botId}`);
  return { turnId: turn.id, text: turn.request };
};

describe('topic budget rules and store', () => {
  it('validates topic.setBudget params and computes 80% / 100% thresholds and per-root caps', () => {
    expect(budgetParams({ topicId: 'topic-1', budget: 1000 })).toEqual({ topicId: 'topic-1', budget: 1000 });
    expect(budgetParams({ topicId: 'topic-1', budget: null })).toEqual({ topicId: 'topic-1', budget: null });
    for (const bad of [
      null,
      [],
      {},
      { topicId: ' ', budget: 100 },
      { topicId: 'topic-1', budget: 0 },
      { topicId: 'topic-1', budget: -10 },
      { topicId: 'topic-1', budget: 12.5 },
      { topicId: 'topic-1', budget: '100' },
      { topicId: 'topic-1' },
    ]) {
      expect(() => budgetParams(bad)).toThrow(BridgeError);
    }

    expect(topicBudgetNeedsYou(799, 1000)).toBe(false);
    expect(topicBudgetNeedsYou(800, 1000)).toBe(true);
    expect(topicBudgetNeedsYou(3, 5)).toBe(false);
    expect(topicBudgetNeedsYou(4, 5)).toBe(true);
    expect(topicBudgetNeedsYou(1000, 1000)).toBe(true);

    expect(topicBudgetExhausted(999, 1000)).toBe(false);
    expect(topicBudgetExhausted(1000, 1000)).toBe(true);
    expect(topicBudgetExhausted(1200, 1000)).toBe(true);

    expect(rootTokenLimit(null, 800, 500)).toBeNull();
    expect(rootTokenLimit(1000, 800, 500)).toBe(700);
    expect(rootTokenLimit(1000, 1050, 500)).toBe(450);
    expect(rootTokenLimit(1000, 1600, 500)).toBe(0);

    expect(topicBudgetView({ budget: null }, 500)).toBeNull();
    expect(topicBudgetView({ budget: 1000 }, 500)).toEqual({ limit: 1000, spent: 500, unit: TOPIC_BUDGET_UNIT });
  });

  it('persists topic budget in HostStore schema 17 and refuses archived or unknown topics', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-topic-budget-store-'));
    const file = path.join(dir, 'store.sqlite');
    try {
      const store = HostStore.open(file);
      store.saveBot(WRITER, () => {});
      store.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));
      const post = store.recordTopicPost({
        actionId: 'p1', author: 'user', channelId: 'desk', title: 'Budget topic', text: 'Budget topic',
        mentions: [], targets: [WRITER.id], tags: [],
      });
      expect(store.topic(post.topicId).budget).toBeNull();

      store.setTopicBudget(post.topicId, 5000);
      expect(store.topic(post.topicId).budget).toBe(5000);
      store.close();

      const reopened = HostStore.open(file);
      expect(reopened.topic(post.topicId).budget).toBe(5000);
      reopened.setTopicBudget(post.topicId, null);
      expect(reopened.topic(post.topicId).budget).toBeNull();
      expect(() => reopened.setTopicBudget(post.topicId, 0)).toThrow();
      expect(() => reopened.setTopicBudget('missing', 1000)).toThrow(StoreConflictError);
      reopened.archiveTopic(post.topicId);
      expect(() => reopened.setTopicBudget(post.topicId, 1000)).toThrow(StoreConflictError);
      reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('channel topic budget lifecycle (#3049 item 9)', () => {
  it('sums spend across two Bots, flags needs_you at 80%, stops chains and holds delivery at 100%, and releases when raised', async () => {
    const fx = await openFixture();
    await fx.conversation.saveBot(WRITER);
    await fx.conversation.saveBot(READER);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, changed: () => {} });
    const service = new ConversationService({
      deviceName: 'test-mac',
      pendingApprovals: noApprovals,
      hasResources: () => false,
      archived: noArchive,
      toolLabels: noLabels,
      skillLabels: noLabels,
      checkToolsets,
      conversation: fx.conversation,
      store: fx.store,
      server: fx.server,
      brand: { roles: [] },
      agentHomes: agentHomesDir({ hostStorageRoot: fx.root }),
      models: () => [{ id: 'default', label: 'Default', runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false }],
      changed: () => {},
      topicNeedsYou: () => topics.needsYou(),
    });
    try {
      topics.saveChannel(channelProfile({ id: 'desk', name: 'News desk', announcement: '' }));

      // A topic without a budget behaves as before regardless of token spend.
      const freeTopicId = await topics.post({ actionId: 'free-1', channelId: 'desk', text: 'Unbudgeted topic', mentions: [WRITER.id] });
      const freeTurn = lastInput(fx, WRITER.id).turnId;
      const freeSession = await running(fx, freeTurn);
      freeSession.emit({ type: 'usage', inputTokens: 1200, outputTokens: 300 });
      await freeSession.finish({}, true, 'Done without a budget.');
      await ended(fx, freeTurn, WRITER.id);
      expect((await topics.topic(freeTopicId)).topic).toMatchObject({ budget: null, status: 'ready_for_review' });
      expect((await topics.topic(freeTopicId)).topic.reason).toBeUndefined();

      // Create the budgeted topic, start with a post to Writer, and cap the topic at 1000 tokens.
      const topicId = await topics.post({ actionId: 'b1', channelId: 'desk', text: 'Quarterly brief', mentions: [WRITER.id] });
      await topics.setBudget(topicId, 1000);
      const writerTurn1 = lastInput(fx, WRITER.id).turnId;
      expect(fx.conversation.bot.snapshot().budgets[writerTurn1]?.policy).toEqual({ maxTokens: 1000 });

      // Writer spends 500 tokens (50%) and calls @Reader.
      const writerSession1 = await running(fx, writerTurn1);
      writerSession1.emit({ type: 'usage', inputTokens: 300, outputTokens: 200 });
      await writerSession1.finish({}, true, 'Draft done. @Reader please verify sources.');
      await ended(fx, writerTurn1, WRITER.id);

      expect((await topics.topic(topicId)).topic).toMatchObject({
        budget: { limit: 1000, spent: 500, unit: 'tokens' },
      });
      expect((await topics.topic(topicId)).topic.status).not.toBe('needs_you');
      expect((await topics.topic(topicId)).topic.reason).toBeUndefined();
      expect((await service.view({ botId: null, threadId: null })).topicNeedsYou).toEqual([]);

      // Deliver Writer's @Reader call (500 tokens remaining on Reader's new root).
      await topics.recover();
      const readerCall1 = lastCall(fx, READER.id).turnId;
      expect(fx.conversation.bot.snapshot().budgets[readerCall1]?.policy).toEqual({ maxTokens: 500 });

      // Reader spends 300 tokens -> combined spend across Writer + Reader is 800 / 1000 (80%).
      const readerSession1 = await running(fx, readerCall1);
      readerSession1.emit({ type: 'usage', inputTokens: 200, outputTokens: 100 });
      await readerSession1.finish({}, true, 'Sources verified.');
      await ended(fx, readerCall1, READER.id);
      await topics.recover();

      const at80 = topics.view('desk');
      expect(at80.topics[0]).toMatchObject({
        id: topicId,
        status: 'needs_you',
        reason: { kind: 'budget' },
        budget: { limit: 1000, spent: 800, unit: 'tokens' },
      });
      // Budgeted needs_you topic sorts ahead of the unbudgeted topic and surfaces in the overview inbox.
      expect(at80.topics[1]?.id).toBe(freeTopicId);
      const boardAt80 = await service.view({ botId: null, threadId: null });
      expect(boardAt80.needsYou).toBe(1);
      expect(boardAt80.topicNeedsYou).toEqual([expect.objectContaining({
        topicId,
        channelId: 'desk',
        channelName: 'News desk',
        title: 'Quarterly brief',
        reason: { kind: 'budget' },
        budget: { limit: 1000, spent: 800, unit: 'tokens' },
      })]);

      // Both Bots have replied to the first owner post, so the Host asks the lead (Writer) for a synthesis on a new root
      // capped at the remaining 200 tokens; it must end before Writer's `main` takes the next owner post.
      const synthesis = lastCall(fx, WRITER.id).turnId;
      expect(fx.store.topicPosts(topicId).filter(post => post.kind === 'synthesis')).toEqual([
        expect.objectContaining({ author: 'host', targets: [WRITER.id], delivered: true }),
      ]);
      expect(fx.conversation.bot.snapshot().budgets[synthesis]?.policy).toEqual({ maxTokens: 200 });
      await (await running(fx, synthesis)).finish({}, true, 'Summary: draft done, sources verified.');
      await ended(fx, synthesis, WRITER.id);

      // Still under 100%: a follow-up owner post delivers with the remaining 200-token K8 per-root cap.
      await topics.post({ actionId: 'b2', topicId, text: 'Go deeper on Europe.', mentions: [WRITER.id] });
      const writerTurn2 = lastInput(fx, WRITER.id).turnId;
      expect(fx.conversation.bot.snapshot().budgets[writerTurn2]?.policy).toEqual({ maxTokens: 200 });

      // Writer spends 250 tokens (topic total 1050 >= 1000) and tries both open_thread (K8 chain) and @Reader (Host call).
      const writerSession2 = await running(fx, writerTurn2);
      writerSession2.emit({ type: 'usage', inputTokens: 150, outputTokens: 100 });
      await writerSession2.finish({
        open_thread: [{ localId: 'new_thread_1', title: 'Over budget branch', request: 'Dig deeper', provider: 'default', reason: 'Split' }],
      }, true, 'Hit the cap. @Reader please continue.');
      await ended(fx, writerTurn2, WRITER.id);
      await topics.recover();

      // K8's own per-root budget stopped the chain on writerTurn2 without blocking a sibling topic on the same Bot.
      const writerTask2 = fx.store.turn(writerTurn2)!.taskId!;
      expect(fx.conversation.bot.snapshot().rejected).toEqual(expect.arrayContaining([
        expect.objectContaining({ taskId: writerTask2, botId: WRITER.id, action: 'open_thread', reason: 'budget_exhausted' }),
      ]));
      expect((await topics.topic(topicId)).workers.find(worker => worker.botId === WRITER.id)?.threads).toEqual([]);

      await topics.post({ actionId: 'free-2', topicId: freeTopicId, text: 'Open a branch here.', mentions: [WRITER.id] });
      const freeTurn2 = lastInput(fx, WRITER.id).turnId;
      await (await running(fx, freeTurn2)).finish({
        open_thread: [{ localId: 'new_thread_1', title: 'Sibling branch', request: 'Work on free topic', provider: 'default', reason: 'Split' }],
      }, true, 'Opened sibling thread.');
      await ended(fx, freeTurn2, WRITER.id);
      expect((await topics.topic(freeTopicId)).workers.find(worker => worker.botId === WRITER.id)?.threads).toHaveLength(1);

      // At >= 100%, Writer's @Reader call AND a new owner post are held (delivered = false) instead of delivered.
      const readerCallsBeforeRaise = Object.values(fx.conversation.bot.snapshot().turns)
        .filter(row => row.botId === READER.id && row.forwardedFrom !== undefined).length;
      const writerInputsBeforeRaise = fx.store.transcript(mainThreadId(WRITER.id)).filter(entry => entry.kind === 'input').length;

      await topics.post({ actionId: 'b3', topicId, text: 'Wait until I raise the budget.', mentions: [WRITER.id] });
      const held = fx.store.undeliveredTopicPosts().filter(post => post.topicId === topicId);
      expect(held.map(post => post.author)).toEqual([WRITER.id, 'user']);
      expect(Object.values(fx.conversation.bot.snapshot().turns)
        .filter(row => row.botId === READER.id && row.forwardedFrom !== undefined)).toHaveLength(readerCallsBeforeRaise);
      expect(fx.store.transcript(mainThreadId(WRITER.id)).filter(entry => entry.kind === 'input')).toHaveLength(writerInputsBeforeRaise);
      expect((await topics.topic(topicId)).topic).toMatchObject({
        status: 'needs_you',
        reason: { kind: 'budget' },
        budget: { limit: 1000, spent: 1050, unit: 'tokens' },
      });

      // Raising the limit releases both held posts (Bot call + owner post) and clears the budget warning.
      await topics.setBudget(topicId, 2000);
      expect(fx.store.undeliveredTopicPosts().filter(post => post.topicId === topicId)).toEqual([]);
      expect(lastCall(fx, READER.id).turnId).not.toBe(readerCall1);
      expect(lastInput(fx, WRITER.id).text).toContain('Wait until I raise the budget.');
      expect((await topics.topic(topicId)).topic).toMatchObject({
        budget: { limit: 2000, spent: 1050, unit: 'tokens' },
      });
      expect((await topics.topic(topicId)).topic.reason).toBeUndefined();
      expect((await service.view({ botId: null, threadId: null })).topicNeedsYou).toEqual([]);

      // Clearing the budget removes both TopicSummary.budget and K8's per-root policy overrides.
      await topics.setBudget(topicId, null);
      expect((await topics.topic(topicId)).topic.budget).toBeNull();
      expect(fx.conversation.bot.snapshot().budgets[writerTurn1]?.policy).toBeUndefined();
      expect(fx.conversation.bot.snapshot().budgets[readerCall1]?.policy).toBeUndefined();
      expect(fx.conversation.bot.snapshot().budgets[writerTurn2]?.policy).toBeUndefined();
    } finally {
      service.close();
    }
  }, 90_000);
});
