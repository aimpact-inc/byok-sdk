import { expect, it } from 'vitest';
import { type Answers, DEFAULT_ANSWER_MAX_MS, DEFAULT_ANSWER_MIN_MS, type DefaultAnswer, toAnswers } from './question.js';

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
