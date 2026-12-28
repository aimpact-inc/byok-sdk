import { afterEach, expect, it, vi } from 'vitest';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import type { ExecutionServer } from '@byok-sdk/host/node';
import { BotCollaboration, type BotOptions } from './host';
import { contextPack } from './schema';
import { stateOf } from './model';
import { CONNECTOR_OUTCOME_UNKNOWN } from './rules/commands';
import { botRoutines } from './routines';
import { deliverRoutine, routineOf, seedRoutine } from './routines.test-support';
import { botLedgerOptions } from './compaction';
import { settlingConnector } from './card-connector.test-support';
import type { CardStart } from './commit';
import { mainThreadId } from './rules/threads';
import { threadFacts } from './thread-status';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFJ0AAAAASUVORK5CYII=', 'base64');

let fixture: TestHost;
let bot: BotCollaboration;
let extra: HostLedger | undefined;
afterEach(async () => { await bot?.close(); extra?.close(); extra = undefined; await fixture?.close(); vi.useRealTimers(); vi.restoreAllMocks(); });
async function setup(rest: Partial<BotOptions> = {}, wrap?: (server: ExecutionServer) => ExecutionServer) {
  fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions,
    consume: (wake, signal) => bot.consume(wake, signal),
    agentMessage: { consume: async () => ({ outcome: 'accepted' }) },
  });
  const base = template(fixture.deviceId);
  const options: BotOptions = { ...testProviderOptions(), botId: 'main', execution: { ...base, agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'k8a' }, payload: {
    ...base.payload, messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
  } }, connector: settlingConnector(() => bot), dreaming: false, ...rest };
  bot = new BotCollaboration(wrap?.(fixture.server) ?? fixture.server, fixture.ledger, options);
  return options;
}
const workThread = (requestId = 'work') => bot.openThread('main', { requestId, title: 'Work' });
async function running(id: string) {
  await vi.waitFor(() => expect(fixture.adapter.sessions.has(bot.core.intent(id)!.taskId)).toBe(true), { timeout: 5000 });
  return fixture.adapter.sessions.get(bot.core.intent(id)!.taskId)!;
}
async function finish(id: string, document: unknown = {}) {
  await (await running(id)).finish(document);
  await vi.waitFor(async () => { await bot.drain(); expect(bot.snapshot().turns[id]?.status).toBe('succeeded'); }, { timeout: 5000 });
}

it('submits the exact images and compares ordered refs on input replay', async () => {
  await setup();
  const images = await Promise.all([PNG, Buffer.concat([PNG, Buffer.of(1)])].map(bytes =>
    fixture.server.blobs.uploadInputImage({ bytes, contentType: 'image/png' })));
  const request = 'Compare these images';
  const id = await bot.input('images', { request, images }, { threadId: bot.mainThreadId() });
  const { taskId } = bot.core.intent(id)!;
  expect(bot.snapshot().turns[id]?.images).toEqual(images);
  expect((await fixture.server.tasks.offer(taskId))?.payload).toHaveProperty('images', images);
  expect(await bot.input('images', { request, images: structuredClone(images) }, { threadId: bot.mainThreadId() })).toBe(id);
  await expect(bot.input('images', { request, images: [images[0]!] }, { threadId: bot.mainThreadId() })).rejects.toThrow('Input identity conflict');
  await expect(bot.input('images', { request, images: [...images].reverse() }, { threadId: bot.mainThreadId() })).rejects.toThrow('Input identity conflict');
  await expect(bot.input('images', request, { threadId: bot.mainThreadId() })).rejects.toThrow('Input identity conflict');
  expect(Object.values(fixture.ledger.snapshot().intents).map(intent => intent.taskId)).toEqual([taskId]);
});

it('gives an input owner authority unless the Host passes bot authority', async () => {
  await setup();
  const threadId = bot.mainThreadId();
  const owner = await bot.input('owner-text', 'Hello', { threadId });
  const host = await bot.input('host-text', 'Review the topics', { threadId, authority: 'bot' });
  expect(bot.snapshot().turns[owner]).toMatchObject({ source: 'user', authority: 'owner' });
  expect(bot.snapshot().turns[host]).toMatchObject({ source: 'user', authority: 'bot', root: host });
  expect(await bot.input('host-text', 'Review the topics', { threadId, authority: 'bot' })).toBe(host);
  await expect(bot.input('host-text', 'Review the topics', { threadId })).rejects.toThrow('Input identity conflict');
});

