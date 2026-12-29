import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BotTurnOutcomeSchemaError } from '@byok-sdk/wire';
import * as wireInternal from '@byok-sdk/wire/internal';
import { createByokServer } from '@byok-sdk/host/node';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { BotCollaboration, type BotOptions } from './host';
import { stateOf } from './model';
import { contextPack, contextTurns, DEFAULT_INSTRUCTION_MAX_BYTES, minimumInstructionBytes, SYSTEM_PROMPT } from './host-kit';
import { contextPack as historyPack, withHostInstruction } from './rules/context';
import { botRoutines, createDefinition, updateDefinition } from './routines';
import { deliverRoutine, routineOf, routineRow, seedRoutine } from './routines.test-support';
import { botLedgerOptions } from './compaction';
import { addMainThread, mainThreadId } from './rules/threads';

let root: string | undefined;
let ledger: HostLedger | undefined;
let server: ReturnType<typeof createByokServer> | undefined;
let bot: BotCollaboration | undefined;
afterEach(async () => {
  await bot?.close(); await server?.close(); ledger?.close();
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined; ledger = undefined; server = undefined; bot = undefined;
  vi.useRealTimers(); vi.restoreAllMocks();
});
async function setup(options: Partial<BotOptions> = {}) {
  root = await mkdtemp(path.join(tmpdir(), 'bot-context-'));
  ledger = new HostLedger(path.join(root, 'host.sqlite'), 'context-test', botLedgerOptions);
  server = createByokServer({ productId: 'context-test', storage: { kind: 'sqlite', path: path.join(root, 'server.sqlite') }, wake: { consume: async () => {} } });
  bot = new BotCollaboration(server, ledger, { ...testProviderOptions(), botId: 'main', execution: template('device'), connector: { start: () => {} }, ...options });
}

it('selects a declared recent window, summarizes outcomes and includes only current routine definitions', () => {
  const state = stateOf({});
  const thread = addMainThread(state, 'main', 0);
  for (let n = 0; n < 20; n++) state.turns[`turn-${n}`] = { id: `turn-${n}`, root: 'root', botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'user', request: `request-${n}`,
    status: 'succeeded', outcome: { continue_thread: { request: 'full-document-must-stay-out' } } };
  state.rejected.push({ botId: 'main', threadId: mainThreadId('main'), taskId: 'old', action: 'continue_thread', reason: 'seen', consumedBy: 'old-turn' }, { botId: 'main', threadId: mainThreadId('main'), taskId: 'new', action: 'continue_thread', reason: 'unseen' });
  // An idle routine switches to its update at once, so the K4 row holds only the current definition.
  const routine = routineRow(createDefinition([], 'main', 'seed', 0, { localId: 'new_routine_1', schedule: { minute: 0, hour: 9, tz: 'UTC' }, prompt: 'old-definition' }, 'bot'));
  routine.definition = updateDefinition([routine], 'main', { routineId: routine.definition.id, prompt: 'current-definition' });
  const context = contextPack(state, 3, undefined, undefined, undefined, undefined, undefined, botRoutines([routine]));
  expect(context.historyWindow).toEqual({ turnLimit: 3,
    omittedCards: 0, omittedQuestions: 0, omittedPendingCards: 0, omittedPendingQuestions: 0,
    maxBytes: 32768, omittedRejections: 0, currentRequestBytes: 0, metadataOverBudget: false, notice: null });
  expect(context.history.recent.map(row => row.meta)).toEqual(Array.from({ length: 20 }, (_, n) => expect.objectContaining({ id: `turn-${n}`, outcomeSummary: ['continue_thread'] })));
  expect(JSON.stringify(context)).not.toContain('full-document-must-stay-out');
  expect(context.rejectedActions.map(r => r.reason)).toEqual(['unseen']);
  expect(context.routines[0]!.definition!.prompt).toBe('current-definition');
  expect(JSON.stringify(context)).not.toContain('old-definition');
  expect(context.routines[0]).not.toHaveProperty('versions');
});

