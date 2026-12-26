import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { IntentInput } from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host';
import { type AgentMessageInput, type ExecutionServer, HostLedger } from '@byok-sdk/host/node';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { BotCollaboration, type BotOptions, type HostIntentHandler } from './host';
import { IntentOutcomeError } from './host-kit';
import { botLedgerOptions } from './compaction';
import type { HostIntentMessageHandler } from './host';
import type { MessageDisposition } from './host-kit';
import { sealLedger } from './switch';
import { addTurn, stateOf } from './model';
import { addBot, updateBot } from './team';
import { deliverRoutine, routineOf, seedRoutine } from './routines.test-support';
import type { HomeServer } from './home-projections';
import { coordinatorAccounts, dueQuotaReads, recordQuotaRead, type BotExecutionTemplate, type BotRuntimeAccess } from './providers';
import type { ExecutionTarget } from '@byok-sdk/wire';
import {
  MODEL_PROFILES,
  isLogicalModelId,
} from '../../../examples/desktop-bot-app/src/host/keys/model-profiles.js';

/**
 * #882: the Host's own K4 work on the Bot tenant's core. A fake server: a submitted task with the K4 test contract
 * completes at once unless `paused`; a Bot Turn task never completes, so its intent stays in flight.
 */
const submitted = new Map<string, { taskId: string; deviceId: string; payload: { agentRef: unknown; terminalProjection: { contract: string } } }>();
let paused = false;
/** Task ids that got an SDK cancel. Unless `paused`, such a task ends with a `task.cancelled` terminal. */
const cancels: string[] = [];
/** When set, a Bot Turn task completes with the result document that it returns for the task id. */
let botDocument: ((taskId: string) => unknown) | undefined;
const pendingApprovals = new Map<string, string>();
const botTerminals = new Map<string, { type: 'task.fail' | 'task.decline'; payload: object }>();
const server = {
  executions: { submit: async (input: { taskId: string; deviceId: string; payload: { agentRef: unknown; terminalProjection: { contract: string } } }) => {
    submitted.set(input.taskId, input); return {};
  } },
  tasks: {
    get: async (taskId: string) => ({ pendingApprovalId: pendingApprovals.get(taskId) }),
    offer: async (taskId: string) => {
      const input = submitted.get(taskId);
      return input && { taskId, deviceId: input.deviceId, type: 'task.offer', payload: input.payload, delivered: true };
    },
    deviceTerminal: async (taskId: string) => {
      const input = submitted.get(taskId);
      if (!input || paused) return undefined;
      if (cancels.includes(taskId)) return { envelope: { type: 'task.cancelled', task_id: taskId, payload: {} } };
      if (input.payload.terminalProjection.contract === 'host-core-test-v1') {
        return { envelope: { type: 'task.complete', task_id: taskId, payload: { document: { summary: 'host research done' } } } };
      }
      const terminal = botTerminals.get(taskId);
      if (terminal) return { envelope: { ...terminal, task_id: taskId } };
      const document = botDocument?.(taskId);
      return document === undefined ? undefined : { envelope: { type: 'task.complete', task_id: taskId, payload: { document, executor: { id: 'pi' }, sessionRef: `session-${taskId}` } } };
    },
    attempt: async (taskId: string) => {
      const input = submitted.get(taskId);
      return input && { taskId, deviceId: input.deviceId, agentRef: input.payload.agentRef, status: 'completed', claimedExecutor: { id: 'pi' }, ownerDeviceId: input.deviceId };
    },
    cancel: async (taskId: string) => { cancels.push(taskId); },
  },
  wakes: { pending: async () => [], schedule: async () => undefined, cancel: async () => undefined },
} as unknown as ExecutionServer;

let root: string | undefined, ledger: HostLedger | undefined, bot: BotCollaboration | undefined;
afterEach(async () => {
  await bot?.close(); ledger?.close();
  if (root) rmSync(root, { recursive: true, force: true });
  root = ledger = bot = undefined; paused = false; botDocument = undefined;
  submitted.clear(); botTerminals.clear(); pendingApprovals.clear(); cancels.length = 0;
});
function openBot(hostIntents: Record<string, HostIntentHandler>, extra: Partial<BotOptions> = {}, homes?: HomeServer): BotCollaboration {
  root ??= mkdtempSync(join(tmpdir(), 'k8-host-intents-'));
  ledger ??= new HostLedger(join(root, 'host.sqlite'), 'tenant', botLedgerOptions);
  return new BotCollaboration({ ...server, ...homes }, ledger, { ...testProviderOptions(), botId: 'main', execution: template('device'), connector: { start: () => {} }, hostIntents, ...extra });
}
async function restart(hostIntents: Record<string, HostIntentHandler>, extra: Partial<BotOptions> = {}): Promise<BotCollaboration> {
  await bot!.close(); ledger!.close();
  bot = ledger = undefined;
  return openBot(hostIntents, extra);
}
const KEY = 'host-research-1', WAIT_UNTIL = Date.now() + 600_000;
const input = (extra: Partial<IntentInput> = {}): IntentInput => ({ key: KEY, source: 'user', execution: template('device', 'research'), waitUntil: WAIT_UNTIL, ...extra });
const refusals = () => bot!.snapshot().audit.filter(row => row.startsWith('Intent outcome refused'));

it('settles a Host intent through its handler in the terminal transaction, and keeps the K8 revision', async () => {
  const seen: unknown[] = [];
  bot = openBot({ research: (document, tx) => { seen.push(document); tx.application.research = { done: true }; } });
  const revision = bot.snapshot().revision;
  const intent = await bot.enqueueHostIntent(input(), 'research');
  expect({ conclusion: intent.conclusion, seen, research: ledger!.snapshot().application.research, revision: bot.snapshot().revision })
    .toEqual({ conclusion: 'succeeded', seen: [{ summary: 'host research done' }], research: { done: true }, revision });
  expect(bot.snapshot().hostIntents).toEqual({ [KEY]: { handler: 'research' } });
  // An exact replay returns the settled intent, and the handler does not run again.
  expect((await bot.enqueueHostIntent(input(), 'research')).id).toBe(intent.id);
  expect(seen).toHaveLength(1);
});

it('refuses a handler name, a key or an execution that the Host intent cannot own', async () => {
  paused = true;
  bot = openBot({ research: () => {}, other: () => {} });
  await expect(bot.enqueueHostIntent(input(), 'missing')).rejects.toThrow('Unknown Host intent handler: missing');
  await bot.enqueueHostIntent(input(), 'research');
  await expect(bot.enqueueHostIntent(input(), 'other')).rejects.toThrow('Host intent identity conflict');
  await expect(bot.enqueueHostIntent(input({ waitUntil: WAIT_UNTIL + 1 }), 'research')).rejects.toThrow('Intent identity conflict');
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  await expect(bot.enqueueHostIntent(input({ key: turnId }), 'research')).rejects.toThrow('the key is a Bot Turn');
  await bot.core.enqueue(input({ key: 'direct' }));
  await expect(bot.enqueueHostIntent(input({ key: 'direct' }), 'research')).rejects.toThrow('Host intent identity conflict');
});

it('rejects each drain for a terminal whose key K8 never wrote, and audits it once', async () => {
  bot = openBot({});
  // A direct `core.enqueue` is not a Host intent. Its success must not settle as a Bot outcome or as a silent success.
  await bot.core.enqueue(input());
  const refused = { name: 'IntentOutcomeError', key: KEY, code: 'unknown_intent', message: 'No Bot Turn or Host intent has this key' };
  await expect(bot.drain()).rejects.toMatchObject(refused);
  await expect(bot.drain()).rejects.toBeInstanceOf(IntentOutcomeError);
  // Every API that runs a pass rejects too, after its own commit.
  await expect(bot.input('k1', 'hello', { threadId: bot.mainThreadId() })).rejects.toMatchObject(refused);
  expect(bot.core.intent(KEY)).toMatchObject({ phase: 'inflight' });
  expect(bot.core.intent(KEY)?.conclusion).toBeUndefined();
  expect(refusals()).toEqual([`Intent outcome refused unknown_intent: ${KEY} No Bot Turn or Host intent has this key`]);
});

it('keeps a failed handler intent open across a restart, and a fixed handler settles it', async () => {
  bot = openBot({ research: () => { throw new Error('research store offline'); } });
  await expect(bot.enqueueHostIntent(input(), 'research')).rejects.toMatchObject({ code: 'handler_failed', message: 'research store offline' });
  await expect(bot.drain()).rejects.toMatchObject({ code: 'handler_failed' });
  expect(bot.core.intent(KEY)?.conclusion).toBeUndefined();
  expect(refusals()).toEqual([`Intent outcome refused handler_failed: ${KEY} research store offline`]);
  // The ledger stores the handler name, so a restart without that handler fails closed.
  await expect(restart({})).rejects.toThrow('An open Host intent needs the handler research');
  const seen: unknown[] = [];
  bot = openBot({ research: document => { seen.push(document); } });
  await bot.recover();
  await bot.drain();
  expect({ conclusion: bot.core.intent(KEY)?.conclusion, seen }).toEqual({ conclusion: 'succeeded', seen: [{ summary: 'host research done' }] });
});

const ownerFailures = () => bot!.snapshot().audit.filter(row => row.startsWith('Intent failed by owner'));

it('fails a stuck intent on an owner call, so drain moves past it and the Bot FIFO runs', async () => {
  bot = openBot({});
  // A direct `core.enqueue` on the Main Bot's agentRef: its refused terminal holds the Bot's FIFO.
  await bot.core.enqueue(input({ execution: template('device') }));
  await expect(bot.input('k1', 'hello', { threadId: bot.mainThreadId() })).rejects.toMatchObject({ code: 'unknown_intent' });
  const turnIntent = () => Object.values(ledger!.snapshot().intents).find(row => row.key !== KEY);
  // Without the owner call, the intent stays and each drain rejects.
  await expect(bot.drain()).rejects.toMatchObject({ code: 'unknown_intent' });
  expect({ host: bot.core.intent(KEY)?.conclusion, turn: turnIntent()?.phase }).toEqual({ host: undefined, turn: 'queued' });
  await bot.failStuckIntent(KEY);
  expect({ host: bot.core.intent(KEY)?.conclusion, turn: turnIntent()?.phase }).toEqual({ host: 'failed', turn: 'inflight' });
  await expect(bot.drain()).resolves.toBeUndefined();
  expect(ownerFailures()).toEqual([`Intent failed by owner unknown_intent: ${KEY} No Bot Turn or Host intent has this key`]);
});

it('fails a failed handler intent after a restart, and only the probe drain of the call runs the handler', async () => {
  let calls = 0;
  const failing: HostIntentHandler = () => { calls++; throw new Error('research store offline'); };
  bot = openBot({ research: failing });
  await expect(bot.enqueueHostIntent(input(), 'research')).rejects.toMatchObject({ code: 'handler_failed' });
  // A fresh process has no refusal yet; the call drains first to find it.
  bot = await restart({ research: failing });
  const before = calls;
  await bot.failStuckIntent(KEY);
  // The drain inside the call applies the terminal once more; the settle and later drains run no handler.
  expect({ conclusion: bot.core.intent(KEY)?.conclusion, calls }).toEqual({ conclusion: 'failed', calls: before + 1 });
  await expect(bot.drain()).resolves.toBeUndefined();
  expect(calls).toBe(before + 1);
  expect(ownerFailures()).toEqual([`Intent failed by owner handler_failed: ${KEY} research store offline`]);
  // The ownership record stays until K4 compacts the intent, so an exact replay returns the failed intent.
  expect(bot.snapshot().hostIntents).toEqual({ [KEY]: { handler: 'research' } });
  expect((await bot.enqueueHostIntent(input(), 'research')).conclusion).toBe('failed');
  // A settled intent needs no handler at a restart.
  bot = await restart({});
});

it('refuses to fail an unknown key, an intent that can still settle, a settled intent and a non-owner', async () => {
  paused = true;
  bot = openBot({ research: () => {} });
  await expect(bot.failStuckIntent('missing')).rejects.toMatchObject({ name: 'HostIntentError', key: 'missing', code: 'unknown_intent' });
  await bot.enqueueHostIntent(input(), 'research');
  await expect(bot.failStuckIntent(KEY)).rejects.toMatchObject({ code: 'not_stuck', message: `Intent is not stuck: ${KEY} has no refused terminal` });
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  await expect(bot.failStuckIntent(turnId)).rejects.toMatchObject({ key: turnId, code: 'not_stuck' });
  await expect(bot.failStuckIntent(KEY, { id: 'guest', kind: 'human' })).rejects.toThrow('not_owner: failStuckIntent needs the owner principal');
  paused = false;
  await bot.drain();
  await expect(bot.failStuckIntent(KEY)).rejects.toMatchObject({ code: 'already_settled', message: `Intent already settled: ${KEY}` });
  expect(bot.core.intent(KEY)?.conclusion).toBe('succeeded');
  expect(ownerFailures()).toEqual([]);
});

