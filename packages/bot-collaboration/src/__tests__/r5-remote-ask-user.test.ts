import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NativeInteractionController,
  NativeInteractionError,
  type NativeInteractionRequest,
  type NativeInteractionTransport,
} from '@byok-sdk/runtime';
import { taskId as k4TaskId } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { hash } from '@byok-sdk/kernel';
import { openHost, type TestHost } from '@byok-sdk/example-host-execution-core/test-support';
import { botLedgerOptions } from '../compaction';
import { BotCollaboration, type BotOptions } from '../host';
import { template } from '../k4-fixtures.test-support';
import { stateOf } from '../model';
import { testProviderOptions } from '../provider-options.test-support';
import { settlingConnector } from '../card-connector.test-support';

/**
 * R5 (#3370): remote `ask_user` answering. K8 owns durable questions (`BotCollaboration.askFromTask` / `answer` / expiry);
 * the client `NativeInteractionController` owns the in-process native prompt. Neither owns transport auth or replay of a
 * remote phone, which stays at the Host bridge: the Host hands K8 an already authenticated `Principal`.
 */

const REMOTE_OWNER = { id: 'remote-phone-1', kind: 'human' } as const;
const PEER = { id: 'peer', kind: 'human' } as const;
const REMOTE_BOT = { id: 'remote-phone-1', kind: 'bot' } as const;