it('settles a collected image on recovery and continues with the next Turn in the FIFO', async () => {
  const options = await setup({ history: async () => { throw new Error('History is temporarily unavailable'); } });
  const image = await fixture.server.blobs.uploadInputImage({ bytes: PNG, contentType: 'image/png' });
  const id = await bot.input('collected', { request: 'Describe the old image', images: [image] }, { threadId: bot.mainThreadId() });
  const next = await bot.input('successor', 'Continue with text', { threadId: bot.mainThreadId() });
  expect(bot.core.intent(id)).toBeUndefined();
  expect(bot.core.intent(next)).toBeUndefined();
  await bot.close();

  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 25 * 3_600_000);
  await fixture.server.maintenance.runNow();
  expect(await fixture.server.blobs.getDownloadUrl(image.blob.blobId)).toBeUndefined();
  vi.useRealTimers();

  const submit = vi.spyOn(fixture.server.executions, 'submit');
  extra = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
  bot = new BotCollaboration(fixture.server, extra, { ...options, history: async () => [] });
  await bot.recover();
  const failure = { status: 'failed', conclusion: 'failed', settleCode: 'coordination_input_invalid' };
  expect(bot.snapshot().turns[id]).toMatchObject(failure);
  expect(extra.snapshot().outbox[`projection:${hash(`bot-turn:${id}`)}`]).toMatchObject({ value: failure });
  const intent = bot.core.intent(id)!;
  expect(intent).toMatchObject({ phase: 'settled', conclusion: 'failed', preparationError: 'coordination_input_invalid', attempts: 1 });
  expect(await fixture.server.tasks.attempt(intent.taskId)).toBeUndefined();
  expect((await fixture.server.tasks.offer(bot.core.intent(next)!.taskId))?.payload).not.toHaveProperty('images');
  await finish(next);
  await bot.recover();
  expect(submit.mock.calls.filter(([input]) => input.taskId === intent.taskId)).toHaveLength(1);
  expect(bot.snapshot().turns[id]).toMatchObject(failure);
});

it('creates the first-run Bot as Captain (mainBot: true, Coordinator persona) in auto autonomy (ADR-057 D10)', async () => {
  await setup();
  expect(bot.snapshot().team.bots.main).toMatchObject({
    id: 'main',
    name: 'Captain',
    role: 'Coordinator',
    mainBot: true,
    autonomy: 'auto',
  });
  expect(bot.snapshot().team.bots.main!.persona).toContain('coordinator');
});

it('runs submit_result -> continue_thread -> confirmation -> connector -> action_result through the real SDK and daemon', async () => {
  const run = vi.fn((card: CardStart) => ({ ok: true, externalId: card.id }));
  const connector = settlingConnector(() => bot, run);
  const options = await setup({ connector });
  const threadId = await workThread();
  const root = await bot.input('long-task', 'Prepare a message', { threadId });
  await finish(root, { continue_thread: { request: 'Prepare the final draft' } });
  const child = Object.values(bot.snapshot().turns).find(t => t.source === 'continuation')!;
  expect(bot.snapshot().budgets[root]).toMatchObject({ thread: 0, threadMessage: 0, threadContinuations: { [threadId]: 1 } });
  await finish(child.id, { confirmable_action: [{ action: 'send_message', summary: 'Send draft', draft: { text: 'Hello' } }] });
  const card = Object.values(bot.snapshot().cards)[0]!;
  expect(card.state).toBe('pending');
  expect(run).not.toHaveBeenCalled();
  const offer = await fixture.server.tasks.offer(bot.core.intent(child.id)!.taskId);
  expect(offer?.payload).toMatchObject({ terminalProjection: { contract: 'bot-turn-outcome.v4' } });
  if (!offer || !('instruction' in offer.payload)) throw new Error('Expected an instruction offer');
  expect(String(offer?.payload.instruction)).toContain('ContextPack:');
  expect(String(offer?.payload.instruction)).toContain('four continuations');
  expect(offer?.payload).not.toHaveProperty('requiredToolsets');
  await bot.decide(card.id, 'confirmed');
  await connector.idle();
  expect(connector.started).toEqual([{ id: card.id, action: 'send_message', draft: { text: 'Hello' }, deadlineAt: expect.any(Number) }]);
  expect(bot.snapshot().cards[card.id]).toMatchObject({ state: 'confirmed', result: { ok: true, externalId: card.id } });
  const result = Object.values(bot.snapshot().turns).find(t => t.source === 'action_result')!;
  await finish(result.id);
  await bot.decide(card.id, 'confirmed');
  await bot.close();
  extra = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
  bot = new BotCollaboration(fixture.server, extra, options);
  await bot.recover();
  expect(run).toHaveBeenCalledTimes(1);
  expect(fixture.adapter.starts).toHaveLength(3);
  expect(Object.keys(fixture.ledger.snapshot().applied)).toHaveLength(3);
});

it('records a Host tool question on the active Turn before its outcome', async () => {
  await setup();
  const threadId = await workThread();
  const turnId = await bot.input('browser', 'Open the page', { threadId });
  await running(turnId);
  const { taskId } = bot.core.intent(turnId)!;
  const task = { botId: 'main', threadId, taskId, turnId };
  expect(await bot.askFromTask(task, 'Sign in to continue')).toBe(true);
  expect(await bot.askFromTask(task, 'Sign in to continue')).toBe(true);
  expect(Object.values(bot.snapshot().questions)).toMatchObject([
    { id: expect.any(String), turnId, value: { answerKind: 'text', question: 'Sign in to continue' } },
  ]);
  await finish(turnId);
  expect(await bot.askFromTask(task, 'Sign in to continue')).toBe(false);
});