it('blocks an oversized UTF-8 ContextPack with a readable reason and no retry spin or execution', async () => {
  vi.useFakeTimers();
  await setup({ contextMaxBytes: 1024 });
  const submit = vi.spyOn(server!.executions, 'submit');
  const id = await bot!.input('too-large', '😀'.repeat(1024), { threadId: bot!.mainThreadId() });
  expect(bot!.snapshot().turns[id]).toMatchObject({ status: 'blocked', blockedReason: expect.stringContaining('budget is 1024 bytes') });
  expect(bot!.core.intent(id)).toBeUndefined();
  expect(submit).not.toHaveBeenCalled();
  expect(Object.values(ledger!.snapshot().outbox)).toContainEqual(expect.objectContaining({ kind: 'projection', value: expect.objectContaining({ turnId: id, reason: expect.stringContaining('Current Request') }) }));
  const transactions = vi.spyOn(ledger!, 'transaction');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(transactions).not.toHaveBeenCalled();
});

it('blocks a schema above its cap without dropping authorized ids', async () => {
  await setup();
  const compose = vi.spyOn(wireInternal, 'composeBotTurnOutcomeSchema').mockImplementation(() => {
    throw new BotTurnOutcomeSchemaError('schema-over-budget', 'still too large');
  });
  const id = await bot!.input('schema-cap', 'request', { threadId: bot!.mainThreadId() });
  expect(compose).toHaveBeenCalled();
  for (const [fragments] of compose.mock.calls) {
    expect(fragments.create_routine!.items!.properties!.localId!.enum).toEqual(['new_routine_1']);
  }
  expect(bot!.snapshot().turns[id]).toMatchObject({ status: 'blocked', blockedReason: expect.stringContaining('Outcome schema over budget') });
  expect(bot!.core.intent(id)).toBeUndefined();
});

it('reserves rejected feedback in frozen input and releases it when the execution never starts', async () => {
  await setup();
  ledger!.transaction(s => { stateOf(s.application).rejected.push({ botId: 'main', threadId: mainThreadId('main'), taskId: 'prior', action: 'continue_thread', reason: 'not-yet-seen' }); });
  const first = await bot!.input('first-reader', 'read feedback', { threadId: bot!.mainThreadId() });
  const task = bot!.core.intent(first)!.taskId;
  const frozen = structuredClone(ledger!.snapshot().executions[task]!.input);
  expect(String(frozen.payload.instruction)).toContain('not-yet-seen');
  expect(bot!.snapshot().rejected[0]!.consumedBy).toBe(first);
  await bot!.drain();
  expect(ledger!.snapshot().executions[task]!.input).toEqual(frozen);
  await bot!.cancelTurn(first);
  expect(bot!.core.intent(first)!.conclusion).toBe('cancelled');
  expect(bot!.snapshot().rejected[0]!.consumedBy).toBeUndefined();
  const next = await bot!.input('next-reader', 'read feedback', { threadId: bot!.mainThreadId() });
  expect(bot!.snapshot().rejected[0]!.consumedBy).toBe(next);
});

