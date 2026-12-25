import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { hash } from '@byok-sdk/server/execution-core';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { BotCollaboration, type BotOptions } from './host';
import { deliverRoutine, seedRoutine } from './routines.test-support';
import { botLedgerOptions } from './compaction';
import { settlingConnector } from './card-connector.test-support';
import { mainThreadId } from './rules/threads';
import { waitForTurnEnd } from '../../../scripts/testing/host-turn';

let fixture: TestHost;
let bot: BotCollaboration;
afterEach(async () => { await bot?.close(); await fixture?.close(); });
/** Real embedded server, HTTP, daemon and submit_result helper, with input coalescing on by default. */
async function setup(rest: Partial<BotOptions> = {}) {
  const host = fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions,
    consume: (wake, signal) => bot.consume(wake, signal), agentMessage: { consume: async () => ({ outcome: 'accepted' }) } });
  const base = template(host.deviceId);
  bot = new BotCollaboration(host.server, host.ledger, { ...testProviderOptions(), botId: 'main', execution: { ...base,
    agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'coalesce' }, payload: { ...base.payload,
      messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 } } },
    connector: settlingConnector(() => bot), coalesce: {}, dreaming: false, ...rest });
  return host;
}
const idOf = (key: string) => hash(['user', mainThreadId('main'), key]);
const sequence = (id: string) => bot.core.intent(id)!.sequence;
async function running(id: string) {
  const taskId = await vi.waitFor(async () => {
    await bot.drain();
    const intent = bot.core.intent(id);
    expect(intent).toBeDefined();
    return intent!.taskId;
  }, { timeout: 5000 });
  return fixture.adapter.whenStarted(taskId);
}
async function finish(id: string, document: unknown = {}) {
  await (await running(id)).finish(document);
  const lifetime = new AbortController();
  onTestFinished(() => lifetime.abort());
  await waitForTurnEnd(bot, id, lifetime.signal);
  // The settled Turn can make a queued batch eligible in the rest of the pass.
  await bot.drain();
  expect(bot.snapshot().turns[id]?.status).toBe('succeeded');
}
function projection(id: string) {
  return Object.values(fixture.ledger.snapshot().outbox).find(row => row.kind === 'projection' && row.id === id) as { value: Record<string, unknown> } | undefined;
}

it('without coalesce keeps one Turn, intent and execution per input (S1)', async () => {
  const host = await setup({ coalesce: undefined });
  const first = await bot.input('busy', 'Long task', { threadId: bot.mainThreadId() });
  await running(first);
  const ids = [await bot.input('o1', 'one', { threadId: bot.mainThreadId() }), await bot.input('o2', 'two', { threadId: bot.mainThreadId() })];
  expect(ids).toEqual([idOf('o1'), idOf('o2')]);
  expect(ids.map(id => bot.core.intent(id)?.source)).toEqual(['user', 'user']);
  for (const id of [first, ...ids]) await finish(id);
  expect(host.adapter.starts).toHaveLength(3);
  expect(bot.snapshot()).not.toHaveProperty('inputs');
  expect(bot.snapshot()).not.toHaveProperty('inputBatches');
  expect(Object.values(bot.snapshot().turns).some(turn => 'inputIds' in turn)).toBe(false);
});

it('runs three inputs sent while the Bot is busy as one more execution whose instruction has three frames (S3)', async () => {
  const host = await setup();
  const first = await bot.input('busy', 'Long task', { threadId: bot.mainThreadId() });
  await running(first);
  const [a, b, c] = ['m1', 'm2', 'm3'].map(key => idOf(key)) as [string, string, string];
  expect([await bot.input('m1', 'one', { threadId: bot.mainThreadId() }), await bot.input('m2', 'two', { threadId: bot.mainThreadId() }), await bot.input('m3', 'three', { threadId: bot.mainThreadId() })]).toEqual([a, a, a]);
  expect(bot.snapshot().turns[a]).toBeUndefined();
  expect(bot.core.intent(a)).toBeUndefined();
  await finish(first);
  await finish(a);
  expect(host.adapter.starts).toHaveLength(2);
  const start = host.adapter.starts[1]!;
  if (start.kind !== 'instruction') throw new Error('Expected an instruction start');
  expect(start.instruction).toContain('Request:\nThe owner sent 3 messages while you were busy. Read them in order and answer them together.\n');
  expect(start.instruction.match(/^--- message \d\/3 \(\d+ bytes\) ---$/gm)).toEqual(['--- message 1/3 (3 bytes) ---', '--- message 2/3 (3 bytes) ---', '--- message 3/3 (5 bytes) ---']);
  expect(Object.values(host.ledger.snapshot().intents).map(intent => intent.key)).toEqual([first, a]);
  expect(bot.snapshot().inputBatches![a]).toMatchObject({ state: 'sealed', sealReason: 'idle', inputIds: [a, b, c] });
  // One reply for the batch. Its owner projection names every input it answers (§4.4).
  expect(projection(`bot-turn:${a}`)?.value).toMatchObject({ status: 'succeeded', source: 'user', inputIds: [a, b, c] });
});

