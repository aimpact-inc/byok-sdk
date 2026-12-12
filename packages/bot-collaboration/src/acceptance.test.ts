import { afterEach, expect, it, vi } from 'vitest';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { BotCollaboration, type BotOptions } from './host';
import { stateOf } from './model';
import { hash } from '@byok-sdk/server/execution-core';
import { botLedgerOptions } from './compaction';
import { seedRoutine } from './routines.test-support';
import { settlingConnector } from './card-connector.test-support';
import { CONNECTOR_OUTCOME_UNKNOWN } from './rules/cards';

let fixture: TestHost | undefined;
let bot: BotCollaboration | undefined;
afterEach(async () => { await bot?.close(); await fixture?.close(); vi.restoreAllMocks(); });
async function setup(rest: Partial<BotOptions> = {}) {
  fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions, consume: (wake, signal) => bot!.consume(wake, signal),
    agentMessage: { consume: async () => ({ outcome: 'accepted' }) } });
  const base = template(fixture.deviceId);
  const options: BotOptions = { ...testProviderOptions(), botId: 'main', execution: { ...base,
    agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'acceptance' }, payload: { ...base.payload,
      messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
    } }, connector: settlingConnector(() => bot, card => ({ externalId: card.id })), dreaming: false, ...rest };
  bot = new BotCollaboration(fixture.server, fixture.ledger, options);
  return options;
}
const workThread = (requestId = 'work') => bot!.openThread('main', { requestId, title: 'Work' });
async function finish(id: string, outcome: unknown = {}) {
  await vi.waitFor(() => expect(fixture!.adapter.sessions.has(bot!.core.intent(id)!.taskId)).toBe(true), { timeout: 5000 });
  fixture!.adapter.sessions.get(bot!.core.intent(id)!.taskId)!.finish(outcome);
  await vi.waitFor(async () => { await bot!.drain(); expect(bot!.snapshot().turns[id]?.status).toBe('succeeded'); }, { timeout: 5000 });
}
const action = { action: 'send_message', summary: 'Send', draft: { text: 'hello' } };

it('keeps an expired card in the next ContextPack without creating a model turn', async () => {
  let now = Date.now();
  const run = vi.fn(() => ({ ok: true }));
  await setup({ now: () => now, connector: settlingConnector(() => bot, run) });
  const threadId = await workThread();
  const root = await bot!.input('ignored-card', 'Prepare a draft', { threadId });
  await finish(root, { confirmable_action: [action] });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  // Let the initial needs_you report for the pending card flush and complete before testing 24h expiry.
  now += 3_000;
  await bot!.drain();
  const reportTurn = Object.values(bot!.snapshot().turns).find(t => t.source === 'thread_report')!;
  await finish(reportTurn.id);
  const starts = fixture!.adapter.starts.length;
  now += 86_400_001 - 3_000;
  await bot!.drain();
  expect(bot!.snapshot().cards[card.id]!.state).toBe('expired');
  expect(Object.values(bot!.snapshot().turns).filter(t => t.threadId === threadId)).toHaveLength(1);
  expect(fixture!.adapter.starts).toHaveLength(starts);
  await expect(bot!.decide(card.id, 'confirmed')).rejects.toThrow('Card expired');
  expect(run).not.toHaveBeenCalled();
  const next = await bot!.input('after-expiry', 'What changed?', { threadId });
  const offer = await fixture!.server.tasks.offer(bot!.core.intent(next)!.taskId);
  if (!offer || !('instruction' in offer.payload)) throw new Error('Expected an instruction offer');
  const context = JSON.parse(String(offer.payload.instruction).split('\n\nContextPack:\n')[1]!);
  expect(context.cards).toContainEqual(expect.objectContaining({ id: card.id, state: 'expired' }));
  await finish(next);
});

