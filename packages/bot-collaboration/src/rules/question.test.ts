import { expect, it } from 'vitest';
import { question } from '../__tests__/support/asks.js';
import {
  NOW, OWNER, type World, after, endOf, ended, found, newWorld, onQuestion, played, succeededWith,
} from '../__tests__/support/world.js';
import { questionId, turnId } from '../ids.js';
import { DEFAULT_LIMITS } from './budget.js';
import { decide } from './decide.js';
import { type Answers, DEFAULT_ANSWER_MAX_MS, DEFAULT_ANSWER_MIN_MS, type DefaultAnswer, toAnswers } from './question.js';
import { REPORT_MS } from './report.js';
import { asksOf, questionDueAt, queueOf } from './thread.js';

function choice(ids: readonly string[], recommended: string, byDefault: DefaultAnswer | null): Answers {
  return { kind: 'choice', options: ids.map(id => ({ id, label: id, consequence: null })), recommended, undoable: true, default: byDefault };
}

it.each([
  ['one option', choice(['go'], 'go', null), 'options is not valid'],
  ['two options with one id', choice(['go', 'go'], 'go', null), 'options is not valid'],
  ['a recommendation that is no option', choice(['go', 'wait'], 'stop', null), 'recommended is not valid'],
  ['a default that is no option', choice(['go', 'wait'], 'go', { option: 'stop', afterMs: DEFAULT_ANSWER_MIN_MS }), 'default is not valid'],
  ['a default that holds too early', choice(['go', 'wait'], 'go', { option: 'wait', afterMs: DEFAULT_ANSWER_MIN_MS - 1 }), 'default is not valid'],
  ['a default that holds too late', choice(['go', 'wait'], 'go', { option: 'wait', afterMs: DEFAULT_ANSWER_MAX_MS + 1 }), 'default is not valid'],
])('refuses a question with %s', (_, answers, message) => {
  expect(() => toAnswers(answers)).toThrow(message);
});

it.each([DEFAULT_ANSWER_MIN_MS, DEFAULT_ANSWER_MAX_MS])('takes a default that holds after %d ms', afterMs => {
  const answers = choice(['go', 'wait'], 'go', { option: 'wait', afterMs });
  expect(toAnswers(answers)).toEqual(answers);
});

const Q = questionId('q');
const DUE = NOW + DEFAULT_ANSWER_MIN_MS;

/** The first turn asked `q`, and an event waits. */
function askedIn(kind: 'main' | 'owner'): World {
  const world = played([{ kind: 'trigger' }, { kind: 'start', opening: '1', device: 0 }, { kind: 'trigger' }], newWorld(kind));
  return after(world, decide(endOf(world, ended(succeededWith([question('q')]))), NOW));
}

function order({ thread }: World): readonly string[] {
  return queueOf(thread).map(({ turn }) => turn);
}

it('takes no default answer after a stop, and waits for the owner however long it takes', () => {
  const stopped = played([{ kind: 'standing', standing: 'suspended' }, { kind: 'standing', standing: 'active' }], askedIn('owner'));
  const world = after(stopped, decide(onQuestion(stopped, Q, { kind: 'expire' }), DUE));
  expect([order(world), asksOf(world.thread).length, questionDueAt(world.thread)]).toEqual([['t1'], 1, null]);
  for (const before of [stopped, world]) {
    const answered = after(before, decide(onQuestion(before, Q, { kind: 'answer', by: OWNER, answer: 'go', end: null }), DUE + 1));
    expect(order(answered)).toEqual(['t2', 't1']);
  }
});

it('has a default answer that goes before background work, but not in the main thread', () => {
  const [other, main] = (['owner', 'main'] as const).map(kind => {
    const world = askedIn(kind);
    return after(world, decide(onQuestion(world, Q, { kind: 'expire' }), DUE));
  });
  if (!other || !main) throw new Error('nothing was asked');
  expect([order(other), order(main)]).toEqual([['t2', 't1'], ['t1', 't2']]);

  // News of another thread comes after the answer, and so it stays behind it.
  const reports = { bot: main.bot.id, turns: [turnId('w')], authority: 'bot', since: NOW, dueAt: NOW + REPORT_MS } as const;
  const root = { ...found(main.roots, 't0'), reports };
  const report = { kind: 'report', bot: main.bot, main: main.thread, root, waiting: null, new: turnId('t3'), limits: DEFAULT_LIMITS } as const;
  expect(order(after(main, decide(report, DUE)))).toEqual(['t1', 't2', 't3']);
});
