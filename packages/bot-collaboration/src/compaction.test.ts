import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  type ExecutionTemplate,
  type LedgerState,
  occurrenceIntentKey,
  taskId,
} from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host';
import {
  CompactVetoError,
  type ExecutionServer,
  HostLedger,
  HostStoreFormatError,
} from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { template as baseTemplate } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { BotCollaboration, type BotOptions } from './host';
import { botCompactVeto, botLedgerOptions, settledCompactionTargets, settledSchemaTurnIds } from './compaction';
import { retainableRoots } from './retention';
import { BOT_DREAM, BOT_ROUTINE } from './routines';
import { SwitchExportedError } from './migration';
import { claimCardRuns } from './commit';
import { deliverPendingTurnCancels } from './host-intents';
import { flushHostDeliveries, reapCardRuns } from './host-flush';
import { settleOutsideK8 } from './__tests__/team.test-support';
import { stateOf, type Turn } from './model';
import { archiveBot } from './rules/team';
import { addMainThread } from './rules/threads';

// #816: a K4 compaction of a Turn intent that K8 still reads.
const base = baseTemplate('device');
const template: ExecutionTemplate = { ...base, agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'k8' },
  payload: { ...base.payload, messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 } } };
const server = {
  executions: { submit: async () => ({}) },
  tasks: { offer: async () => undefined, deviceTerminal: async () => undefined, attempt: async () => undefined, cancel: async () => undefined },
  wakes: { pending: async () => [], schedule: async () => undefined, cancel: async () => undefined },
} as unknown as ExecutionServer;
const roots: string[] = [], closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function open(now: () => number, extra: Partial<BotOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'k8-compact-')); roots.push(root);
  const file = join(root, 'host.sqlite'), ledger = new HostLedger(file, 'tenant', botLedgerOptions);
  const bot = new BotCollaboration(server as never, ledger, { ...testProviderOptions(), botId: 'main', execution: template, now, connector: { start: () => {} }, dreaming: false, ...extra });
  closers.push(() => ledger.close(), () => bot.close());
  /** A maintenance writer that opens the same file without the veto. */
  const unguarded = () => {
    const other = new HostLedger(file, 'tenant', { expectedFormats: botLedgerOptions.expectedFormats }); closers.push(() => other.close()); return other;
  };
  return { ledger, bot, unguarded };
}
const retention = (now: number) => ({ now, tombstoneRetentionMs: MIN_TOMBSTONE_RETENTION_MS });
function refusal(run: () => unknown): unknown { try { run(); } catch (error) { return error; } return undefined; }

it('refuses to compact a Turn intent before K8 syncs its result, and the Host keeps working', async () => {
  let now = 1_000_000;
  const { ledger, bot } = open(() => now);
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  expect(ledger.snapshot().intents[hash(turnId)]?.phase).toBe('inflight');
  // K4 settles the intent in its own drain, outside a K8 pass.
  await settleOutsideK8(bot, turnId);
  expect(ledger.snapshot().intents[hash(turnId)]).toMatchObject({ phase: 'settled', conclusion: 'cancelled' });
  expect(bot.snapshot().turns[turnId]).toMatchObject({ status: 'processing' });
  await bot.core.flushProjections(async () => {});
  const before = ledger.snapshot();
  const error = refusal(() => ledger.compact({ acknowledgedIntentKeys: [turnId], ...retention(now) }));
  expect(error).toBeInstanceOf(CompactVetoError);
  expect(error).toMatchObject({ intentKey: turnId, message: 'Compaction refused: The Turn is not concluded and reported' });
  expect(ledger.snapshot()).toEqual(before);
  expect(ledger.hasTombstone('intent', turnId, now)).toBe(false);
  now += 1000;
  await bot.drain();
  expect(bot.snapshot().turns[turnId]).toMatchObject({ status: 'failed', conclusion: 'cancelled', reported: true });
  await bot.core.flushProjections(async () => {});
  expect(ledger.compact({ acknowledgedIntentKeys: [turnId], ...retention(now) })).toMatchObject({ compactedIntents: 1 });
  await bot.drain();
  await bot.recover();
  const next = await bot.input('k2', 'next', { threadId: bot.mainThreadId() });
  expect(ledger.snapshot().intents[hash(next)]).toBeDefined();
});