it('throws the error of a drain that stopped before it reached the intent', async () => {
  paused = true;
  bot = openBot({ research: () => {} });
  await bot.enqueueHostIntent(input(), 'research');
  const drain = vi.spyOn(bot.core, 'drain').mockRejectedValueOnce(new Error('scan stopped'));
  onTestFinished(() => { drain.mockRestore(); });
  await expect(bot.failStuckIntent(KEY)).rejects.toThrow('scan stopped');
  expect(drain).toHaveBeenCalledTimes(1);
  expect(bot.core.intent(KEY)?.conclusion).toBeUndefined();
  expect(ownerFailures()).toEqual([]);
});

it('refuses to fail a Bot Turn that is only queued behind another stuck intent', async () => {
  bot = openBot({});
  // The stuck direct intent holds the head of the Bot FIFO, so the queued Turn has no refusal of its own.
  await bot.core.enqueue(input({ execution: template('device') }));
  await expect(bot.input('k1', 'hello', { threadId: bot.mainThreadId() })).rejects.toMatchObject({ code: 'unknown_intent' });
  const turnId = Object.values(ledger!.snapshot().intents).find(row => row.key !== KEY)!.key;
  await expect(bot.failStuckIntent(turnId)).rejects.toThrow(`Intent is not stuck: ${turnId} has no refused terminal`);
  expect(ownerFailures()).toEqual([]);
});

it('fails a Bot Turn whose outcome commit throws on an owner call, so its FIFO moves on and the Turn ends failed', async () => {
  // The first Bot Turn task completes with a document outside its frozen schema, so K8's outcome commit throws in the K4
  // terminal transaction. Later tasks stay in flight.
  let first: string | undefined;
  botDocument = taskId => (first ??= taskId) === taskId ? { summary: 'not a Bot Turn outcome' } : undefined;
  bot = openBot({});
  const refused = { name: 'IntentOutcomeError', code: 'outcome_failed', message: 'Outcome differs from the frozen schema' };
  await expect(bot.input('k1', 'hello', { threadId: bot.mainThreadId() })).rejects.toMatchObject(refused);
  const turnId = Object.keys(bot.snapshot().turns)[0]!;
  await expect(bot.drain()).rejects.toMatchObject({ ...refused, key: turnId });
  expect(bot.core.intent(turnId)).toMatchObject({ phase: 'inflight' });
  expect(refusals()).toEqual([`Intent outcome refused outcome_failed: ${turnId} Outcome differs from the frozen schema`]);
  // The next Turn of the Bot waits behind it.
  await expect(bot.input('k2', 'next', { threadId: bot.mainThreadId() })).rejects.toMatchObject(refused);
  const next = () => Object.values(ledger!.snapshot().intents).find(row => row.key !== turnId)!;
  expect(next().phase).toBe('queued');
  await bot.failStuckIntent(turnId);
  expect(bot.core.intent(turnId)?.conclusion).toBe('failed');
  expect(bot.snapshot().turns[turnId]).toMatchObject({ status: 'failed', conclusion: 'failed', reported: true, settleCode: 'outcome_failed' });
  expect(ownerFailures()).toEqual([`Intent failed by owner outcome_failed: ${turnId} Outcome differs from the frozen schema`]);
  expect(next().phase).toBe('inflight');
  // #1405: the code is in the ledger, so a restart reads it, and a retry refuses by code.
  bot = await restart({});
  expect(bot.snapshot().turns[turnId]!.settleCode).toBe('outcome_failed');
  await expect(bot.failStuckIntent(turnId)).rejects.toMatchObject({ code: 'already_settled' });
});

it('refuses an async handler, and consumes its rejection', async () => {
  const unhandled: unknown[] = [], record = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', record);
  onTestFinished(() => { process.off('unhandledRejection', record); });
  bot = openBot({ research: async () => { throw new Error('async research failed'); } });
  await expect(bot.enqueueHostIntent(input(), 'research')).rejects.toMatchObject({ code: 'handler_failed', message: 'Host intent handler must be synchronous' });
  expect(bot.core.intent(KEY)?.conclusion).toBeUndefined();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(unhandled).toEqual([]);
});

it('holds the Main Bot FIFO only until its Host intent settles', async () => {
  paused = true;
  bot = openBot({ research: () => {} });
  // The Main Bot's agentRef: one FIFO for the Host intent and the Bot's Turns.
  await bot.enqueueHostIntent(input({ execution: template('device') }), 'research');
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  const turnIntent = () => Object.values(ledger!.snapshot().intents).find(row => row.key === turnId);
  expect({ host: bot.core.intent(KEY)?.phase, turn: turnIntent()?.phase, submitted: submitted.size }).toEqual({ host: 'inflight', turn: 'queued', submitted: 1 });
  paused = false;
  await bot.drain();
  expect({ host: bot.core.intent(KEY)?.conclusion, turn: turnIntent()?.phase, submitted: submitted.size }).toEqual({ host: 'succeeded', turn: 'inflight', submitted: 2 });
});

it('removes the ownership record once K4 compacts the intent', async () => {
  bot = openBot({ research: () => {} });
  await bot.enqueueHostIntent(input(), 'research');
  await bot.core.flushProjections(async () => {});
  expect(ledger!.compact({ acknowledgedIntentKeys: [KEY], now: Date.now(), tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS })).toMatchObject({ compactedIntents: 1 });
  await bot.drain();
  expect(bot.snapshot().hostIntents).toEqual({});
});

it('opens without the handler of a Host intent that K4 compacted before the next pass', async () => {
  bot = openBot({ research: () => {} });
  await bot.enqueueHostIntent(input(), 'research');
  await bot.core.flushProjections(async () => {});
  await bot.close(); bot = undefined;
  // No pass runs between this compaction and the restart, so the ownership record is still stored.
  ledger!.compact({ acknowledgedIntentKeys: [KEY], now: Date.now(), tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS });
  bot = openBot({});
  expect(bot.snapshot().hostIntents).toEqual({ [KEY]: { handler: 'research' } });
  await bot.drain();
  expect(bot.snapshot().hostIntents).toEqual({});
});

it('passes reconcileMs and onOutbox to the K4 core', async () => {
  expect(() => openBot({}, { reconcileMs: 0 })).toThrow('Reconciliation interval must be positive');
  const hints: string[] = [];
  bot = openBot({ research: (_document, tx) => { tx.publish('research', { done: true }); } }, { onOutbox: () => { hints.push('outbox'); } });
  await bot.enqueueHostIntent(input(), 'research');
  await vi.waitFor(() => expect(hints).not.toEqual([]));
});

const handled = (keys: string[]): HostIntentHandler => (_document, tx) => { keys.push(tx.intent.key); };

it('cancels an unsubmitted Host intent, so no handler runs and the Bot FIFO moves on, and a replay is already settled', async () => {
  paused = true;
  const keys: string[] = [];
  bot = openBot({ research: handled(keys) });
  // One Main Bot FIFO: a submitted Host intent, then the one to cancel, then a Bot Turn.
  for (const key of ['head', KEY]) await bot.enqueueHostIntent(input({ key, execution: template('device') }), 'research');
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  await expect(bot.cancelHostIntent(KEY)).resolves.toEqual({ key: KEY, result: 'cancelled', conclusion: 'cancelled' });
  paused = false;
  await bot.drain();
  expect({ keys, turn: bot.core.intent(turnId)?.phase, submitted: submitted.size }).toEqual({ keys: ['head'], turn: 'inflight', submitted: 2 });
  // K4 keeps the cancel on the intent row, so a restart reads the same fact and a replay sends nothing.
  bot = await restart({ research: handled(keys) });
  expect(bot.core.intent(KEY)).toMatchObject({ conclusion: 'cancelled', cancelReason: 'cancelled' });
  await expect(bot.cancelHostIntent(KEY)).resolves.toEqual({ key: KEY, result: 'already_settled', conclusion: 'cancelled' });
  expect({ keys, cancels }).toEqual({ keys: ['head'], cancels: [] });
});

it('cancels chosen queued Host intents atomically without a pass and replays after restart (#2003)', async () => {
  paused = true;
  const handledKeys: string[] = [], handlers = { research: handled(handledKeys) }, options = { deviceConcurrency: 2 };
  bot = openBot(handlers, options);
  for (const [key, source, agent] of [['z', 'user', 'z'], ['a', 'bot', 'research'], ['a2', 'user', 'research'], ['b', 'bot', 'other']] as const)
    await bot.enqueueHostIntent(input({ key, source, execution: template('device', agent) }), 'research');
  expect(['z', 'a', 'a2', 'b'].map(key => bot!.core.intent(key)!.phase)).toEqual(['inflight', 'queued', 'queued', 'queued']);
  const transaction = vi.spyOn(ledger!, 'transaction'), drain = vi.spyOn(bot.core, 'drain'), count = submitted.size;
  const result = [{ key: 'a', result: 'cancelled', conclusion: 'cancelled' }, { key: 'b', result: 'cancelled', conclusion: 'cancelled' }];
  await expect(bot.cancelHostIntents(['a', 'b'])).resolves.toEqual(result);
  expect({ transactions: transaction.mock.calls.length, drains: drain.mock.calls.length, submitted: submitted.size, phase: bot.core.intent('a2')!.phase, handledKeys })
    .toEqual({ transactions: 1, drains: 0, submitted: count, phase: 'queued', handledKeys: [] });
  transaction.mockRestore(); drain.mockRestore();
  await bot.drain();
  expect(bot.core.intent('a2')!.phase).toBe('queued');
  const replay = result.map(row => ({ ...row, result: 'already_settled' }));
  await expect(bot.cancelHostIntents(['a', 'b'])).resolves.toEqual(replay);
  bot = await restart(handlers, options);
  await expect(bot.cancelHostIntents(['a', 'b'])).resolves.toEqual(replay);
  paused = false;
  await bot.drain();
  expect(bot.core.intent('a2')!.conclusion).toBe('succeeded');
});

it('reports every refused key in order and rolls back the whole set (#2003)', async () => {
  paused = true; bot = openBot({ research: () => {} }, { deviceConcurrency: 2 });
  await bot.enqueueHostIntent(input({ key: 'z', execution: template('device', 'z') }), 'research');
  await bot.enqueueHostIntent(input({ key: 'a', source: 'bot' }), 'research');
  const turn = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  const before = ledger!.snapshot();
  await expect(bot.cancelHostIntents(['a', 'z', 'missing', turn])).rejects.toMatchObject({ key: 'z', code: 'inflight', rejected: [
    { key: 'z', code: 'inflight' }, { key: 'missing', code: 'unknown_intent' }, { key: turn, code: 'not_host_intent' }] });
  await expect(bot.cancelHostIntents(['a', 'a'])).rejects.toThrow('Duplicate Host intent key: a');
  expect(ledger!.snapshot()).toEqual(before);
  await expect(bot.cancelHostIntents(['a'], { id: 'guest', kind: 'human' })).rejects.toThrow('not_owner');
  expect({ intent: bot.core.intent('a')?.conclusion, cancels }).toEqual({ intent: undefined, cancels: [] });
});

it('cancels queued Host work on a frozen device without admitting new work (#2003)', async () => {
  paused = true; bot = openBot({ research: () => {} }, { deviceConcurrency: 2 });
  await bot.enqueueHostIntent(input({ key: 'z', execution: template('device', 'z') }), 'research');
  await bot.enqueueHostIntent(input({ key: 'a', source: 'bot' }), 'research');
  await bot.freezeForSwitch('device', 0);
  expect((await bot.drainForSwitch('device')).intents).toContain('a');
  await expect(bot.cancelHostIntents(['a'])).resolves.toEqual([{ key: 'a', result: 'cancelled', conclusion: 'cancelled' }]);
  expect((await bot.drainForSwitch('device')).intents).not.toContain('a');
});

it('sends an SDK cancel for a submitted Host intent, and a cancelled terminal after a restart runs no handler', async () => {
  paused = true;
  const keys: string[] = [];
  bot = openBot({ research: handled(keys) });
  const { taskId } = await bot.enqueueHostIntent(input(), 'research');
  await expect(bot.cancelHostIntent(KEY)).resolves.toEqual({ key: KEY, result: 'cancel_pending' });
  expect({ cancels: [...new Set(cancels)], conclusion: bot.core.intent(KEY)?.conclusion }).toEqual({ cancels: [taskId], conclusion: undefined });
  bot = await restart({ research: handled(keys) });
  paused = false;
  await bot.recover();
  expect({ conclusion: bot.core.intent(KEY)?.conclusion, keys }).toEqual({ conclusion: 'cancelled', keys: [] });
  await expect(bot.cancelHostIntent(KEY)).resolves.toEqual({ key: KEY, result: 'already_settled', conclusion: 'cancelled' });
});

it('runs the handler once for a Host intent that completed before the cancel', async () => {
  paused = true;
  const keys: string[] = [];
  bot = openBot({ research: handled(keys) });
  await bot.enqueueHostIntent(input(), 'research');
  paused = false; // The terminal is on the server before the cancel; no K8 pass has read it yet.
  await expect(bot.cancelHostIntent(KEY)).resolves.toEqual({ key: KEY, result: 'cancel_pending' });
  await bot.drain();
  expect({ conclusion: bot.core.intent(KEY)?.conclusion, keys, cancels }).toEqual({ conclusion: 'succeeded', keys: [KEY], cancels: [] });
});

