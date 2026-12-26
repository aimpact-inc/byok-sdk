import { expect, it } from 'vitest';
import { botTurnOutcomeFragments as f, composeBotTurnOutcomeSchema } from '@byok-sdk/protocol';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { addTurn, type Turn } from './turn';
import { DEFAULT_ROOT_BUDGET, DEFAULT_ROOT_MAX_DURATION_MS, releaseRootBudget, reserveRootBudget, ROOT_CONTINUATION_LIMIT, rootBudgetExhausted, rootBudgetPolicy, rootBudgetSpent, settleRootBudget, THREAD_CONTINUATION_LIMIT } from './budget';
import { applyTurnOutcome, type OutcomePorts, type OutcomeState } from './outcome';
import { outcomeSchema, type ContextState } from './schema';
import { addMainThread, addThread, mainThreadId, ownerThreadId, reactionMessageKey } from './threads';
import { decideCommand } from './commands';
import { botTurnInstruction } from './context';
import { allowStoredStandingRule, defaultActionDigest, NO_ACCOUNT_TARGET, PROPOSE_RULE_ACTION } from './standing-rules';

/** A plain slice with a Main Bot (plus optional peer) and one Turn (on `main` or an executor `owner` thread). */
function setup(authority: 'owner' | 'bot', channel = true, thread: 'main' | 'owner' = 'main', botId = 'main') {
  const makeBot = (id: string, mainBot: boolean) => ({ id, name: id, role: mainBot ? 'Coordinator' : 'Member', mainBot, archived: false, readyRevision: '1',
    execution: { deviceId: 'device', payload: { agentRef: { agentId: id, profileRevision: '1' } } } });
  const state: OutcomeState & ContextState = {
    team: { bots: { main: makeBot('main', true), peer: makeBot('peer', false), third: makeBot('third', false) },
      notes: [], homeOperations: [] },
    turns: {}, budgets: {}, replies: {}, rejected: [], audit: [], schemas: {}, cards: {}, questions: {}, threads: {}, threadViews: {}, reactions: {}, sequence: 0,
  };
  for (const id of ['main', 'peer', 'third']) addMainThread(state, id, 0);
  const threadId = thread === 'owner'
    ? addThread(state, { id: ownerThreadId(botId, 'work'), botId, title: 'Work', origin: 'owner', createdAt: 0 }).id
    : mainThreadId(botId);
  const turn = addTurn(state, { id: 't1', root: 't1', source: 'user', request: 'Work', botId, threadId, authority });
  // Freeze a schema for owner authority on `main` (or normal executor role on `owner`), so authority checks are exercised at apply time.
  state.schemas.t1 = outcomeSchema(botId, state, thread === 'main' ? { ...turn, authority: 'owner' } : turn, ['default'], [], undefined, undefined, undefined, ['default']);
  const log: string[] = [];
  const delivered: Array<{ key: string; text: string }> = [];
  const ports: OutcomePorts = {
    now: () => 1000, publish: key => { log.push(`publish ${key}`); },
    manage: (_turn, outcome, managed) => {
      if (outcome.team_note) managed('team_note', () => { log.push('manage team_note'); });
    },
    createRoutine: () => { throw new Error('No routines'); }, updateRoutine: () => {}, cancelRoutine: () => {},
    resolveProvider: (_bot, key) => key === 'default' ? {} : undefined,
    ...(channel ? { deliver: (_turn: Turn, key: string, text: string) => { log.push(`deliver ${key}`); delivered.push({ key, text }); } } : {}),
  };
  return { state, ports, log, delivered, threadId };
}
const action = { action: 'send_message', summary: 'Send', draft: { text: 'hello' } };

it('applies coordinator and executor actions in order, through the ports, and keeps a refused action in rejected', () => {
  const coord = setup('owner', true, 'main');
  applyTurnOutcome(coord.state, 't1', 'task', { team_note: { text: 'Note' }, ask_user: { question: 'Go?', answerKind: 'text' } }, coord.ports);
  const question = hash(['task', 'ask_user']);
  expect(coord.log).toEqual(['manage team_note', `publish question:${question}`, `deliver question:${question}`]);
  expect(coord.state.turns.t1!.outcome).toEqual({ team_note: { text: 'Note' }, ask_user: { question: 'Go?', answerKind: 'text' } });
  expect(coord.state.rejected).toEqual([]);

  const exec = setup('owner', true, 'owner');
  applyTurnOutcome(exec.state, 't1', 'task-exec', { confirmable_action: [action], ask_user: { question: 'Go?', answerKind: 'text' } }, exec.ports);
  const card = hash(['task-exec', 'confirmable_action', 0]), execQ = hash(['task-exec', 'ask_user']);
  expect(exec.log).toEqual([`publish card:${card}`, `deliver card:${card}`, `publish question:${execQ}`, `deliver question:${execQ}`]);
  expect(exec.state.cards[card]).toMatchObject({ turnId: 't1', state: 'pending', expiresAt: 1000 + 86_400_000, action });
  expect(exec.state.rejected).toEqual([]);
});