let fixture: TestHost;
let bot: BotCollaboration;
let reopened: HostLedger | undefined;
afterEach(async () => { await bot?.close(); reopened?.close(); reopened = undefined; await fixture?.close(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function setup(rest: Partial<BotOptions> = {}): Promise<BotOptions> {
  fixture = await openHost({ externalCore: true, ledgerOptions: botLedgerOptions,
    consume: (wake, signal) => bot.consume(wake, signal),
    agentMessage: { consume: async () => ({ outcome: 'accepted' }) },
  });
  const base = template(fixture.deviceId);
  const options: BotOptions = { ...testProviderOptions(), botId: 'main', owner: REMOTE_OWNER.id,
    execution: { ...base, agentMessageContext: { destinationBinding: 'owner', freshnessCursor: 'r5' }, payload: {
      ...base.payload, messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65536 },
    } }, connector: settlingConnector(() => bot), dreaming: false, ...rest };
  bot = new BotCollaboration(fixture.server, fixture.ledger, options);
  return options;
}
const workThread = (requestId = 'work') => bot.openThread('main', { requestId, title: 'Work' }, REMOTE_OWNER);
async function running(id: string) {
  await vi.waitFor(() => expect(fixture.adapter.sessions.has(bot.core.intent(id)!.taskId)).toBe(true), { timeout: 5000 });
  return fixture.adapter.sessions.get(bot.core.intent(id)!.taskId)!;
}
async function finish(id: string, document: unknown = {}) {
  await (await running(id)).finish(document);
  await vi.waitFor(async () => { await bot.drain(); expect(bot.snapshot().turns[id]?.status).toBe('succeeded'); }, { timeout: 5000 });
}
const choice = (expires?: { minutes: number; default: string }) => ({
  ask_user: { question: 'Deploy?', answerKind: 'single_choice', options: [{ id: 'opt_a', label: 'A' }, { id: 'opt_b', label: 'B' }],
    recommended: 'opt_a', undoable: false, ...(expires ? { expires } : {}) },
});
/** Runs a Turn that ends with a structured single_choice question and returns the question. */
async function ask(key: string, expires?: { minutes: number; default: string }) {
  const turnId = await bot.input(key, 'Ask me', { threadId: bot.mainThreadId() }, REMOTE_OWNER);
  await finish(turnId, choice(expires));
  const question = Object.values(bot.snapshot().questions).find(q => q.turnId === turnId)!;
  return { turnId, question };
}
const answerTurns = () => Object.values(bot.snapshot().turns).filter(turn => turn.source === 'answer');
const outboxKeys = () => Object.keys(fixture.ledger.snapshot().outbox).sort();
/** The whole ledger except the audit trail that a refused owner action appends to. */
const ledgerBody = (ledger: HostLedger = fixture.ledger) => {
  const snapshot = structuredClone(ledger.snapshot());
  stateOf(snapshot.application).audit = [];
  return JSON.stringify(snapshot);
};

describe('R5.1 task and generation binding (askFromTask)', () => {
  it('refuses a stale generation, a mismatched binding, a cancelled intent and a settled Turn without any question row', async () => {
    await setup();
    const threadId = await workThread();
    const otherThread = await workThread('other');
    const turnId = await bot.input('gen', 'Work', { threadId }, REMOTE_OWNER);
    await running(turnId);
    const intent = bot.core.intent(turnId)!;
    const gen0 = { botId: 'main', threadId, turnId, taskId: intent.taskId };
    const before = { body: ledgerBody(), outbox: outboxKeys() };

    for (const forged of [{ taskId: 'not-the-task' }, { turnId: 'not-a-turn' }, { botId: 'other-bot' }, { threadId: otherThread }, { threadId: 'not-a-thread' }]) {
      expect(await bot.askFromTask({ ...gen0, ...forged }, 'Sign in')).toBe(false);
    }
    expect(bot.snapshot().questions).toEqual({});
    expect(outboxKeys()).toEqual(before.outbox);
    expect(ledgerBody()).toBe(before.body);

    // K4 begins generation 1 from backoff (same transition as `submit-admission.test.ts`), which retires gen 0's task id.
    fixture.ledger.transaction(state => { Object.assign(state.intents[intent.id]!, { phase: 'backoff', notBefore: 0 }); });
    await bot.core.drain();
    const next = bot.core.intent(turnId)!;
    expect(next).toMatchObject({ generation: 1, taskId: k4TaskId(intent.key, 1) });
    expect(next.taskId).not.toBe(gen0.taskId);

    expect(await bot.askFromTask(gen0, 'Sign in')).toBe(false);
    expect(bot.snapshot().questions).toEqual({});
    expect(outboxKeys()).toEqual(before.outbox);
    expect(await bot.askFromTask({ ...gen0, taskId: next.taskId }, 'Sign in')).toBe(true);
    expect(Object.values(bot.snapshot().questions)).toHaveLength(1);

    await bot.cancelTurn(turnId, REMOTE_OWNER);
    const cancelled = bot.core.intent(turnId)!;
    expect(cancelled.cancelReason ?? cancelled.conclusion).toBeDefined();
    expect(await bot.askFromTask({ ...gen0, taskId: cancelled.taskId }, 'Another question')).toBe(false);
    expect(Object.values(bot.snapshot().questions)).toHaveLength(1);
  });

  it('refuses a Turn that already settled and keeps the first question idempotent per (task, reason)', async () => {
    await setup();
    const threadId = await workThread();
    const turnId = await bot.input('settled', 'Work', { threadId }, REMOTE_OWNER);
    await running(turnId);
    const task = { botId: 'main', threadId, turnId, taskId: bot.core.intent(turnId)!.taskId };
    expect(await bot.askFromTask(task, 'Sign in')).toBe(true);
    expect(await bot.askFromTask(task, 'Sign in')).toBe(true);
    expect(Object.values(bot.snapshot().questions)).toHaveLength(1);
    await finish(turnId);
    const frozen = ledgerBody();
    expect(await bot.askFromTask(task, 'Sign in')).toBe(false);
    expect(await bot.askFromTask(task, 'Second reason')).toBe(false);
    expect(Object.values(bot.snapshot().questions)).toHaveLength(1);
    expect(ledgerBody()).toBe(frozen);
  });
});

describe('R5.2 request id and answer schema (K8)', () => {
  it('fails closed on an unknown question id, an option outside the question and an empty answer, leaving the ledger bytes unchanged', async () => {
    await setup();
    const { question } = await ask('schema');
    const before = ledgerBody();
    await expect(bot.answer('forged-question-id', 'opt_a', REMOTE_OWNER)).rejects.toThrow('Question not found');
    await expect(bot.answer(question.id, 'opt_z', REMOTE_OWNER)).rejects.toThrow('Invalid answer');
    await expect(bot.answer(question.id, ' ', REMOTE_OWNER)).rejects.toThrow('Invalid answer');
    await expect(bot.answer(question.id, '', REMOTE_OWNER)).rejects.toThrow('Invalid answer');
    expect(ledgerBody()).toBe(before);
    expect(bot.snapshot().questions[question.id]).not.toHaveProperty('answer');
    expect(answerTurns()).toEqual([]);

    await bot.answer(question.id, 'opt_b', REMOTE_OWNER);
    expect(bot.snapshot().questions[question.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'owner' });
  });

  it('rejects an invalid NativeInteractionResponse without a transport write or a state change', async () => {
    const { controller, transport, request } = openNative();
    const invalid: unknown[] = [
      { requestId: request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ['nope'] }] },
      { requestId: request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ['a', 'b'] }] },
      { requestId: request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: [], text: 'free text' }] },
      { requestId: request.requestId, kind: 'question', answers: [{ questionId: 'unknown', selectedOptionIds: ['a'] }] },
      { requestId: request.requestId, kind: 'question', answers: [] },
      { requestId: request.requestId, kind: 'approval', decision: 'allow-once' },
      { requestId: request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ['a'] }], extra: true },
    ];
    for (const response of invalid) {
      await expect(controller.channel.respond(response as never)).rejects.toMatchObject({ code: 'invalid_response' });
    }
    await expect(controller.channel.respond({ requestId: 'x', kind: 'cancel' })).rejects.toMatchObject({ code: 'unknown_request' });
    expect(transport.respond).not.toHaveBeenCalled();
    expect(transport.cancel).not.toHaveBeenCalled();
    expect(controller.channel.pending()).toEqual([request]);

    await expect(controller.channel.respond({ requestId: request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ['b'] }] }))
      .resolves.toEqual({ requestId: request.requestId, status: 'responded' });
    expect(transport.respond).toHaveBeenCalledTimes(1);
  });
});