it('ADR-058 D4: a start that outlasts its timeout holds no Host call, ends the card as start_timeout, and refuses its late settle', async () => {
  let signal: AbortSignal | undefined, abortSettle: Promise<unknown> | undefined;
  await setup({ connectorStartTimeoutMs: 50, connector: { start: (started, startSignal) => {
    signal = startSignal;
    // A connector that reports from its abort handler: the timeout committed first, so this settle is refused.
    startSignal.addEventListener('abort', () => { abortSettle = bot!.settleCard(started.id, { result: { externalId: 'from-abort' } }); });
    return new Promise<void>(() => {});
  } } });
  const threadId = await workThread();
  const root = await bot!.input('hung-connector', 'Send', { threadId });
  await finish(root, { confirmable_action: [action], ask_user: { question: 'Continue?', answerKind: 'text' } });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  const question = Object.values(bot!.snapshot().questions)[0]!;
  const decision = bot!.decide(card.id, 'confirmed');
  const input = bot!.input('during-connector', 'New input', { threadId });
  const answer = bot!.answer(question.id, 'Yes');
  const conflict = expect(bot!.decide(card.id, 'rejected')).rejects.toThrow('Card already confirmed');
  const wake = bot!.consume({ wakeId: 'malformed', dedupKey: 'malformed', availableAt: Date.now(), deliveredAt: Date.now(), delivery: 1 }, new AbortController().signal);
  const [, inputId] = await Promise.all([decision, input, answer, conflict, wake]);
  expect(bot!.snapshot().turns[inputId!]).toBeDefined();
  expect(Object.values(bot!.snapshot().questions)[0]!.answer).toBe('Yes');
  expect(fixture!.ledger.snapshot().ignoredWakes).toContainEqual(expect.objectContaining({ reason: 'unknown_key', wakeKeyHash: hash('malformed') }));
  await vi.waitFor(() => expect(bot!.snapshot().cards[card.id]).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'start_timeout' }));
  expect(signal?.aborted).toBe(true);
  expect(await abortSettle).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
  expect(await bot!.settleCard(card.id, { result: { externalId: 'late-result' } })).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
  expect(bot!.snapshot().cards[card.id]!.result).toBeUndefined();
  expect(Object.values(bot!.snapshot().turns).find(t => t.source === 'action_result')!.request).toContain(CONNECTOR_OUTCOME_UNKNOWN);
});

it('ADR-058 D4: cancelCard aborts a running card, ends it as cancelled and refuses its later settle; only the owner cancels', async () => {
  let signal: AbortSignal | undefined;
  await setup({ connector: { start: (_card, startSignal) => { signal = startSignal; } } });
  const threadId = await workThread();
  const root = await bot!.input('cancel-run', 'Send', { threadId });
  await finish(root, { confirmable_action: [action] });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  await bot!.decide(card.id, 'confirmed');
  expect(bot!.snapshot().cards[card.id]).toMatchObject({ run: { deadlineAt: expect.any(Number) } });
  expect(signal?.aborted).toBe(false);
  await expect(bot!.cancelCard(card.id, { id: 'im:member', kind: 'human' })).rejects.toThrow('not_owner');
  expect(signal?.aborted).toBe(false);
  await bot!.cancelCard(card.id);
  expect(signal?.aborted).toBe(true);
  expect(bot!.snapshot().cards[card.id]).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'cancelled' });
  expect(await bot!.settleCard(card.id, { result: { externalId: 'late' } })).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
  await expect(bot!.cancelCard(card.id)).rejects.toThrow(`Card ${card.id} is not running`);
  const result = Object.values(bot!.snapshot().turns).find(t => t.source === 'action_result')!;
  expect(JSON.parse(result.request)).toMatchObject({ runEnd: 'cancelled', error: CONNECTOR_OUTCOME_UNKNOWN });
  await finish(result.id);
});

it('ADR-058 D4: ends a running card at its run deadline with the unknown outcome and aborts its signal', async () => {
  let now = Date.now(), signal: AbortSignal | undefined;
  await setup({ now: () => now, connector: { start: (_card, startSignal) => { signal = startSignal; } } });
  const threadId = await workThread();
  const root = await bot!.input('deadline-run', 'Send', { threadId });
  await finish(root, { confirmable_action: [action] });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  await bot!.decide(card.id, 'confirmed');
  const { deadlineAt } = bot!.snapshot().cards[card.id]!.run!;
  // The default send_message branch runs for at most 30 s.
  expect(deadlineAt).toBe(now + 30_000);
  now = deadlineAt;
  await bot!.drain();
  expect(bot!.snapshot().cards[card.id]).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, runEnd: 'deadline' });
  expect(signal?.aborted).toBe(true);
  expect(await bot!.settleCard(card.id, { result: { externalId: 'late' } })).toMatchObject({ outcome: 'refused' });
});

it('ADR-058 D4: a running card keeps its thread working, and closing the thread ends it as cancelled with no action_result Turn', async () => {
  let signal: AbortSignal | undefined;
  await setup({ connector: { start: (_card, startSignal) => { signal = startSignal; } } });
  const threadId = await bot!.openThread('main', { requestId: 'card-thread', title: 'Send it' });
  const root = await bot!.input('thread-run', 'Send', { threadId });
  await finish(root, { confirmable_action: [action] });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  expect(bot!.threadStatus(threadId)).toMatchObject({ status: 'needs_you', reason: { kind: 'card', cardId: card.id } });
  await bot!.decide(card.id, 'confirmed');
  expect(bot!.threadStatus(threadId)).toMatchObject({ status: 'working', reason: { kind: 'action', cardId: card.id } });
  await bot!.closeThread(threadId);
  expect(signal?.aborted).toBe(true);
  expect(bot!.snapshot().cards[card.id]).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, runEnd: 'cancelled', threadClosed: true });
  expect(Object.values(bot!.snapshot().turns).some(t => t.source === 'action_result')).toBe(false);
  expect(await bot!.settleCard(card.id, { result: { externalId: 'late' } })).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
  expect(bot!.threadStatus(threadId)).toMatchObject({ status: 'resolved' });
});