it('cancels a Bot Turn once: a repeat writes nothing and sends no cancel, also after a restart (#1405)', async () => {
  paused = true;
  bot = openBot({});
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  const cancel = vi.spyOn(bot.core, 'cancel');
  await expect(bot.cancelTurn(turnId)).resolves.toEqual({ turnId, result: 'cancelled' });
  const revision = bot.snapshot().revision, transaction = vi.spyOn(ledger!, 'transaction');
  await expect(bot.cancelTurn(turnId)).resolves.toEqual({ turnId, result: 'cancel_pending' });
  expect({ transactions: transaction.mock.calls.length, revision: bot.snapshot().revision, cancels: cancel.mock.calls.length })
    .toEqual({ transactions: 0, revision, cancels: 1 });
  transaction.mockRestore();
  paused = false;
  await bot.drain();
  await expect(bot.cancelTurn(turnId)).resolves.toEqual({ turnId, result: 'already_settled', conclusion: 'cancelled' });
  bot = await restart({});
  await expect(bot.cancelTurn(turnId)).resolves.toEqual({ turnId, result: 'already_settled', conclusion: 'cancelled' });
  expect({ revision: bot.snapshot().revision, sdkCancels: new Set(cancels).size }).toEqual({ revision, sdkCancels: 1 });
});

it('refuses to cancel an unknown key, a direct K4 intent, a Bot Turn and a non-owner', async () => {
  paused = true;
  bot = openBot({ research: () => {} });
  await expect(bot.cancelHostIntent('missing')).rejects.toMatchObject({ name: 'HostIntentError', key: 'missing', code: 'unknown_intent' });
  await bot.core.enqueue(input({ key: 'direct' }));
  await expect(bot.cancelHostIntent('direct')).rejects.toMatchObject({ code: 'unknown_intent' });
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  await expect(bot.cancelHostIntent(turnId)).rejects.toMatchObject({ key: turnId, code: 'not_host_intent' });
  await bot.enqueueHostIntent(input(), 'research');
  await expect(bot.cancelHostIntent(KEY, { id: 'guest', kind: 'human' })).rejects.toThrow('not_owner: cancelHostIntent needs the owner principal');
  expect({ cancels, conclusion: bot.core.intent(KEY)?.conclusion }).toEqual({ cancels: [], conclusion: undefined });
});

// #1356: the Agent message of a Host intent goes to the Host's message handler in the K4 message transaction.
const base = template('device', 'research');
const chat = { ...base, agentMessageContext: { destinationBinding: 'conversation' }, payload: { ...base.payload,
  messageEgress: { mode: 'required' as const, contract: 'conversation-turn/v1', contentType: 'text/markdown' as const, maxBytes: 1024 } } };
const chatInput = () => input({ execution: chat });
function message(messageId = 'm1', contentHash = 'h1', intentKey = KEY): AgentMessageInput {
  const intent = bot!.core.intent(intentKey)!;
  return { tenant: 'tenant', taskId: intent.taskId, deviceId: 'device', context: chat.agentMessageContext,
    payload: { agentRef: intent.execution.payload.agentRef, messageId, contentHash, contentType: 'text/markdown', body: 'Here is the answer.' } } as unknown as AgentMessageInput;
}
/** A message handler that records each call's message id and returns `decide()`. */
function chatBot(decide: () => unknown, calls: string[] = []): { calls: string[]; handler: HostIntentMessageHandler } {
  return { calls, handler: input => { calls.push(input.payload.messageId); return decide() as MessageDisposition; } };
}

it('gives a Host intent message to its handler, records the accepted reply without a body, and a replay runs no handler', async () => {
  paused = true;
  const { calls, handler } = chatBot(() => ({ outcome: 'accepted' }));
  bot = openBot({ chat: () => {} }, { hostIntentMessages: { chat: handler } });
  const { taskId } = await bot.enqueueHostIntent(chatInput(), 'chat');
  expect(await bot.consumeMessage(message())).toEqual({ outcome: 'accepted' });
  expect(bot.snapshot().replies[taskId]).toEqual({ turnId: KEY, messageId: 'm1', contentHash: 'h1', contentType: 'text/markdown', acceptedAt: expect.any(Number) });
  expect(await bot.consumeMessage(message())).toEqual({ outcome: 'accepted' });
  expect(calls).toEqual(['m1']);
});

it('returns a refusal of the handler as it is, and its replay without the handler, and other content is a conflict', async () => {
  paused = true;
  const { calls, handler } = chatBot(() => ({ outcome: 'refused', reasonCode: 'conversation_closed' }));
  bot = openBot({ chat: () => {} }, { hostIntentMessages: { chat: handler } });
  await bot.enqueueHostIntent(chatInput(), 'chat');
  const refused = { outcome: 'refused', reasonCode: 'conversation_closed' };
  expect(await bot.consumeMessage(message())).toEqual(refused);
  expect(await bot.consumeMessage(message())).toEqual(refused);
  expect(await bot.consumeMessage(message('m1', 'h2'))).toEqual({ outcome: 'refused', reasonCode: 'message_conflict' });
  expect({ calls, replies: bot.snapshot().replies }).toEqual({ calls: ['m1'], replies: {} });
});

it('writes nothing for a handler that throws, returns a thenable or returns another shape', async () => {
  paused = true;
  const unhandled: unknown[] = [], record = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', record);
  onTestFinished(() => { process.off('unhandledRejection', record); });
  let decide: () => unknown = () => { throw new Error('conversation store offline'); };
  bot = openBot({ chat: () => {} }, { hostIntentMessages: { chat: () => decide() as MessageDisposition } });
  await bot.enqueueHostIntent(chatInput(), 'chat');
  const before = ledger!.snapshot();
  await expect(bot.consumeMessage(message())).rejects.toThrow('conversation store offline');
  decide = async () => { throw new Error('async conversation failed'); };
  await expect(bot.consumeMessage(message())).rejects.toThrow('Host intent message handler must be synchronous');
  decide = () => ({ outcome: 'refused' });
  await expect(bot.consumeMessage(message())).rejects.toThrow('Invalid Host intent message disposition');
  expect(ledger!.snapshot()).toEqual(before);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(unhandled).toEqual([]);
});

it('refuses the message of a Host intent whose name has no message handler with binding_mismatch', async () => {
  paused = true;
  const { calls, handler } = chatBot(() => ({ outcome: 'accepted' }));
  bot = openBot({ research: () => {}, chat: () => {} }, { hostIntentMessages: { chat: handler } });
  const { taskId } = await bot.enqueueHostIntent(input(), 'research');
  const plain = { ...message(), context: undefined, payload: { ...message().payload, agentRef: base.payload.agentRef } } as unknown as AgentMessageInput;
  expect(await bot.consumeMessage({ ...plain, taskId })).toEqual({ outcome: 'refused', reasonCode: 'binding_mismatch' });
  expect(calls).toEqual([]);
});

it('needs a message handler for a messageEgress Host intent at enqueue and at a restart', async () => {
  paused = true;
  expect(() => openBot({}, { hostIntentMessages: { chat: () => ({ outcome: 'accepted' }) } }))
    .toThrow('A Host intent message handler needs the Host intent handler chat');
  bot = openBot({ chat: () => {} });
  await expect(bot.enqueueHostIntent(chatInput(), 'chat')).rejects.toThrow('Host intent handler chat has no message handler');
  expect(bot.core.intent(KEY)).toBeUndefined();
  const { handler } = chatBot(() => ({ outcome: 'accepted' }));
  bot = await restart({ chat: () => {} }, { hostIntentMessages: { chat: handler } });
  await bot.enqueueHostIntent(chatInput(), 'chat');
  await expect(restart({ chat: () => {} })).rejects.toThrow('An open Host intent needs the message handler chat');
  bot = openBot({ chat: () => {} }, { hostIntentMessages: { chat: handler } });
  expect(await bot.consumeMessage(message())).toEqual({ outcome: 'accepted' });
});

it('exports a ledger with a Host intent reply, and the pass after K4 compacts the intent removes the reply', async () => {
  paused = true;
  const { handler } = chatBot(() => ({ outcome: 'accepted' }));
  bot = openBot({ chat: () => {} }, { hostIntentMessages: { chat: handler } });
  const { taskId } = await bot.enqueueHostIntent(chatInput(), 'chat');
  expect(await bot.consumeMessage(message())).toEqual({ outcome: 'accepted' });
  paused = false;
  await bot.drain();
  expect(bot.core.intent(KEY)?.conclusion).toBe('succeeded');
  await bot.core.flushProjections(async () => {});
  expect(() => sealLedger(ledger!, { source: 'L', domain: 'tenant', exportedAt: Date.now(), devices: [{ deviceId: 'device', frozenRevision: 1 }] }))
    .not.toThrow();
  expect(ledger!.compact({ acknowledgedIntentKeys: [KEY], now: Date.now(), tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS })).toMatchObject({ compactedIntents: 1 });
  expect(bot.snapshot().replies[taskId]).toBeDefined();
  await bot.drain();
  expect({ hostIntents: bot.snapshot().hostIntents, replies: bot.snapshot().replies }).toEqual({ hostIntents: {}, replies: {} });
});

async function threadInput(host: BotCollaboration, botId: string, key: string) {
  const threadId = await host.openThread(botId, { requestId: key, title: key });
  return { threadId, turnId: await host.input(key, key, { threadId }) };
}

it('serializes Turns within one thread through terminal sync while readers in other threads and main run', async () => {
  bot = openBot({});
  const first = await threadInput(bot, 'main', 'first');
  const next = await bot.input('next', 'next', { threadId: first.threadId });
  const other = await threadInput(bot, 'main', 'other');
  const main = await bot.input('main', 'main', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(first.turnId)?.execution.payload.homeAccess).toBe('memory-reader');
  expect(bot.core.intent(first.turnId)?.execution.payload).not.toHaveProperty('coordinator');
  expect(bot.core.intent(other.turnId)?.phase).toBe('inflight');
  expect(bot.core.intent(main)).toMatchObject({ phase: 'inflight' });
  expect(bot.core.intent(main)?.execution.payload.homeAccess).toBeUndefined();
  expect(bot.core.intent(main)?.execution.payload).toHaveProperty('coordinator', true);
  expect(bot.core.intent(next)).toBeUndefined();

  const taskId = bot.core.intent(first.turnId)!.taskId;
  botDocument = id => id === taskId ? {} : undefined;
  await bot.drain();
  expect(bot.snapshot().turns[first.turnId]?.conclusion).toBe('succeeded');
  expect(bot.core.intent(next)?.phase).toBe('inflight');
});

it('caps one Bot at eight executor Turns and admits main when the device has fifteen readers', async () => {
  bot = openBot({});
  ledger!.transaction(s => {
    const state = stateOf(s.application);
    addBot(state, { ...state.team.bots.main!, id: 'other', execution: template('device', 'other'), mainBot: false }, Date.now());
  });
  for (let i = 0; i < 8; i++) await threadInput(bot, 'main', `main-reader-${i}`);
  const cap = await threadInput(bot, 'main', 'bot-cap');
  expect(bot.core.intent(cap.turnId)).toBeUndefined();
  expect(bot.threadStatus(cap.threadId)).toMatchObject({ status: 'waiting', reason: { kind: 'concurrency_full', scope: 'bot' } });
  for (let i = 0; i < 7; i++) await threadInput(bot, 'other', `other-reader-${i}`);
  const device = await threadInput(bot, 'other', 'device-cap');
  expect(bot.core.intent(device.turnId)).toBeUndefined();
  expect(bot.threadStatus(device.threadId)).toMatchObject({ status: 'waiting', reason: { kind: 'concurrency_full', scope: 'device' } });

  const main = 'executor-report';
  ledger!.transaction(s => addTurn(stateOf(s.application), {
    id: main, root: main, source: 'thread_report', request: 'Executor report', botId: 'main',
    threadId: bot!.mainThreadId(), authority: 'bot',
  }));
  await bot.drain();
  expect(bot.core.intent(main)?.phase).toBe('inflight');
  expect(submitted.size).toBe(16);
});

it('drains running readers before a persona projection and freezes queued readers only at the new revision', async () => {
  const sent = vi.fn<NonNullable<HomeServer['enqueueAgentHomeProjection']>>();
  let applied = false;
  bot = openBot({}, {}, {
    enqueueAgentHomeProjection: sent,
    readAgentHomeProjection: async (deviceId, agentRef, requestId) => {
      if (!applied) return undefined;
      return { deviceId, agentRef, requestId, status: 'applied',
        projectionHash: bot!.snapshot().team.homeOperations[0]!.request.payload.projectionHash } as never;
    },
  });
  const reader = await threadInput(bot, 'main', 'running-reader');
  ledger!.transaction(s => updateBot(stateOf(s.application), { botId: 'main', persona: 'New persona' }, { default: template('device') }));
  const queued = await threadInput(bot, 'main', 'later-reader');
  expect(sent).not.toHaveBeenCalled();
  expect(bot.core.intent(queued.turnId)).toBeUndefined();

  const id = bot.core.intent(reader.turnId)!.taskId;
  botDocument = taskId => taskId === id ? {} : undefined;
  await bot.drain();
  await bot.drain();
  expect(sent).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({
    agentRef: { agentId: 'main', profileRevision: '2' },
  }) }));
  expect(bot.core.intent(queued.turnId)).toBeUndefined();
  applied = true;
  await bot.drain();
  expect(bot.core.intent(queued.turnId)?.execution.payload.agentRef.profileRevision).toBe('2');
});