it('refuses management without owner authority, and queues no delivery without a channel', () => {
  const { state, ports, log } = setup('bot', false, 'main');
  applyTurnOutcome(state, 't1', 'task', { team_note: { text: 'Note' }, ask_user: { question: 'Go?', answerKind: 'text' } }, ports);
  expect(log).toEqual([`publish question:${hash(['task', 'ask_user'])}`]);
  expect(state.rejected).toEqual([expect.objectContaining({ botId: 'main', threadId: mainThreadId('main'), taskId: 'task', action: 'team_note', reason: 'Management needs owner authority' })]);
});

it('records an archived Bot outcome as audit only, and refuses a document outside the frozen schema', () => {
  const archived = setup('owner', true, 'owner');
  archived.state.team.bots = { ...archived.state.team.bots, main: { ...archived.state.team.bots.main!, archived: true } };
  applyTurnOutcome(archived.state, 't1', 'task', { confirmable_action: [action] }, archived.ports);
  expect(archived.state.audit).toEqual(['Outcome audit only: task']);
  expect(archived.log).toEqual([]);
  const invalid = setup('owner');
  expect(() => applyTurnOutcome(invalid.state, 't1', 'task', { unknown_action: true }, invalid.ports)).toThrow('Outcome differs from the frozen schema');
  const duplicate = { ask_user: { question: 'Choose', answerKind: 'single_choice', recommended: 'same', undoable: true, options: [{ id: 'same', label: 'A' }, { id: 'same', label: 'B' }] } };
  expect(() => applyTurnOutcome(invalid.state, 't1', 'task', duplicate, invalid.ports)).toThrow('Outcome differs from the frozen schema');
  expect(() => applyTurnOutcome(invalid.state, 'missing', 'task', {}, invalid.ports)).toThrow('Missing Bot turn');
});