it('reduces older history with an explicit notice when the current request fits', () => {
  const state = stateOf({});
  const thread = addMainThread(state, 'main', 0);
  for (let n = 0; n < 2; n++) state.turns[`large-${n}`] = { id: `large-${n}`, root: 'root', botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'user',
    request: 'x'.repeat(18_000), status: 'succeeded' };
  const handoff = { recentBytes: 20_000, earlyBytes: 0, totalBytes: 24_000 };
  const context = contextPack(state, 12, undefined, undefined, undefined, undefined, undefined, undefined, handoff);
  expect(Buffer.byteLength(JSON.stringify(context))).toBeLessThanOrEqual(32 * 1024);
  expect(context.history.omittedTurns).toBe(1);
  expect(context.historyWindow.notice).toBe('Earlier history was omitted.');
  expect(context.history.recent.map(row => row.meta)).toEqual([expect.objectContaining({ id: 'large-1' })]);
  // #1446: the notice that `history` adds stays inside the budget, or the window reports that it does not.
  const old = contextTurns(Array.from({ length: 30 }, (_, n) => ({ id: `old-${n}`, root: 'root', threadId: 'thread', source: 'user', request: 'x'.repeat(100), status: 'succeeded', outcomeSummary: [] })), 'thread');
  for (let size = 3700; size < 3830; size++) {
    const current = { id: 'now', root: 'now', threadId: 'thread', source: 'user' as const, request: 'x'.repeat(size), status: 'queued' as const, outcomeSummary: [] };
    const { history, ...rest } = historyPack({ turns: [...old, current], cards: [], questions: [], rejected: [{ botId: 'main', threadId: mainThreadId('main'), taskId: 'task', action: 'continue_thread', reason: 'budget_exhausted' }] },
      12, 'now', 4096, true, {}, {}, [], { recentBytes: 1024, earlyBytes: 0, totalBytes: 2048 });
    expect(history.omittedTurns).toBeGreaterThan(0);
    expect(rest.historyWindow.notice).toContain('Earlier history was omitted.');
    expect(Buffer.byteLength(JSON.stringify(rest)) + size <= 4096 || rest.historyWindow.metadataOverBudget).toBe(true);
  }
  // #1318: an injected reply counts in the same budget. The oldest whole row goes; no reply is cut.
  const rows = contextTurns(['r0', 'r1'].map(id => ({ id, root: id, threadId: 'thread', source: 'user', request: 'short', status: 'succeeded', outcomeSummary: [],
    reply: 'y'.repeat(18_000) })), 'thread');
  const injected = historyPack({ turns: rows, cards: [], questions: [], rejected: [] }, 12, undefined, undefined, undefined, undefined, undefined, undefined, handoff);
  expect(Buffer.byteLength(JSON.stringify(injected))).toBeLessThanOrEqual(32 * 1024);
  expect(injected.history.omittedTurns).toBe(1);
  expect(injected.history.recent).toEqual([{ lines: [{ speaker: 'user', text: 'short' }, { speaker: 'bot', text: rows[1]!.reply }],
    meta: { id: 'r1', root: 'r1', status: 'succeeded', outcomeSummary: [] } }]);
});

it('#1446: refuses a handoff budget at construction', async () => {
  await expect(setup({ handoff: { recentBytes: -1, earlyBytes: 0, totalBytes: 1024 } })).rejects.toThrow(RangeError);
});

it('admits a new turn after large settled cards and questions fill the history', async () => {
  await setup();
  ledger!.transaction(s => {
    const state = stateOf(s.application);
    state.cards.pending = { id: 'pending', turnId: 'old-0', state: 'pending', expiresAt: Date.now() + 86_400_000,
      action: { action: 'send_message', summary: 'Send', draft: { text: 'approve this' } } };
    state.questions.pending = { id: 'pending', turnId: 'old-0', value: { question: 'answer this', answerKind: 'text' } };
    for (let n = 0; n < 40; n++) {
      const id = `old-${n}`;
      state.turns[id] = { id, root: id, botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'old request', status: 'succeeded', conclusion: 'succeeded' };
      const reply = hash(['action_result', id]);
      state.turns[reply] = { id: reply, root: id, botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'action_result', request: 'old result', status: 'succeeded', conclusion: 'succeeded' };
      state.cards[id] = { id, turnId: id, state: 'confirmed', expiresAt: Date.now() + 86_400_000,
        action: { action: 'send_message', summary: 'Send', draft: { text: '😀'.repeat(1000) } }, result: { sent: true } };
      state.questions[id] = { id, turnId: id, value: { question: 'x'.repeat(1000), answerKind: 'text' }, answer: 'x'.repeat(1000) };
    }
  });
  const id = await bot!.input('after-card-history', 'new request', { threadId: bot!.mainThreadId() });
  expect(bot!.snapshot().turns[id]!.status).toBe('processing');
  const task = bot!.core.intent(id)!.taskId;
  const instruction = String(ledger!.snapshot().executions[task]!.input.payload.instruction);
  const context = JSON.parse(instruction.split('\n\nContextPack:\n')[1]!);
  expect(context.cards.length).toBeLessThanOrEqual(12);
  expect(context.questions.length).toBeLessThanOrEqual(12);
  expect(context.cards).toContainEqual(expect.objectContaining({ id: 'pending' }));
  expect(context.questions).toContainEqual(expect.objectContaining({ id: 'pending' }));
  expect(context.questions).toContainEqual(expect.objectContaining({ id: 'old-39' }));
  expect(context.questions).not.toContainEqual(expect.objectContaining({ id: 'old-0' }));
  expect(context.cards).not.toContainEqual(expect.objectContaining({ id: 'old-0' }));
  expect(context.historyWindow.omittedCards).toBe(41 - context.cards.length);
  expect(context.historyWindow.omittedQuestions).toBe(41 - context.questions.length);
  expect(instruction.split('\n\nContextPack:\n')[0]).toContain('Request:\nnew request');
  const { history, ...rest } = context;
  expect(history.recent.some((turn: { meta: { id: string } }) => turn.meta.id === id)).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(rest)) + context.historyWindow.currentRequestBytes).toBeLessThanOrEqual(32 * 1024);
  expect(Object.keys(bot!.snapshot().cards)).toHaveLength(41);
  expect(Object.keys(bot!.snapshot().questions)).toHaveLength(41);
});

