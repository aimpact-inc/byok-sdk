import { addRoutineThread, mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenantId } from '@byok-sdk/kernel';
import type { DeviceTerminal } from '@byok-sdk/host';
import {
  DEFAULT_RETRY,
  type ExecutionTemplate,
  type FrozenInput,
  enqueue,
  project,
  taskId,
} from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { template } from '@byok-sdk/example-host-execution-core/test-support';
import {
  type CollaborationState,
  availableProviders,
  boundThreadProvider,
  resolveTurnExecution,
  stateOf,
} from '@byok-sdk/bot-collaboration';
import { syncTurn } from '@byok-sdk/bot-collaboration/rules';
import { type CardSubject, cardVectors, seedCollaboration, SYNC_OPTIONS, type SyncIntentRecord, type SyncSubject, syncVectors } from '@byok-sdk/bot-collaboration/testing';
import { freezeIntent, type IntentFreeze } from './intents';
import { storedKey } from './layout';
import { testHostConfig, vectorClock } from './memory-subject.test-support';
import { openStore, POSTGRES_URL } from './postgres.test-support';
import { HostedCollaborationStore, runtimeFromPresence } from './store';
import { inSchema, lockScope } from './transaction';

let opened: Awaited<ReturnType<typeof openStore>> | undefined;
const store = () => opened!.store;
const table = (name: string) => `"${store().schema}".${name}`;