it('returns ask_user answers and keeps rejected and expired cards free of connector calls', async () => {
  let now = Date.now();
  const run = vi.fn(() => ({ ok: true }));
  await setup({ now: () => now, connector: settlingConnector(() => bot, run) });
  const threadId = await workThread();
  const root = await bot.input('questions', 'Ask me', { threadId });
  await finish(root, { ask_user: { question: 'Choose', answerKind: 'single_choice', options: [{ id: 'a', label: 'A', consequence: 'Fast path' }, { id: 'b', label: 'B' }], recommended: 'a', undoable: true },
    confirmable_action: [{ action: 'send_message', summary: 'Reject this', draft: { text: 'a' } }] });
  const question = Object.values(bot.snapshot().questions)[0]!;
  await expect(bot.answer(question.id, 'invalid')).rejects.toThrow('Invalid answer');
  await bot.answer(question.id, 'a');
  expect(bot.snapshot().questions[question.id]).toMatchObject({ answeredBy: 'owner', answeredAt: now });
  const answer = Object.values(bot.snapshot().turns).find(t => t.source === 'answer')!;
  expect(JSON.parse(answer.request)).toMatchObject({ answer: 'a', answeredBy: 'owner', question: { recommended: 'a', undoable: true, options: [{ id: 'a', label: 'A', consequence: 'Fast path' }, { id: 'b', label: 'B' }] } });
  await finish(answer.id, { confirmable_action: [{ action: 'send_message', summary: 'Expire this', draft: { text: 'b' } }] });
  const cards = Object.values(bot.snapshot().cards);
  await bot.decide(cards[0]!.id, 'rejected');
  expect(bot.snapshot().cards[cards[0]!.id]!.decidedAt).toBe(now);
  now += 86_400_001;
  await expect(bot.decide(cards[1]!.id, 'confirmed')).rejects.toThrow('Card expired');
  expect(bot.snapshot().cards[cards[0]!.id]!.state).toBe('rejected');
  expect(bot.snapshot().cards[cards[1]!.id]!.state).toBe('expired');
  expect(bot.snapshot().cards[cards[1]!.id]!.decidedAt).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
});

it('caps self continuations at four and includes policy rejection in the next frozen ContextPack', async () => {
  await setup();
  const threadId = await workThread();
  const root = await bot.input('budget', 'Work', { threadId });
  let id = root;
  for (let i = 0; i < 5; i++) {
    await finish(id, { continue_thread: { request: `step ${i}` } });
    if (i < 4) id = Object.values(bot.snapshot().turns).filter(t => t.source === 'continuation').at(-1)!.id;
  }
  expect(bot.snapshot().budgets[root]).toMatchObject({ thread: 0, threadMessage: 0, threadContinuations: { [threadId]: 4 } });
  expect(Object.values(bot.snapshot().turns)).toHaveLength(5);
  expect(contextPack(bot.snapshot()).rejectedActions).toContainEqual(expect.objectContaining({ action: 'continue_thread', reason: 'Continuation budget is 4' }));
  const next = await bot.input('next', 'What happened?', { threadId });
  const offer = await fixture.server.tasks.offer(bot.core.intent(next)!.taskId);
  if (!offer || !('instruction' in offer.payload)) throw new Error('Expected an instruction offer');
  expect(String(offer?.payload.instruction)).toContain('Continuation budget is 4');
  await finish(next);
});

it('reports a failed continuation and a failed confirmed connector result', async () => {
  // A start that throws did not take the card over, so the card fails with its error (ADR-058 D4).
  await setup({ connector: { start: () => { throw new Error('provider refused'); } } });
  const threadId = await workThread();
  const root = await bot.input('failure', 'Work', { threadId });
  await finish(root, { continue_thread: { request: 'continue' }, confirmable_action: [{ action: 'send_message', summary: 'send', draft: { text: 'x' } }] });
  const child = Object.values(bot.snapshot().turns).find(t => t.source === 'continuation')!;
  (await running(child.id)).fail();
  await vi.waitFor(async () => { await bot.drain(); expect(bot.snapshot().turns[child.id]?.status).toBe('failed'); }, { timeout: 5000 });
  const projections = Object.values(fixture.ledger.snapshot().outbox).filter(o => o.kind === 'projection');
  expect(projections).toContainEqual(expect.objectContaining({ id: `bot-turn:${child.id}`, value: expect.objectContaining({ status: 'failed' }) }));
  const card = Object.values(bot.snapshot().cards)[0]!;
  await bot.decide(card.id, 'confirmed');
  await vi.waitFor(() => expect(Object.values(bot.snapshot().turns).some(t => t.source === 'action_result')).toBe(true));
  const result = Object.values(bot.snapshot().turns).find(t => t.source === 'action_result')!;
  expect(result.request).toContain('provider refused');
  await finish(result.id);
});