it('audits a reader-capacity decline and settles it without queueing another attempt', async () => {
  bot = openBot({});
  const { turnId } = await threadInput(bot, 'main', 'reader-busy');
  botTerminals.set(bot.core.intent(turnId)!.taskId, { type: 'task.decline', payload: { code: 'agent_home_reader_busy' } });
  await bot.drain();
  expect(bot.core.intent(turnId)).toMatchObject({ conclusion: 'declined', generation: 0 });
  expect(bot.snapshot().audit.filter(row => row.includes(turnId))).toHaveLength(1);
});

it('pins successful reader sessions, keeps a closed running reader pinned until terminal, and clears the set on reopen', async () => {
  const pinReaderSessions = vi.fn();
  bot = openBot({}, { runtime: { ...testProviderOptions().runtime!, pinReaderSessions } });
  const { threadId, turnId } = await threadInput(bot, 'main', 'pinned');
  const first = bot.core.intent(turnId)!.taskId;
  botDocument = id => id === first ? {} : undefined;
  await bot.drain();
  expect(bot.snapshot().threads[threadId]?.session).toEqual({ provider: 'default', runtimeId: 'pi', profileRevision: '1', sessionRef: `session-${first}` });
  const refs = [`session-${first}`];
  expect(pinReaderSessions).toHaveBeenLastCalledWith('device', expect.objectContaining({ agentId: 'main' }), refs);
  const next = await bot.input('unfinished', 'unfinished', { threadId });
  await bot.closeThread(threadId);
  expect(pinReaderSessions).toHaveBeenLastCalledWith('device', expect.objectContaining({ agentId: 'main' }), refs);

  const second = bot.core.intent(next)!.taskId;
  botDocument = id => id === second ? {} : undefined;
  await bot.drain();
  expect(pinReaderSessions).toHaveBeenLastCalledWith('device', expect.objectContaining({ agentId: 'main' }), []);
  expect(bot.readyThreadCleanups()).toEqual([expect.objectContaining({ threadId, status: 'ready' })]);
  await bot.reopenThread(threadId);
  expect(bot.snapshot().threads[threadId]?.session).toBeUndefined();
});

async function completeReader(host: BotCollaboration) {
  const { threadId, turnId } = await threadInput(host, 'main', 'first-reader');
  const taskId = host.core.intent(turnId)!.taskId;
  botDocument = id => id === taskId ? { ask_user: { question: 'Which date?', answerKind: 'text' } } : undefined;
  await host.drain();
  expect(host.snapshot().turns[turnId]?.conclusion).toBe('succeeded');
  return { threadId, turnId, sessionRef: `session-${taskId}` };
}

function offerContext(instruction: unknown) {
  expect(typeof instruction).toBe('string');
  return JSON.parse(String(instruction).split('\n\nContextPack:\n')[1]!);
}

it('resumes an unchanged reader with only incremental thread history', async () => {
  bot = openBot({});
  const { threadId, sessionRef } = await completeReader(bot);
  const next = await bot.input('next-reader', 'New information', { threadId });
  const { payload } = bot.core.intent(next)!.execution;
  expect(payload.session).toEqual({ mode: 'resume', sessionRef });
  expect(payload.instruction).toContain('New information');
  const context = offerContext(payload.instruction!);
  expect(context.history).toEqual({ omittedTurns: 0, earlier: [], recent: [] });
  expect(context).not.toHaveProperty('threadDigest');
  expect(bot.snapshot().turns[next]?.sessionReset).toBeUndefined();
});

it('starts the first offer after a reopen fresh, once, with sessionReset reopen and the thread digest (#3144)', async () => {
  bot = openBot({});
  const { threadId, turnId } = await threadInput(bot, 'main', 'reopen-fresh');
  const first = bot.core.intent(turnId)!.taskId;
  botDocument = id => id === first ? {} : undefined;
  await bot.drain();
  await bot.closeThread(threadId);
  await bot.reopenThread(threadId);
  const next = await bot.input('reopened', 'Continue', { threadId });
  const fresh = bot.core.intent(next)!;
  expect(fresh.execution.payload.session).toEqual({ mode: 'fresh' });
  expect(bot.snapshot().turns[next]?.sessionReset).toBe('reopen');
  expect(offerContext(fresh.execution.payload.instruction!).threadDigest).toMatchObject({ conclusions: [{ turnId, conclusion: 'succeeded' }] });
  botDocument = id => id === fresh.taskId ? {} : undefined;
  await bot.drain();
  const later = await bot.input('later', 'And then', { threadId });
  expect(bot.core.intent(later)!.execution.payload.session).toEqual({ mode: 'resume', sessionRef: `session-${fresh.taskId}` });
  expect(bot.snapshot().turns[later]?.sessionReset).toBeUndefined();
});

it('parks an unread result across restart and views without pinning a session, then a new owner message resumes it (#3144)', async () => {
  const day = 86_400_000, pinReaderSessions = vi.fn();
  let now = Date.now();
  const options = { now: () => now, dreaming: false as const, runtime: { ...testProviderOptions().runtime!, pinReaderSessions } };
  bot = openBot({}, options);
  const { threadId, turnId } = await threadInput(bot, 'main', 'park');
  const first = bot.core.intent(turnId)!.taskId;
  botDocument = id => id === first ? {} : undefined;
  await bot.drain();
  const seq = bot.snapshot().turns[turnId]!.endSeq!;
  expect(await bot.reviewThread(threadId, seq, 'park')).toBe(false);
  now += 3 * day;
  await expect(bot.reviewThread(threadId, seq, 'park', { id: 'guest', kind: 'human' })).rejects.toThrow('not_owner');
  expect(await bot.reviewThread(threadId, seq, 'park')).toBe(true);
  expect(pinReaderSessions).toHaveBeenLastCalledWith('device', expect.objectContaining({ agentId: 'main' }), []);
  expect(await bot.reviewThread(threadId, seq, 'close')).toBe(false);
  bot = await restart({}, options);
  await bot.markThreadViewed(threadId);
  now += 8 * day;
  await bot.drain();
  expect(bot.snapshot().threads[threadId]).toMatchObject({ state: 'open', review: { kind: 'park', endSeq: seq } });
  expect(await bot.input('park', 'park', { threadId })).toBe(turnId);
  expect(bot.snapshot().threads[threadId]?.review?.kind).toBe('park');
  await bot.input('new-owner-message', 'Continue', { threadId });
  expect(bot.snapshot().threads[threadId]?.review).toBeUndefined();
});

it('defers one result, rejects stale cleanup actions and closes only a current unread result (#3144)', async () => {
  const day = 86_400_000;
  let now = Date.now();
  bot = openBot({}, { now: () => now, dreaming: false });
  const { threadId, turnId } = await threadInput(bot, 'main', 'later');
  const first = bot.core.intent(turnId)!.taskId;
  botDocument = id => id === first ? {} : undefined;
  await bot.drain();
  const seq = bot.snapshot().turns[turnId]!.endSeq!;
  now += 4 * day;
  expect(await bot.reviewThread(threadId, seq, 'later')).toBe(true);
  now += day - 1;
  expect(await bot.reviewThread(threadId, seq, 'close')).toBe(false);
  now++;
  expect(await bot.reviewThread(threadId, seq, 'park')).toBe(true);
  expect(await bot.reviewThread(threadId, seq + 1, 'resume')).toBe(false);
  expect(await bot.reviewThread(threadId, seq, 'resume')).toBe(true);
  await bot.markThreadViewed(threadId);
  expect(await bot.reviewThread(threadId, seq, 'close')).toBe(false);
  const next = await bot.input('new-result', 'New task', { threadId });
  expect(await bot.reviewThread(threadId, seq, 'close')).toBe(false);
  const second = bot.core.intent(next)!.taskId;
  botDocument = id => id === second ? {} : undefined;
  await bot.drain();
  now += 4 * day;
  expect(await bot.reviewThread(threadId, seq, 'close')).toBe(false);
  expect(await bot.reviewThread(threadId, bot.snapshot().turns[next]!.endSeq!, 'close')).toBe(true);
  expect(bot.snapshot().threads[threadId]?.state).toBe('closed');
  expect(bot.readyThreadCleanups()).toContainEqual(expect.objectContaining({ threadId }));
});

it('counts the idle clock from the first view and from a reopen, so a sync before the send does not close again (#3144)', async () => {
  const DAY = 86_400_000;
  let now = Date.now();
  bot = openBot({}, { now: () => now, dreaming: false });
  const { threadId, turnId } = await threadInput(bot, 'main', 'idle-clock');
  const taskId = bot.core.intent(turnId)!.taskId;
  botDocument = id => id === taskId ? {} : undefined;
  await bot.drain();
  now += 8 * DAY;
  await bot.drain();
  expect(bot.threadStatus(threadId).status).toBe('ready_for_review');
  await bot.markThreadViewed(threadId);
  await bot.drain();
  expect(bot.threadStatus(threadId).status).toBe('idle');
  // A repeated view does not restart the clock: seven days after the first view, the thread closes.
  now += 6 * DAY;
  await bot.markThreadViewed(threadId);
  now += DAY;
  await bot.drain();
  expect(bot.snapshot().threads[threadId]?.state).toBe('closed');
  now += DAY;
  await bot.reopenThread(threadId);
  await bot.drain();
  await bot.reopenThread(threadId);
  await bot.drain();
  expect(bot.snapshot().threads[threadId]?.state).toBe('open');
  const next = await bot.input('after-reopen', 'Follow-up', { threadId });
  expect(await bot.input('after-reopen', 'Follow-up', { threadId })).toBe(next);
  expect(bot.snapshot().threads[threadId]?.state).toBe('open');
});

it('gives the session of a Turn that ends after its close to that close only, so the reopened thread starts fresh (#3144)', async () => {
  bot = openBot({});
  const { threadId, turnId: running } = await threadInput(bot, 'main', 'late-terminal');
  const late = bot.core.intent(running)!.taskId;
  await bot.closeThread(threadId);
  await bot.reopenThread(threadId);
  const next = await bot.input('after-reopen', 'Start again', { threadId });
  botDocument = id => id === late ? {} : undefined;
  await bot.drain();
  await bot.drain();
  expect(bot.snapshot().turns[running]?.conclusion).toBe('succeeded');
  expect(bot.snapshot().threads[threadId]?.session).toBeUndefined();
  expect(bot.readyThreadCleanups()).toEqual([expect.objectContaining({ threadId, session: expect.objectContaining({ sessionRef: `session-${late}` }) })]);
  expect(bot.core.intent(next)!.execution.payload.session).toEqual({ mode: 'fresh' });
});

it('arms the idle auto-close timer when a view or a reopen makes a thread idle, with no pass of its own (#3144)', async () => {
  const DAY = 86_400_000;
  let now = Date.now();
  bot = openBot({}, { now: () => now, dreaming: false });
  botDocument = () => ({});
  const { threadId } = await threadInput(bot, 'main', 'idle-timer');
  await bot.drain();
  now += 5_000;
  await bot.drain();
  expect(bot.threadStatus(threadId).status).toBe('ready_for_review');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  await bot.markThreadViewed(threadId);
  expect(bot.threadStatus(threadId).status).toBe('idle');
  now += 7 * DAY + 1;
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(bot!.snapshot().threads[threadId]?.state).toBe('closed'));
  // Nothing else is armed, so only the reopen can arm the timer that closes the thread again.
  expect(vi.getTimerCount()).toBe(0);
  await bot.reopenThread(threadId);
  now += 7 * DAY + 1;
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(bot!.snapshot().threads[threadId]?.state).toBe('closed'));
});

it('concludes a declined resume that a close waits on, so the first offer after the reopen keeps sessionReset reopen (#3144)', async () => {
  bot = openBot({});
  const { threadId } = await completeReader(bot);
  const waited = await bot.input('waited', 'Continue', { threadId });
  const resume = bot.core.intent(waited)!;
  expect(resume.execution.payload.session).toMatchObject({ mode: 'resume' });
  await bot.closeThread(threadId);
  await bot.reopenThread(threadId);
  const next = await bot.input('after-reopen', 'Start again', { threadId });
  botTerminals.set(resume.taskId, { type: 'task.decline', payload: { code: 'reader_session_unavailable', retryable: false } });
  await bot.drain();
  expect(bot.core.intent(`${waited}:fresh`)).toBeUndefined();
  expect(bot.snapshot().turns[waited]?.conclusion).toBeDefined();
  expect(bot.snapshot().turns[next]?.sessionReset).toBe('reopen');
  expect(bot.core.intent(next)!.execution.payload.session).toEqual({ mode: 'fresh' });
});

it('keeps the last Turns of a closed thread through retention, so its reopened fresh offer still gets the digest (#3144)', async () => {
  let now = Date.now();
  bot = openBot({}, { now: () => now, dreaming: false, contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 } });
  botDocument = () => ({});
  const { threadId, turnId } = await threadInput(bot, 'main', 'retained');
  await bot.drain();
  now += 5_000;
  await bot.drain();
  await bot.input('main-later', 'Unrelated', { threadId: bot.mainThreadId() });
  await bot.drain();
  await bot.closeThread(threadId);
  const root = bot.snapshot().turns[turnId]!.root;
  await expect(bot.retain({ acknowledgedRoots: [root], now, retentionMs: MIN_TOMBSTONE_RETENTION_MS }))
    .rejects.toThrow('The root is in the ContextPack window of its Bot');
  await bot.reopenThread(threadId);
  const next = await bot.input('reopened', 'Continue', { threadId });
  expect(offerContext(bot.core.intent(next)!.execution.payload.instruction!).threadDigest)
    .toMatchObject({ conclusions: [{ turnId, conclusion: 'succeeded' }] });
});