/** One H sync subject per call: a new scope of the shared test schema, seeded like the memory subject. */
async function hosted(): Promise<SyncSubject> {
  const scope = `tenant:${randomUUID()}`, pool = opened!.pool;
  await store().seed(scope, state => seedCollaboration(state));
  // The seeded Bot runs on `device`, so a freeze needs its H binding (#793 D2e).
  await store().bindDevice(scope, 'device');
  return {
    scope,
    commit: request => store().commit(scope, request, vectorClock),
    stored: () => store().dump(scope),
    state: () => store().read(scope),
    change: edit => store().seed(scope, edit),
    sync: async () => { await store().sync(scope, { ...SYNC_OPTIONS, history: undefined }); },
    intent: async turnId => {
      const found = await pool.query<{ key: string; source: SyncIntentRecord['source']; input: FrozenInput; wait_until: string }>(
        `SELECT key, source, input, wait_until::text FROM ${table('intent')} WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turnId)]);
      const row = found.rows[0];
      if (!row) return undefined;
      const { taskId: _, ...execution } = row.input;
      return { key: JSON.parse(row.key) as string, source: row.source, waitUntil: Number(row.wait_until), execution };
    },
    concludeIntent: async (turnId, conclusion) => {
      await pool.query(`UPDATE ${table('intent')} SET conclusion = $3 WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turnId), conclusion]);
    },
    projection: async id => (await pool.query<{ body: never }>(`SELECT body FROM ${table('outbox')} WHERE scope = $1 AND key = $2 AND kind = 'projection'`,
      [storedKey(scope), storedKey(id)])).rows.map(row => row.body),
  };
}
/** The H card subject (#793 S5): the H sync subject, whose sync runs at a given time. */
async function hostedCards(): Promise<CardSubject> {
  const subject = await hosted();
  return { ...subject, sync: async now => { await store().sync(subject.scope, { ...SYNC_OPTIONS, now, history: undefined }); } };
}
/** A concluded Turn `t1`, a queued user Turn `q1` and a queued continuation `q2`. Card `c1` stays pending in the H sync. */
function queueTurns(state: CollaborationState): void {
  Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
  state.cards.c1!.expiresAt = Number.MAX_SAFE_INTEGER;
  state.turns.q1 = { id: 'q1', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'First', status: 'queued', authority: 'owner' };
  state.turns.q2 = { id: 'q2', root: 'q1', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'continuation', request: 'Next', status: 'queued', authority: 'owner' };
}
const intentRow = async (scope: string, turnId: string) => (await opened!.pool.query<{ source: string; input: string; wait_until: string;
  cancel_reason: string | null; conclusion: string | null }>(
  `SELECT source, input::text, wait_until::text, cancel_reason, conclusion FROM ${table('intent')} WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turnId)])).rows[0];

/** #1358: Host templates on `device`, the old one with no toolset and the new one with `docs`. */
const OLD = template('device', 'main'), NEW = { ...template('other-device', 'main'), payload: { ...template('other-device', 'main').payload, requiredToolsets: ['docs'] } };
/** #1358: a store over the test schema whose Host config the test replaces between calls. */
function configured(models: Record<string, ExecutionTemplate>) {
  const config = { ...testHostConfig(), models };
  return { config, store: new HostedCollaborationStore(opened!.pool, store().schema, { host: async () => ({ ...config, models: structuredClone(config.models) }) }) };
}
const frozenExecution = async (scope: string, turnId: string) => JSON.parse((await intentRow(scope, turnId))!.input) as ExecutionTemplate;

it('freezes a hosted main Turn using the Bot model without provider settings or runtime descriptors', () => {
  const state = stateOf({});
  seedCollaboration(state);
  const turn = state.turns.t1!;
  turn.status = 'queued';
  state.team.bots.main!.model = 'bot-model';
  const { models: { default: template } } = testHostConfig();
  const models = { default: template!, 'bot-model': template! };
  const step = syncTurn(state, turn, { intent: () => undefined, executionStarted: () => false, retired: () => undefined },
    { ...SYNC_OPTIONS, providers: undefined }, () => {}, candidate => resolveTurnExecution(state, candidate, models, undefined, () => undefined, SYNC_OPTIONS.now));
  expect(step).toMatchObject({ kind: 'freeze', input: { execution: { payload: { coordinator: true } } } });
  expect(turn).toMatchObject({ provider: 'bot-model', status: 'processing' });
});

describe.skipIf(POSTGRES_URL === undefined)('H sync step on real Postgres (#793 D2b-2)', () => {
  beforeAll(async () => { opened = await openStore(); });
  afterAll(async () => { await opened?.close(); });

  syncVectors({ describe, it, expect }, 'H HostedCollaborationStore on Postgres', hosted, [{
    key: 'default', priority: 1, activeThreads: 0, tier: 'fast (sdk)',
    capabilities: ['coding (sdk)', 'reasoning (sdk)', 'tool_reliability (sdk)'], logicalModelId: 'glm-5.4',
    bestFor: 'Routine code edits, verification checks, and cost-effective execution (sdk)', quota: 'unsupported',
  }]);
  cardVectors({ describe, it, expect }, 'H HostedCollaborationStore on Postgres', hostedCards);

  it('offers a hosted coordinator only its Bot’s available providers from device presence', async () => {
    const h = await hosted(), config = testHostConfig();
    const defaultModel = config.models.default!;
    const withHarness = (harnessId: string): ExecutionTemplate => ({ ...defaultModel,
      payload: { ...defaultModel.payload, target: { lane: 'harness', harnessId, selection: { mode: 'device-default' } } } });
    const models = { default: defaultModel, disabled: defaultModel, remote: { ...defaultModel, deviceId: 'other-device' },
      absent: withHarness('absent'), unavailable: withHarness('unavailable'), noFolders: withHarness('no-folders') };
    const capabilities = { resume: true, selectionModes: ['device-default'], effort: false };
    const runtime = runtimeFromPresence([{
      deviceId: 'device', productId: 'test', deviceName: 'Device', revoked: false,
      presence: {
        level: 'online', observedAt: new Date(SYNC_OPTIONS.now).toISOString(), expiresAt: new Date(SYNC_OPTIONS.now + 60_000).toISOString(),
        harnesses: [
          { id: 'pi', capabilities, readerResourceFolders: true },
          { id: 'unavailable', capabilities, readerResourceFolders: true },
          { id: 'no-folders', capabilities },
        ],
        runtimeUnavailable: [{ id: 'unavailable', cause: 'version_blocked', retryable: false }],
      },
    }]);
    expect(runtime.describe('device', 'absent')).toBeUndefined();
    const hostedStore = new HostedCollaborationStore(opened!.pool, store().schema, {
      host: async () => ({ ...config, models, providers: { bots: { main: { overlays: {
        default: { note: 'Prefer for research' }, disabled: { enabled: false },
      } } } }, runtime }),
    });
    await h.change(state => {
      queueTurns(state);
      state.threads.executor = { id: 'executor', botId: 'main', title: 'Research', origin: 'owner', state: 'open',
        provider: 'default', createdAt: SYNC_OPTIONS.now, lastTurnOrdinal: 0 };
    });

    await hostedStore.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
    const { payload } = await frozenExecution(h.scope, 'q1');
    const schema = (await h.state()).schemas.q1!;
    expect(payload.coordinator).toBe(true);
    expect(schema.properties!.open_thread!.items!.properties!.provider!.enum).toEqual(['default']);
    expect(schema.properties!.retarget_thread!.items!.properties!.provider!.enum).toEqual(['default']);
    if (typeof payload.instruction !== 'string') throw new Error('Expected the inline coordinator instruction');
    const context = JSON.parse(payload.instruction.split('\n\nContextPack:\n').at(-1)!);
    expect(context.providers).toEqual([expect.objectContaining({
      key: 'default', logicalModelId: 'glm-5.4', activeThreads: 0, note: 'Prefer for research (user)',
    })]);
  });

  it('an owner opens a thread on the picked model, or on a recorded fallback, never on the first listed model (#3464)', async () => {
    const config = testHostConfig(), base = config.models.default!;
    const profiles = {
      opus: { family: 'anthropic', quotaAccount: 'claude', tier: 'deep', capabilities: ['coding', 'frontend', 'vision', 'long_context', 'reasoning', 'tool_reliability'], relativeSpeed: 'slow', relativeCost: 'high' },
      sol: { family: 'openai', quotaAccount: 'chatgpt', tier: 'deep', capabilities: ['coding', 'vision', 'reasoning', 'tool_reliability'], relativeSpeed: 'medium', relativeCost: 'medium' },
      haiku: { family: 'anthropic', quotaAccount: 'claude', tier: 'fast', capabilities: ['coding', 'vision', 'tool_reliability'], relativeSpeed: 'fast', relativeCost: 'low' },
    } as const;
    const harness = (harnessId: string, logicalModelId: keyof typeof profiles) => ({ ...base, logicalModelId, modelProfile: profiles[logicalModelId],
      payload: { ...base.payload, target: { lane: 'harness' as const, harnessId, selection: { mode: 'subscription' as const, modelId: logicalModelId } } } });
    const models = { 'claude:opus': harness('claude', 'opus'), 'codex:sol': harness('codex', 'sol'), 'claude:haiku': harness('claude', 'haiku') };
    const hostedStore = new HostedCollaborationStore(opened!.pool, store().schema, { host: async () => ({ ...config, models,
      providers: { coordinator: 'claude:opus', bots: { main: { threadModel: { model: 'claude:haiku' } } } },
      runtime: { turnAdmitted: () => true, describe: () => ({ readerResourceFolders: true, capabilities: { resume: true, durableLane: false } }) } }) });
    const readAt = SYNC_OPTIONS.now, used = (usedRatio: number) => ({ kind: 'available' as const, readAt, rateLimited: false,
      windows: [{ usedRatio, resetsAt: new Date(readAt + 3_600_000).toISOString() }] });
    for (const [claude, provider, providerFallback] of [
      [used(0.1), 'claude:haiku', undefined],
      [{ kind: 'read_failed' as const, readAt }, 'claude:haiku', undefined],
      [used(1), 'codex:sol', { picked: 'claude:haiku', reason: 'provider_exhausted' }],
    ] as const) {
      const h = await hosted();
      await h.change(state => {
        Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
        state.providers = { usage: { [hash(['device', 'claude', null])]: claude, [hash(['device', 'codex', null])]: used(0.1) } } as never;
      });
      const opening = await hostedStore.commit(h.scope, { scope: h.scope, commandId: 'open',
        command: { kind: 'open_thread', botId: 'main', requestId: 'open', title: 'Research' } }, vectorClock);
      if (opening.disposition.outcome !== 'accepted') throw new Error(JSON.stringify(opening.disposition));
      const threadId = opening.disposition.value as string;
      expect((await h.state()).threads[threadId]).toMatchObject({ provider });
      expect((await h.state()).threads[threadId]!.providerFallback).toEqual(providerFallback);

      await h.change(state => {
        state.turns.work = { id: 'work', root: 'work', botId: 'main', threadId, ordinal: ++state.threads[threadId]!.lastTurnOrdinal,
          source: 'user', request: 'Research', status: 'queued', authority: 'owner' };
      });
      await hostedStore.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
      expect((await frozenExecution(h.scope, 'work')).payload.target).toEqual(models[provider].payload.target);
      expect((await h.state()).threads[threadId]).toMatchObject({ provider });
    }
  });

  it('keeps the second executor input queued across syncs until the first intent settles', async () => {
    const h = await hosted(), threadId = 'executor';
    await h.change(state => {
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.threads[threadId] = { id: threadId, botId: 'main', title: 'Research', origin: 'owner', state: 'open',
        provider: 'default', createdAt: SYNC_OPTIONS.now, lastTurnOrdinal: 0 };
      for (const id of ['first', 'second']) {
        state.turns[id] = { id, root: id, botId: 'main', threadId, ordinal: ++state.threads[threadId]!.lastTurnOrdinal, source: 'user', request: id, status: 'queued', authority: 'owner' };
      }
    });

    await h.sync();
    expect((await frozenExecution(h.scope, 'first')).payload.homeAccess).toBe('memory-reader');
    expect(await h.intent('second')).toBeUndefined();
    await h.sync();
    expect((await h.state()).turns.second?.status).toBe('queued');
    expect(await h.intent('second')).toBeUndefined();

    await h.concludeIntent('first', 'succeeded');
    await h.sync();
    expect((await h.state()).turns.first?.conclusion).toBe('succeeded');
    expect((await frozenExecution(h.scope, 'second')).payload.homeAccess).toBe('memory-reader');
  });

  it('requeues a declined reader resume once and applies the fresh result to the same Turn', async () => {
    const h = await hosted(), id = 'reader', threadId = 'executor', freshKey = `${id}:fresh`;
    await h.change(state => {
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.threads[threadId] = { id: threadId, botId: 'main', title: 'Research', origin: 'owner', state: 'open', provider: 'default',
        session: { provider: 'default', runtimeId: 'pi', profileRevision: '1', sessionRef: 'prior-session' }, createdAt: SYNC_OPTIONS.now, lastTurnOrdinal: 0 };
      state.turns[id] = { id, root: id, botId: 'main', threadId, ordinal: ++state.threads[threadId]!.lastTurnOrdinal, source: 'user', request: 'Continue research', status: 'queued', authority: 'owner' };
      state.rejected.push({ botId: 'main', threadId, taskId: 'old-task', action: 'memory_save', reason: 'Unavailable' });
    });
    await h.sync();
    expect((await frozenExecution(h.scope, id)).payload.session).toEqual({ mode: 'resume', sessionRef: 'prior-session' });
    expect((await h.state()).rejected[0]?.consumedBy).toBe(id);

    const timestamp = new Date(SYNC_OPTIONS.now).toISOString();
    const attempt = { tenantId: tenantId(h.scope), deviceId: 'device', agentRef: { agentId: 'main', profileRevision: '1' }, updatedAt: timestamp };
    const declined = { v: 7, id: randomUUID(), ts: timestamp, type: 'task.decline', task_id: taskId(id, 0),
      payload: { code: 'reader_session_unavailable', reason: 'Session missing', retryable: false } } satisfies DeviceTerminal['envelope'];
    expect(await store().finish(h.scope, id, {
      terminal: { envelope: declined, recordedAt: timestamp }, attempt: { ...attempt, taskId: declined.task_id, status: 'failed' },
    }, vectorClock)).toBe('declined');

    // Hold the new freeze until history is available, so the re-queue's state is visible on its own.
    await store().sync(h.scope, { ...SYNC_OPTIONS, historyMode: true, history: new Map() });
    const queued = await h.state();
    expect(queued.turns[id]).toMatchObject({ status: 'queued', sessionReset: 'resume_failed' });
    expect(queued.turns[id]!.conclusion).toBeUndefined();
    expect(queued.threads[threadId]!.session).toBeUndefined();
    expect(queued.rejected[0]?.consumedBy).toBeUndefined();
    expect(await intentRow(h.scope, freshKey)).toBeUndefined();

    await h.sync();
    expect((await frozenExecution(h.scope, freshKey)).payload.session).toEqual({ mode: 'fresh' });
    expect((await h.state()).rejected[0]?.consumedBy).toBe(id);
    expect(await intentRow(h.scope, id)).toMatchObject({ conclusion: 'declined' });
    expect(await intentRow(h.scope, freshKey)).toMatchObject({ conclusion: null });

    // A profile edit while the replacement is running must not change the session's frozen revision.
    await h.change(state => { state.team.bots.main!.revision = '2'; });
    const outcome = { status_note: 'Recovered' };
    const completed = { v: 7, id: randomUUID(), ts: timestamp, type: 'task.complete', task_id: taskId(freshKey, 0),
      payload: { executor: { id: 'pi' }, summary: 'Done', sessionRef: 'new-session', document: outcome } } satisfies DeviceTerminal['envelope'];
    expect(await store().finish(h.scope, freshKey, {
      terminal: { envelope: completed, recordedAt: timestamp }, attempt: { ...attempt, taskId: completed.task_id, status: 'complete' },
    }, vectorClock)).toBe('succeeded');
    await h.sync();
    const settled = await h.state();
    expect(settled.turns[id]).toMatchObject({ conclusion: 'succeeded', sessionReset: 'resume_failed', outcome });
    expect(settled.threads[threadId]!.session).toEqual({ provider: 'default', runtimeId: 'pi', profileRevision: '1', sessionRef: 'new-session' });
    const stored = await h.stored();
    await h.sync();
    expect(await h.stored()).toBe(stored);
  });

  it('freezes a decided card\'s action_result Turn in the same sync that adds it: the new Turn starts another round', async () => {
    const h = await hostedCards(), result = hash(['action_result', 'c1']);
    await h.change(state => {
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.cards.c1!.expiresAt = Number.MAX_SAFE_INTEGER;
    });
    await h.commit({ scope: h.scope, commandId: 'decide', command: { kind: 'decide', cardId: 'c1', decision: 'rejected' } });
    await h.sync(SYNC_OPTIONS.now);
    expect((await h.state()).turns[result]).toMatchObject({ source: 'action_result' });
    expect(await h.intent(result)).toMatchObject({ key: result });
  });

  it('freezes the same input bytes as K4 enqueue in an L ledger, from the same rule step, with the same state', async () => {
    const h = await hosted();
    await h.change(queueTurns);
    await h.sync();
    // L writes a freeze step with K4 `enqueue` (syncTurnInLedger). Both Hosts resolve the offer before freezing it.
    const { models, providers, runtime } = testHostConfig();
    const root = mkdtempSync(join(tmpdir(), 'h-parity-')), ledger = new HostLedger(join(root, 'host.sqlite'), 'product:parity');
    try {
      ledger.transaction(s => {
        const state = stateOf(s.application);
        seedCollaboration(state);
        queueTurns(state);
        // Hosted reads the settings from scope config; the L resolver reads them from state.
        const providerState = { ...state, providers: { configuration: providers } };
        const boundProvider = (botId: string, key: string) => boundThreadProvider(providerState, botId, key, models, runtime, SYNC_OPTIONS.now, () => true);
        for (const turn of Object.values(state.turns)) {
          const choices = availableProviders(s, providerState, turn.botId, models, runtime, SYNC_OPTIONS.now, () => true);
          const step = syncTurn(state, turn, { intent: () => undefined, executionStarted: () => false, retired: () => undefined },
            { ...SYNC_OPTIONS, providers: choices.map(choice => choice.key), providerSummaries: choices.map(choice => choice.summary) },
            (id, value) => project(s, id, value), candidate => resolveTurnExecution(providerState, candidate, models, undefined, boundProvider, SYNC_OPTIONS.now));
          if (step?.kind === 'freeze') enqueue(s, ledger.tenant, step.input);
        }
      });
      const l = ledger.snapshot();
      for (const turnId of ['q1', 'q2']) {
        const intent = l.intents[Object.keys(l.intents).find(id => l.intents[id]!.key === turnId)!]!, row = (await intentRow(h.scope, turnId))!;
        expect(row.input, turnId).toBe(JSON.stringify(l.executions[taskId(turnId, 0)]!.input));
        expect([row.source, Number(row.wait_until)], turnId).toEqual([intent.source, intent.waitUntil]);
      }
      expect(Object.keys(l.intents)).toHaveLength(2);
      expect(JSON.stringify(await h.state())).toBe(JSON.stringify(stateOf(l.application)));
    } finally {
      ledger.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cancels and concludes the never-tried intent of an archived Bot, the next sync reports its Turn, and a third changes nothing', async () => {
    const h = await hosted();
    await h.change(queueTurns);
    await h.sync();
    await h.change(state => { state.team.bots.main!.archived = true; });
    const archived = await h.stored();
    await h.sync();
    // The cancel changes only intent rows, so this also shows that the stored bytes cover them.
    expect(await h.stored()).not.toBe(archived);
    // No submit tried these rows, so no SDK attempt can exist: the cancel write concludes them, as K4 queuedExpiry does.
    expect(await intentRow(h.scope, 'q1')).toMatchObject({ cancel_reason: 'cancelled', conclusion: 'cancelled' });
    expect(await intentRow(h.scope, 'q2')).toMatchObject({ cancel_reason: 'cancelled', conclusion: 'cancelled' });
    await h.sync();
    const state = await h.state();
    for (const turnId of ['q1', 'q2']) {
      expect(state.turns[turnId], turnId).toMatchObject({ status: 'failed', conclusion: 'cancelled', reported: true });
      expect(await h.projection(`bot-turn:${turnId}`), turnId).toHaveLength(1);
    }
    const stored = await h.stored();
    await h.sync();
    expect(await h.stored()).toBe(stored);
  });

  it('cancels both started and untried intents of an archived Bot, matching L (Settled #14)', async () => {
    const h = await hosted();
    await h.change(queueTurns);
    await h.sync();
    // The reconciliation saw a claim of q1: L reads the same fact from the K4 execution (K8 commit.ts executionStarted).
    await opened!.pool.query(`UPDATE ${table('intent')} SET submission = 'delivered', tries = 1, started = true WHERE scope = $1 AND key = $2`,
      [storedKey(h.scope), storedKey('q1')]);
    await h.change(state => { state.team.bots.main!.archived = true; });
    await h.sync();
    // Settled #14: archiving/stopping a Bot interrupts running runs too (tried q1 gets cancel_reason='cancelled' awaiting reconciliation; untried q2 concludes immediately).
    expect(await intentRow(h.scope, 'q1')).toMatchObject({ cancel_reason: 'cancelled', conclusion: null });
    expect(await intentRow(h.scope, 'q2')).toMatchObject({ cancel_reason: 'cancelled', conclusion: 'cancelled' });
    const state = await h.state();
    expect([state.turns.q1!.status, state.turns.q1!.conclusion]).toEqual(['processing', undefined]);
  });

  it('refuses a freeze input with a K4 retry policy, and writes nothing (#793 D2d option A)', async () => {
    const h = await hosted();
    const before = await h.stored();
    await expect(inSchema(opened!.pool, store().schema, async client => {
      await lockScope(client, storedKey(h.scope));
      return freezeIntent(client, h.scope, { key: 'r1', source: 'user', waitUntil: 1, execution: template('device'), retry: DEFAULT_RETRY } as IntentFreeze);
    })).rejects.toThrow('H intents have no retry policy');
    expect(await h.stored()).toBe(before);
  });

  it('in history mode, freezes a Turn only with its own history rows', async () => {
    const h = await hosted();
    await h.change(queueTurns);
    await store().sync(h.scope, { ...SYNC_OPTIONS, historyMode: true, history: new Map([['q1', { rows: [], digest: 'digest-q1' }]]) });
    const state = await h.state();
    expect([state.turns.q1!.status, state.turns.q1!.historyDigest]).toEqual(['processing', 'digest-q1']);
    expect([state.turns.q2!.status, state.turns.q2!.historyDigest]).toEqual(['queued', undefined]);
    expect(await intentRow(h.scope, 'q1')).toBeDefined();
    expect(await intentRow(h.scope, 'q2')).toBeUndefined();
  });

  it('runs to a fixed point: one sync cancels the untried intent of an archived Bot and ends its Turn, as the L pass drains again (#793 D2f-3)', async () => {
    const h = await hosted();
    await h.change(queueTurns);
    await h.sync();
    expect(await intentRow(h.scope, 'q1')).toMatchObject({ cancel_reason: null, conclusion: null });
    await h.change(state => { state.team.bots.main!.archived = true; });
    await h.sync();
    expect(await intentRow(h.scope, 'q1')).toMatchObject({ cancel_reason: 'cancelled', conclusion: 'cancelled' });
    expect((await h.state()).turns.q1).toMatchObject({ status: 'failed', conclusion: 'cancelled', reported: true });
  });

  describe('cancel_turn of a Turn with a frozen intent runs the K4 cancel in its commit, as L does (#793 D2f-4)', () => {
    const cancel = (h: SyncSubject, turnId: string) => h.commit({ scope: h.scope, commandId: `cancel-${turnId}`, command: { kind: 'cancel_turn', turnId } });
    async function frozen() {
      const h = await hosted();
      await h.change(queueTurns);
      await h.sync();
      expect(await intentRow(h.scope, 'q1')).toMatchObject({ cancel_reason: null, conclusion: null });
      return h;
    }

    it('concludes an untried intent cancelled in the commit, and the next sync ends its Turn', async () => {
      const h = await frozen();
      await cancel(h, 'q1');
      expect(await intentRow(h.scope, 'q1')).toMatchObject({ cancel_reason: 'cancelled', conclusion: 'cancelled' });
      expect((await h.state()).turns.q1).toMatchObject({ status: 'processing' });
      await h.sync();
      expect((await h.state()).turns.q1).toMatchObject({ status: 'failed', conclusion: 'cancelled', reported: true });
    });

    it('keeps a tried intent open with its cancel reason, for the reconciliation to check its attempt', async () => {
      const h = await frozen();
      await opened!.pool.query(`UPDATE ${table('intent')} SET tries = 1, submission = 'uncertain' WHERE scope = $1 AND key = $2`,
        [storedKey(h.scope), storedKey('q1')]);
      await cancel(h, 'q1');
      expect(await intentRow(h.scope, 'q1')).toMatchObject({ cancel_reason: 'cancelled', conclusion: null });
      expect((await h.state()).turns.q1).toMatchObject({ status: 'processing' });
    });
  });

  it('holds main when the Bot coordinator override is missing, then freezes it when that template returns', async () => {
    const h = await hosted(), { config, store: hosts } = configured({ default: OLD });
    config.providers = { coordinator: 'default', bots: { main: { coordinator: 'b' } } };
    await h.change(state => { seedCollaboration(state, 'external'); queueTurns(state); delete state.turns.q2; });
    const snapshot = { revision: 2, bots: [{ id: 'main', name: 'Main', role: 'Team owner', persona: '', model: 'default', mainBot: true }] };
    await hosts.commit(h.scope, { scope: h.scope, commandId: 'team', command: { kind: 'team_snapshot', snapshot } }, vectorClock);
    // The profile change waits for its persona projection, as in homes.test.ts.
    await h.change(state => { state.team.bots.main!.readyRevision = state.team.bots.main!.revision; });
    await hosts.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
    expect((await h.state()).turns.q1).toMatchObject({ status: 'blocked', blockedReason: 'Unavailable coordinator model: b' });
    expect(await intentRow(h.scope, 'q1')).toBeUndefined();
    config.models = { default: OLD, b: NEW };
    await hosts.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
    const state = await h.state(), bot = state.team.bots.main!;
    expect(state.turns.q1!.provider).toBe('b');
    expect(await frozenExecution(h.scope, 'q1')).toMatchObject({ deviceId: 'device',
      payload: { requiredToolsets: ['docs'], agentRef: { agentId: 'main', profileRevision: bot.revision } } });
  });

  it('uses the App coordinator for main when the Bot has no override', async () => {
    const h = await hosted(), { config, store: hosts } = configured({ default: OLD, coordinator: NEW });
    config.providers = { coordinator: 'coordinator' };
    await hosts.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
    expect((await h.state()).turns.t1!.provider).toBe('coordinator');
    expect(await frozenExecution(h.scope, 't1')).toMatchObject({ deviceId: 'device', payload: { requiredToolsets: ['docs'] } });
  });

  it('binds an unassigned executor thread to the first available provider in user order', async () => {
    const h = await hosted(), threadId = 'executor';
    const preferred = { ...NEW, deviceId: 'device' };
    const { config, store: hosts } = configured({ default: OLD, offline: OLD, preferred });
    const classification = { tier: 'fast' as const, capabilities: ['coding' as const] };
    config.providers = { overlays: {
      default: { classification, priority: 3 },
      offline: { classification, priority: 1, unavailable: true },
      preferred: { classification, priority: 2 },
    } };
    await h.change(state => {
      state.threads[threadId] = { id: threadId, botId: 'main', title: 'Research', origin: 'owner', state: 'open', createdAt: SYNC_OPTIONS.now, lastTurnOrdinal: 0 };
      state.turns.t1!.threadId = threadId;
    });
    await hosts.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
    const state = await h.state();
    expect(state.threads[threadId]!.provider).toBe('preferred');
    expect(state.turns.t1!.provider).toBe('preferred');
    expect(await frozenExecution(h.scope, 't1')).toMatchObject({ payload: { requiredToolsets: ['docs'], homeAccess: 'memory-reader' } });
  });

  it('#1358: freezes a later Turn of an existing Bot with the config\'s new template, and a frozen Turn keeps its own', async () => {
    const h = await hosted(), { config, store: hosts } = configured({ default: OLD });
    await h.change(state => { queueTurns(state); delete state.turns.q2; });
    await hosts.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
    config.models = { default: NEW };
    await h.change(state => { state.turns.q3 = { ...state.turns.q1!, id: 'q3', root: 'q3', ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, request: 'Later', status: 'queued' }; });
    await hosts.sync(h.scope, { ...SYNC_OPTIONS, history: undefined });
    const agentRef = { agentId: 'main', profileRevision: '1' };
    expect((await frozenExecution(h.scope, 'q1')).payload).not.toHaveProperty('requiredToolsets');
    expect(await frozenExecution(h.scope, 'q3')).toMatchObject({ deviceId: 'device', payload: { requiredToolsets: ['docs'], agentRef } });
    expect((await h.state()).team.bots.main!.execution).toMatchObject({ deviceId: 'device', payload: { agentRef } });
  });

  it('refuses a routine Turn that has no occurrence row, and writes nothing (#793 D2f)', async () => {
    const h = await hosted();
    await h.change(state => {
      queueTurns(state);
      const id = `occurrence:${hash('no occurrence row')}`;
      const thread = addRoutineThread(state, 'main', 'daily', 'Daily', SYNC_OPTIONS.now);
      state.turns[id] = { id, root: id, botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'routine', request: 'Daily', status: 'queued', authority: 'owner' };
    });
    const before = await h.stored();
    await expect(h.sync()).rejects.toThrow('Host occurrence not found');
    expect(await h.stored()).toBe(before);
  });
});