it('runs a real scheduled wake and returns the routine result to its owner', async () => {
  // Set Date before startup so presence and deadlines never see a rollback.
  // Real timers, sockets, and the result helper stay live.
  vi.useFakeTimers({ toFake: ['Date'] });
  const minute = Math.ceil(Date.now() / 60_000) * 60_000;
  vi.setSystemTime(minute - 30_000);
  await setup();
  const root = await bot.input('routine', 'Create my daily routine', { threadId: bot.mainThreadId() });
  const date = new Date(minute);
  await finish(root, { create_routine: [{ localId: 'new_routine_1', schedule: { hour: date.getUTCHours(), minute: date.getUTCMinutes(), tz: 'UTC' }, prompt: 'Daily report' }] });
  vi.setSystemTime(minute + 1);
  // Re-arm the real timer after the synthetic Date jump. No wake row is removed.
  await fixture.server.wakes.cancel('clock-rearm-no-row');
  await vi.waitFor(async () => { await bot.drain(); expect(Object.values(bot.snapshot().turns).some(t => t.source === 'routine')).toBe(true); }, { timeout: 5000 });
  const routineTurn = Object.values(bot.snapshot().turns).find(t => t.source === 'routine')!;
  await finish(routineTurn.id);
  const [routine] = botRoutines(Object.values(fixture.ledger.snapshot().routines));
  expect(routine!.definition).toEqual({ version: 1, schedule: { hour: date.getUTCHours(), minute: date.getUTCMinutes(), tz: 'UTC' }, prompt: 'Daily report', target: 'main' });
  expect(Object.values(fixture.ledger.snapshot().occurrences)[0]).toMatchObject({ routineId: routine!.id, definitionVersion: 1, conclusion: 'succeeded' });
  expect(routineTurn).toMatchObject({ botId: 'main', request: 'Daily report' });
  expect(Object.values(fixture.ledger.snapshot().outbox)).toContainEqual(expect.objectContaining({ kind: 'projection', id: `bot-turn:${routineTurn.id}`, value: expect.objectContaining({ owner: 'main', source: 'routine', status: 'succeeded' }) }));
  const update = await bot.input('update-routine', 'Change the report', { threadId: bot.mainThreadId() });
  await finish(update, { update_routine: [{ routineId: routine!.id, prompt: 'New daily report' }] });
  expect(botRoutines([routineOf(bot, routine!.id)])[0]).toMatchObject({ current: 2, pending: null });
  expect(routineOf(bot, routine!.id).next!.dedupKey).toMatch(new RegExp(`^${routine!.id}:2:`));
  const cancelTurn = await bot.input('cancel-routine', 'Stop the daily routine', { threadId: bot.mainThreadId() });
  await finish(cancelTurn, { cancel_routine: [{ routineId: routine!.id }] });
  expect(routineOf(bot, routine!.id)).toMatchObject({ lifecycle: 'completed', next: null });
  expect((await fixture.server.wakes.pending()).filter(w => w.dedupKey.startsWith(routine!.id))).toEqual([]);
});

it('settles old work before switching pending version, including pause and resume', async () => {
  let now = Date.now();
  await setup({ now: () => now });
  const schedule = { hour: 9, minute: 0, tz: 'UTC' };
  const routineId = await seedRoutine(bot, 'seed', 'v1 prompt', schedule);
  await bot.drain();
  const oldSlot = routineOf(bot, routineId).next!;
  now = oldSlot.availableAt;
  await deliverRoutine(bot, routineId, now);
  const old = Object.values(bot.snapshot().turns).find(t => t.source === 'routine')!;
  await running(old.id);
  await bot.updateRoutine('main', { routineId, prompt: 'v2 prompt' });
  await bot.setRoutineLifecycle('main', routineId, 'paused');
  await bot.setRoutineLifecycle('main', routineId, 'active');
  expect(botRoutines([routineOf(bot, routineId)])[0]).toMatchObject({ current: 1, pending: 2 });
  expect(routineOf(bot, routineId).next!.dedupKey).toMatch(new RegExp(`^${routineId}:1:`));
  await finish(old.id);
  expect(botRoutines([routineOf(bot, routineId)])[0]).toMatchObject({ current: 2, pending: null });
  expect(routineOf(bot, routineId).next!.dedupKey).toMatch(new RegExp(`^${routineId}:2:`));
  const { slotReplayCount: _replays, ...stored } = Object.values(fixture.ledger.snapshot().occurrences)[0]!;
  expect(stored).toMatchObject({ definitionVersion: 1, conclusion: 'succeeded' });
  expect(old.request).toBe('v1 prompt');
  await bot.consume({ wakeId: 'manual', dedupKey: oldSlot.dedupKey, availableAt: oldSlot.availableAt, deliveredAt: now + 120_000, delivery: 2 }, new AbortController().signal);
  expect(Object.values(fixture.ledger.snapshot().occurrences)).toEqual([{ ...stored, slotReplayCount: 1 }]);
  expect(Object.values(bot.snapshot().turns).filter(t => t.source === 'routine')).toHaveLength(1);
});

it('puts a refused action in ContextPack and still applies a valid continue_thread', async () => {
  await setup({ connector: { ...settlingConnector(() => bot), validateDraft: () => 'Draft policy refused' } });
  const threadId = await workThread();
  const root = await bot.input('full-notes', 'Send a draft', { threadId });
  await finish(root, { confirmable_action: [{ action: 'send_message', summary: 'Send', draft: { text: 'One more' } }], continue_thread: { request: 'Explain the refusal' } });
  expect(Object.values(bot.snapshot().cards)).toHaveLength(0);
  expect(bot.snapshot().rejected).toContainEqual(expect.objectContaining({ action: 'confirmable_action', reason: 'Draft policy refused' }));
  const child = Object.values(bot.snapshot().turns).find(t => t.source === 'continuation')!;
  await running(child.id);
  const offer = await fixture.server.tasks.offer(bot.core.intent(child.id)!.taskId);
  if (!offer || !('instruction' in offer.payload)) throw new Error('Expected an instruction offer');
  expect(String(offer.payload.instruction)).toContain('Draft policy refused');
  await finish(child.id);
});