it('reports each finished main-dispatched executor Turn to main once, skips direct owner thread input (Settled #15)', async () => {
  let now = Date.now();
  bot = openBot({}, { now: () => now, dreaming: false });
  let dispatched = false;
  botDocument = () => {
    if (!dispatched) {
      dispatched = true;
      return { open_thread: [{ localId: 'new_thread_1', title: 'Task', request: 'Run it', provider: 'default', reason: 'worker' }] };
    }
    return {};
  };
  await bot.input('from-main', 'Dispatch a task', { threadId: bot.mainThreadId() });
  await bot.drain();
  const thread = Object.values(bot.snapshot().threads).find(row => row.origin === 'bot')!;
  const first = Object.values(bot.snapshot().turns).find(turn => turn.threadId === thread.id && turn.source === 'thread_open')!.id;
  now += 5_000;
  await bot.drain();
  // Owner direct message to an executor thread has `ofMain: false` and does NOT trigger a main report (Settled #15).
  const direct = await bot.input('follow-up', 'Follow-up', { threadId: thread.id });
  await bot.drain();
  now += 5_000;
  await bot.drain();
  const reports = Object.values(bot.snapshot().mailbox?.reports ?? {}).filter(report => report.threadId === thread.id);
  expect(reports.map(report => report.turnId)).toEqual([first]);
  expect(reports.some(report => report.turnId === direct)).toBe(false);
  expect(bot.snapshot().turns[reports[0]!.consumedBy!]).toMatchObject({ threadId: bot.mainThreadId(), source: 'thread_report' });
  expect(bot.snapshot().threads[thread.id]?.state).toBe('open');
});

it('starts the second routine occurrence fresh with the thread digest and no session reset', async () => {
  let now = Date.now();
  bot = openBot({}, { now: () => now, dreaming: false });
  const routineId = await seedRoutine(bot, 'schedule-report', 'Prepare the daily report');
  const { threadId } = bot.routines()[0]!;
  now = routineOf(bot, routineId).next!.availableAt;
  await deliverRoutine(bot, routineId, now);
  const firstId = Object.values(bot.snapshot().turns).find(turn => turn.source === 'routine')!.id;
  const taskId = bot.core.intent(firstId)!.taskId;
  botDocument = id => id === taskId ? { ask_user: { question: 'Which date?', answerKind: 'text' } } : undefined;
  await bot.drain();
  expect(bot.snapshot().threads[threadId]?.session?.sessionRef).toBe(`session-${taskId}`);

  now = routineOf(bot, routineId).next!.availableAt;
  await deliverRoutine(bot, routineId, now);
  const second = Object.values(bot.snapshot().turns).find(turn => turn.threadId === threadId && turn.source === 'routine' && turn.id !== firstId)!;
  const { payload } = bot.core.intent(second.id)!.execution;
  expect(payload.session).toEqual({ mode: 'fresh' });
  expect(offerContext(payload.instruction).threadDigest).toMatchObject({
    conclusions: [{ turnId: firstId, conclusion: 'succeeded' }], openItems: [{ kind: 'question', summary: 'Which date?' }],
  });
  expect(second.sessionReset).toBeUndefined();
  expect(bot.threadStatus(threadId)).not.toHaveProperty('sessionReset');
});

it.each(['retarget', 'runtime_changed', 'profile_changed'] as const)('opens a fresh reader directly for %s', async reason => {
  const options = testProviderOptions('default', ['default', 'spare']);
  const models = { default: template('device'), spare: template('device') };
  const descriptor = options.runtime!.describe('device', 'pi')!;
  bot = openBot({}, { ...options, models, runtime: { ...options.runtime!, describe: (_device, id) => ({ ...descriptor, id }), turnAdmitted: () => true } });
  const { threadId, turnId } = await completeReader(bot);
  if (reason === 'retarget') {
    const retarget = await bot.input('retarget', 'Switch providers', { threadId: bot.mainThreadId() });
    const taskId = bot.core.intent(retarget)!.taskId;
    botDocument = id => id === taskId ? { retarget_thread: [{ threadId, provider: 'spare', reason: 'Change provider' }] } : undefined;
    await bot.drain();
  } else if (reason === 'runtime_changed') {
    const base = models.default;
    await bot.setModels({ ...models, default: { ...base, payload: { ...base.payload,
      target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } } } });
  } else {
    ledger!.transaction(s => {
      const bot = stateOf(s.application).team.bots.main!;
      bot.revision = bot.readyRevision = '2';
    });
  }
  const next = await bot.input('next-reader', 'Continue', { threadId });
  const { payload } = bot.core.intent(next)!.execution;
  expect(payload.session).toEqual({ mode: 'fresh' });
  expect(bot.snapshot().turns[next]?.sessionReset).toBe(reason);
  expect(offerContext(payload.instruction!).threadDigest).toMatchObject({ conclusions: [{ turnId, conclusion: 'succeeded' }],
    openItems: [{ kind: 'question', summary: 'Which date?' }] });
  expect(bot.core.intent(`${next}:fresh`)).toBeUndefined();
});

it.each(['succeeded', 'failed'] as const)('settles the same Turn once when the fresh replacement %s', async conclusion => {
  const now = Date.now();
  bot = openBot({}, { now: () => now });
  const { threadId, turnId } = await completeReader(bot);
  // Close the open question so thread status can show the live execution.
  ledger!.transaction(s => { Object.values(stateOf(s.application).questions)[0]!.closed = true; });
  const next = await bot.input('next-reader', 'Continue', { threadId });
  const resume = bot.core.intent(next)!;
  botTerminals.set(resume.taskId, { type: 'task.decline', payload: { code: 'reader_session_unavailable', retryable: false } });
  await bot.drain();
  const fresh = bot.core.intent(`${next}:fresh`)!;
  expect(fresh.taskId).not.toBe(resume.taskId);
  expect(fresh.execution.payload.session).toEqual({ mode: 'fresh' });
  expect(offerContext(fresh.execution.payload.instruction!).threadDigest).toMatchObject({ conclusions: [{ turnId, conclusion: 'succeeded' }] });
  expect(bot.snapshot().turns[next]).toMatchObject({ status: 'processing', sessionReset: 'resume_failed' });
  expect(bot.snapshot().turns[next]?.conclusion).toBeUndefined();
  expect(bot.threadStatus(threadId)).toMatchObject({ status: 'working', reason: { kind: 'running', turnId: next },
    sessionReset: { turnId: next, reason: 'resume_failed' } });
  if (conclusion === 'succeeded') botDocument = id => id === fresh.taskId ? { status_note: 'Recovered' } : undefined;
  else botTerminals.set(fresh.taskId, { type: 'task.fail', payload: { reason: 'Fresh run failed', retryable: false } });
  await bot.drain();
  expect(bot.snapshot().turns[next]).toMatchObject({ status: conclusion, conclusion, sessionReset: 'resume_failed' });
  expect(bot.core.intent(resume.key)).toMatchObject({ conclusion: 'declined', generation: 0 });
  expect(bot.core.intent(fresh.key)).toMatchObject({ conclusion, generation: 0 });
  expect([...submitted.values()].filter(row => row.payload.terminalProjection.contract === 'bot-turn-outcome.v4')).toHaveLength(3);
});

it('cancels the fresh replacement through the original Turn id', async () => {
  bot = openBot({});
  const { threadId } = await completeReader(bot);
  const id = await bot.input('to-cancel', 'Continue', { threadId });
  const initial = bot.core.intent(id)!;
  botTerminals.set(initial.taskId, { type: 'task.decline', payload: { code: 'reader_session_unavailable', retryable: false } });
  await bot.drain();
  const fresh = bot.core.intent(`${id}:fresh`)!;
  expect(await bot.cancelTurn(id)).toEqual({ turnId: id, result: 'cancelled' });
  expect(cancels).toContain(fresh.taskId);
  expect(cancels).not.toContain(initial.taskId);
  expect(bot.snapshot().turns[id]).toMatchObject({ conclusion: 'cancelled', sessionReset: 'resume_failed' });
});

it('rejects an unqualified coordinator write and blocks an offer when runtime qualification is lost', async () => {
  const runtime = testProviderOptions().runtime!;
  let qualified = true;
  bot = openBot({}, { providers: undefined, runtime: { ...runtime, describe: (device, id) => qualified ? {
    ...runtime.describe(device, id)!, coordinator: 'tools-off',
  } : undefined } });
  const first = await bot.input('qualified', 'qualified', { threadId: bot.mainThreadId() });
  const intent = bot.core.intent(first)!;
  expect(intent.execution.payload).toHaveProperty('coordinator', true);
  expect(bot.resolveOfferOptions({ taskId: intent.taskId, agentRef: intent.execution.payload.agentRef })).toBeUndefined();
  botDocument = id => id === intent.taskId ? {} : undefined;
  await bot.drain();
  qualified = false;

  await expect(bot.setProviderConfiguration({ coordinator: 'default' })).rejects.toThrow('Invalid coordinator model');
  const blocked = await bot.input('unqualified', 'unqualified', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(blocked)).toBeUndefined();
  expect(bot.snapshot().turns[blocked]).toMatchObject({ status: 'blocked', blockedReason: 'Unavailable coordinator runtime' });
});

it('records a device coordinator decline as a blocked Turn and settles the intent', async () => {
  bot = openBot({});
  const id = await bot.input('unsupported', 'First message', { threadId: bot.mainThreadId() });
  const intent = bot.core.intent(id)!;
  botTerminals.set(intent.taskId, { type: 'task.decline', payload: { code: 'coordinator_unsupported', retryable: false } });
  await bot.drain();
  expect(bot.snapshot().turns[id]).toMatchObject({ status: 'blocked', blockedReason: 'Unavailable coordinator runtime', conclusion: 'declined' });
  expect(bot.core.intent(id)).toMatchObject({ conclusion: 'declined', generation: 0 });
});

it('rechecks a frozen provider choice and refuses an unavailable provider without substituting another', async () => {
  const options = testProviderOptions('default', ['default', 'spare']);
  bot = openBot({}, { ...options, models: { default: template('device'), spare: template('device') } });
  const first = await bot.input('select', 'select', { threadId: bot.mainThreadId() });
  const task = bot.core.intent(first)!;
  expect(bot.snapshot().schemas[first]!.properties!.open_thread!.items!.properties!.provider!.enum).toEqual(['default', 'spare']);
  await bot.setProviderConfiguration({ ...options.providers, overlays: {
    ...options.providers?.overlays, default: { ...options.providers?.overlays?.default, unavailable: true },
  } });
  botDocument = id => id === task.taskId ? {
    open_thread: [{ localId: 'new_thread_1', title: 'New thread', request: 'Do work', provider: 'default', reason: 'Test' }],
  } : undefined;
  await bot.drain();

  expect(bot.threads('main').map(thread => thread.origin)).toEqual(['main']);
  expect(bot.snapshot().rejected).toContainEqual(expect.objectContaining({ action: 'open_thread', reason: 'provider_unavailable' }));
});

it('uses the task approval timeline for needs_you and returns to working when the pending approval settles', async () => {
  bot = openBot({});
  const { threadId, turnId } = await threadInput(bot, 'main', 'tool-ask');
  const { taskId } = bot.core.intent(turnId)!;
  pendingApprovals.set(taskId, 'approval-1');
  await bot.drain();
  expect(bot.threadStatus(threadId)).toMatchObject({
    status: 'needs_you', reason: { kind: 'tool_approval', taskId, approvalId: 'approval-1' },
  });
  pendingApprovals.delete(taskId);
  await bot.drain();
  expect(bot.threadStatus(threadId)).toMatchObject({ status: 'working', reason: { kind: 'running', turnId } });
});

function model(logicalModelId: string, runtimeId = 'pi', deviceId = 'device'): BotExecutionTemplate {
  const execution = template(deviceId);
  const target: ExecutionTarget = { lane: 'harness', harnessId: runtimeId, selection: { mode: 'device-default' } };
  const modelProfile = isLogicalModelId(logicalModelId) ? MODEL_PROFILES[logicalModelId] : undefined;
  return { ...execution, logicalModelId, ...(modelProfile === undefined ? {} : { modelProfile }), payload: { ...execution.payload, target } };
}