it('fails a Turn whose intent a writer without the veto retired, and the Host keeps working', async () => {
  let now = 1_000_000;
  const { ledger, bot, unguarded } = open(() => now);
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  await settleOutsideK8(bot, turnId);
  await bot.core.flushProjections(async () => {});
  expect(unguarded().compact({ acknowledgedIntentKeys: [turnId], ...retention(now) })).toMatchObject({ compactedIntents: 1 });
  now += 1000;
  await bot.drain();
  await bot.drain();
  await bot.recover();
  const state = bot.snapshot();
  // K8 never saw the K4 conclusion, so the Turn fails once, with an audit line and one report.
  expect(state.turns[turnId]).toMatchObject({ status: 'failed', conclusion: 'failed', reported: true });
  expect(state.audit.filter(line => line === `Turn result retired before sync: ${turnId}`)).toHaveLength(1);
  const reports = Object.values(ledger.snapshot().outbox).filter(row => row.kind === 'projection' && row.id === `bot-turn:${turnId}`);
  expect(reports).toEqual([expect.objectContaining({ value: expect.objectContaining({ conclusion: 'failed', reason: 'result_retired' }) })]);
  const next = await bot.input('k2', 'next', { threadId: bot.mainThreadId() });
  expect(ledger.snapshot().intents[hash(next)]).toBeDefined();
});

it('fails a retired Turn of a Bot archived before the next pass, and does not report it as cancelled', async () => {
  let now = 1_000_000;
  const { ledger, bot, unguarded } = open(() => now);
  const turnId = await bot.input('k1', 'hello', { threadId: bot.mainThreadId() });
  await settleOutsideK8(bot, turnId);
  await bot.core.flushProjections(async () => {});
  expect(unguarded().compact({ acknowledgedIntentKeys: [turnId], ...retention(now) })).toMatchObject({ compactedIntents: 1 });
  // The archive only marks the Bot, as a team snapshot does.
  ledger.transaction(s => { archiveBot(stateOf(s.application).team, 'main'); });
  now += 1000;
  await bot.drain();
  const state = bot.snapshot();
  expect(state.turns[turnId]).toMatchObject({ status: 'failed', conclusion: 'failed', reported: true });
  expect(state.audit).toContain(`Turn result retired before sync: ${turnId}`);
  const reports = Object.values(ledger.snapshot().outbox).filter(row => row.kind === 'projection' && row.id === `bot-turn:${turnId}`);
  expect(reports).toEqual([expect.objectContaining({ value: expect.objectContaining({ conclusion: 'failed', reason: 'result_retired' }) })]);
});

it('refuses a ledger opened without the K8 compact veto or k8 format, and a ledger of another k8 format', () => {
  const root = mkdtempSync(join(tmpdir(), 'k8-compact-')); roots.push(root);
  const opened = (name: string, options?: ConstructorParameters<typeof HostLedger>[2]) => {
    const ledger = new HostLedger(join(root, name), 'tenant', options); closers.push(() => ledger.close()); return ledger;
  };
  for (const ledger of [opened('host.sqlite'), opened('other.sqlite', { ...botLedgerOptions, compactVeto: (state, key) => botCompactVeto(state, key) }),
    opened('veto-only.sqlite', { compactVeto: botCompactVeto })]) {
    expect(() => new BotCollaboration(server as never, ledger, { ...testProviderOptions(), botId: 'main', execution: template, connector: { start: () => {} } }))
      .toThrow('Open the Host ledger with botLedgerOptions');
  }
  new HostLedger(join(root, 'k8.sqlite'), 'tenant', botLedgerOptions).close();
  expect(() => new HostLedger(join(root, 'k8.sqlite'), 'tenant', { ...botLedgerOptions, expectedFormats: { k8: 3 } })).toThrow(HostStoreFormatError);
  new HostLedger(join(root, 'k8-v8.sqlite'), 'tenant', { ...botLedgerOptions, expectedFormats: { k8: 8 } }).close();
  expect(() => new HostLedger(join(root, 'k8-v8.sqlite'), 'tenant', botLedgerOptions)).toThrow(HostStoreFormatError);
});