it('bounds pending context too and counts pending omissions without hiding the current request', () => {
  const state = stateOf({});
  const thread = addMainThread(state, 'main', 0);
  state.turns.current = { id: 'current', root: 'root', botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'user', request: 'small request', status: 'queued' };
  for (let n = 0; n < 20; n++) {
    const id = `pending-${n}`;
    state.cards[id] = { id, turnId: 'old', state: 'pending', expiresAt: Date.now() + 86_400_000,
      action: { action: 'send_message', summary: 'Send', draft: { text: 'x'.repeat(1000) } } };
    state.questions[id] = { id, turnId: 'old', value: { question: 'x'.repeat(1000), answerKind: 'text' } };
  }
  const context = contextPack(state, 12, 'current', 4096);
  const { history, ...rest } = context;
  expect(Buffer.byteLength(JSON.stringify(rest))).toBeLessThanOrEqual(4096);
  expect(history.recent.at(-1)!.lines[0]!.text).toBe('small request');
  expect(context.historyWindow).toMatchObject({ omittedCards: 20 - context.cards.length,
    omittedQuestions: 20 - context.questions.length, omittedPendingCards: 20 - context.cards.length,
    omittedPendingQuestions: 20 - context.questions.length });
});

it('cannot admit an unchanged oversized request by aging it out of the history window', async () => {
  await setup();
  const oversized = await bot!.input('oversized-current', 'x'.repeat(40_000), { threadId: bot!.mainThreadId() });
  expect(bot!.snapshot().turns[oversized]!.status).toBe('blocked');
  for (let n = 0; n < 13; n++) await bot!.input(`short-${n}`, 'short', { threadId: bot!.mainThreadId() });
  expect(bot!.snapshot().turns[oversized]!.status).toBe('blocked');
  expect(bot!.core.intent(oversized)).toBeUndefined();
});

it('cancels a blocked turn before admission without an intent or repeat publication', async () => {
  vi.useFakeTimers();
  await setup({ contextMaxBytes: 1 });
  const id = await bot!.input('cancel-before-admission', 'request', { threadId: bot!.mainThreadId() });
  await bot!.cancelTurn(id);
  expect(bot!.snapshot().turns[id]).toMatchObject({ status: 'failed', conclusion: 'cancelled', reported: true });
  expect(bot!.core.intent(id)).toBeUndefined();
  await bot!.core.flushProjections(async () => {});
  await expect(bot!.cancelTurn(id)).resolves.toEqual({ turnId: id, result: 'already_settled', conclusion: 'cancelled' });
  expect(Object.values(ledger!.snapshot().outbox).filter(row => row.kind === 'projection')).toEqual([]);
  const transactions = vi.spyOn(ledger!, 'transaction');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(transactions).not.toHaveBeenCalled();
});

it('settles a blocked routine occurrence on cancellation so a pending version can activate', async () => {
  vi.useFakeTimers();
  await setup({ contextMaxBytes: 512 });
  const id = await seedRoutine(bot!, 'blocked-routine', '😀'.repeat(500));
  await bot!.drain();
  vi.setSystemTime(routineOf(bot!, id).next!.availableAt);
  await deliverRoutine(bot!, id);
  const turn = Object.values(bot!.snapshot().turns)[0]!;
  expect(turn.status).toBe('blocked');
  await bot!.updateRoutine('main', { routineId: id, prompt: 'short' });
  expect(routineOf(bot!, id).pending!.version).toBe(2);
  await bot!.cancelTurn(turn.id);
  expect(Object.values(ledger!.snapshot().occurrences)[0]!.conclusion).toBe('cancelled');
  expect(botRoutines([routineOf(bot!, id)])[0]).toMatchObject({ current: 2, pending: null });
  expect(bot!.core.intent(turn.id)).toBeUndefined();
});