it('offers the native default with unknown quota and reserves subscription routes for managed accounts', async () => {
  const descriptor = testProviderOptions().runtime!.describe('device', 'pi')!;
  const work = '00000000-0000-4000-8000-000000000a01';
  const base = template('device');
  const read = vi.fn(async () => ({ kind: 'available' as const, rateLimited: false, windows: [] }));
  const models: Record<string, BotExecutionTemplate> = {
    pi: base,
    'pi:opus': { ...base, logicalModelId: 'opus', modelProfile: MODEL_PROFILES.opus, payload: { ...base.payload,
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'subscription', modelId: 'opus' }, effort: 'high' } } },
  };
  bot = openBot({}, {
    models, providers: { coordinator: 'pi' },
    runtime: { turnAdmitted: () => true, defaultAccountSubscription: () => false,
      describe: () => ({ ...descriptor, accounts: { configDirEnv: 'PI_HOME' } }),
      accounts: () => [{ id: work, paused: false }], accountUsage: read },
  });
  const main = await bot.input('list', 'list', { threadId: bot.mainThreadId() });
  expect(bot.snapshot().schemas[main]!.properties!.open_thread!.items!.properties!.provider!.enum).toEqual(['pi', 'pi:opus']);
  const instruction = String(bot.core.intent(main)!.execution.payload.instruction);
  const context = JSON.parse(instruction.split('\nContextPack:\n')[1]!);
  expect(context.providers[0]).toMatchObject({ key: 'pi', quota: 'unsupported' });
  expect(context.providers[0]).not.toHaveProperty('tier');
  expect(read).toHaveBeenCalledExactlyOnceWith('device', 'pi', work);

  const { turnId } = await threadInput(bot, 'main', 'native-default');
  expect(bot.core.intent(turnId)!.execution.payload.target).toEqual({
    lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' },
  });
});

it('freezes at most sixteen classified and available providers in Bot order and keeps account identity out of the ContextPack', async () => {
  const options = testProviderOptions();
  const adapter = options.runtime!.describe('device', 'pi')!;
  const read = vi.fn(async (_device: string, runtimeId: string) => runtimeId === 'no-login'
    ? { kind: 'reauth_required' as const }
    : { kind: 'available' as const, rateLimited: false, displayName: 'Private Name', email: 'private-account@example.invalid', plan: 'private-plan',
      windows: [{ label: 'private-window', usedRatio: 0.2, resetsAt: '2026-12-08T01:00:00Z' }] });
  const models = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`model-${index}`, model('opus')]));
  const now = () => Date.parse('2026-12-08T00:00:00Z');
  bot = openBot({}, {
    now,
    models: { ...models, default: model('opus'), disabled: model('opus'), marked: model('opus'), unclassified: model('unknown'),
      unqualified: model('opus', 'unqualified'), 'no-login': model('opus', 'no-login'), durable: model('opus', 'durable') },
    runtime: {
      describe: (_device, id) => ({ ...adapter, id, capabilities: { ...adapter.capabilities, durableLane: id === 'durable' } }),
      turnAdmitted: entry => entry.payload.target.lane === 'harness' && entry.payload.target.harnessId !== 'unqualified',
      accountUsage: read,
    },
    providers: {
      coordinator: 'default',
      overlays: { default: { enabled: false }, disabled: { enabled: false, priority: 0 }, marked: { unavailable: true, priority: 0 },
        unclassified: { priority: 0 }, unqualified: { priority: 0 }, 'no-login': { priority: 0 }, durable: { priority: 0 }, 'model-18': { priority: 1 } },
      bots: { main: { overlays: { 'model-19': { priority: 0, tier: 'fast', note: 'User preference' } } } },
    },
  });
  const id = await bot.input('list', 'list', { threadId: bot.mainThreadId() });
  const expected = ['model-19', 'model-18', ...Array.from({ length: 14 }, (_, index) => `model-${index}`)];
  expect(bot.snapshot().schemas[id]!.properties!.open_thread!.items!.properties!.provider!.enum).toEqual(expected);
  const instruction = bot.core.intent(id)!.execution.payload.instruction;
  expect(instruction).toContain('fast (user)');
  expect(instruction).toContain('User preference (user)');
  expect(instruction).toContain('quotaReadAt');
  expect(instruction).not.toMatch(/private-account|Private Name|private-plan|private-window/);
  expect(JSON.stringify(bot.snapshot().providers)).not.toMatch(/private-account|Private Name|private-plan|private-window/);
  expect(read.mock.calls.filter(([, runtime]) => runtime === 'pi')).toHaveLength(1);
  // #3270: the read lists every accepted key (no PROVIDER_ENUM_MAX cut) in binding order, and the excluded ones are absent.
  const accepted = bot.threadProviders('main');
  expect(accepted).toEqual(['model-19', 'model-18', ...Array.from({ length: 18 }, (_, index) => `model-${index}`)]);
  for (const excluded of ['default', 'disabled', 'marked', 'unclassified', 'unqualified', 'no-login', 'durable']) expect(accepted).not.toContain(excluded);
  expect(bot.threadProviders('no-such-bot')).toEqual([]);
  const chosen = await bot.openThread('main', { requestId: 'by-order', title: 'By order' });
  expect(bot.snapshot().threads[chosen]?.provider).toBe(accepted[0]);
  const pinned = await bot.openThread('main', { requestId: 'pinned', title: 'Pinned', provider: accepted.at(-1)! });
  expect(bot.snapshot().threads[pinned]?.provider).toBe(accepted.at(-1));
  await expect(bot.openThread('main', { requestId: 'explicit', title: 'Explicit', provider: 'unqualified' })).rejects.toMatchObject({ code: 'provider_unavailable' });
});

it.each([
  { scope: 'model', clockReset: true, marked: ['default'] },
  { scope: 'account', clockReset: false, marked: ['default', 'same-account'] },
] as const)('marks quota on $scope scope, reports exhaustion, and recovers at the reset boundary', async ({ scope, clockReset, marked }) => {
  const start = Date.parse('2026-12-08T00:30:00Z'), explicitReset = '2026-12-08T00:45:00Z';
  let current = start;
  const runtime = testProviderOptions().runtime!;
  const read = vi.fn(async () => ({ kind: 'unsupported' as const }));
  bot = openBot({}, { now: () => current, providers: { coordinator: 'default' },
    runtime: { ...runtime, accountUsage: read },
    models: { default: model('opus'), 'same-account': model('haiku'), remote: model('opus', 'pi', 'other-device'), api: model('glm-5.4') },
  });
  const { threadId, turnId } = await threadInput(bot, 'main', 'exhausted');
  // Mark root as main-dispatched so Settled #15 routes the exhaustion needs_you report to main's mailbox.
  bot.ledger.transaction(s => { stateOf(s.application).budgets[turnId]!.ofMain = true; });
  botTerminals.set(bot.core.intent(turnId)!.taskId, { type: 'task.fail', payload: {
    failure: { class: 'quota', scope, ...(clockReset ? { resetsAt: explicitReset } : {}) }, reason: 'Quota limit',
  } });
  await bot.drain();
  expect(Object.values(bot.snapshot().providers!.exhausted!).map(row => row.provider)).toEqual(marked);
  expect(bot.threadStatus(threadId)).toMatchObject({ status: 'needs_you', reason: { kind: 'provider_exhausted', provider: 'default', scope } });
  expect(Object.values(bot.snapshot().mailbox!.reports)).toContainEqual(expect.objectContaining({ turnId, status: 'needs_you' }));
  expect(read).toHaveBeenCalledTimes(2);

  current = clockReset ? Date.parse(explicitReset) : start + 30_000;
  expect(Object.values(bot.snapshot().providers!.exhausted!).map(row => row.until)).toEqual(marked.map(() => current));
  const later = await bot.input('retry-after-reset', 'Try again', { threadId });
  expect(bot.core.intent(later)?.phase).toBe('inflight');
  expect(read).toHaveBeenCalledTimes(2);
});

it('runs threads on the least used account, keeps it, and moves to another account of the same AI when one runs out (ADR-066 D4)', async () => {
  const work = '00000000-0000-4000-8000-000000000a01', spare = '00000000-0000-4000-8000-000000000a02', paused = '00000000-0000-4000-8000-000000000a03';
  const options = testProviderOptions();
  const descriptor = options.runtime!.describe('device', 'pi')!;
  const used: Record<string, number> = { default: 0.9, [work]: 0.2, [spare]: 0.5, [paused]: 0 };
  const read = vi.fn(async (_device: string, _runtime: string, account: string | null) => ({
    kind: 'available' as const, rateLimited: false, windows: [{ label: 'week', usedRatio: used[account ?? 'default']! }],
  }));
  bot = openBot({}, { now: () => Date.parse('2026-12-08T00:30:00Z'), providers: { coordinator: 'default' }, models: { default: model('opus') },
    runtime: { ...options.runtime!, describe: () => ({ ...descriptor, accounts: { configDirEnv: 'PI_HOME' } }),
      accounts: () => [{ id: work, paused: false }, { id: paused, paused: true }, { id: spare, paused: false }], accountUsage: read },
  });
  const { threadId, turnId } = await threadInput(bot, 'main', 'accounts');
  expect(read.mock.calls.map(([, , account]) => account).sort()).toEqual([null, work, spare].sort());
  expect(bot.core.intent(turnId)!.execution.payload.target).toMatchObject({ account: work });
  expect(bot.snapshot().threads[threadId]?.account).toBe(work);

  // The work account runs out mid-thread: the same Turn moves to the next least used account, fresh, and keeps working.
  botTerminals.set(bot.core.intent(turnId)!.taskId, { type: 'task.fail', payload: { failure: { class: 'quota', scope: 'account' }, reason: 'Quota limit' } });
  await bot.drain();
  const second = bot.core.intent(`${turnId}:account-1`)!;
  expect(second.execution.payload.target).toMatchObject({ account: spare });
  expect(second.execution.payload.session).toEqual({ mode: 'fresh' });
  expect(bot.snapshot().threads[threadId]?.account).toBe(spare);
  expect(bot.snapshot().turns[turnId]?.conclusion).toBeUndefined();
  expect(bot.threadStatus(threadId)).toMatchObject({ status: 'working' });

  botTerminals.set(second.taskId, { type: 'task.fail', payload: { failure: { class: 'quota', scope: 'model' } } });
  await bot.drain();
  const third = bot.core.intent(`${turnId}:account-2`)!;
  expect(third.execution.payload.target).not.toHaveProperty('account');
  expect(bot.snapshot().threads[threadId]?.account).toBeNull();

  // Every account of the AI is out: only now does the thread need the person.
  botTerminals.set(third.taskId, { type: 'task.fail', payload: { failure: { class: 'quota' } } });
  await bot.drain();
  expect(bot.core.intent(`${turnId}:account-3`)).toBeUndefined();
  expect(bot.snapshot().turns[turnId]).toMatchObject({ conclusion: 'failed', accountRetries: 2 });
  expect(bot.threadStatus(threadId)).toMatchObject({ status: 'needs_you', reason: { kind: 'provider_exhausted', provider: 'default' } });
  expect(Object.values(bot.snapshot().providers!.exhausted!).map(mark => mark.account).sort()).toEqual([null, work, spare].sort());
});

it('keeps a thread on its account and resumes there, and starts fresh when that account is paused (ADR-066 D4)', async () => {
  const work = '00000000-0000-4000-8000-000000000b01', spare = '00000000-0000-4000-8000-000000000b02';
  const options = testProviderOptions();
  const descriptor = options.runtime!.describe('device', 'pi')!;
  const used: Record<string, number> = { default: 0.9, [work]: 0.1, [spare]: 0.5 };
  let rows = [{ id: work, paused: false }, { id: spare, paused: false }];
  bot = openBot({}, { providers: { coordinator: 'default' }, models: { default: model('opus') },
    runtime: { ...options.runtime!, describe: () => ({ ...descriptor, accounts: { configDirEnv: 'PI_HOME' } }), accounts: () => rows,
      accountUsage: async (_device, _runtime, account) => ({ kind: 'available' as const, rateLimited: false,
        windows: [{ label: 'week', usedRatio: used[account ?? 'default']! }] }) },
  });
  const { threadId, sessionRef } = await completeReader(bot);
  expect(bot.snapshot().threads[threadId]?.session).toMatchObject({ account: work, sessionRef });
  used[work] = 0.8;
  const next = await bot.input('stays', 'Continue', { threadId });
  expect(bot.core.intent(next)!.execution.payload).toMatchObject({ target: { account: work }, session: { mode: 'resume', sessionRef } });
  botDocument = () => ({});
  await bot.drain();

  rows = [{ id: work, paused: true }, { id: spare, paused: false }];
  const moved = await bot.input('moved', 'Continue', { threadId });
  expect(bot.core.intent(moved)!.execution.payload).toMatchObject({ target: { account: spare }, session: { mode: 'fresh' } });
  expect(bot.snapshot().turns[moved]?.sessionReset).toBe('account_changed');
});

const managedAccount = '00000000-0000-4000-8000-000000000c01';
function coordinatorRuntime(accountUsage?: BotRuntimeAccess['accountUsage']): BotRuntimeAccess {
  const runtime = testProviderOptions().runtime!;
  const descriptor = runtime.describe('device', 'pi')!;
  return { ...runtime, describe: () => ({ ...descriptor, accounts: { configDirEnv: 'PI_HOME' } }),
    accounts: () => [{ id: managedAccount, paused: false }], accountUsage };
}