it('replays a committed confirmation with the same connector key after restart', async () => {
  const keys: string[] = [];
  const options = await setup({ connector: settlingConnector(() => bot, card => { keys.push(card.id); return { externalId: card.id }; }) });
  const threadId = await workThread();
  const root = await bot.input('replay', 'Send', { threadId });
  await finish(root, { confirmable_action: [{ action: 'send_message', summary: 'Send', draft: { text: 'hello' } }] });
  const card = Object.values(bot.snapshot().cards)[0]!;
  await bot.close();
  // Crash boundary: confirmation committed, connector result not committed.
  fixture.ledger.transaction(s => {
    const persisted = stateOf(s.application).cards[card.id]!;
    persisted.state = 'confirmed';
    persisted.decidedAt = Date.now();
  });
  const connector = options.connector = settlingConnector(() => bot, card => { keys.push(card.id); return { externalId: card.id }; });
  extra = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
  bot = new BotCollaboration(fixture.server, extra, options);
  await bot.recover();
  await connector.idle();
  const result = Object.values(bot.snapshot().turns).find(t => t.source === 'action_result')!;
  await finish(result.id);
  await bot.recover();
  expect(keys).toEqual([card.id]);
  expect(bot.snapshot().cards[card.id]).toMatchObject({ state: 'confirmed', result: { externalId: card.id } });
});

it('serializes a blocked cancel before resume schedules the same future key', async () => {
  let release!: () => void;
  let entered!: () => void;
  const cancelled = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let intercept = false;
  const calls: string[] = [];
  await setup({}, server => ({ ...server, wakes: { ...server.wakes,
    cancel: async key => {
      if (intercept && !key.startsWith('host-scan:')) { calls.push('cancel'); entered(); await blocked; intercept = false; }
      return server.wakes.cancel(key);
    },
    schedule: async input => { if (!input.dedupKey.startsWith('host-scan:')) calls.push('schedule'); return server.wakes.schedule(input); },
  } }));
  const id = await seedRoutine(bot, 'ordered', 'run', { hour: 9, minute: 0, tz: 'UTC' });
  await bot.drain();
  const original = routineOf(bot, id).next!;
  intercept = true;
  const pause = bot.setRoutineLifecycle('main', id, 'paused');
  await cancelled;
  const resume = bot.setRoutineLifecycle('main', id, 'active');
  expect(calls).toEqual(['schedule', 'cancel']);
  release(); await Promise.all([pause, resume]);
  expect(calls).toEqual(['schedule', 'cancel', 'schedule']);
  expect(routineOf(bot, id).next!.dedupKey).toBe(original.dedupKey);
  expect((await fixture.server.wakes.pending()).map(w => w.dedupKey)).toContain(original.dedupKey);
});

it('a Turn that only replies, with no submit_result, succeeds and dispatches nothing; cancellation goes through the serial Host entrypoint', async () => {
  await setup();
  const replyOnly = await bot.input('reply-only', 'Just say hello', { threadId: bot.mainThreadId() });
  (await running(replyOnly)).finish({}, false);
  await vi.waitFor(async () => { await bot.drain(); expect(bot.snapshot().turns[replyOnly]?.status).toBe('succeeded'); }, { timeout: 5000 });
  const cancelled = await bot.input('cancel-turn', 'Stop this work', { threadId: bot.mainThreadId() });
  await running(cancelled);
  await vi.waitFor(async () => expect(await fixture.server.tasks.attempt(bot.core.intent(cancelled)!.taskId))
    .toMatchObject({ claimedExecutor: { id: 'pi' }, ownerDeviceId: fixture.deviceId }), { timeout: 5000 });
  await bot.cancelTurn(cancelled);
  await vi.waitFor(async () => { await bot.drain(); expect(bot.snapshot().turns[cancelled]).toMatchObject({ status: 'failed', conclusion: 'cancelled' }); }, { timeout: 5000 });
});

/** #2244: observes only. No helper calls `drain()`, so the Host must advance on its own after K4 settles. */
async function observed(id: string, turn: Record<string, unknown>) {
  await vi.waitFor(() => expect(bot.snapshot().turns[id]).toMatchObject(turn), { timeout: 5000 });
}
it('#2244: a K4 event settlement advances the Turn and freezes its successor with no K8 call', async () => {
  await setup();
  const threadId = await workThread();
  const root = await bot.input('self-success', 'Work', { threadId });
  (await running(root)).finish({ continue_thread: { request: 'Continue' } });
  await observed(root, { status: 'succeeded' });
  expect(Object.values(fixture.ledger.snapshot().outbox)).toContainEqual(expect.objectContaining({ id: `bot-turn:${root}` }));
  const child = Object.values(bot.snapshot().turns).find(t => t.source === 'continuation')!;
  await running(child.id);
});
it('#2244: a K4 event failure ends the Turn with no K8 call', async () => {
  await setup();
  const id = await bot.input('self-failure', 'Work', { threadId: bot.mainThreadId() });
  (await running(id)).fail();
  await observed(id, { status: 'failed' });
});
it('#2244: a cancel terminal found by the K4 probe ends the Turn with no further K8 call', async () => {
  await setup();
  const id = await bot.input('self-cancel', 'Stop this work', { threadId: bot.mainThreadId() });
  await running(id);
  await vi.waitFor(async () => expect(await fixture.server.tasks.attempt(bot.core.intent(id)!.taskId))
    .toMatchObject({ claimedExecutor: { id: 'pi' }, ownerDeviceId: fixture.deviceId }), { timeout: 5000 });
  await bot.cancelTurn(id);
  await observed(id, { status: 'failed', conclusion: 'cancelled' });
});
it('#2244: a terminal that lands while the Host closes is advanced by recover() alone', async () => {
  const options = await setup();
  const id = await bot.input('close-race', 'Work', { threadId: bot.mainThreadId() });
  (await running(id)).finish({});
  const task = bot.core.intent(id)!.taskId;
  await vi.waitFor(async () => expect(await fixture.server.tasks.deviceTerminal(task)).toBeDefined(), { timeout: 5000 });
  await bot.close();
  extra = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
  bot = new BotCollaboration(fixture.server, extra, options);
  await bot.recover();
  await observed(id, { status: 'succeeded' });
});