it('refuses each key that K8 still reads, and allows a settled Turn and a key without a Turn', () => {
  const ledger = { intents: {}, executions: {}, application: {} } as unknown as LedgerState;
  const state = stateOf(ledger.application);
  const thread = addMainThread(state, 'main', 0);
  const turn = (id: string, fields: Partial<Turn> = {}) => {
    state.turns[id] = { id, root: id, botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'user', request: '', status: 'succeeded', conclusion: 'succeeded', reported: true, ...fields };
  };
  const intent = (id: string) => { (ledger.intents as Record<string, unknown>)[hash(id)] = { id: hash(id), key: id }; };
  const veto = (key: string) => botCompactVeto(ledger, key);
  turn('open', { status: 'processing', conclusion: undefined }); intent('open');
  turn('unreported', { reported: undefined }); intent('unreported');
  // A Turn that ended without an intent has nothing to report, for example an unpromoted routine Turn of an archived owner.
  turn('ended', { status: 'failed', conclusion: 'cancelled', reported: undefined });
  turn('settled');
  turn('receipt'); state.replies.task = { turnId: 'receipt', messageId: 'm', contentHash: 'h', contentType: 'text/markdown', acceptedAt: 0 };
  expect(veto('open')).toBe('The Turn is not concluded and reported');
  expect(veto('unreported')).toBe('The Turn is not concluded and reported');
  expect(veto('ended')).toBeUndefined();
  expect(veto('settled')).toBeUndefined();
  expect(veto('receipt')).toBe('The reply receipt of the Turn is not settled');
  (ledger.executions as Record<string, unknown>).task = { messageReceipt: { messageId: 'm', contentHash: 'h' } };
  expect(veto('receipt')).toBeUndefined();
  expect(veto('host-job')).toBeUndefined();
  expect(veto('constructor')).toBeUndefined();
});

it('refuses a dream intent until the sync closes its dream, and allows another occurrence', () => {
  const ledger = { intents: {}, executions: {}, application: {} } as unknown as LedgerState;
  const state = stateOf(ledger.application), slot = hash('dream-slot'), intentKey = occurrenceIntentKey(slot);
  state.dreams = { bots: {}, open: { [slot]: { botId: 'main', windowEnd: 0, template: 'default', fallback: true } } };
  expect(botCompactVeto(ledger, intentKey)).toBe('The dream result is not synced');
  expect(botCompactVeto(ledger, occurrenceIntentKey(hash('other-slot')))).toBeUndefined();
  state.dreams.open = {};
  expect(botCompactVeto(ledger, intentKey)).toBeUndefined();
});