describe('R5.1 / R5.5 NativeInteractionController generations', () => {
  it('answers only in the process generation that issued the request, and a closed generation never replays', async () => {
    const first = openNative();
    const second = openNative();
    expect(first.controller.channel.generation).not.toBe(second.controller.channel.generation);
    expect(first.request.requestId.startsWith(`${first.controller.channel.generation}:`)).toBe(true);

    const answer = (requestId: string) => ({ requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ['a'] }] }) as const;
    await expect(second.controller.channel.respond(answer(first.request.requestId))).rejects.toMatchObject({ code: 'unknown_request' });
    await expect(first.controller.channel.respond(answer(second.request.requestId))).rejects.toMatchObject({ code: 'unknown_request' });
    expect(first.transport.respond).not.toHaveBeenCalled();
    expect(second.transport.respond).not.toHaveBeenCalled();

    first.controller.close('process-exited');
    expect(first.resolved).toEqual([{ requestId: first.request.requestId, status: 'cancelled', reason: 'process-exited' }]);
    expect(first.controller.channel.pending()).toEqual([]);
    await expect(first.controller.channel.respond(answer(first.request.requestId))).rejects.toMatchObject({ code: 'request_settled' });
    expect(() => first.controller.open(nativeInput(99), first.transport)).toThrow(NativeInteractionError);
    await Promise.resolve();
    expect(first.transport.respond).not.toHaveBeenCalled();
    expect(first.transport.cancel).not.toHaveBeenCalled();

    // The sibling generation is untouched and still answerable.
    await expect(second.controller.channel.respond(answer(second.request.requestId))).resolves.toMatchObject({ status: 'responded' });
  });
});

describe('R5.3 responder identity (K8)', () => {
  it('refuses a peer, a bot with the owner id and an unverified principal; accepts the authenticated remote owner', async () => {
    await setup();
    const { question } = await ask('identity');
    const before = ledgerBody();
    const auditBefore = stateOf(fixture.ledger.snapshot().application).audit.length;
    await expect(bot.answer(question.id, 'opt_a', PEER)).rejects.toThrow('not_owner');
    await expect(bot.answer(question.id, 'opt_a', REMOTE_BOT)).rejects.toThrow('not_owner');
    await expect(bot.answer(question.id, 'opt_a', { id: '', kind: 'human' })).rejects.toThrow('unverified_sender');
    await expect(bot.answer(question.id, 'opt_a', undefined)).rejects.toThrow('unverified_sender');
    expect(ledgerBody()).toBe(before);
    expect(stateOf(fixture.ledger.snapshot().application).audit.slice(auditBefore)).toEqual([
      'Action refused not_owner: answer ' + question.id + ' human:peer',
      'Action refused not_owner: answer ' + question.id + ' bot:remote-phone-1',
      'Action refused unverified_sender: answer ' + question.id,
      'Action refused unverified_sender: answer ' + question.id,
    ]);
    expect(bot.snapshot().questions[question.id]).not.toHaveProperty('answer');
    expect(answerTurns()).toEqual([]);

    await bot.answer(question.id, 'opt_a', REMOTE_OWNER);
    expect(bot.snapshot().questions[question.id]).toMatchObject({ answer: 'opt_a', answeredBy: 'owner' });
    const [turn] = answerTurns();
    expect(turn).toMatchObject({ id: hash(['answer', question.id]), authority: 'owner', threadId: bot.mainThreadId() });
    expect(JSON.parse(turn!.request)).toMatchObject({ answer: 'opt_a', answeredBy: 'owner' });
    expect(answerTurns()).toHaveLength(1);
  });
});