it('drains immediate real SDK terminals to a fixed point without stranding a continuation', async () => {
  await setup({}, server => ({ ...server, executions: { submit: async input => {
    const result = await server.executions.submit(input);
    await vi.waitFor(() => expect(fixture.adapter.sessions.has(input.taskId)).toBe(true), { timeout: 5000 });
    fixture.adapter.sessions.get(input.taskId)!.finish({ continue_thread: { request: 'Continue this bounded chain' } });
    await vi.waitFor(async () => expect(await server.tasks.deviceTerminal(input.taskId)).toBeDefined(), { timeout: 5000 });
    return result;
  } } }));
  const threadId = await workThread();
  const root = await bot.input('immediate-chain', 'Work through this chain', { threadId });
  expect(Object.values(bot.snapshot().turns)).toHaveLength(5);
  expect(Object.values(bot.snapshot().turns).every(turn => turn.status === 'succeeded')).toBe(true);
  expect(bot.snapshot().budgets[root]).toMatchObject({ thread: 0, threadMessage: 0, threadContinuations: { [threadId]: 4 } });
  expect(fixture.adapter.starts).toHaveLength(5);
  expect(bot.snapshot().rejected).toContainEqual(expect.objectContaining({ action: 'continue_thread', reason: 'Continuation budget is 4' }));
});


it('gives a user answer a new stable continuation budget', async () => {
  await setup();
  const threadId = await workThread();
  const root = await bot.input('answer-budget', 'Ask a question', { threadId });
  await finish(root, { ask_user: { question: 'Continue?', answerKind: 'text' } });
  fixture.ledger.transaction(s => {
    const budget = stateOf(s.application).budgets[root]!;
    budget.threadContinuations = { [threadId]: 4 };
  });
  const question = Object.values(bot.snapshot().questions)[0]!;
  await bot.answer(question.id, 'Yes');
  await bot.answer(question.id, 'Yes');
  const answer = Object.values(bot.snapshot().turns).find(t => t.source === 'answer')!;
  expect(answer.root).toBe(answer.id);
  expect(bot.core.intent(answer.id)?.source).toBe('user');
  await finish(answer.id, { continue_thread: { request: 'Continue after the answer' } });
  expect(bot.snapshot().budgets[root]!.threadContinuations?.[threadId]).toBe(4);
  expect(bot.snapshot().budgets[answer.id]!.threadContinuations?.[threadId]).toBe(1);
  expect(Object.values(bot.snapshot().turns).filter(t => t.source === 'answer')).toHaveLength(1);
  const child = Object.values(bot.snapshot().turns).find(t => t.source === 'continuation')!;
  await finish(child.id);
});

it('ADR-058 D4: a run whose settle never committed ends as restart with the unknown outcome at the next Host, with no second start', async () => {
  const effects = new Map<string, string>();
  const connector = settlingConnector(() => bot, card => {
    if (!effects.has(card.id)) effects.set(card.id, `external-${effects.size + 1}`);
    return { externalId: effects.get(card.id)! };
  });
  const options = await setup({ connector });
  const threadId = await workThread();
  const root = await bot.input('effect-before-crash', 'Send', { threadId });
  await finish(root, { confirmable_action: [{ action: 'send_message', summary: 'Send', draft: { text: 'hello' } }] });
  const card = Object.values(bot.snapshot().cards)[0]!;
  const rowTransaction = fixture.ledger.rowTransaction.bind(fixture.ledger);
  const fault = vi.spyOn(fixture.ledger, 'rowTransaction').mockImplementation(apply => rowTransaction(tx => {
    const value = apply(tx);
    const cardRow = tx.loadRow('k8.card', card.id);
    if (cardRow && (JSON.parse(cardRow.value) as { result?: unknown }).result !== undefined) throw new Error('result commit lost');
    return value;
  }));
  await bot.decide(card.id, 'confirmed');
  await connector.idle();
  fault.mockRestore();
  expect(effects.size).toBe(1);
  // The claim committed before the start, and the settle did not, so the card is still running.
  expect(bot.snapshot().cards[card.id]).toMatchObject({ state: 'confirmed', run: { deadlineAt: expect.any(Number) } });
  expect(bot.snapshot().cards[card.id]!.result).toBeUndefined();
  await bot.close();
  extra = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
  const next = options.connector = settlingConnector(() => bot);
  bot = new BotCollaboration(fixture.server, extra, options);
  await bot.recover();
  expect(connector.started.map(c => c.id)).toEqual([card.id]);
  expect(next.started).toEqual([]);
  expect(bot.snapshot().cards[card.id]).toMatchObject({ state: 'confirmed', error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'restart' });
  const result = Object.values(bot.snapshot().turns).find(t => t.source === 'action_result')!;
  expect(result.request).toContain(CONNECTOR_OUTCOME_UNKNOWN);
  await finish(result.id);
  // A settle that arrives after the restart is late and refused.
  await expect(bot.settleCard(card.id, { result: { externalId: 'late' } })).resolves.toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
  expect(bot.snapshot().cards[card.id]!.result).toBeUndefined();
});

