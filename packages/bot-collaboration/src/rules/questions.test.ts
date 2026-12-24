import { expect, it } from 'vitest';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { addTurn, isOwnerAnswer, type Question } from './turn';
import { addMainThread, addThread, mainThreadId, ownerThreadId } from './threads';
import { expireQuestions, questionDue, recordQuestionAnswer, type QuestionState } from './questions';

function setup() {
  const state: QuestionState & { questions: Record<string, Question> } = {
    team: {
      bots: {
        main: { archived: false },
        archived: { archived: true },
        suspended: { archived: false, participation: 'suspended' },
      },
    },
    threads: {},
    turns: {},
    budgets: {},
    questions: {},
  };
  for (const botId of ['main', 'archived', 'suspended']) addMainThread(state, botId, 0);
  const work = addThread(state, { id: ownerThreadId('main', 'work'), botId: 'main', title: 'Work', origin: 'owner', createdAt: 0 }).id;
  addTurn(state, { id: 't1', root: 't1', source: 'user', request: 'Decide', botId: 'main', threadId: work, authority: 'owner' });
  addTurn(state, { id: 't-arch', root: 't-arch', source: 'user', request: 'Archived', botId: 'archived', threadId: mainThreadId('archived'), authority: 'owner' });
  addTurn(state, { id: 't-susp', root: 't-susp', source: 'user', request: 'Suspended', botId: 'suspended', threadId: mainThreadId('suspended'), authority: 'owner' });
  return { state, work };
}

const expiringAsk = (minutes = 10, defaultOption = 'b') => ({
  question: 'Ship today?',
  answerKind: 'single_choice' as const,
  options: [{ id: 'a', label: 'Ship' }, { id: 'b', label: 'Wait' }],
  recommended: 'a',
  undoable: false,
  expires: { minutes, default: defaultOption },
});

it('ADR-0082: expireQuestions answers overdue expiring questions with default, records answeredBy expiry, and is idempotent', () => {
  const { state, work } = setup();
  state.questions.q1 = { id: 'q1', turnId: 't1', value: expiringAsk(10, 'b'), expiresAt: 1000 + 600_000 };
  const published: Array<[string, unknown]> = [];
  const publish = (key: string, value: unknown) => { published.push([key, value]); };

  // Not overdue yet: nothing answered, due time reported.
  expect(questionDue(state)).toEqual([601_000]);
  expect(expireQuestions(state, 600_999, publish)).toEqual([]);
  expect(state.questions.q1.answer).toBeUndefined();

  // At expiresAt: answers with expires.default, records answeredBy: 'expiry' and answeredAt, inserts the answer Turn under the asking root, publishes answered projection.
  expect(expireQuestions(state, 601_000, publish)).toEqual(['q1']);
  expect(state.questions.q1).toMatchObject({ answer: 'b', answeredBy: 'expiry', answeredAt: 601_000 });
  const answerTurnId = hash(['answer', 'q1']);
  expect(state.turns[answerTurnId]).toMatchObject({
    id: answerTurnId,
    root: 't1',
    source: 'answer',
    botId: 'main',
    threadId: work,
    authority: 'owner',
  });
  expect(JSON.parse(state.turns[answerTurnId]!.request)).toEqual({
    question: state.questions.q1.value,
    answer: 'b',
    answeredBy: 'expiry',
  });
  expect(published).toEqual([['question:q1:answered', expect.objectContaining({ id: 'q1', answer: 'b', answeredBy: 'expiry', answeredAt: 601_000 })]]);
  expect(questionDue(state)).toEqual([]);

  // Idempotent on repeat calls.
  expect(expireQuestions(state, 999_999, publish)).toEqual([]);
  expect(published).toHaveLength(1);
});