describe('R5.4 expiry', () => {
  it('auto-answers an overdue single_choice with expires.default as expiry, and a late owner answer cannot overwrite it or add a Turn', async () => {
    let now = Date.now();
    await setup({ now: () => now });
    const { question } = await ask('expiry', { minutes: 5, default: 'opt_b' });
    expect(question.expiresAt).toBe(now + 5 * 60_000);

    now = question.expiresAt! - 1;
    await bot.drain();
    expect(bot.snapshot().questions[question.id]).not.toHaveProperty('answer');
    expect(answerTurns()).toEqual([]);

    now = question.expiresAt!;
    await bot.drain();
    const expiredAt = now;
    expect(bot.snapshot().questions[question.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry', answeredAt: expiredAt });
    expect(JSON.parse(answerTurns()[0]!.request)).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry' });

    now += 1_000;
    const before = ledgerBody();
    await expect(bot.answer(question.id, 'opt_a', REMOTE_OWNER)).rejects.toThrow('Answer identity conflict');
    expect(ledgerBody()).toBe(before);
    await bot.answer(question.id, 'opt_b', REMOTE_OWNER);
    expect(bot.snapshot().questions[question.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry', answeredAt: expiredAt });
    expect(answerTurns()).toHaveLength(1);
  });

  it('materializes overdue expiry inside answer() at now === expiresAt without a prior pass, persists across SQLite reopen, and keeps default-option retries idempotent', async () => {
    let now = Date.now();
    const options = await setup({ now: () => now });
    await bot.close();
    const sqlitePath = `${fixture.root}/r5-expiry.sqlite`;
    reopened = new HostLedger(sqlitePath, fixture.ledger.tenant, botLedgerOptions);
    bot = new BotCollaboration(fixture.server, reopened, options);

    const first = await ask('expiry-no-pass-conflict', { minutes: 5, default: 'opt_b' });
    const secondThread = await workThread('expiry-no-pass-same');
    const secondTurnId = await bot.input('expiry-no-pass-same-ask', 'Ask me', { threadId: secondThread }, REMOTE_OWNER);
    await finish(secondTurnId, choice({ minutes: 10, default: 'opt_b' }));
    const second = Object.values(bot.snapshot().questions).find(q => q.turnId === secondTurnId)!;

    // Exact deadline boundary with no prior expiry pass: conflicting owner option is refused after committing expiry.
    now = first.question.expiresAt!;
    expect(bot.snapshot().questions[first.question.id]).not.toHaveProperty('answer');
    await expect(bot.answer(first.question.id, 'opt_a', REMOTE_OWNER)).rejects.toThrow('Answer identity conflict');

    await bot.close();
    reopened.close();
    reopened = undefined;
    reopened = new HostLedger(sqlitePath, fixture.ledger.tenant, botLedgerOptions);
    const persisted = stateOf(reopened.snapshot().application);
    expect(persisted.questions[first.question.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry', answeredAt: first.question.expiresAt });
    expect(persisted.questions[second.id]).not.toHaveProperty('answer');
    const persistedAnswers = Object.values(persisted.turns).filter(turn => turn.source === 'answer');
    expect(persistedAnswers).toHaveLength(1);
    expect(JSON.parse(persistedAnswers[0]!.request)).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry' });

    bot = new BotCollaboration(fixture.server, reopened, options);
    await bot.recover();
    now = first.question.expiresAt! + 1_000;
    await bot.answer(first.question.id, 'opt_b', REMOTE_OWNER);
    expect(bot.snapshot().questions[first.question.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry', answeredAt: first.question.expiresAt });
    expect(answerTurns()).toHaveLength(1);
    await expect(bot.answer(first.question.id, 'opt_a', REMOTE_OWNER)).rejects.toThrow('Answer identity conflict');
    expect(answerTurns()).toHaveLength(1);

    // Exact deadline boundary with no prior expiry pass when the first call carries expires.default.
    now = second.expiresAt!;
    expect(bot.snapshot().questions[second.id]).not.toHaveProperty('answer');
    await bot.answer(second.id, 'opt_b', REMOTE_OWNER);
    expect(bot.snapshot().questions[second.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry', answeredAt: second.expiresAt });
    expect(JSON.parse(bot.snapshot().turns[hash(['answer', second.id])]!.request)).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry' });
    expect(answerTurns()).toHaveLength(2);
    now += 1_000;
    await bot.answer(second.id, 'opt_b', REMOTE_OWNER);
    expect(bot.snapshot().questions[second.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'expiry', answeredAt: second.expiresAt });
    expect(answerTurns()).toHaveLength(2);
  });

  it('settles a NativeInteractionController prompt as timed-out/deadline and rejects a late answer without a native write', async () => {
    vi.useFakeTimers();
    const { controller, transport, request, resolved } = openNative({ timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(999);
    expect(controller.channel.pending()).toEqual([request]);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toEqual([{ requestId: request.requestId, status: 'timed-out', reason: 'deadline' }]);
    expect(transport.cancel).toHaveBeenCalledExactlyOnceWith('deadline');
    expect(controller.channel.pending()).toEqual([]);
    await expect(controller.channel.respond({ requestId: request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ['a'] }] }))
      .rejects.toMatchObject({ code: 'request_settled' });
    expect(transport.respond).not.toHaveBeenCalled();
  });
});

describe('R5.5 restart recovery', () => {
  async function reopen(options: BotOptions): Promise<void> {
    await bot.close();
    reopened?.close();
    reopened = new HostLedger(`${fixture.root}/host.sqlite`, fixture.ledger.tenant, botLedgerOptions);
    bot = new BotCollaboration(fixture.server, reopened, options);
    await bot.recover();
  }

  it('expires an overdue question in recover() and keeps an unexpired one answerable by the remote owner through to its answer Turn', async () => {
    let now = Date.now();
    const options = await setup({ now: () => now });
    const overdue = await ask('restart-overdue', { minutes: 5, default: 'opt_a' });
    now += 60_000;
    const alive = await ask('restart-alive', { minutes: 30, default: 'opt_a' });
    await vi.waitFor(() => expect(fixture.daemon.status().activeTaskCount).toBe(0), { timeout: 5000 });
    now = overdue.question.expiresAt! + 1;

    await reopen(options);
    expect(bot.snapshot().questions[overdue.question.id]).toMatchObject({ answer: 'opt_a', answeredBy: 'expiry' });
    expect(bot.snapshot().questions[alive.question.id]).not.toHaveProperty('answer');
    expect(answerTurns()).toHaveLength(1);
    await finish(hash(['answer', overdue.question.id]));

    await reopen(options);
    await expect(bot.answer(alive.question.id, 'opt_b', PEER)).rejects.toThrow('not_owner');
    await bot.answer(alive.question.id, 'opt_b', REMOTE_OWNER);
    expect(bot.snapshot().questions[alive.question.id]).toMatchObject({ answer: 'opt_b', answeredBy: 'owner' });
    await finish(hash(['answer', alive.question.id]));
    expect(answerTurns()).toHaveLength(2);
    expect(bot.snapshot().turns[hash(['answer', alive.question.id])]).toMatchObject({ status: 'succeeded' });
  });

  it('invalidates a native prompt on process exit and a successor generation never reconstructs it', async () => {
    const first = openNative();
    first.controller.close('process-exited');
    expect(first.resolved).toEqual([{ requestId: first.request.requestId, status: 'cancelled', reason: 'process-exited' }]);
    const successor = openNative();
    expect(successor.controller.channel.pending()).toEqual([successor.request]);
    expect(successor.request.requestId).not.toBe(first.request.requestId);
    await expect(successor.controller.channel.respond({ requestId: first.request.requestId, kind: 'cancel' })).rejects.toMatchObject({ code: 'unknown_request' });
    expect(first.transport.respond).not.toHaveBeenCalled();
    expect(first.transport.cancel).not.toHaveBeenCalled();
  });
});

describe('R5.6 phone and desktop answer race', () => {
  it('K8: identical concurrent answers are idempotent and conflicting ones accept exactly one winner', async () => {
    await setup();
    const same = await ask('race-same');
    await Promise.all([bot.answer(same.question.id, 'opt_a', REMOTE_OWNER), bot.answer(same.question.id, 'opt_a')]);
    expect(bot.snapshot().questions[same.question.id]).toMatchObject({ answer: 'opt_a', answeredBy: 'owner' });
    expect(answerTurns().filter(turn => turn.id === hash(['answer', same.question.id]))).toHaveLength(1);

    // The main thread runs one Turn at a time, so the first answer Turn must end before the next question exists.
    await finish(hash(['answer', same.question.id]));
    const versus = await ask('race-versus');
    const settled = await Promise.allSettled([bot.answer(versus.question.id, 'opt_a', REMOTE_OWNER), bot.answer(versus.question.id, 'opt_b')]);
    expect(settled.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const loser = settled.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(Error);
    expect((loser.reason as Error).message).toBe('Answer identity conflict');
    const winner = settled[0]!.status === 'fulfilled' ? 'opt_a' : 'opt_b';
    expect(bot.snapshot().questions[versus.question.id]).toMatchObject({ answer: winner, answeredBy: 'owner' });
    expect(answerTurns().filter(turn => turn.id === hash(['answer', versus.question.id]))).toHaveLength(1);
    expect(JSON.parse(bot.snapshot().turns[hash(['answer', versus.question.id])]!.request)).toMatchObject({ answer: winner });
  });

  it('NativeInteractionController: identical concurrent responses write once; a conflicting one fails with response_conflict', async () => {
    const same = openNative();
    const answer = (ids: string[]) => ({ requestId: same.request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ids }] }) as const;
    const receipts = await Promise.all([same.controller.channel.respond(answer(['a'])), same.controller.channel.respond(answer(['a']))]);
    expect(receipts).toEqual([{ requestId: same.request.requestId, status: 'responded' }, { requestId: same.request.requestId, status: 'responded' }]);
    expect(same.transport.respond).toHaveBeenCalledTimes(1);

    const versus = openNative();
    const respond = (ids: string[]) => versus.controller.channel.respond({ requestId: versus.request.requestId, kind: 'question', answers: [{ questionId: 'q1', selectedOptionIds: ids }] });
    const settled = await Promise.allSettled([respond(['a']), respond(['b'])]);
    expect(settled[0]).toMatchObject({ status: 'fulfilled', value: { status: 'responded' } });
    expect(settled[1]).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ code: 'response_conflict' }) });
    expect(versus.transport.respond).toHaveBeenCalledTimes(1);
    expect(versus.transport.respond).toHaveBeenCalledWith(expect.objectContaining({ answers: [{ questionId: 'q1', selectedOptionIds: ['a'] }] }));
    await expect(respond(['b'])).rejects.toMatchObject({ code: 'response_conflict' });
    await expect(respond(['a'])).resolves.toMatchObject({ status: 'responded' });
    expect(versus.transport.respond).toHaveBeenCalledTimes(1);
  });
});

function nativeInput(id: number) {
  return { native: { id, method: 'item/tool/requestUserInput', sessionRef: 'session-1' }, kind: 'question' as const, questions: [{
    id: 'q1', prompt: 'Deploy?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], multiple: false, allowText: false,
  }] };
}
function openNative(options: { timeoutMs?: number } = {}) {
  const resolved: unknown[] = [];
  const transport = { respond: vi.fn(async () => {}), cancel: vi.fn(async () => {}) } satisfies NativeInteractionTransport;
  const controller = new NativeInteractionController({ ...options, onRequest: () => {}, onResolved: receipt => { resolved.push(receipt); }, onFatal: error => { throw error; } });
  const request: NativeInteractionRequest = controller.open(nativeInput(1), transport);
  return { controller, transport, request, resolved };
}