it('delivers rejected feedback to the Bot once while preserving the first frozen ContextPack', async () => {
  await setup({ connector: { ...settlingConnector(() => bot), validateDraft: () => 'Draft policy refused' } });
  const threadId = await workThread();
  const root = await bot.input('feedback-root', 'Send a draft', { threadId });
  await finish(root, { confirmable_action: [{ action: 'send_message', summary: 'Send', draft: { text: 'One more' } }], continue_thread: { request: 'Explain the refusal' } });
  const child = Object.values(bot.snapshot().turns).find(t => t.source === 'continuation')!;
  const task = bot.core.intent(child.id)!.taskId;
  const frozen = structuredClone(fixture.ledger.snapshot().executions[task]!.input);
  const firstContext = JSON.parse(String(frozen.payload.instruction).split('\n\nContextPack:\n')[1]!);
  expect(firstContext.rejectedActions[0].reason).toBe('Draft policy refused');
  expect(bot.snapshot().rejected[0]!.consumedBy).toBe(child.id);
  await finish(child.id);
  await vi.waitFor(() => expect(fixture.daemon.status().activeTaskCount).toBe(0), { timeout: 5000 });
  fixture.ledger.transaction(s => { stateOf(s.application).rejected.push({ botId: 'main', threadId, taskId: 'new-policy', action: 'continue_thread', reason: 'new-feedback' }); });
  const next = await bot.input('feedback-next', 'What changed?', { threadId });
  const input = fixture.ledger.snapshot().executions[bot.core.intent(next)!.taskId]!.input;
  const nextContext = JSON.parse(String(input.payload.instruction).split('\n\nContextPack:\n')[1]!);
  expect(nextContext.rejectedActions.map((r: { reason: string }) => r.reason)).toEqual(['new-feedback']);
  expect(fixture.ledger.snapshot().executions[task]!.input).toEqual(frozen);
  await finish(next);
});

it('recovers one self continuation from a durable pre-submit failure with the same frozen input', async () => {
  let failBeforeSubmit = false;
  let blockedCalls = 0;
  const options = await setup({}, server => ({ ...server, executions: { submit: async input => {
    if (failBeforeSubmit) { blockedCalls++; throw new Error('crash boundary before executions.submit'); }
    return server.executions.submit(input);
  } } }));
  const submit = vi.spyOn(fixture.server.executions, 'submit');
  const threadId = await workThread();
  const root = await bot.input('pre-submit-parent', 'Continue this work', { threadId });
  failBeforeSubmit = true;
  await finish(root, { continue_thread: { request: 'Recover this continuation' } });
  const child = Object.values(bot.snapshot().turns).find(turn => turn.source === 'continuation')!;
  const intent = bot.core.intent(child.id)!;
  const frozen = structuredClone(fixture.ledger.snapshot().executions[intent.taskId]!.input);
  expect(blockedCalls).toBeGreaterThan(0);
  expect(await fixture.server.tasks.offer(intent.taskId)).toBeUndefined();
  expect(submit.mock.calls.filter(([input]) => input.taskId === intent.taskId)).toHaveLength(0);
  expect(fixture.ledger.snapshot().applied[bot.core.intent(root)!.taskId]).toBe(true);
  await vi.waitFor(() => expect(fixture.daemon.status().activeTaskCount).toBe(0), { timeout: 5000 });
  await bot.close();
  extra = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
  bot = new BotCollaboration(fixture.server, extra, options);
  await bot.recover();
  await running(child.id);
  const offer = await fixture.server.tasks.offer(intent.taskId);
  expect(offer).toMatchObject({ taskId: frozen.taskId, deviceId: frozen.deviceId });
  expect(offer!.payload).toEqual(frozen.payload);
  expect(extra.snapshot().executions[intent.taskId]!.input).toEqual(frozen);
  await finish(child.id);
  await Promise.all([bot.recover(), bot.recover()]);
  expect(bot.core.intent(child.id)!.generation).toBe(0);
  expect(fixture.adapter.starts.filter(start => start.manifest.taskId === intent.taskId)).toHaveLength(1);
  expect(submit.mock.calls.filter(([input]) => input.taskId === intent.taskId)).toHaveLength(1);
  expect(Object.values(bot.snapshot().turns).filter(turn => turn.source === 'continuation')).toHaveLength(1);
});