it('counts the window from the first input, puts later inputs in a new batch, and seals early when the Bot is idle (S4)', async () => {
  let now = Date.now();
  const host = await setup({ now: () => now });
  const first = await bot.input('busy', 'Long task', { threadId: bot.mainThreadId() });
  await running(first);
  const [a, b, c] = ['w1', 'w2', 'w3'].map(key => idOf(key)) as [string, string, string];
  await bot.input('w1', 'one', { threadId: bot.mainThreadId() });
  now += 9_999;
  expect(await bot.input('w2', 'two', { threadId: bot.mainThreadId() })).toBe(a);
  now += 1;
  await bot.drain();
  expect(bot.snapshot().inputBatches![a]).toMatchObject({ state: 'sealed', sealReason: 'window', inputIds: [a, b], sealAt: now });
  expect(bot.core.intent(a)?.phase).toBe('queued');
  // The batch is in K4 already, so a later input starts another batch.
  expect(await bot.input('w3', 'three', { threadId: bot.mainThreadId() })).toBe(c);
  expect(bot.snapshot().inputBatches![c]).toMatchObject({ state: 'open', inputIds: [c], sealAt: now + 10_000 });
  await finish(first);
  expect(bot.snapshot().inputBatches![c]!.state).toBe('open');
  await finish(a);
  expect(bot.snapshot().inputBatches![c]).toMatchObject({ state: 'sealed', sealReason: 'idle' });
  expect(now).toBeLessThan(bot.snapshot().inputBatches![c]!.sealAt);
  await finish(c);
  expect([first, a, c].map(sequence)).toEqual([...[first, a, c].map(sequence)].sort((x, y) => x - y));
  expect(host.adapter.starts).toHaveLength(3);
});

it('seals before answer, action_result and continuation in their own thread while a routine runs separately (S5)', async () => {
  await setup();
  const work = await bot.openThread('main', { requestId: 'work', title: 'Work' });
  const idInWork = (key: string) => hash(['user', work, key]);
  const setupTurn = await bot.input('setup', 'Ask me and draft a message', { threadId: work });
  await finish(setupTurn, { ask_user: { question: 'Continue?', answerKind: 'text' },
    confirmable_action: [{ action: 'send_message', summary: 'Send', draft: { text: 'hello' } }] });
  const question = Object.values(bot.snapshot().questions)[0]!, card = Object.values(bot.snapshot().cards)[0]!;
  const routineId = await seedRoutine(bot, 'seed', 'Daily report');
  await bot.drain();
  const first = await bot.input('busy', 'Long task', { threadId: work });
  await running(first);
  const [u1, u2, u3, u4] = ['u1', 'u2', 'u3', 'u4'].map(key => idInWork(key)) as [string, string, string, string];
  await bot.input('u1', 'before the answer', { threadId: work });
  await bot.answer(question.id, 'Yes');
  await bot.input('u2', 'before the decision', { threadId: work });
  await bot.decide(card.id, 'rejected');
  await bot.input('u3', 'before the routine', { threadId: work });
  await deliverRoutine(bot, routineId, Date.now());
  await bot.input('u4', 'before the continuation', { threadId: work });
  await finish(first, { continue_thread: { request: 'Continue the long task' } });
  const turns = Object.values(bot.snapshot().turns);
  const of = (source: string) => turns.find(turn => turn.source === source)!.id;
  // ADR-057 D3/D7: boundary sealing is per `(botId, threadId)`. `answer`, `action_result` and `continuation` live in
  // `work` and seal `work`'s open batch (`u1`, `u2`, and merged `u3`+`u4`), while `routine` lives in its own routine
  // thread so it does not prematurely seal `u3` in `work`.
  expect(bot.snapshot().inputBatches![u1]).toMatchObject({ state: 'sealed', sealReason: 'boundary', inputIds: [u1] });
  expect(bot.snapshot().inputBatches![u2]).toMatchObject({ state: 'sealed', sealReason: 'boundary', inputIds: [u2] });
  expect(bot.snapshot().inputBatches![u3]).toMatchObject({ state: 'sealed', sealReason: 'boundary', inputIds: [u3, u4] });
  const order = [first, u1, of('answer'), u2, of('action_result'), u3, of('continuation')];
  expect(turns.filter(turn => turn.threadId === work && turn.id !== setupTurn).map(turn => turn.id)).toEqual(order);
  expect(bot.core.intent(u1)?.phase).toBe('inflight');
  for (const id of order.slice(2)) expect(bot.core.intent(id)).toBeUndefined();
  expect(bot.core.intent(of('routine'))?.phase).toBe('inflight');
});

