import { describe, expect, it } from 'vitest';
import { MINE, SEND, account, action, ruleOf } from '../__tests__/support/asks.js';
import { NOW, OWNER, type World, after, endOf, ended, only, played, rowsIn, succeededWith, withRule } from '../__tests__/support/world.js';
import { botId, personId } from '../ids.js';
import { type ActionKind, type Command, type Rule, type Step, type Target, asksOf, decide } from './index.js';

const SOMEBODY = personId('somebody');
const NO_ACCOUNT: Target = { kind: 'no_account' };
const working = played([{ kind: 'trigger' }, { kind: 'start', opening: '1', device: 0 }]);

/** The step of a card that the turn opens under this rule. */
function stepUnder(rule: Rule, target: Target = MINE, kind: ActionKind = SEND, world: World = working): Step {
  const asked = decide(endOf(withRule(world, rule), ended(succeededWith([action('c0', target, kind)]))), NOW);
  const card = only(asksOf(after(world, asked).thread));
  if (card.kind !== 'card') throw new Error('it is a question');
  return card.step;
}

describe.each<[string, Rule]>([
  ['this Bot', ruleOf(working.bot)],
  ['all Bots', ruleOf(working.bot, { scope: { kind: 'all' } })],
])('a rule for %s', (_, rule) => {
  it('approves the action that the owner allowed', () => {
    expect(stepUnder(rule)).toEqual({ kind: 'approved', approval: { by: { kind: 'rule', scope: rule.scope }, at: NOW } });
  });

  it.each<[string, Partial<ActionKind>]>([
    ['means something else now', { contract: '2' }],
    ['has to be asked every time', { repeatable: false }],
  ])('does not cover an action that %s', (__, change) => {
    expect(stepUnder(rule, MINE, { ...SEND, ...change }).kind).toBe('pending');
  });

  it('approves nothing for a turn that the owner stopped', () => {
    const { running } = working.thread;
    if (!running) throw new Error('nothing runs');
    const stopped: World = { ...working, thread: { ...working.thread, running: { ...running, cancelling: true } } };
    expect(stepUnder(rule, MINE, SEND, stopped).kind).toBe('pending');
  });
});

it.each<[string, Partial<Rule>]>([
  ['of somebody else', { owner: SOMEBODY }],
  ['of somebody else for all Bots', { owner: SOMEBODY, scope: { kind: 'all' } }],
  ['for another Bot', { scope: { kind: 'bot', bot: botId('other') } }],
  ['for another action', { action: 'pay' }],
  ['that the owner took back', { allowed: null }],
])('a rule %s approves nothing', (_, change) => {
  expect(stepUnder(ruleOf(working.bot, change)).kind).toBe('pending');
});

// The id says which account it is. Its label can change, and says nothing about another one.
it.each<[string, Target, Target, Step['kind']]>([
  ['the same account', MINE, MINE, 'approved'],
  ['the same account with another name', MINE, account('mine', 'me at work'), 'approved'],
  ['another account with the same name', account('mine', 'me'), account('other', 'me'), 'pending'],
  ['no account, when it is for one', MINE, NO_ACCOUNT, 'pending'],
  ['one account, when it is for none', NO_ACCOUNT, MINE, 'pending'],
  ['no account, when it is for none', NO_ACCOUNT, NO_ACCOUNT, 'approved'],
])('a rule holds for %s: %j, %j', (_, allowed, target, step) => {
  expect(stepUnder(ruleOf(working.bot, { target: allowed }), target).kind).toBe(step);
});

it('only the person who made a rule changes it', () => {
  const rule = ruleOf(working.bot, { scope: { kind: 'all' } });
  const allow = { kind: 'allow', rule, by: OWNER, scope: rule.scope, action: { ...SEND, contract: '2' }, target: MINE } as const;
  const refused: readonly (readonly [Command, string])[] = [
    [{ kind: 'revoke', rule, by: SOMEBODY }, 'not_the_owner'],
    [{ ...allow, by: SOMEBODY }, 'wrong_row'],
    [{ ...allow, scope: { kind: 'bot', bot: working.bot.id } }, 'wrong_row'],
  ];
  for (const [command, refusal] of refused) expect(() => decide(command, NOW)).toThrow(expect.objectContaining({ refusal }));
  expect(rowsIn(decide(allow, NOW), 'rule')).toEqual([{ ...rule, allowed: '2', changedAt: NOW }]);
});