it('ADR-0082: answers overdue expiring questions on recovery, lets owner answers win before expiry, and refuses resolve_thread even with evidence', async () => {
  let now = Date.now();
  const options = await setup({ now: () => now });
  const mainThread = bot.mainThreadId();

  // 1. Overdue expiring question is answered with default on Host restart recovery, idempotently.
  const q1Turn = await bot.input('expiring-question', 'Decide with expiry', { threadId: mainThread });
  await finish(q1Turn, {
    ask_user: {
      question: 'Ship tonight?',
      answerKind: 'single_choice',
      options: [{ id: 'ship', label: 'Ship' }, { id: 'hold', label: 'Hold' }],
      recommended: 'ship',
      undoable: false,
      expires: { minutes: 5, default: 'hold' },
    },
  });
  const q1 = Object.values(bot.snapshot().questions)[0]!;
  expect(q1.expiresAt).toBe(now + 5 * 60_000);
  expect(threadFacts(fixture.ledger.snapshot(), mainThread, 'owner', []).questionFacts).toContainEqual({
    id: q1.id, turnId: q1Turn, answerKind: 'single_choice', undoable: false, expiresAt: q1.expiresAt, default: 'hold',
  });
  await vi.waitFor(() => expect(fixture.daemon.status().activeTaskCount).toBe(0), { timeout: 5000 });
  await bot.close();

  now += 5 * 60_000;
  const expiredAt = now;
  extra = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
  bot = new BotCollaboration(fixture.server, extra, options);
  await bot.recover();
  expect(bot.snapshot().questions[q1.id]).toMatchObject({ answer: 'hold', answeredBy: 'expiry', answeredAt: expiredAt });
  const q1AnswerId = hash(['answer', q1.id]);
  expect(JSON.parse(bot.snapshot().turns[q1AnswerId]!.request)).toMatchObject({ answer: 'hold', answeredBy: 'expiry' });
  await finish(q1AnswerId);
  await bot.recover();
  await bot.drain();
  expect(Object.values(bot.snapshot().turns).filter(turn => turn.source === 'answer')).toHaveLength(1);
  await expect(bot.answer(q1.id, 'ship')).rejects.toThrow('Answer identity conflict');
  now += 1_000;
  await bot.answer(q1.id, 'hold');
  expect(bot.snapshot().questions[q1.id]).toMatchObject({ answeredBy: 'expiry', answeredAt: expiredAt });
  expect(threadFacts(extra.snapshot(), mainThread, 'owner', []).questionFacts).toContainEqual({
    id: q1.id, turnId: q1Turn, answerKind: 'single_choice', undoable: false, expiresAt: q1.expiresAt, default: 'hold', answer: 'hold', answeredBy: 'expiry', answeredAt: expiredAt,
  });

  // 2. Owner answer before expiry wins and stays answeredBy: 'owner' with owner's answeredAt after expiresAt passes.
  const q2Turn = await bot.input('owner-wins', 'Decide before expiry', { threadId: mainThread });
  await finish(q2Turn, {
    ask_user: {
      question: 'Mode?',
      answerKind: 'single_choice',
      options: [{ id: 'fast', label: 'Fast' }, { id: 'deep', label: 'Deep' }],
      recommended: 'fast',
      undoable: true,
      expires: { minutes: 5, default: 'deep' },
    },
  });
  const q2 = Object.values(bot.snapshot().questions).find(q => q.turnId === q2Turn)!;
  const ownerAnsweredAt = now;
  await bot.answer(q2.id, 'fast');
  await finish(hash(['answer', q2.id]));
  now += 5 * 60_000;
  await bot.drain();
  expect(bot.snapshot().questions[q2.id]).toMatchObject({ answer: 'fast', answeredBy: 'owner', answeredAt: ownerAnsweredAt });

  // 3. confirmable_action card records decidedAt on confirm and exposes it via threadFacts.cardFacts; resolve_thread with evidence is refused (#3144).
  const threadId = await workThread('evidence-work');
  const cardTurn = await bot.input('card-decide', 'Propose action', { threadId });
  await finish(cardTurn, { confirmable_action: [{ action: 'send_message', summary: 'Send update', draft: { text: 'done' } }] });
  const card = Object.values(bot.snapshot().cards).find(c => c.turnId === cardTurn)!;
  const decidedAt = now;
  await bot.decide(card.id, 'confirmed');
  await vi.waitFor(() => expect(Object.values(bot.snapshot().turns).some(t => t.source === 'action_result' && t.threadId === threadId)).toBe(true));
  const actionResultTurn = Object.values(bot.snapshot().turns).find(t => t.source === 'action_result' && t.threadId === threadId)!;
  await finish(actionResultTurn.id);
  now += 1_000;
  await bot.decide(card.id, 'confirmed');
  expect(bot.snapshot().cards[card.id]!.decidedAt).toBe(decidedAt);
  expect(threadFacts(extra.snapshot(), threadId, 'owner', []).cardFacts).toContainEqual(
    expect.objectContaining({ id: card.id, turnId: cardTurn, action: 'send_message', state: 'confirmed', decidedAt }),
  );
  const workTurn = await bot.input('evidence-done', 'Complete task', { threadId });
  const evidence = [
    { kind: 'diff' as const, ref: 'abc1234', note: 'core change' },
    { kind: 'test' as const, ref: 'vitest: 8 passed' },
  ];
  // The offered schema has no resolve_thread, so the device refuses the submission and the Turn fails; K8 stores nothing.
  await (await running(workTurn)).finish({ resolve_thread: [{ threadId, evidence }] });
  await vi.waitFor(async () => { await bot.drain(); expect(bot.snapshot().turns[workTurn]?.status).toBe('failed'); }, { timeout: 5000 });
  expect(bot.snapshot().threads[threadId]).toMatchObject({ state: 'open' });
  expect(bot.snapshot().threads[threadId]).not.toHaveProperty('evidence');
});