it('ADR-057 D2 / D5 / ADR-0083: main Turn refuses confirmable_action and continue_thread at apply time even on a crafted schema', () => {
  const { state, ports } = setup('owner', true, 'main');
  state.schemas.t1 = composeBotTurnOutcomeSchema({
    confirmable_action: f.confirmableAction({ actions: [{ action: 'send_message', draft: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', minLength: 1, maxLength: 100 } } } }] }),
    continue_thread: f.continueThread(),
  });
  applyTurnOutcome(state, 't1', 'task', {
    confirmable_action: [action],
    continue_thread: { request: 'Keep going' },
  }, ports);
  expect(Object.keys(state.cards)).toEqual([]);
  expect(Object.values(state.turns).filter(t => t.source === 'continuation')).toEqual([]);
  expect(state.rejected).toEqual([
    expect.objectContaining({ botId: 'main', threadId: mainThreadId('main'), taskId: 'task', action: 'confirmable_action', reason: 'Coordinator main Turn cannot propose confirmable_action' }),
    expect.objectContaining({ botId: 'main', threadId: mainThreadId('main'), taskId: 'task', action: 'continue_thread', reason: 'Coordinator main Turn cannot continue its thread' }),
  ]);
});

it('ADR-0083: continue_thread creates a continuation Turn and enforces per-thread, per-root, closed-thread and rootBudget caps', () => {
  const { state, ports, threadId } = setup('owner', false, 'owner');
  applyTurnOutcome(state, 't1', 'task-1', { continue_thread: { request: 'Step 2' } }, ports);
  const contId = hash(['task-1', 'continue_thread']);
  expect(state.turns[contId]).toMatchObject({ id: contId, root: 't1', source: 'continuation', request: 'Step 2', botId: 'main', threadId, authority: 'owner' });
  expect(state.budgets.t1).toMatchObject({ threadContinuations: { [threadId]: 1 } });
  expect(state.rejected).toEqual([]);

  // Per-thread limit (THREAD_CONTINUATION_LIMIT = 4)
  state.budgets.t1!.threadContinuations![threadId] = THREAD_CONTINUATION_LIMIT;
  applyTurnOutcome(state, 't1', 'task-cap', { continue_thread: { request: 'Too many in thread' } }, ports);
  expect(state.rejected).toContainEqual(expect.objectContaining({ taskId: 'task-cap', action: 'continue_thread', reason: `Continuation budget is ${THREAD_CONTINUATION_LIMIT}` }));

  // Per-root limit (ROOT_CONTINUATION_LIMIT = 16, summed across threadContinuations)
  state.budgets.t1!.threadContinuations = { [threadId]: 0, 'other-1': 4, 'other-2': 4, 'other-3': 4, 'other-4': 4 };
  applyTurnOutcome(state, 't1', 'task-root-cap', { continue_thread: { request: 'Too many in root' } }, ports);
  expect(state.rejected).toContainEqual(expect.objectContaining({ taskId: 'task-root-cap', action: 'continue_thread', reason: `Root continuation budget is ${ROOT_CONTINUATION_LIMIT}` }));

  // Exhausted per-root duration budget
  state.budgets.t1!.threadContinuations = { [threadId]: 0 };
  reserveRootBudget(state, 't1', 'run-1', 0);
  settleRootBudget(state, 't1', 'run-1', { durationMs: 500 });
  applyTurnOutcome(state, 't1', 'task-budget', { continue_thread: { request: 'Over budget' } }, { ...ports, rootBudget: { maxDurationMs: 400 } });
  expect(state.rejected).toContainEqual(expect.objectContaining({ taskId: 'task-budget', action: 'continue_thread', reason: 'budget_exhausted' }));

  // Closed thread
  state.threads[threadId]!.state = 'closed';
  applyTurnOutcome(state, 't1', 'task-closed', { continue_thread: { request: 'After close' } }, ports);
  expect(state.rejected).toContainEqual(expect.objectContaining({ taskId: 'task-closed', action: 'continue_thread', reason: 'thread_closed' }));
});

it('tracks rootBudgetPolicy validation and reserve -> settle / release idempotently', () => {
  expect(rootBudgetPolicy(undefined)).toEqual(DEFAULT_ROOT_BUDGET);
  expect(DEFAULT_ROOT_BUDGET.maxDurationMs).toBe(DEFAULT_ROOT_MAX_DURATION_MS);
  expect(() => rootBudgetPolicy({ maxDurationMs: 0 })).toThrow();
  expect(() => rootBudgetPolicy({ maxTokens: -1 })).toThrow();

  const { state } = setup('owner', false, 'owner');
  reserveRootBudget(state, 'r1', 'task-a', 100);
  reserveRootBudget(state, 'r1', 'task-a', 999); // replay keeps original start time
  expect(rootBudgetSpent(state, 'r1', 250)).toEqual({ durationMs: 150, tokens: 0, settledDurationMs: 0, settledTokens: 0 });
  expect(rootBudgetExhausted(state, 'r1', { maxDurationMs: 150 }, 250)).toBe(true);
  settleRootBudget(state, 'r1', 'task-a', { durationMs: 150, tokens: 300 });
  settleRootBudget(state, 'r1', 'task-a', { durationMs: 999, tokens: 999 }); // replay is idempotent
  expect(rootBudgetSpent(state, 'r1', 500)).toEqual({ durationMs: 150, tokens: 300, settledDurationMs: 150, settledTokens: 300 });
  expect(rootBudgetExhausted(state, 'r1', { maxTokens: 300 }, 500)).toBe(true);
  expect(rootBudgetExhausted(state, 'r1', { maxTokens: 301 }, 500)).toBe(false);

  reserveRootBudget(state, 'r1', 'task-b', 300);
  releaseRootBudget(state, 'r1', 'task-b');
  expect(rootBudgetSpent(state, 'r1', 500)).toEqual({ durationMs: 150, tokens: 300, settledDurationMs: 150, settledTokens: 300 });
});

it('ADR-057 D5 / D10 / ADR-0082: ask_user single_choice requires valid recommended + undoable, supports expires, and plumbs through record, delivery, answer and ContextPack', () => {
  const bad = setup('owner');
  expect(() => applyTurnOutcome(bad.state, 't1', 'task', {
    ask_user: { question: 'Route where?', answerKind: 'single_choice', undoable: true, options: [{ id: 'a', label: 'Thread A' }, { id: 'b', label: 'New thread' }] },
  }, bad.ports)).toThrow('Outcome differs from the frozen schema');
  expect(() => applyTurnOutcome(bad.state, 't1', 'task', {
    ask_user: { question: 'Route where?', answerKind: 'single_choice', recommended: 'missing', undoable: true, options: [{ id: 'a', label: 'Thread A' }, { id: 'b', label: 'New thread' }] },
  }, bad.ports)).toThrow('Outcome differs from the frozen schema');
  expect(() => applyTurnOutcome(bad.state, 't1', 'task', {
    ask_user: { question: 'Route where?', answerKind: 'single_choice', recommended: 'a', options: [{ id: 'a', label: 'Thread A' }, { id: 'b', label: 'New thread' }] },
  }, bad.ports)).toThrow('Outcome differs from the frozen schema');
  expect(() => applyTurnOutcome(bad.state, 't1', 'task', {
    ask_user: { question: 'Route where?', answerKind: 'single_choice', recommended: 'a', undoable: false, expires: { minutes: 10, default: 'missing' }, options: [{ id: 'a', label: 'Thread A' }, { id: 'b', label: 'New thread' }] },
  }, bad.ports)).toThrow('Outcome differs from the frozen schema');

  const { state, ports, delivered } = setup('owner');
  const ask = {
    question: 'Which thread should handle this?',
    answerKind: 'single_choice' as const,
    recommended: 'a',
    undoable: true,
    options: [
      { id: 'a', label: 'Existing thread A', consequence: 'Continues in the active workspace' },
      { id: 'new', label: 'Open a new thread', consequence: 'Starts an isolated workspace' },
    ],
  };
  applyTurnOutcome(state, 't1', 'task', { ask_user: ask }, ports);
  const qid = hash(['task', 'ask_user']);
  expect(state.questions[qid]).toMatchObject({ id: qid, turnId: 't1', value: ask, authority: 'owner', createdAt: 1000 });
  expect(delivered).toEqual([{
    key: `question:${qid}`,
    text: 'Which thread should handle this?\n- Existing thread A (recommended) — Continues in the active workspace\n- Open a new thread — Starts an isolated workspace',
  }]);

  // Answering plumbs full question (recommended + consequence + undoable) and answeredBy into answer Turn request and next ContextPack.
  decideCommand(state as never, { kind: 'answer', questionId: qid, answer: 'a' }, { now: () => 2000, publish: () => {} }, () => {});
  const answerTurn = state.turns[hash(['answer', qid])]!;
  expect(JSON.parse(answerTurn.request)).toEqual({ question: ask, answer: 'a', answeredBy: 'owner' });
  const { context } = botTurnInstruction(state, answerTurn, { turnLimit: 12, contextMaxBytes: 32_768, instructionMaxBytes: 65_536 });
  expect((context as { questions: unknown[] }).questions).toMatchObject([{ id: qid, turnId: 't1', value: ask, answer: 'a', answeredBy: 'owner', answeredAt: 2000 }]);

  // Non-undoable expiring single_choice computes expiresAt from now + minutes and notes both in delivery text.
  const expiring = setup('owner');
  const askExpiring = { ...ask, undoable: false, expires: { minutes: 15, default: 'new' } };
  applyTurnOutcome(expiring.state, 't1', 'task-exp', { ask_user: askExpiring }, expiring.ports);
  const qidExp = hash(['task-exp', 'ask_user']);
  expect(expiring.state.questions[qidExp]).toMatchObject({ id: qidExp, turnId: 't1', value: askExpiring, expiresAt: 1000 + 15 * 60_000, authority: 'owner', createdAt: 1000 });
  expect(expiring.delivered).toEqual([{
    key: `question:${qidExp}`,
    text: 'Which thread should handle this?\n- Existing thread A (recommended) — Continues in the active workspace\n- Open a new thread — Starts an isolated workspace\nNote: this choice cannot be undone.\nDefaults to "Open a new thread" after 15 min if unanswered.',
  }]);
});

it('#2751: applies react at Turn end with the other outcome actions and refuses invalid emoji via the frozen contract', () => {
  const { state, ports } = setup('owner');
  const key = reactionMessageKey({ turnId: 't1', inputId: 't1' });
  applyTurnOutcome(state, 't1', 'task', { react: [{ messageRef: 't1', emoji: '👍' }, { messageRef: 't1', emoji: '🎉' }] }, ports);
  expect(state.reactions[key]).toEqual(['👍', '🎉']);
  expect(state.rejected).toEqual([]);
  const bad = setup('owner');
  expect(() => applyTurnOutcome(bad.state, 't1', 'task', { react: [{ messageRef: 't1', emoji: 'not-emoji' }] }, bad.ports))
    .toThrow('Outcome differs from the frozen schema');
});

it('ADR-0084: auto-confirms matching confirmable_action cards via standing rule, records owner confirm, and keeps propose_rule always pending', () => {
  const auto = setup('owner', true, 'owner');
  const sendDigest = defaultActionDigest('send_message');
  const storedRule = allowStoredStandingRule(auto.state, {
    owner: 'owner',
    scope: { scope: 'bot', botId: 'main' },
    action: 'send_message',
    actionDigest: sendDigest,
    target: NO_ACCOUNT_TARGET,
    now: 500,
  });
  applyTurnOutcome(auto.state, 't1', 'task-auto', { confirmable_action: [action] }, {
    ...auto.ports,
    matchStandingRule: (botId, name) => (botId === 'main' && name === 'send_message' ? storedRule.id : undefined),
  });
  const autoId = hash(['task-auto', 'confirmable_action', 0]);
  expect(auto.state.cards[autoId]).toMatchObject({ state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: storedRule.id });
  // Auto-confirmed cards publish state without sending an owner confirmation prompt.
  expect(auto.log).toEqual([`publish card:${autoId}`]);

  // A propose_rule outcome always stages a pending owner card even when matchStandingRule matches every action.
  const proposal = setup('owner', true, 'owner');
  allowStoredStandingRule(proposal.state, {
    owner: 'owner',
    scope: { scope: 'bot', botId: 'main' },
    action: 'send_message',
    actionDigest: sendDigest,
    target: NO_ACCOUNT_TARGET,
    now: 500,
  });
  applyTurnOutcome(proposal.state, 't1', 'task-prop', {
    propose_rule: { action: 'send_message', reason: 'Confirmed send_message twice' },
  }, {
    ...proposal.ports,
    matchStandingRule: () => 'rule-any',
  });
  const propId = hash(['task-prop', 'propose_rule']);
  expect(proposal.state.cards[propId]).toMatchObject({
    state: 'pending',
    action: {
      action: PROPOSE_RULE_ACTION,
      summary: 'Confirmed send_message twice',
      draft: { botId: 'main', action: 'send_message', reason: 'Confirmed send_message twice' },
    },
  });
  expect(proposal.state.cards[propId]!.confirmedBy).toBeUndefined();
  expect(proposal.log).toEqual([`publish card:${propId}`, `deliver card:${propId}`]);

  // Owner confirmation stamps confirmedBy: 'owner'; replaying confirm on a rule-confirmed card keeps confirmedBy: 'rule'.
  decideCommand(proposal.state as never, { kind: 'decide', cardId: propId, decision: 'confirmed' }, { now: () => 2000, publish: () => {} }, () => {});
  expect(proposal.state.cards[propId]).toMatchObject({ state: 'confirmed', confirmedBy: 'owner' });
  expect(proposal.state.cards[propId]!.confirmedRuleId).toBeUndefined();
  decideCommand(auto.state as never, { kind: 'decide', cardId: autoId, decision: 'confirmed' }, { now: () => 2000, publish: () => {} }, () => {});
  expect(auto.state.cards[autoId]).toMatchObject({ state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: storedRule.id });

  // Coordinator main Turn refuses propose_rule at apply time even on a crafted schema.
  const mainRefused = setup('owner', true, 'main');
  mainRefused.state.schemas.t1 = composeBotTurnOutcomeSchema({ propose_rule: f.proposeRule({ actions: ['send_message'] }) });
  applyTurnOutcome(mainRefused.state, 't1', 'task-main-prop', {
    propose_rule: { action: 'send_message', reason: 'Should fail on main' },
  }, mainRefused.ports);
  expect(Object.keys(mainRefused.state.cards)).toEqual([]);
  expect(mainRefused.state.rejected).toEqual([
    expect.objectContaining({ botId: 'main', threadId: mainThreadId('main'), taskId: 'task-main-prop', action: 'propose_rule', reason: 'Coordinator main Turn cannot propose a standing rule' }),
  ]);
});