it('does not restore an uploaded decision projection after sync or restart', async () => {
  const options = await setup();
  const threadId = await workThread();
  const root = await bot!.input('projection', 'Prepare a draft', { threadId });
  await finish(root, { confirmable_action: [action] });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  await bot!.decide(card.id, 'rejected');
  const result = Object.values(bot!.snapshot().turns).find(t => t.source === 'action_result')!;
  await finish(result.id);
  const ids: string[] = [];
  const upload = async (id: string) => { ids.push(id); };
  await bot!.core.flushProjections(upload);
  await bot!.drain();
  await bot!.core.flushProjections(upload);
  await bot!.close();
  bot = new BotCollaboration(fixture!.server, fixture!.ledger, options);
  await bot.recover();
  await bot.core.flushProjections(upload);
  expect(ids.filter(id => id === `card:${card.id}:rejected`)).toHaveLength(1);
  expect(bot.snapshot().cards[card.id]!.decisionReported).toBe(true);
});

it('rejects conflicting decisions and preserves same-decision replay', async () => {
  await setup();
  const threadId = await workThread();
  const root = await bot!.input('decisions', 'Prepare a draft', { threadId });
  await finish(root, { confirmable_action: [action] });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  await bot!.decide(card.id, 'rejected');
  await expect(bot!.decide(card.id, 'confirmed')).rejects.toThrow('Card already rejected');
  await bot!.decide(card.id, 'rejected');
  expect(Object.values(bot!.snapshot().turns).filter(t => t.source === 'action_result')).toHaveLength(1);
});

it('applies routine policy on main and publishes cards before questions on executor threads', async () => {
  await setup();
  for (let n = 0; n < 8; n++) await seedRoutine(bot!, `seed-${n}`, 'r');
  const mainTurn = await bot!.input('routine-limit', 'Plan one more', { threadId: bot!.mainThreadId() });
  await finish(mainTurn, { create_routine: [{ localId: 'new_routine_1', schedule: { minute: 0, hour: 9, tz: 'UTC' }, prompt: 'over the limit' }] });
  const threadId = await workThread();
  const root = await bot!.input('ordered-actions', 'Prepare actions', { threadId });
  fixture!.ledger.transaction(s => {
    const budget = stateOf(s.application).budgets[root]!;
    budget.continuation = 4;
    budget.threadContinuations = { [threadId]: 4 };
  });
  await finish(root, {
    confirmable_action: [action],
    ask_user: { question: 'Choose', answerKind: 'single_choice', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommended: 'a', undoable: true },
    continue_thread: { request: 'continue' },
  });
  expect(bot!.snapshot().rejected.map(r => r.action)).toEqual(['create_routine', 'continue_thread']);
  const next = await bot!.input('ordered-projections', 'Prepare cards', { threadId });
  const prior = new Set(Object.keys(fixture!.ledger.snapshot().outbox));
  await finish(next, { confirmable_action: [action], ask_user: { question: 'Choose', answerKind: 'text' } });
  const projections = Object.entries(fixture!.ledger.snapshot().outbox).filter(([key, row]) => !prior.has(key) && row.kind === 'projection')
    .map(([, row]) => row.kind === 'projection' ? row.id.split(':')[0] : '');
  expect(projections.slice(0, 2)).toEqual(['card', 'question']);
});

it('refreshes expiry before freezing the next input without an intervening drain', async () => {
  let now = Date.now();
  await setup({ now: () => now });
  const threadId = await workThread();
  const root = await bot!.input('expiry-race', 'Prepare a draft', { threadId });
  await finish(root, { confirmable_action: [action] });
  const card = Object.values(bot!.snapshot().cards)[0]!;
  now += 3_000;
  await bot!.drain();
  const reportTurn = Object.values(bot!.snapshot().turns).find(t => t.source === 'thread_report')!;
  await finish(reportTurn.id);
  now += 86_400_001 - 3_000;
  const next = await bot!.input('expiry-direct-input', 'What changed?', { threadId });
  const offer = await fixture!.server.tasks.offer(bot!.core.intent(next)!.taskId);
  if (!offer || !('instruction' in offer.payload)) throw new Error('Expected an instruction offer');
  const context = JSON.parse(String(offer.payload.instruction).split('\n\nContextPack:\n')[1]!);
  expect(context.cards).toContainEqual(expect.objectContaining({ id: card.id, state: 'expired' }));
  expect(Object.values(bot!.snapshot().turns).filter(t => t.threadId === threadId)).toHaveLength(2);
  await finish(next);
});