it('selects Turn derived intents atomically, includes closed dream and hook-only occurrences, and ignores hostIntents', () => {
  const ledger = {
    intents: {}, executions: {}, routines: {}, occurrences: {}, slots: {}, outbox: {}, applied: {}, application: {},
  } as unknown as LedgerState;
  const state = stateOf(ledger.application);
  const thread = addMainThread(state, 'main', 0);
  const addIntent = (key: string, fields: Partial<LedgerState['intents'][string]> = {}) => {
    const id = hash(key);
    (ledger.intents as Record<string, unknown>)[id] = {
      id, key, phase: 'settled', conclusion: 'succeeded', generation: 0, taskId: taskId(key, 0),
      retry: { maxAttempts: 3, delaysMs: [], retryFailures: false }, ...fields,
    };
    return id;
  };
  // Two-intent Turn (`resume_failed` -> `:fresh`) plus `:account-1`.
  state.turns.t1 = {
    id: 't1', root: 't1', botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal,
    source: 'user', request: '', status: 'succeeded', conclusion: 'succeeded', reported: true,
    sessionReset: 'resume_failed', accountRetries: 1,
  };
  addIntent('t1');
  addIntent('t1:fresh');
  addIntent('t1:fresh:account-1', { phase: 'inflight', conclusion: undefined });
  // One unsettled derived intent blocks the whole Turn.
  expect(settledCompactionTargets(ledger)).toEqual({ acknowledgedIntentKeys: [], acknowledgedOccurrenceKeys: [] });

  // Once settled, a pending `bot-turn:` or `intent:` projection still blocks the whole Turn.
  addIntent('t1:fresh:account-1');
  ledger.outbox['p:turn'] = { kind: 'projection', id: 'bot-turn:t1', value: {} };
  expect(settledCompactionTargets(ledger).acknowledgedIntentKeys).toEqual([]);
  delete ledger.outbox['p:turn'];
  ledger.outbox['p:intent'] = { kind: 'projection', id: 'intent:t1:fresh', value: {} };
  expect(settledCompactionTargets(ledger).acknowledgedIntentKeys).toEqual([]);
  delete ledger.outbox['p:intent'];

  // An unsettled reply receipt blocks the whole Turn.
  const freshTask = taskId('t1:fresh:account-1', 0);
  state.replies[freshTask] = { turnId: 't1', messageId: 'm1', contentHash: 'h1', contentType: 'text/markdown', acceptedAt: 1 };
  expect(settledCompactionTargets(ledger).acknowledgedIntentKeys).toEqual([]);
  (ledger.executions as Record<string, unknown>)[freshTask] = { messageReceipt: { messageId: 'm1', contentHash: 'h1' } };

  // Settled Host intent must never be selected or mutated.
  state.hostIntents = { 'host:job': { handler: 'noop' } };
  addIntent('host:job');

  // Closed BOT_DREAM occurrence intent + hook-only BOT_DREAM / BOT_ROUTINE occurrences.
  const dreamRoutineId = 'dream:main:1', routineId = 'r1';
  ledger.routines[hash(dreamRoutineId)] = { definition: { id: dreamRoutineId, hostOccurrence: { type: BOT_DREAM, input: { owner: 'main' } } } } as never;
  ledger.routines[hash(routineId)] = { definition: { id: routineId, hostOccurrence: { type: BOT_ROUTINE, input: { owner: 'main', authority: 'owner', prompt: 'p' } } } } as never;
  const dreamSlot = hash('dream-closed'), dreamOpenSlot = hash('dream-open'), dreamHookSlot = hash('dream-hook'), routineHookSlot = hash('routine-hook');
  const dreamIntentKey = occurrenceIntentKey(dreamSlot), dreamOpenIntentKey = occurrenceIntentKey(dreamOpenSlot);
  const dreamIntentId = addIntent(dreamIntentKey, { occurrence: dreamSlot });
  addIntent(dreamOpenIntentKey, { occurrence: dreamOpenSlot });
  ledger.occurrences[dreamSlot] = { key: dreamSlot, routineId: dreamRoutineId, intentId: dreamIntentId, hook: {}, conclusion: 'succeeded' } as never;
  ledger.occurrences[dreamOpenSlot] = { key: dreamOpenSlot, routineId: dreamRoutineId, intentId: hash(dreamOpenIntentKey), hook: {}, conclusion: 'succeeded' } as never;
  ledger.occurrences[dreamHookSlot] = { key: dreamHookSlot, routineId: dreamRoutineId, hook: {}, conclusion: 'cancelled' } as never;
  ledger.occurrences[routineHookSlot] = { key: routineHookSlot, routineId, hook: {}, conclusion: 'superseded' } as never;
  state.dreams = { bots: {}, open: { [dreamOpenSlot]: { botId: 'main', windowEnd: 0 } } };
  ledger.outbox['hj:blocked'] = { kind: 'host-job', occurrenceKey: dreamHookSlot };

  expect(settledCompactionTargets(ledger)).toEqual({
    acknowledgedIntentKeys: [dreamIntentKey, 't1', 't1:fresh', 't1:fresh:account-1'].sort(),
    acknowledgedOccurrenceKeys: [routineHookSlot],
  });

  delete ledger.outbox['hj:blocked'];
  expect(settledCompactionTargets(ledger).acknowledgedOccurrenceKeys).toEqual([dreamHookSlot, routineHookSlot].sort());
  expect(state.hostIntents).toEqual({ 'host:job': { handler: 'noop' } });
});

