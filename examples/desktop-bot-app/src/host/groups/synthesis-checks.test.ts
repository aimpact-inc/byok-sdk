import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWithAdapters, type AgentEgressPolicy, type Daemon } from '@byok-sdk/client';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { createByokServer, listenLoopback, type ByokServer, type LoopbackListener } from '@byok-sdk/server';
import type { ExecutionTemplate } from '@byok-sdk/server/execution-core';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { createBotPersonaProjection, type BotRuntimeAccess, type ProviderConfiguration } from '@byok-sdk/bot-collaboration';
import { retainInLedger, stateOf } from '@byok-sdk/bot-collaboration/host-kit';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { agentHomesDir } from '../../recovery/stores.ts';
import { desktopStubDescriptor, DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { createBotConnector, createBotDraftChoices } from '../conversation/create-bot.ts';
import { ConversationService } from '../conversation/service.ts';
import { Conversation } from '../k8/conversation.ts';
import { HostStore } from '../store/store.ts';
import type { PendingApprovals } from '../task-links.ts';
import { CONFLICT_CHECK_MS, ConflictChecker, filesFromTimeline } from './conflict-check.ts';
import { TopicService } from './service.ts';
import { pickVerifier } from './synthesis.ts';
import { groupProfile } from './view.ts';

const productId = 'desktop-bbs-synthesis-test';
const policy: AgentEgressPolicy = {
  policyRevision: 'k4-v1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
const noApprovals = async (): Promise<PendingApprovals> => ({ byBot: new Map(), byTask: new Map() });
const noArchive = async () => {};
const noLabels = () => new Map<string, string>();
const checkToolsets = () => { throw new Error('Unexpected toolset selection'); };
const checkSkills = () => { throw new Error('Unexpected skill selection'); };

const MAIN = { id: 'main', name: 'Main', role: 'Lead coordinator', persona: 'Concise.', model: 'default' };
const WRITER = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Clear.', model: 'default' };
const READER = { id: 'reader', name: 'Reader', role: 'Reads sources', persona: 'Cites sources.', model: 'default' };
const ANALYST = { id: 'analyst', name: 'Analyst', role: 'Checks numbers', persona: 'Precise.', model: 'default' };

interface Fixture {
  root: string;
  server: ByokServer;
  listener: LoopbackListener;
  daemon: Daemon;
  adapter: DesktopResultRuntime;
  store: HostStore;
  conversation: Conversation;
  execution: ExecutionTemplate;
  runtime: BotRuntimeAccess;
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

async function openFixture(options?: { readonly models?: readonly string[] }): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-bbs-'));
  await mkdir(path.join(root, 'host'));
  let conversation: Conversation | undefined;
  const live = () => {
    if (!conversation) throw new Error('Conversation not open');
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
    productName: 'Desktop BBS Test',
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
    pinReaderSessions: (id, agentRef, refs) => {
      if (id === deviceId) daemon.pinReaderSessions(agentRef, refs);
    },
  };
  const modelIds = options?.models ?? ['default'];
  const models = Object.fromEntries(modelIds.map(id => [id, execution] as const));
  const providers: ProviderConfiguration = {
    coordinator: 'default',
    overlays: Object.fromEntries(modelIds.map(id => [id, { classification: { tier: 'fast', capabilities: ['coding'] } }] as const)),
  };
  const store = HostStore.open(path.join(root, 'host', 'store.sqlite'));
  conversation = await Conversation.open({
    server,
    productId,
    ledgerFile: path.join(root, 'host', 'k8.sqlite'),
    store,
    execution,
    models,
    providers,
    runtime,
    draftChoices: () => createBotDraftChoices({ models: [...modelIds], tools: [], skills: [] }),
    botCreator: (portRef, liveConv) => createBotConnector({
      store,
      models: () => modelIds.map(id => ({ id, label: id, runtime: 'pi', mcpToolsets: false, skills: false, resources: false, keyProfile: false })),
      toolsets: { exclusive: async run => await run(), checkBotToolsets: checkToolsets },
      skills: { exclusive: async run => await run(checkSkills) },
      hasResources: () => false,
      changed: () => {},
      closed: () => false,
      newBotId: randomUUID,
    }, portRef, liveConv),
    dreaming: false,
    timeZones: ['UTC'],
  });
  activeFixture = { root, server, listener, daemon, adapter, store, conversation, execution, runtime };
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

async function ended(fx: Fixture, turnId: string, botId: string) {
  return vi.waitFor(async () => {
    await fx.conversation.bot.drain();
    const turn = fx.store.turns(botId).find(row => row.turnId === turnId);
    if (turn?.projection.conclusion === undefined) throw new Error(`Turn ${turnId} has not ended in the store`);
    return turn;
  }, { timeout: 10_000 });
}

function lastInput(fx: Fixture, botId: string) {
  const input = fx.store.transcript(mainThreadId(botId)).filter(entry => entry.kind === 'input').at(-1);
  if (input?.kind !== 'input' || input.turnId === undefined) throw new Error(`No bound input on ${botId}`);
  return { turnId: input.turnId, text: input.text };
}

/**
 * Waits until the server's activity timeline for the Turn's task records `file`. The Agent egress policy is
 * `latest-value`, so a `tool_use` followed in the same batch by later events is coalesced away before it reaches the
 * server; the test lets each touch land before the Turn emits anything else.
 */
async function touched(fx: Fixture, turnId: string, file: string) {
  await vi.waitFor(async () => {
    const taskId = fx.conversation.bot.core.intent(turnId)!.taskId;
    expect(filesFromTimeline(await fx.server.tasks.timeline(taskId))).toContain(file);
  }, { timeout: 10_000 });
}

function forwardsOf(fx: Fixture, botId: string) {
  return Object.values(fx.conversation.bot.snapshot().turns)
    .filter(row => row.botId === botId && row.forwardedFrom !== undefined);
}

function historyOf(fx: Fixture, turnId: string): Array<{ lines: Array<{ speaker: string; text: string }> }> {
  const instruction = String(fx.conversation.bot.core.intent(turnId)!.execution.payload.instruction);
  return JSON.parse(instruction.split('\nContextPack:\n')[1]!).history.recent;
}

describe('BBS synthesis, verification, and cross-topic conflict checks (#3049)', () => {
  it('picks independent verifier: Main Bot if it did not work the topic, else oldest other live Bot, else null', () => {
    const bots = [{ id: 'main' }, { id: 'writer' }, { id: 'reader' }];
    expect(pickVerifier(bots, 'main', new Set(['writer']))).toBe('main');
    expect(pickVerifier(bots, 'main', new Set(['writer', 'reader']))).toBe('main');
    expect(pickVerifier(bots, 'main', new Set(['main']))).toBe('writer');
    expect(pickVerifier(bots, 'main', new Set(['main', 'writer']))).toBe('reader');
    expect(pickVerifier(bots, 'main', new Set(['main', 'writer', 'reader']))).toBeNull();
    expect(pickVerifier([{ id: 'main' }], 'main', new Set(['main']))).toBeNull();
  });

  it('extracts touched file paths from task activity timelines', () => {
    expect(filesFromTimeline({
      taskId: 't1',
      dropped: 0,
      gaps: [],
      items: [
        { kind: 'tool', tool: 'read', state: 'output-available', input: { file: 'src/a.ts' }, eventKeys: [], orderKey: { taskId: 't1', revision: 1, offset: 0 } },
        { kind: 'tool', tool: 'edit', state: 'output-available', input: { file_path: 'src/b.ts', paths: ['src/c.ts', 'https://example.com'] }, eventKeys: [], orderKey: { taskId: 't1', revision: 1, offset: 1 } },
      ],
    })).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('Item 1: synthesizes once per owner post only after all workers finish and skips single-Bot topics', async () => {
    const fx = await openFixture();
    for (const bot of [WRITER, READER, ANALYST]) await fx.conversation.saveBot(bot);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, server: fx.server, changed: () => {} });
    topics.saveGroup(groupProfile({ id: 'desk', name: 'Desk', announcement: 'Be concise.' }));

    // Single-Bot topic must never trigger synthesis.
    const soloTopic = await topics.post({ actionId: 'solo-1', groupId: 'desk', text: 'Solo task', mentions: [WRITER.id] });
    const soloTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, soloTurn)).finish({}, true, 'Solo done.');
    await ended(fx, soloTurn, WRITER.id);
    await topics.recover();
    expect(fx.store.topicPosts(soloTopic).filter(post => post.kind === 'synthesis')).toEqual([]);
    expect(forwardsOf(fx, WRITER.id)).toEqual([]);

    // Multi-Bot topic: lead = WRITER (first target of first owner post).
    const multiTopic = await topics.post({
      actionId: 'multi-1',
      groupId: 'desk',
      text: 'Analyze Q3 numbers',
      mentions: [WRITER.id, READER.id, ANALYST.id],
    });
    const writerTurn = lastInput(fx, WRITER.id).turnId;
    const readerTurn = lastInput(fx, READER.id).turnId;
    const analystTurn = lastInput(fx, ANALYST.id).turnId;

    // WRITER opens a child thread (working), READER finishes, ANALYST still working -> no synthesis yet.
    await (await running(fx, writerTurn)).finish({
      open_thread: [{ localId: 'new_thread_1', title: 'Draft notes', request: 'Draft the Q3 outline', provider: 'default', reason: 'Draft' }],
    }, true, 'Opened draft thread.');
    await ended(fx, writerTurn, WRITER.id);
    await (await running(fx, readerTurn)).finish({}, true, 'Filings show $42M revenue.');
    await ended(fx, readerTurn, READER.id);
    await topics.recover();
    expect(fx.store.topicPosts(multiTopic).filter(post => post.kind === 'synthesis')).toEqual([]);

    // ANALYST finishes, but WRITER's child thread is still working -> still no synthesis.
    await (await running(fx, analystTurn)).finish({}, true, 'Margin expanded to 18%.');
    await ended(fx, analystTurn, ANALYST.id);
    await topics.recover();
    expect(fx.store.topicPosts(multiTopic).filter(post => post.kind === 'synthesis')).toEqual([]);

    // Once WRITER's child thread finishes (ready_for_review), all workers are done -> synthesis triggers ONCE.
    const childThreadId = (await topics.topic(multiTopic)).workers.find(w => w.botId === WRITER.id)!.threads[0]!.threadId;
    const childTurnId = Object.values(fx.conversation.bot.snapshot().turns).find(t => t.threadId === childThreadId)!.id;
    await (await running(fx, childTurnId)).finish({}, true, 'Outline ready.');
    await ended(fx, childTurnId, WRITER.id);

    await topics.recover();
    const synthPosts = fx.store.topicPosts(multiTopic).filter(post => post.kind === 'synthesis');
    expect(synthPosts).toHaveLength(1);
    expect(synthPosts[0]).toMatchObject({ author: 'host', kind: 'synthesis', targets: [WRITER.id], delivered: true });
    expect((await topics.topic(multiTopic)).items.some(item => item.kind === 'synthesis' && item.targets[0] === WRITER.id)).toBe(true);

    const synthForward = forwardsOf(fx, WRITER.id).at(-1)!;
    expect(synthForward.authority).toBe('bot');
    expect(synthForward.request).toContain('"from":"Analyst"');
    expect(synthForward.request).toContain('- Reader: Filings show $42M revenue.');
    expect(synthForward.request).toContain('- Analyst: Margin expanded to 18%.');

    // Lead replies with the summary (mentioning @Reader does not trigger a new call; recovering again does not re-synthesize).
    await (await running(fx, synthForward.id)).finish({}, true, 'Summary: Reader noted $42M revenue, Analyst noted 18% margin. Thanks @Reader.');
    await ended(fx, synthForward.id, WRITER.id);
    await topics.recover();
    expect(fx.store.topicPosts(multiTopic).filter(post => post.kind === 'synthesis')).toHaveLength(1);
    expect(fx.store.topicPosts(multiTopic).filter(post => post.kind === 'call')).toEqual([]);
  }, 90_000);

  it('Item 1: retains attributed forwarded external results in Lead main topic history after K8 root retention', async () => {
    const fx = await openFixture();
    for (const bot of [WRITER, READER]) await fx.conversation.saveBot(bot);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, server: fx.server, changed: () => {} });
    topics.saveGroup(groupProfile({ id: 'desk', name: 'Desk', announcement: '' }));

    const topicId = await topics.post({ actionId: 'ret-1', groupId: 'desk', text: 'Check filings', mentions: [WRITER.id, READER.id] });
    await (await running(fx, lastInput(fx, WRITER.id).turnId)).finish({}, true, 'Working on outline.');
    await ended(fx, lastInput(fx, WRITER.id).turnId, WRITER.id);
    await (await running(fx, lastInput(fx, READER.id).turnId)).finish({}, true, 'Q3 revenue was $42M.');
    await ended(fx, lastInput(fx, READER.id).turnId, READER.id);

    await topics.recover();
    const synthForward = forwardsOf(fx, WRITER.id).at(-1)!;
    await (await running(fx, synthForward.id)).finish({}, true, 'Summary: $42M revenue.');
    await ended(fx, synthForward.id, WRITER.id);

    // Push synthForward outside K8's compact window and retain its root from the ledger.
    const bump = await fx.conversation.send('retain-bump', WRITER.id, mainThreadId(WRITER.id), 'Bump retention window');
    await (await running(fx, bump)).finish({}, true, 'Bumped.');
    await ended(fx, bump, WRITER.id);
    const retained = retainInLedger(
      fx.conversation.bot.ledger,
      { acknowledgedRoots: [synthForward.root], now: Date.now(), retentionMs: 7 * 86_400_000 },
      { contextTurnLimit: 1, handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 } },
    );
    expect(retained.archivedRoots).toBe(1);

    await topics.post({ actionId: 'ret-2', topicId, text: 'Any caveat?', mentions: [WRITER.id] });
    const followTurn = lastInput(fx, WRITER.id).turnId;
    await running(fx, followTurn);
    const followHistory = historyOf(fx, followTurn).flatMap(entry => entry.lines.map(line => line.text)).join('\n');
    expect(followHistory).toContain('"from":"Reader"');
    expect(followHistory).toContain('Q3 revenue was $42M.');
  }, 90_000);

  it('Item 5b: verifies pinned topics once per result with the right verifier, after the child thread ends', async () => {
    const fx = await openFixture();
    for (const bot of [MAIN, WRITER, READER]) await fx.conversation.saveBot(bot);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, server: fx.server, changed: () => {} });
    topics.saveGroup(groupProfile({ id: 'desk', name: 'Desk', announcement: '' }));

    // Case 1: Single-Bot pinned topic where Main Bot did NOT work the topic -> picks Main Bot as verifier.
    const pinnedSolo = await topics.post({ actionId: 'pin-solo', groupId: 'desk', text: 'Check invoice totals', mentions: [WRITER.id] });
    topics.pin(pinnedSolo, true);
    const wTurn = lastInput(fx, WRITER.id).turnId;
    await (await running(fx, wTurn)).finish({
      open_thread: [{ localId: 'new_thread_1', title: 'Audit invoices', request: 'Check rows', provider: 'default', reason: 'Audit' }],
    }, true, 'Total is $10,500 across 3 invoices.');
    await ended(fx, wTurn, WRITER.id);

    // Child thread is still working -> no verification yet.
    await topics.recover();
    expect(fx.store.topicPosts(pinnedSolo).filter(post => post.kind === 'verify')).toEqual([]);

    // The child thread ends its Turn and waits for review; a Bot never closes its thread (ADR-057 D7).
    const auditThreadId = (await topics.topic(pinnedSolo)).workers[0]!.threads[0]!.threadId;
    const auditTurnId = Object.values(fx.conversation.bot.snapshot().turns).find(t => t.threadId === auditThreadId)!.id;
    await (await running(fx, auditTurnId)).finish({}, true, 'Invoice #1=$3000, #2=$4500, #3=$3000.');
    await ended(fx, auditTurnId, WRITER.id);

    await topics.recover();
    const verifyPosts = fx.store.topicPosts(pinnedSolo).filter(post => post.kind === 'verify');
    expect(verifyPosts).toHaveLength(1);
    expect(verifyPosts[0]).toMatchObject({ author: 'host', kind: 'verify', targets: [MAIN.id], delivered: true });

    // Verifier joined the topic -> topic status stays `working` until verifier finishes.
    expect(topics.view('desk').topics.find(t => t.id === pinnedSolo)?.status).toBe('working');
    const verifyForward = forwardsOf(fx, MAIN.id).at(-1)!;
    expect(verifyForward.authority).toBe('bot');
    expect(verifyForward.request).toContain('Total is $10,500 across 3 invoices.');
    expect(verifyForward.request).not.toContain('Invoice #1=$3000');

    // Verifier replies -> shows in topic like any reply and does NOT trigger synthesis or a second verification.
    await (await running(fx, verifyForward.id)).finish({}, true, 'Passes: 3000 + 4500 + 3000 = 10500.');
    await ended(fx, verifyForward.id, MAIN.id);
    await topics.recover();
    expect((await topics.topic(pinnedSolo)).items.filter(item => item.kind === 'reply').map(item => item.text))
      .toContain('Passes: 3000 + 4500 + 3000 = 10500.');
    expect(fx.store.topicPosts(pinnedSolo).filter(post => post.kind === 'synthesis')).toEqual([]);
    expect(fx.store.topicPosts(pinnedSolo).filter(post => post.kind === 'verify')).toHaveLength(1);

    // Case 2: Multi-Bot pinned topic where Main Bot DID work the topic -> picks oldest other live Bot (READER).
    const pinnedMulti = await topics.post({
      actionId: 'pin-multi',
      groupId: 'desk',
      text: 'Release checklist',
      mentions: [MAIN.id, WRITER.id],
    });
    topics.pin(pinnedMulti, true);
    await (await running(fx, lastInput(fx, MAIN.id).turnId)).finish({}, true, 'Main checks green.');
    await ended(fx, lastInput(fx, MAIN.id).turnId, MAIN.id);
    await (await running(fx, lastInput(fx, WRITER.id).turnId)).finish({}, true, 'Docs ready.');
    await ended(fx, lastInput(fx, WRITER.id).turnId, WRITER.id);

    // Synthesis runs first on MAIN (lead); verification waits until synthesis reply finishes.
    await topics.recover();
    expect(fx.store.topicPosts(pinnedMulti).filter(post => post.kind === 'synthesis')).toHaveLength(1);
    expect(fx.store.topicPosts(pinnedMulti).filter(post => post.kind === 'verify')).toEqual([]);
    const multiSynth = forwardsOf(fx, MAIN.id).at(-1)!;
    await (await running(fx, multiSynth.id)).finish({}, true, 'Summary: checks green and docs ready.');
    await ended(fx, multiSynth.id, MAIN.id);

    await topics.recover();
    const multiVerify = fx.store.topicPosts(pinnedMulti).filter(post => post.kind === 'verify');
    expect(multiVerify).toHaveLength(1);
    expect(multiVerify[0]!.targets).toEqual([READER.id]);
    expect(forwardsOf(fx, READER.id).at(-1)!.request).toContain('Summary: checks green and docs ready.');
  }, 90_000);

  it('Item 8: runs conflict check only with >= 2 active unarchived topics, hides its root from view, and still surfaces ask_user', async () => {
    expect(CONFLICT_CHECK_MS).toBe(2 * 60 * 60 * 1000);
    const fx = await openFixture({ models: ['default', 'spare'] });
    for (const bot of [MAIN, WRITER]) await fx.conversation.saveBot(bot);
    const topics = new TopicService({ store: fx.store, conversation: () => fx.conversation, server: fx.server, changed: () => {} });
    topics.saveGroup(groupProfile({ id: 'eng', name: 'Engineering', announcement: '' }));

    const checker = new ConflictChecker({
      store: fx.store,
      conversation: () => fx.conversation,
      server: fx.server,
      runtime: fx.runtime,
      changed: () => {},
    });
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
    });

    try {
      // Plain 1:1 chat on Main Bot before any conflict check.
      const chat1 = await fx.conversation.send('chat-1', MAIN.id, mainThreadId(MAIN.id), 'Hello Main');
      await (await running(fx, chat1)).finish({}, true, 'Plain hello back.');
      await ended(fx, chat1, MAIN.id);

      // 0 active topics -> skipped.
      expect(await checker.checkNow()).toEqual({ checked: false, activeTopics: 0 });

      // 1 active topic + 1 archived topic -> still < 2 active unarchived topics -> skipped.
      const topicA = await topics.post({ actionId: 'cc-a', groupId: 'eng', text: 'Refactor auth module', mentions: [WRITER.id] });
      const turnA = lastInput(fx, WRITER.id).turnId;
      await (await running(fx, turnA)).finish({
        open_thread: [{ localId: 'new_thread_1', title: 'Edit auth.ts', request: 'Update auth', provider: 'default', reason: 'Auth' }],
      }, true, 'Started auth refactor.');
      await ended(fx, turnA, WRITER.id);

      const archivedTopic = await topics.post({ actionId: 'cc-arch', groupId: 'eng', text: 'Old topic', mentions: [WRITER.id] });
      await (await running(fx, lastInput(fx, WRITER.id).turnId)).finish({}, true, 'Done.');
      await ended(fx, lastInput(fx, WRITER.id).turnId, WRITER.id);
      await topics.archiveTopic(archivedTopic);

      expect(await checker.checkNow()).toEqual({ checked: false, activeTopics: 1 });

      // Record a tool file touch on Topic A's child thread.
      const threadA = (await topics.topic(topicA)).workers[0]!.threads[0]!.threadId;
      const threadATurn = Object.values(fx.conversation.bot.snapshot().turns).find(t => t.threadId === threadA)!;
      const sessionA = await running(fx, threadATurn.id);
      sessionA.emit({ type: 'tool_use', tool: 'edit', toolCallId: 'edit-a', input: { file: 'src/auth.ts' } });
      await touched(fx, threadATurn.id, 'src/auth.ts');
      sessionA.emit({ type: 'tool_result', tool: 'edit', toolCallId: 'edit-a', output: 'ok', isError: false });
      await sessionA.finish({}, true, 'Edited src/auth.ts.');
      await ended(fx, threadATurn.id, WRITER.id);

      // Second active unarchived topic touching the same file on provider 'spare', plus low/exhausted provider quota.
      const topicB = await topics.post({ actionId: 'cc-b', groupId: 'eng', text: 'Fix login bug', mentions: [WRITER.id] });
      const turnB = lastInput(fx, WRITER.id).turnId;
      await (await running(fx, turnB)).finish({
        open_thread: [{ localId: 'new_thread_1', title: 'Patch login', request: 'Patch auth', provider: 'spare', reason: 'Fix' }],
      }, true, 'Started login fix.');
      await ended(fx, turnB, WRITER.id);
      const threadB = (await topics.topic(topicB)).workers[0]!.threads[0]!.threadId;
      const threadBTurn = Object.values(fx.conversation.bot.snapshot().turns).find(t => t.threadId === threadB)!;
      const sessionB = await running(fx, threadBTurn.id);
      sessionB.emit({ type: 'tool_use', tool: 'edit', toolCallId: 'edit-b', input: { file: 'src/auth.ts' } });
      await touched(fx, threadBTurn.id, 'src/auth.ts');
      sessionB.emit({ type: 'tool_result', tool: 'edit', toolCallId: 'edit-b', output: 'ok', isError: false });
      await sessionB.finish({}, true, 'Patched src/auth.ts.');
      await ended(fx, threadBTurn.id, WRITER.id);

      fx.conversation.bot.ledger.transaction(s => {
        const state = stateOf(s.application);
        state.providers = {
          ...state.providers,
          usage: {
            [hash([fx.execution.deviceId, 'pi', null])]: {
              kind: 'available',
              readAt: Date.now(),
              rateLimited: false,
              windows: [{ usedRatio: 0.85 }],
            },
          },
          exhausted: {
            [hash([fx.execution.deviceId, 'spare', null])]: {
              deviceId: fx.execution.deviceId,
              provider: 'spare',
              account: null,
              until: Date.now() + 60_000,
              turnId: threadBTurn.id,
            },
          },
        };
      });

      // Now >= 2 active topics -> runs conflict check on Main Bot's own hidden root!
      const run1 = await checker.checkNow();
      expect(run1).toMatchObject({ checked: true, activeTopics: 2, turnId: expect.any(String) });
      const ccTurn1 = run1.turnId!;
      const ccPrompt1 = fx.conversation.bot.snapshot().turns[ccTurn1]!.request;
      expect(ccPrompt1).toContain('Refactor auth module');
      expect(ccPrompt1).toContain('Fix login bug');
      expect(ccPrompt1).toContain('Edit auth.ts');
      expect(ccPrompt1).toContain('Patch login');
      expect(ccPrompt1).toContain('src/auth.ts');
      expect(ccPrompt1).toContain('default (low (85% used))');
      expect(ccPrompt1).toContain('spare (exhausted');

      // Conflict-check Turn runs isolated from 1:1 plain chat, and is hidden while running.
      const ccSession1 = await running(fx, ccTurn1);
      expect(historyOf(fx, ccTurn1)).toEqual([]);
      const whileRunning = await service.view({ botId: MAIN.id, threadId: null });
      expect(whileRunning.thread!.items.some(item => item.kind === 'working' && item.turnId === ccTurn1)).toBe(false);
      expect(whileRunning.thread!.cancellable).not.toContain(ccTurn1);

      // Plain one-word reply ("OK") stays hidden in conversation view AND rail preview.
      await ccSession1.finish({}, true, 'OK');
      await ended(fx, ccTurn1, MAIN.id);
      const afterOk = await service.view({ botId: MAIN.id, threadId: null });
      expect(afterOk.thread!.items.map(item => item.kind)).toEqual(['input', 'reply']);
      expect(afterOk.thread!.items.every(item => !('text' in item) || !item.text.includes('Cross-topic conflict check'))).toBe(true);
      expect(afterOk.thread!.items.every(item => !('text' in item) || item.text !== 'OK')).toBe(true);
      expect(afterOk.bots.find(bot => bot.id === MAIN.id)?.last).toMatchObject({ kind: 'reply', text: 'Plain hello back.' });

      // Plain chat afterwards does not see the hidden conflict-check Turn in its history.
      const chat2 = await fx.conversation.send('chat-2', MAIN.id, mainThreadId(MAIN.id), 'Next plain chat');
      await running(fx, chat2);
      const plainHistory = JSON.stringify(historyOf(fx, chat2));
      expect(plainHistory).toContain('Plain hello back.');
      expect(plainHistory).not.toContain('Cross-topic conflict check');
      await (await running(fx, chat2)).finish({}, true, 'Still plain.');
      await ended(fx, chat2, MAIN.id);

      // No new topic activity since lastCheckAt -> next check is skipped.
      expect(await checker.checkNow()).toEqual({ checked: false, activeTopics: 0 });

      // New activity on both topics -> second check runs and raises ask_user -> question reaches owner!
      await new Promise(resolve => setTimeout(resolve, 10));
      await topics.post({ actionId: 'cc-a-2', topicId: topicA, text: 'Continue auth', mentions: [WRITER.id] });
      await topics.post({ actionId: 'cc-b-2', topicId: topicB, text: 'Continue login', mentions: [WRITER.id] });

      const run2 = await checker.checkNow();
      expect(run2.checked).toBe(true);
      const ccTurn2 = run2.turnId!;
      await (await running(fx, ccTurn2)).finish({
        ask_user: { question: 'Topics "Refactor auth module" and "Fix login bug" both edit src/auth.ts. Which goes first?', answerKind: 'text' },
      }, true, 'Conflict detected.');
      await ended(fx, ccTurn2, MAIN.id);

      const withConflict = await service.view({ botId: MAIN.id, threadId: null });
      // Input and plain reply of ccTurn2 are still hidden, while its ask_user question IS visible to the owner.
      expect(withConflict.thread!.items.some(item => item.kind === 'reply' && item.text === 'Conflict detected.')).toBe(false);
      const questionItem = withConflict.thread!.items.find(item => item.kind === 'question');
      expect(questionItem).toMatchObject({
        kind: 'question',
        question: { question: 'Topics "Refactor auth module" and "Fix login bug" both edit src/auth.ts. Which goes first?' },
      });
      expect(withConflict.thread!.thread.status).toBe('needs_you');

      // Answering the conflict question gives Main Bot the conflict-check context and shows the reply to the owner.
      const qId = questionItem!.kind === 'question' ? questionItem!.id : '';
      await fx.conversation.bot.answer(qId, 'Finish Refactor auth module first.');
      const answerTurn = Object.values(fx.conversation.bot.snapshot().turns).find(t => t.source === 'answer')!;
      await running(fx, answerTurn.id);
      expect(JSON.stringify(historyOf(fx, answerTurn.id))).toContain('Refactor auth module');
      await (await running(fx, answerTurn.id)).finish({}, true, 'Understood, prioritizing Refactor auth module.');
      await ended(fx, answerTurn.id, MAIN.id);
      const afterAnswer = await service.view({ botId: MAIN.id, threadId: null });
      expect(afterAnswer.thread!.items.some(item => item.kind === 'reply' && item.text === 'Understood, prioritizing Refactor auth module.')).toBe(true);
    } finally {
      await checker.stop();
      service.close();
    }
  }, 90_000);
});