it('reads a disabled coordinator on the Bot device once each hour, picks the least used account and keeps it across Turns', async () => {
  let now = Date.parse('2026-12-08T00:00:00Z');
  let defaultLoad = 0.8;
  const usage = vi.fn(async (_device: string, _runtime: string, account: string | null) => ({
    kind: 'available' as const, rateLimited: false, windows: [
      { label: 'hour', usedRatio: 0.1 }, { label: 'week', usedRatio: account === null ? defaultLoad : 0.4 },
    ],
  }));
  bot = openBot({}, { now: () => now, runtime: coordinatorRuntime(usage), models: { coord: model('opus', 'pi', 'other-device') },
    providers: { bots: { main: { coordinator: 'coord' } }, overlays: { coord: { enabled: false } } } });
  const threadId = bot.mainThreadId();
  const first = await bot.input('pick', 'First question', { threadId });
  expect(bot.core.intent(first)!.execution).toMatchObject({ deviceId: 'device', payload: { target: { account: managedAccount } } });
  expect(bot.snapshot().threads[threadId]?.account).toBe(managedAccount);
  const reads = [['device', 'pi', null], ['device', 'pi', managedAccount]];
  now += 3_599_999;
  botDocument = () => ({});
  await bot.drain();
  expect(usage.mock.calls).toEqual(reads);

  now += 1;
  defaultLoad = 0;
  const next = await bot.input('keep', 'Second question', { threadId });
  expect(usage.mock.calls).toEqual([...reads, ...reads]);
  expect(bot.core.intent(next)!.execution.payload.target).toMatchObject({ account: managedAccount });
});

it('ranks unread coordinator accounts after read accounts for an unclassified subscription', () => {
  const runtime = coordinatorRuntime();
  const coord = model('unknown');
  coord.payload.target = { lane: 'harness', harnessId: 'pi', selection: { mode: 'subscription', modelId: 'chosen' } };
  const models = { coord };
  bot = openBot({}, { runtime, models, providers: { coordinator: 'coord' } });
  const state = bot.snapshot(), now = Date.now();
  const reads = dueQuotaReads(state, models, runtime, now);
  expect([...reads.values()].map(row => row.account)).toEqual([null, managedAccount]);
  for (const [id, row] of reads) if (row.account === managedAccount) {
    recordQuotaRead(state, id, { kind: 'available', rateLimited: false, windows: [{ label: 'week', usedRatio: 0.9 }] }, now);
  }
  expect(coordinatorAccounts(state, 'main', models, runtime, now)).toEqual([managedAccount, null]);
});

it('retries a main quota failure with its conversation intact and delivers one reply for the same Turn', async () => {
  const send = vi.fn(async () => ({ result: 'accepted' as const, platformMessageId: 'sent' }));
  const coord = { ...chat, logicalModelId: 'opus', modelProfile: MODEL_PROFILES.opus };
  const runtime = coordinatorRuntime(async (_device, _runtime, account) => {
    if (account === managedAccount) throw new Error('usage unavailable');
    return { kind: 'available', rateLimited: false, windows: [{ label: 'week', usedRatio: 0.3 }] };
  });
  bot = openBot({}, { runtime, models: { coord }, providers: { coordinator: 'coord', overlays: { coord: { enabled: false } } },
    channel: { port: { send } } });
  const threadId = bot.mainThreadId();
  botDocument = () => ({});
  await bot.input('prior', 'Remember the blue folder', { threadId });
  botDocument = undefined;
  const turnId = (await bot.receive({ channel: 'fake', platformMessageId: 'follow-up', conversation: { kind: 'direct', id: 'main' },
    sender: { kind: 'human', id: 'owner' }, text: 'Which folder?',
    replyRoute: { kind: 'reply', channel: 'fake', inboundId: 'follow-up', token: 'reply-token', expiresAt: Date.now() + 600_000 } })).id!;
  const first = bot.core.intent(turnId)!;
  expect(first.execution.payload.target).not.toHaveProperty('account');
  expect(first.execution.payload.instruction).toContain('Remember the blue folder');
  const draft = message('draft', 'draft-hash', turnId);
  expect(await bot.consumeMessage({ ...draft, payload: { ...draft.payload, body: 'Partial reply' } })).toEqual({ outcome: 'accepted' });
  botTerminals.set(first.taskId, { type: 'task.fail', payload: { failure: { class: 'quota', scope: 'account' } } });
  await bot.drain();
  const retryKey = `${turnId}:account-1`;
  const retry = bot.core.intent(retryKey)!;
  expect(retry.execution.payload.target).toMatchObject({ account: managedAccount });
  expect(retry.execution.payload.instruction).toBe(first.execution.payload.instruction);
  expect(bot.snapshot().turns[turnId]).toMatchObject({ status: 'processing', accountRetries: 1 });
  expect(bot.snapshot().turns[turnId]?.failure).toBeUndefined();
  expect(bot.snapshot().turns[turnId]?.sessionReset).toBeUndefined();
  expect(send).not.toHaveBeenCalled();

  const reply = message('answer', 'answer-hash', retryKey);
  expect(await bot.consumeMessage(reply)).toEqual({ outcome: 'accepted' });
  botDocument = () => ({});
  await bot.drain();
  await bot.drain();
  expect(bot.snapshot().turns[turnId]?.conclusion).toBe('succeeded');
  expect(bot.snapshot().threads[threadId]?.session).toBeUndefined();
  expect(send.mock.calls).toHaveLength(1);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ body: reply.payload.body, route: expect.objectContaining({ inboundId: 'follow-up' }) }), expect.anything());
});

it('tries the default sign-in and ends the main Turn on quota when every coordinator account is out', async () => {
  const runtime = coordinatorRuntime(async (_device, _runtime, account) => account === null ? { kind: 'reauth_required' }
    : { kind: 'available', rateLimited: false, windows: [{ label: 'week', usedRatio: 1 }] });
  bot = openBot({}, { runtime, models: { default: model('opus') } });
  const threadId = bot.mainThreadId(), turnId = await bot.input('exhausted', 'Question', { threadId });
  const intent = bot.core.intent(turnId)!;
  expect(intent.execution.payload.target).not.toHaveProperty('account');
  expect(bot.snapshot().threads[threadId]?.account).toBeNull();
  botTerminals.set(intent.taskId, { type: 'task.fail', payload: { failure: { class: 'quota' } } });
  await bot.drain();
  expect(bot.snapshot().turns[turnId]).toMatchObject({ conclusion: 'failed', failure: { class: 'quota' } });
  expect(bot.core.intent(`${turnId}:account-1`)).toBeUndefined();
});

it('clears exhaustion from an API-key provider without an account usage read', async () => {
  const read = vi.fn(async () => ({ kind: 'unsupported' as const }));
  bot = openBot({}, { runtime: { ...testProviderOptions().runtime!, accountUsage: read },
    models: { default: model('glm-5.4') } });
  const { threadId, turnId } = await threadInput(bot, 'main', 'api-limit');
  botTerminals.set(bot.core.intent(turnId)!.taskId, { type: 'task.fail', payload: { failure: { class: 'quota' } } });
  await bot.drain();
  const queued = await bot.input('pending', 'Pending', { threadId });
  expect(bot.core.intent(queued)).toBeUndefined();

  await bot.clearProviderExhaustion('device', 'default');
  expect(bot.core.intent(queued)?.phase).toBe('inflight');
  expect(read).not.toHaveBeenCalled();
});

it('opens new threads on the owner\'s composer pick with its effort, and threads already open keep their provider (ADR-064 D6)', async () => {
  const options = testProviderOptions('default', ['default', 'spare']);
  const models = { default: template('device'), spare: template('device') };
  const descriptor = options.runtime!.describe('device', 'pi')!;
  bot = openBot({}, { ...options, models, runtime: { ...options.runtime!, describe: (_device, id) => ({ ...descriptor, id, supportsEffort: true }), turnAdmitted: () => true } });
  const before = await threadInput(bot, 'main', 'before-pick');
  expect(bot.snapshot().threads[before.threadId]?.provider).toBe('default');
  await bot.setProviderConfiguration({ ...options.providers, bots: { main: { threadModel: { model: 'spare', effort: 'high' } } } });
  const after = await threadInput(bot, 'main', 'after-pick');
  expect(bot.snapshot().threads[after.threadId]?.provider).toBe('spare');
  expect(bot.core.intent(after.turnId)?.execution.payload.target).toMatchObject({ effort: 'high' });
  expect(bot.snapshot().threads[before.threadId]?.provider).toBe('default');
  await expect(bot.setProviderConfiguration({ ...options.providers, bots: { main: { threadModel: { model: 'missing' } } } }))
    .rejects.toThrow('Invalid thread model: missing');
});

it('runs a picked model whose quota read failed, handles a real quota refusal, and keeps automatic alternatives available (#3464)', async () => {
  const adapter = testProviderOptions().runtime!.describe('device', 'pi')!;
  const read = vi.fn(async (_device: string, runtimeId: string) => {
    if (runtimeId === 'claude') throw new Error('quota read failed');
    return { kind: 'available' as const, rateLimited: false, windows: [{ label: 'week', usedRatio: 0.1 }] };
  });
  const models = {
    'claude:opus': model('opus', 'claude'),
    'claude:haiku': model('haiku', 'claude'),
    'claude:sonnet': model('sonnet', 'claude'),
    'codex:sol': model('sol', 'codex'),
  };
  bot = openBot({}, {
    models,
    runtime: { describe: (_device, id) => ({ ...adapter, id }), turnAdmitted: () => true, accountUsage: read },
    providers: {
      coordinator: 'claude:opus',
      overlays: { 'claude:opus': { enabled: false }, 'codex:sol': { priority: 0 }, 'claude:haiku': { priority: 1 }, 'claude:sonnet': { priority: 2 } },
      bots: { main: { threadModel: { model: 'claude:haiku' } } },
    },
  });
  expect(bot.threadProviders('main')).toEqual(['claude:haiku']);
  const { threadId, turnId } = await threadInput(bot, 'main', 'picked-read-failed');
  expect(bot.snapshot().threads[threadId]).toMatchObject({ provider: 'claude:haiku' });
  expect(bot.snapshot().threads[threadId]?.providerFallback).toBeUndefined();
  expect(bot.threadStatus(threadId).providerFallback).toBeUndefined();
  expect(bot.core.intent(turnId)?.phase).toBe('inflight');
  expect(bot.core.intent(turnId)?.execution.payload.target).toMatchObject({ harnessId: 'claude' });

  // Clearing the pick restores all eligible models in configured order.
  await bot.setProviderConfiguration({
    coordinator: 'claude:opus',
    overlays: { 'claude:opus': { enabled: false }, 'codex:sol': { priority: 0 }, 'claude:haiku': { priority: 1 }, 'claude:sonnet': { priority: 2 } },
  });
  expect(bot.threadProviders('main')).toEqual(['codex:sol', 'claude:haiku', 'claude:sonnet']);

  // A real quota failure on the picked model marks it exhausted and surfaces provider_exhausted.
  botTerminals.set(bot.core.intent(turnId)!.taskId, { type: 'task.fail', payload: { failure: { class: 'quota', scope: 'model' }, reason: 'Quota limit' } });
  await bot.drain();
  expect(bot.threadStatus(threadId)).toMatchObject({ status: 'needs_you', reason: { kind: 'provider_exhausted', provider: 'claude:haiku' } });
});

it('falls back and records picked model + reauth_required when the picked model is signed out, across main open_thread, Host-filled owner thread, and assignThreadProviders (#3464)', async () => {
  const adapter = testProviderOptions().runtime!.describe('device', 'pi')!;
  const read = vi.fn(async (_device: string, runtimeId: string) => runtimeId === 'claude'
    ? { kind: 'reauth_required' as const }
    : { kind: 'available' as const, rateLimited: false, windows: [{ label: 'week', usedRatio: 0.1 }] });
  const models = {
    'claude:opus': model('opus', 'claude'),
    'claude:haiku': model('haiku', 'claude'),
    'codex:sol': model('sol', 'codex'),
  };
  bot = openBot({}, {
    models,
    runtime: { describe: (_device, id) => ({ ...adapter, id }), turnAdmitted: () => true, accountUsage: read },
    providers: {
      coordinator: 'claude:opus',
      overlays: { 'claude:opus': { enabled: false } },
      bots: { main: { threadModel: { model: 'claude:haiku' } } },
    },
  });

  // 1. main Bot opens a thread naming the fallback provider.
  const mainTurn = await bot.input('ask-main', 'Run a task', { threadId: bot.mainThreadId() });
  const mainTask = bot.core.intent(mainTurn)!;
  expect(bot.snapshot().schemas[mainTurn]!.properties!.open_thread!.items!.properties!.provider!.enum).toEqual(['codex:sol']);
  botDocument = id => id === mainTask.taskId ? {
    open_thread: [{ localId: 'new_thread_1', title: 'Bot work', request: 'Do work', provider: 'codex:sol', reason: 'Only available' }],
  } : undefined;
  await bot.drain();
  const botThread = bot.threads('main').find(t => t.origin === 'bot')!;
  expect(botThread).toMatchObject({
    provider: 'codex:sol',
    providerFallback: { picked: 'claude:haiku', reason: 'reauth_required' },
  });
  expect(bot.threadStatus(botThread.id).providerFallback).toEqual({ picked: 'claude:haiku', reason: 'reauth_required' });
  const botThreadTurn = Object.values(bot.snapshot().turns).find(t => t.threadId === botThread.id)!;
  expect(bot.core.intent(botThreadTurn.id)?.execution.payload.target).toMatchObject({ harnessId: 'codex' });

  // 2. Owner opens a thread without naming a provider (Host fills from list) -> fallback recorded.
  const hostFilled = await bot.openThread('main', { requestId: 'owner-auto', title: 'Owner auto' });
  expect(bot.snapshot().threads[hostFilled]).toMatchObject({
    provider: 'codex:sol',
    providerFallback: { picked: 'claude:haiku', reason: 'reauth_required' },
  });
  expect(bot.threadStatus(hostFilled).providerFallback).toEqual({ picked: 'claude:haiku', reason: 'reauth_required' });

  // 3. Owner opens a thread explicitly choosing a provider -> nothing was replaced, no fallback recorded.
  const explicit = await bot.openThread('main', { requestId: 'owner-explicit', title: 'Owner explicit', provider: 'codex:sol' });
  expect(bot.snapshot().threads[explicit]?.provider).toBe('codex:sol');
  expect(bot.snapshot().threads[explicit]?.providerFallback).toBeUndefined();
  expect(bot.threadStatus(explicit).providerFallback).toBeUndefined();

  // 4. Routine thread (provider filled by assignThreadProviders) -> fallback recorded.
  botDocument = undefined;
  const routineTurn = await bot.input('ask-routine', 'Schedule daily', { threadId: bot.mainThreadId() });
  const routineTask = bot.core.intent(routineTurn)!;
  botDocument = id => id === routineTask.taskId ? {
    create_routine: [{ localId: 'new_routine_1', schedule: { hour: 9, minute: 0, tz: 'UTC' }, prompt: 'Check status' }],
  } : undefined;
  await bot.drain();
  const routineThread = bot.threads('main').find(t => t.origin === 'routine')!;
  expect(routineThread).toMatchObject({
    provider: 'codex:sol',
    providerFallback: { picked: 'claude:haiku', reason: 'reauth_required' },
  });
  expect(bot.threadStatus(routineThread.id).providerFallback).toEqual({ picked: 'claude:haiku', reason: 'reauth_required' });
});