it('selects the schema of a Turn only when it is concluded, reported, flushed, outside hostIntents and its intents compact', () => {
  const ledger = { intents: {}, outbox: {}, application: {} } as unknown as LedgerState;
  const state = stateOf(ledger.application);
  const thread = addMainThread(state, 'main', 0);
  const turn = (id: string, fields: Partial<Turn> = {}) => {
    state.turns[id] = { id, root: id, botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'user', request: '', status: 'succeeded', conclusion: 'succeeded', reported: true, ...fields };
    state.schemas[id] = { type: 'object' } as never;
  };
  const intent = (key: string) => { (ledger.intents as Record<string, unknown>)[hash(key)] = { id: hash(key), key }; };
  turn('open', { status: 'processing', conclusion: undefined });
  turn('unreported', { reported: undefined });
  turn('pending'); ledger.outbox.p = { kind: 'projection', id: 'bot-turn:pending', value: {} };
  turn('host'); state.hostIntents = { host: { handler: 'noop' } };
  turn('live', { sessionReset: 'resume_failed' }); intent('live'); intent('live:fresh');
  turn('done');
  state.turns.noschema = { ...state.turns.done!, id: 'noschema', root: 'noschema' };
  expect(settledSchemaTurnIds(ledger, new Set())).toEqual(['done']);
  expect(settledSchemaTurnIds(ledger, new Set(['live']))).toEqual(['done']);
  expect(settledSchemaTurnIds(ledger, new Set(['live', 'live:fresh']))).toEqual(['done', 'live']);
  state.switchExport = { digest: 'd', devices: [], exportedAt: 0 };
  expect(settledSchemaTurnIds(ledger, new Set(['live', 'live:fresh']))).toEqual([]);
});