it('cancels a whole batch through a member id, before and after the batch reaches K4', async () => {
  let now = Date.now();
  const host = await setup({ now: () => now });
  const first = await bot.input('busy', 'Long task', { threadId: bot.mainThreadId() });
  await running(first);
  const [a, b, c, d] = ['c1', 'c2', 'c3', 'c4'].map(key => idOf(key)) as [string, string, string, string];
  await bot.input('c1', 'one', { threadId: bot.mainThreadId() });
  await bot.input('c2', 'two', { threadId: bot.mainThreadId() });
  await bot.cancelTurn(b);
  expect(bot.snapshot().inputBatches![a]).toMatchObject({ state: 'sealed', sealReason: 'cancel', inputIds: [a, b] });
  expect(bot.snapshot().turns[a]).toMatchObject({ status: 'failed', conclusion: 'cancelled', inputIds: [a, b] });
  expect(bot.core.intent(a)).toBeUndefined();
  expect(projection(`bot-turn:${a}`)?.value).toMatchObject({ conclusion: 'cancelled', inputIds: [a, b] });
  expect(await bot.input('c2', 'two', { threadId: bot.mainThreadId() })).toBe(a);
  await bot.input('c3', 'three', { threadId: bot.mainThreadId() });
  await bot.input('c4', 'four', { threadId: bot.mainThreadId() });
  now += 10_000;
  await bot.drain();
  expect(bot.core.intent(c)?.phase).toBe('queued');
  await bot.cancelTurn(d);
  await vi.waitFor(async () => { await bot.drain(); expect(bot.snapshot().turns[c]).toMatchObject({ status: 'failed', conclusion: 'cancelled', inputIds: [c, d] }); }, { timeout: 5000 });
  expect(bot.core.intent(c)?.conclusion).toBe('cancelled');
  await finish(first);
  expect(host.adapter.starts).toHaveLength(1);
});

it('#3525 R1: input({ coalesce: false }) bypasses coalescing for independent plugin events on a busy Bot, preserves replay, and keeps owner coalescing', async () => {
  await setup();
  const main = bot.mainThreadId();
  const first = await bot.input('busy', 'Long owner task', { threadId: main });
  await running(first);

  // Queue an owner message into an open batch while busy.
  const ownerBatchId = await bot.input('o1', 'owner while busy', { threadId: main });
  expect(bot.snapshot().inputBatches![ownerBatchId]).toMatchObject({ state: 'open' });

  // Two independent bot-authority plugin events must seal the prior owner batch at boundary and
  // create TWO distinct durable Turns immediately (never an unsealed batch ID).
  const ev1 = await bot.input('watch-hit-1', 'Watch A crossed 100', { threadId: main, authority: 'bot', coalesce: false });
  const ev2 = await bot.input('watch-hit-2', 'Watch B crossed 200', { threadId: main, authority: 'bot', coalesce: false });
  expect(ev1).toBe(idOf('watch-hit-1'));
  expect(ev2).toBe(idOf('watch-hit-2'));
  expect(ev1).not.toBe(ev2);
  expect(bot.snapshot().inputBatches![ownerBatchId]).toMatchObject({ state: 'sealed', sealReason: 'boundary' });
  expect(bot.snapshot().turns[ev1]).toMatchObject({ id: ev1, source: 'user', authority: 'bot', request: 'Watch A crossed 100' });
  expect(bot.snapshot().turns[ev2]).toMatchObject({ id: ev2, source: 'user', authority: 'bot', request: 'Watch B crossed 200' });

  // Replay after an interrupted commit returns the exact same Turn id without creating a duplicate or changing state.
  expect(await bot.input('watch-hit-1', 'Watch A crossed 100', { threadId: main, authority: 'bot', coalesce: false })).toBe(ev1);
  await expect(bot.input('watch-hit-1', 'Mutated payload', { threadId: main, authority: 'bot', coalesce: false })).rejects.toThrow(/Input identity conflict/);

  // Subsequent owner messages while busy still coalesce normally into one batch.
  const b2a = await bot.input('o2', 'follow-up 1', { threadId: main });
  const b2b = await bot.input('o3', 'follow-up 2', { threadId: main });
  expect(b2b).toBe(b2a);
  expect(bot.snapshot().inputBatches![b2a]).toMatchObject({ state: 'open', inputIds: [idOf('o2'), idOf('o3')] });
});