async function reopen(options: Partial<BotOptions>) {
  await bot!.close();
  bot = new BotCollaboration(server!, ledger!, { ...testProviderOptions(), botId: 'main', execution: template('device'), connector: { start: () => {} }, ...options });
  await bot.recover();
}

it('reserves only refusal feedback that is present in the frozen ContextPack', async () => {
  await setup({ contextMaxBytes: 2048 });
  ledger!.transaction(s => stateOf(s.application).rejected.push({ botId: 'main', threadId: mainThreadId('main'), taskId: 'unseen',
    action: 'continue_thread', reason: 'Unseen feedback '.repeat(200) }));
  const first = await bot!.input('trimmed-refusal', 'Small request', { threadId: bot!.mainThreadId() });
  const frozen = ledger!.snapshot().executions[bot!.core.intent(first)!.taskId]!.input;
  const context = JSON.parse(String(frozen.payload.instruction).split('ContextPack:\n')[1]!);
  expect(context.rejectedActions).toEqual([]);
  expect(context.historyWindow.omittedRejections).toBe(1);
  expect(bot!.snapshot().rejected[0]!.consumedBy).toBeUndefined();
  await bot!.cancelTurn(first);
  await reopen({ contextMaxBytes: 8192 });
  const next = await bot!.input('visible-refusal', 'Read the feedback', { threadId: bot!.mainThreadId() });
  const input = ledger!.snapshot().executions[bot!.core.intent(next)!.taskId]!.input;
  const delivered = JSON.parse(String(input.payload.instruction).split('ContextPack:\n')[1]!);
  expect(delivered.rejectedActions).toHaveLength(1);
  expect(delivered.rejectedActions[0].reason).toBe('Unseen feedback '.repeat(200));
  expect(bot!.snapshot().rejected[0]!.consumedBy).toBe(next);
  expect(ledger!.snapshot().executions[bot!.core.intent(first)!.taskId]!.input).toEqual(frozen);
});

it('leaves a turn with a missing Bot unadmitted without a fixed-point spin', async () => {
  await setup();
  ledger!.transaction(s => {
    stateOf(s.application).turns.orphan = { id: 'orphan', root: 'orphan', botId: 'missing', threadId: mainThreadId('missing'), ordinal: 1, source: 'user',
      request: 'Unadmitted', status: 'queued' };
  });
  await bot!.drain();
  expect(bot!.core.intent('orphan')).toBeUndefined();
  expect(bot!.snapshot().turns.orphan).toMatchObject({ status: 'queued', botId: 'missing' });
});

it('refuses an instructionMaxBytes below the computed minimum at construction', async () => {
  root = await mkdtemp(path.join(tmpdir(), 'instruction-minimum-'));
  const localLedger = new HostLedger(path.join(root, 'host.sqlite'), 'minimum', botLedgerOptions);
  const localServer = createByokServer({ productId: 'minimum', storage: { kind: 'sqlite', path: path.join(root, 'server.sqlite') }, wake: { consume: async () => {} } });
  try {
    const minimum = minimumInstructionBytes(SYSTEM_PROMPT);
    expect(minimum).toBeLessThan(DEFAULT_INSTRUCTION_MAX_BYTES);
    const options = { botId: 'main', execution: template('device'), connector: { start: () => {} } };
    expect(() => new BotCollaboration(localServer, localLedger, { ...options, instructionMaxBytes: minimum - 1 })).toThrow(`instructionMaxBytes must be at least ${minimum}`);
    // The template's instruction rides on every Bot Turn, so the bound also holds it.
    const withHost = minimumInstructionBytes(withHostInstruction(SYSTEM_PROMPT, options.execution.payload.instruction as string));
    expect(withHost).toBeGreaterThan(minimum);
    expect(() => new BotCollaboration(localServer, localLedger, { ...options, instructionMaxBytes: withHost - 1 }))
      .toThrow(`The instruction of model default needs instructionMaxBytes of at least ${withHost}`);
    await new BotCollaboration(localServer, localLedger, { ...options, instructionMaxBytes: withHost }).close();
  } finally { await localServer.close(); localLedger.close(); }
});