it('runs BotCollaboration#compact and retainSettled with zero-write guards, hostIntent isolation, and export refusal', async () => {
  let now = 1_000_000;
  const { ledger, bot } = open(() => now, {
    contextTurnLimit: 1,
    handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 },
    hostIntents: { noop: () => {} },
  });
  const compactSpy = vi.spyOn(ledger, 'compact');
  const txSpy = vi.spyOn(ledger, 'transaction');

  // Empty ledger: zero writes.
  expect(await bot.compact()).toMatchObject({ compactedIntents: 0, occurrences: 0, executions: 0 });
  expect(await bot.retainSettled()).toMatchObject({ archivedRoots: 0, archivedRows: 0 });
  expect(compactSpy).not.toHaveBeenCalled();
  expect(txSpy).not.toHaveBeenCalled();

  const hostIntent = await bot.enqueueHostIntent({
    key: 'host:keep', source: 'bot', execution: base, waitUntil: now + 60_000,
  }, 'noop');
  // Settle host intent directly and flush projections.
  ledger.transaction(s => { Object.assign(s.intents[hostIntent.id]!, { phase: 'settled', conclusion: 'cancelled' }); });
  await bot.core.flushProjections(async () => {});

  const t1 = await bot.input('k1', 'first', { threadId: bot.mainThreadId() });
  await settleOutsideK8(bot, t1);
  now += 1000;
  await bot.drain();
  // Still has pending `bot-turn:t1` projection in outbox, so neither compact nor retainSettled runs.
  expect(await bot.compact()).toMatchObject({ compactedIntents: 0 });
  expect(await bot.retainSettled()).toMatchObject({ archivedRoots: 0 });
  expect(bot.snapshot().schemas[t1]).toBeDefined();

  await bot.core.flushProjections(async () => {});
  // A veto of the K4 compaction moves no schema.
  const schema = bot.snapshot().schemas[t1];
  compactSpy.mockImplementationOnce(() => { throw new CompactVetoError(t1, 'vetoed'); });
  await expect(bot.compact()).rejects.toBeInstanceOf(CompactVetoError);
  expect(bot.snapshot().schemas[t1]).toEqual(schema);
  const before = Buffer.byteLength(JSON.stringify(ledger.snapshot()));
  const compacted = await bot.compact();
  expect(compacted).toMatchObject({ compactedIntents: 1, executions: 1, beforeBytes: before });
  expect(compacted.afterBytes).toBe(Buffer.byteLength(JSON.stringify(ledger.snapshot())));
  expect(ledger.snapshot().intents[hash(t1)]).toBeUndefined();
  expect(ledger.snapshot().intents[hostIntent.id]).toBeDefined();
  expect(bot.snapshot().hostIntents).toEqual({ 'host:keep': { handler: 'noop' } });
  // The settled Turn's schema moves to the `schemas` rows, once.
  const archivedSchema = () => ledger.transaction((_, rows) => rows.get('schemas', t1));
  expect(bot.snapshot().schemas[t1]).toBeUndefined();
  expect(archivedSchema()).toEqual(schema);
  txSpy.mockClear();
  expect(await bot.compact()).toMatchObject({ compactedIntents: 0, afterBytes: compacted.afterBytes });
  expect(txSpy).not.toHaveBeenCalled();

  // Push t1 outside contextTurnLimit=1.
  const t2 = await bot.input('k2', 'second', { threadId: bot.mainThreadId() });
  await settleOutsideK8(bot, t2);
  now += 1000;
  await bot.drain();
  expect(retainableRoots(ledger.snapshot(), { contextTurnLimit: 1, handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 } }, now)).toEqual([t1]);
  // Mark a synthetic pending `bot-turn:t1` outbox row: retainableRoots must exclude it.
  ledger.transaction(s => { s.outbox['pending:t1'] = { kind: 'projection', id: `bot-turn:${t1}`, value: {} }; });
  expect(retainableRoots(ledger.snapshot(), { contextTurnLimit: 1, handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 } }, now)).toEqual([]);
  ledger.transaction(s => { delete s.outbox['pending:t1']; });
  expect(await bot.retainSettled()).toMatchObject({ archivedRoots: 1 });
  expect(bot.snapshot().turns[t1]).toBeUndefined();
  expect(archivedSchema()).toEqual(schema);

  // Exported domain refuses both APIs.
  ledger.transaction(s => { stateOf(s.application).switchExport = { digest: 'd', devices: [{ deviceId: 'device', frozenRevision: 0 }], exportedAt: now }; });
  await expect(bot.compact()).rejects.toBeInstanceOf(SwitchExportedError);
  await expect(bot.retainSettled()).rejects.toBeInstanceOf(SwitchExportedError);
});

it('skips redundant snapshots and write transactions on idle K8 pass helpers', async () => {
  const now = 1_000_000;
  const { ledger, bot } = open(() => now);
  const snapSpy = vi.spyOn(ledger, 'snapshot');
  const txSpy = vi.spyOn(ledger, 'transaction');

  expect(await deliverPendingTurnCancels(ledger, bot.core, new Set())).toBe(false);
  reapCardRuns(new Map(), () => bot.snapshot());
  expect(claimCardRuns(ledger, {} as never, now, () => false, ledger.snapshot())).toEqual([]);
  snapSpy.mockClear();
  txSpy.mockClear();
  expect(await flushHostDeliveries({ options: {} } as never)).toBe(false);
  expect(snapSpy).not.toHaveBeenCalled();
  expect(txSpy).not.toHaveBeenCalled();

  vi.spyOn(bot.core, 'drain').mockResolvedValue(undefined);
  await bot.drain();
  // Step 4b row-based Host: an idle drain opens ZERO full HostLedger.transaction() scans.
  expect(txSpy).toHaveBeenCalledTimes(0);
});