it('ADR-0082: owner answer before expiry wins and prevents later expiry from overwriting it', () => {
  const { state } = setup();
  state.questions.q1 = { id: 'q1', turnId: 't1', value: expiringAsk(10, 'b'), expiresAt: 601_000 };
  const published: string[] = [];
  expect(recordQuestionAnswer(state, state.questions.q1, 'a', 'owner', 2000, key => { published.push(key); })).toBe(true);
  expect(state.questions.q1).toMatchObject({ answer: 'a', answeredBy: 'owner', answeredAt: 2000 });
  expect(published).toEqual(['question:q1:answered']);
  expect(questionDue(state)).toEqual([]);

  // Past expiresAt: expiry does nothing and preserves owner's answer, answeredBy, and answeredAt.
  expect(expireQuestions(state, 700_000, key => { published.push(key); })).toEqual([]);
  expect(state.questions.q1).toMatchObject({ answer: 'a', answeredBy: 'owner', answeredAt: 2000 });
  expect(JSON.parse(state.turns[hash(['answer', 'q1'])]!.request)).toMatchObject({ answer: 'a', answeredBy: 'owner' });
  expect(published).toHaveLength(1);
});

it('ADR-0082: skips non-expiring, text, closed-thread, closed-question, archived, and suspended Bot questions', () => {
  const { state, work } = setup();
  const closedThread = addThread(state, { id: ownerThreadId('main', 'closed'), botId: 'main', title: 'Closed', origin: 'owner', createdAt: 0 });
  addTurn(state, { id: 't-closed', root: 't-closed', source: 'user', request: 'Done', botId: 'main', threadId: closedThread.id, authority: 'owner' });
  closedThread.state = 'closed';

  state.questions.noExpiry = { id: 'noExpiry', turnId: 't1', value: { question: 'Pick', answerKind: 'single_choice', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommended: 'a', undoable: true } };
  state.questions.textQ = { id: 'textQ', turnId: 't1', value: { question: 'Why?', answerKind: 'text' } };
  state.questions.closedQ = { id: 'closedQ', turnId: 't1', value: expiringAsk(), expiresAt: 100, closed: true };
  state.questions.closedT = { id: 'closedT', turnId: 't-closed', value: expiringAsk(), expiresAt: 100 };
  state.questions.archivedBot = { id: 'archivedBot', turnId: 't-arch', value: expiringAsk(), expiresAt: 100 };
  state.questions.suspendedBot = { id: 'suspendedBot', turnId: 't-susp', value: expiringAsk(), expiresAt: 100 };
  state.questions.live = { id: 'live', turnId: 't1', value: expiringAsk(5, 'a'), expiresAt: 500 };

  expect(questionDue(state)).toEqual([500]);
  expect(expireQuestions(state, 500, () => {})).toEqual(['live']);
  expect(state.questions.live).toMatchObject({ answer: 'a', answeredBy: 'expiry' });
  expect(state.turns[hash(['answer', 'live'])]!.threadId).toBe(work);
  for (const id of ['noExpiry', 'textQ', 'closedQ', 'closedT', 'archivedBot', 'suspendedBot']) {
    expect(state.questions[id]!.answer, id).toBeUndefined();
  }
});

it('ADR-0082: an expiry default keeps the root, budget and authority of the asking Turn; an owner answer starts its own root', () => {
  const { state, work } = setup();
  addTurn(state, { id: 'w1', root: 'w1', source: 'watch', request: 'Hit', botId: 'main', threadId: work, authority: 'bot' });
  state.questions.expired = { id: 'expired', turnId: 'w1', value: expiringAsk(), expiresAt: 500 };
  state.questions.answered = { id: 'answered', turnId: 'w1', value: expiringAsk(), expiresAt: 900 };
  const budgets = Object.keys(state.budgets);

  expect(expireQuestions(state, 500, () => {})).toEqual(['expired']);
  const continuation = state.turns[hash(['answer', 'expired'])]!;
  expect(continuation).toMatchObject({ root: 'w1', authority: 'bot', threadId: work });
  expect(isOwnerAnswer(continuation)).toBe(false);
  expect(Object.keys(state.budgets)).toEqual(budgets);

  recordQuestionAnswer(state, state.questions.answered, 'a', 'owner', 600, () => {});
  const answer = state.turns[hash(['answer', 'answered'])]!;
  expect(answer).toMatchObject({ root: answer.id, authority: 'owner', threadId: work });
  expect(isOwnerAnswer(answer)).toBe(true);
  expect(Object.keys(state.budgets)).toEqual([...budgets, answer.id]);
});