it('falls back and records picked model + provider_exhausted when the picked model quota is used up (polled or marked) (#3464)', async () => {
  const now = Date.parse('2026-12-08T00:30:00Z');
  const adapter = testProviderOptions().runtime!.describe('device', 'pi')!;
  let claudeUsage: Awaited<ReturnType<NonNullable<BotRuntimeAccess['accountUsage']>>> | Error = {
    kind: 'available', rateLimited: false, windows: [{ label: 'week', usedRatio: 1, resetsAt: '2026-12-08T02:00:00Z' }],
  };
  const models = {
    'claude:opus': model('opus', 'claude'),
    'claude:haiku': model('haiku', 'claude'),
    'codex:sol': model('sol', 'codex'),
  };
  bot = openBot({}, {
    now: () => now,
    models,
    runtime: {
      describe: (_device, id) => ({ ...adapter, id }),
      turnAdmitted: () => true,
      accountUsage: async (_device, runtimeId) => {
        if (runtimeId !== 'claude') return { kind: 'available' as const, rateLimited: false, windows: [{ label: 'week', usedRatio: 0.1 }] };
        if (claudeUsage instanceof Error) throw claudeUsage;
        return claudeUsage;
      },
    },
    providers: {
      coordinator: 'claude:opus',
      overlays: { 'claude:opus': { enabled: false } },
      bots: { main: { threadModel: { model: 'claude:haiku' } } },
    },
  });

  // Polled exhaustion: falls back to codex:sol with reason provider_exhausted.
  const polled = await threadInput(bot, 'main', 'polled-exhausted');
  expect(bot.snapshot().threads[polled.threadId]).toMatchObject({
    provider: 'codex:sol',
    providerFallback: { picked: 'claude:haiku', reason: 'provider_exhausted' },
  });
  expect(bot.threadStatus(polled.threadId).providerFallback).toEqual({ picked: 'claude:haiku', reason: 'provider_exhausted' });
  expect(bot.core.intent(polled.turnId)?.execution.payload.target).toMatchObject({ harnessId: 'codex' });

  // Live QuotaMark exhaustion after running on read_failed: subsequent new thread falls back with provider_exhausted.
  claudeUsage = new Error('quota read failed');
  let clock = now + 3_600_000;
  await bot.close(); ledger!.close(); bot = ledger = undefined;
  bot = openBot({}, {
    now: () => clock,
    models,
    runtime: {
      describe: (_device, id) => ({ ...adapter, id }),
      turnAdmitted: () => true,
      accountUsage: async (_device, runtimeId) => {
        if (runtimeId !== 'claude') return { kind: 'available' as const, rateLimited: false, windows: [{ label: 'week', usedRatio: 0.1 }] };
        if (claudeUsage instanceof Error) throw claudeUsage;
        return claudeUsage;
      },
    },
    providers: {
      coordinator: 'claude:opus',
      overlays: { 'claude:opus': { enabled: false } },
      bots: { main: { threadModel: { model: 'claude:haiku' } } },
    },
  });
  // The failed poll after restart must not clear the 02:00 deadline.
  const during = await threadInput(bot, 'main', 'before-reset');
  expect(bot.snapshot().threads[during.threadId]).toMatchObject({
    provider: 'codex:sol', providerFallback: { picked: 'claude:haiku', reason: 'provider_exhausted' },
  });
  clock = Date.parse('2026-12-08T02:00:00Z');
  const first = await threadInput(bot, 'main', 'hits-quota');
  expect(bot.snapshot().threads[first.threadId]?.provider).toBe('claude:haiku');
  botTerminals.set(bot.core.intent(first.turnId)!.taskId, { type: 'task.fail', payload: { failure: { class: 'quota', scope: 'model' } } });
  await bot.drain();

  const second = await threadInput(bot, 'main', 'after-mark');
  expect(bot.snapshot().threads[second.threadId]).toMatchObject({
    provider: 'codex:sol',
    providerFallback: { picked: 'claude:haiku', reason: 'provider_exhausted' },
  });
  expect(bot.threadStatus(second.threadId).providerFallback).toEqual({ picked: 'claude:haiku', reason: 'provider_exhausted' });
  expect(bot.core.intent(second.turnId)?.execution.payload.target).toMatchObject({ harnessId: 'codex' });
});

it('keeps a bound automatic thread running on its model when the next quota read fails (#3464)', async () => {
  let clock = Date.parse('2026-12-08T00:00:00Z');
  const adapter = testProviderOptions().runtime!.describe('device', 'pi')!;
  let claudeUsage: Awaited<ReturnType<NonNullable<BotRuntimeAccess['accountUsage']>>> | Error = {
    kind: 'available', rateLimited: false, windows: [{ label: 'week', usedRatio: 0.2 }],
  };
  const models = {
    'claude:opus': model('opus', 'claude'),
    'claude:haiku': model('haiku', 'claude'),
    'codex:sol': model('sol', 'codex'),
  };
  bot = openBot({}, {
    now: () => clock,
    models,
    runtime: {
      describe: (_device, id) => ({ ...adapter, id }),
      turnAdmitted: () => true,
      accountUsage: async (_device, runtimeId) => {
        if (runtimeId !== 'claude') return { kind: 'available' as const, rateLimited: false, windows: [{ label: 'week', usedRatio: 0.5 }] };
        if (claudeUsage instanceof Error) throw claudeUsage;
        return claudeUsage;
      },
    },
    providers: {
      coordinator: 'claude:opus',
      overlays: { 'claude:opus': { enabled: false }, 'claude:haiku': { priority: 0 }, 'codex:sol': { priority: 1 } },
    },
  });

  // Automatic choice binds claude:haiku while its quota read succeeds.
  const { threadId, turnId: firstTurn } = await threadInput(bot, 'main', 'auto-first');
  expect(bot.snapshot().threads[threadId]?.provider).toBe('claude:haiku');
  botDocument = id => id === bot!.core.intent(firstTurn)!.taskId ? {} : undefined;
  await bot.drain();
  expect(bot.snapshot().turns[firstTurn]?.conclusion).toBe('succeeded');

  // A failed hourly read leaves automatic and bound threads eligible.
  claudeUsage = new Error('quota read failed');
  clock += 3_600_000;
  botDocument = undefined;
  const secondTurn = await bot.input('auto-second', 'Continue on bound model', { threadId });
  expect(bot.threadProviders('main')).toEqual(['claude:haiku', 'codex:sol']);
  expect(bot.core.intent(secondTurn)?.phase).toBe('inflight');
  expect(bot.core.intent(secondTurn)?.execution.payload.target).toMatchObject({ harnessId: 'claude' });
  expect(bot.snapshot().turns[secondTurn]?.blockedReason).toBeUndefined();

  // Real sign-out still blocks the bound thread.
  botDocument = id => id === bot!.core.intent(secondTurn)!.taskId ? {} : undefined;
  await bot.drain();
  claudeUsage = { kind: 'reauth_required' };
  clock += 3_600_000;
  botDocument = undefined;
  const blocked = await bot.input('auto-reauth', 'After sign out', { threadId });
  expect(bot.core.intent(blocked)).toBeUndefined();
  expect(bot.snapshot().turns[blocked]).toMatchObject({ status: 'blocked', blockedReason: 'Provider unavailable' });
});

it('holds a thread whose runtime waits for the user to let agents run without asking under its own reason, and runs the same message after the yes', async () => {
  const adapter = testProviderOptions().runtime!.describe('device', 'pi')!;
  let allowed = true;
  bot = openBot({}, {
    models: { 'claude:opus': model('opus', 'claude'), 'codex:sol': model('sol', 'codex') },
    runtime: {
      describe: (_device, id) => ({ ...adapter, id }),
      turnAdmitted: entry => allowed || entry.payload.target.lane !== 'harness' || entry.payload.target.harnessId !== 'codex',
      turnWithheld: entry => !allowed && entry.payload.target.lane === 'harness' && entry.payload.target.harnessId === 'codex',
      accountUsage: async () => ({ kind: 'available' as const, rateLimited: false, windows: [{ label: 'week', usedRatio: 0.1 }] }),
    },
    providers: { coordinator: 'claude:opus', overlays: { 'claude:opus': { enabled: false } } },
  });
  const bound = await bot.openThread('main', { requestId: 'bound', title: 'Bound', provider: 'codex:sol' });
  allowed = false;
  await expect(bot.openThread('main', { requestId: 'named', title: 'Named', provider: 'codex:sol' }))
    .rejects.toMatchObject({ code: 'tool_authorization_unsupported' });
  // A thread that found no model at all waits for the same yes.
  const unbound = await bot.openThread('main', { requestId: 'unbound', title: 'Unbound' });
  const turns = [await bot.input('held-bound', 'Do the work', { threadId: bound }), await bot.input('held-unbound', 'Do more work', { threadId: unbound })];
  for (const turn of turns) {
    expect(bot.core.intent(turn)).toBeUndefined();
    expect(bot.snapshot().turns[turn]).toMatchObject({ status: 'blocked', blockedReason: 'tool_authorization_unsupported' });
  }
  expect(bot.threadStatus(bound)).toMatchObject({ status: 'needs_you', reason: { kind: 'blocked', reason: 'tool_authorization_unsupported' } });
  allowed = true;
  await bot.drain();
  for (const turn of turns) {
    expect(bot.core.intent(turn)?.execution.payload.target).toMatchObject({ harnessId: 'codex' });
    expect(bot.snapshot().turns[turn]?.blockedReason).toBeUndefined();
  }
});

it('holds a main Turn on a prompt-only withheld coordinator until the yes, while letting a tools-off coordinator run (#3563)', async () => {
  const adapter = testProviderOptions().runtime!.describe('device', 'pi')!;
  let allowed = false;
  let coordinator: 'prompt-only' | 'tools-off' = 'prompt-only';
  bot = openBot({}, {
    models: { default: template('device') },
    runtime: {
      describe: (_device, id) => ({ ...adapter, id, coordinator, onlyWithoutAsking: true }),
      turnAdmitted: () => allowed,
      turnWithheld: () => !allowed,
    },
  });
  const held = await bot.input('main-prompt-only', 'Hello', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(held)).toBeUndefined();
  expect(bot.snapshot().turns[held]).toMatchObject({ status: 'blocked', blockedReason: 'tool_authorization_unsupported' });

  // A `tools-off` coordinator (macOS agy) still runs main chat while `runWithoutAsking` is off.
  coordinator = 'tools-off';
  await bot.drain();
  const toolsOffIntent = bot.core.intent(held)!;
  expect(toolsOffIntent.execution.payload).toHaveProperty('coordinator', true);
  expect(bot.snapshot().turns[held]?.blockedReason).toBeUndefined();
  botDocument = id => id === toolsOffIntent.taskId ? {} : undefined;
  await bot.drain();

  // Back on `prompt-only`, a new main Turn holds until `allowed` flips on.
  coordinator = 'prompt-only';
  const heldUntilYes = await bot.input('main-held-until-yes', 'Hello again', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(heldUntilYes)).toBeUndefined();
  expect(bot.snapshot().turns[heldUntilYes]).toMatchObject({ status: 'blocked', blockedReason: 'tool_authorization_unsupported' });

  allowed = true;
  await bot.drain();
  expect(bot.core.intent(heldUntilYes)?.execution.payload).toHaveProperty('coordinator', true);
  expect(bot.snapshot().turns[heldUntilYes]?.blockedReason).toBeUndefined();
});
