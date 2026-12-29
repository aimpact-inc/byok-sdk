import { expect, it } from 'vitest';
import { botId, cardId, claimId, personId, threadId, turnId } from '../ids.js';
import type { Bot } from './bot.js';
import {
  APPROVAL_MS, type Approval, type Card, type CardEnding, ERROR_MAX_CHARS, type OnCard, type Step, decideCard,
} from './card.js';
import type { Effect } from './decision.js';
import { DIRECT_OWNER } from './messaging.js';
import { newThread, toTitle, withAsk } from './thread.js';

const NOW = 1_000;
const UNTIL = NOW + 30_000;
const owner = personId('owner');
const claim = claimId('mine');
const bot: Bot = { id: botId('bot'), main: threadId('main'), standing: 'active', mode: 'auto', stoppedAt: null };
const thread = newThread({ id: threadId('thread'), bot: bot.id, origin: { kind: 'owner' }, title: toTitle('Work'), provider: null }, 0);
const action = { name: 'send', contract: '1', repeatable: true };
const card: Card = {
  id: cardId('card'),
  about: { thread: thread.id, turn: turnId('t0'), root: turnId('t0'), ofMain: true, authority: 'bot', audience: DIRECT_OWNER, owner },
  digest: 'digest',
  proposal: { kind: 'action', action, target: { kind: 'no_account' }, summary: 'Send', draft: '{}' },
};
const approval: Approval = { by: { kind: 'owner' }, at: NOW };
const approved: Step = { kind: 'approved', approval };
const acting: Step = { kind: 'acting', approval, claim, until: UNTIL };

/** How the card ends when this happens to it in this step, and what the Host has to do then. */
function endOf(step: Step, on: OnCard, now: number): { ending: CardEnding | undefined; effects: readonly Effect[] } {
  const asked = withAsk(thread, { kind: 'card', card: card.id, root: card.about.root, step });
  const decision = decideCard({ kind: 'card', bot, thread: asked, card, new: turnId('t1'), step: on }, now);
  if (decision.kind !== 'commit') throw new Error('nothing changed');
  return { ending: decision.rows.flatMap(row => row.kind === 'card_end' ? [row.row.ending] : [])[0], effects: decision.effects };
}

it.each([
  ['did not take it over', 'start_timeout', NOW, 'start_timeout', [{ kind: 'stop_action', card: card.id }]],
  ['is gone', 'host_restarted', NOW, 'host_restarted', []],
  ['did not take it over and the time is over', 'start_timeout', UNTIL, 'deadline', []],
] as const)('does not know how an action ended when its holder %s', (_, why, now, lost, effects) => {
  const ending = { kind: 'approved', approval, outcome: { kind: 'unknown', why: lost, later: { kind: 'open' } } };
  expect(endOf(acting, { kind: 'lose', claim, why }, now)).toEqual({ ending, effects });
});

it.each([
  ['did not start', approved, NOW + APPROVAL_MS, { kind: 'not_run', why: 'too_late' }],
  ['did not end', acting, UNTIL, { kind: 'unknown', why: 'deadline', later: { kind: 'open' } }],
] as const)('ends an action that %s in time as late, also when the owner cancels it then', (_, step, now, outcome) => {
  expect(endOf(step, { kind: 'cancel', by: owner }, now)).toEqual({ ending: { kind: 'approved', approval, outcome }, effects: [] });
});

it('starts nothing with the offer of another action', () => {
  const offer = { action: { ...action, name: 'pay' }, runMs: 1_000 };
  expect(() => endOf(approved, { kind: 'start', claim, offer, rule: null }, NOW)).toThrow(expect.objectContaining({ refusal: 'wrong_row' }));
});

it('cuts the text of an error between characters', () => {
  const report = { kind: 'failed', error: '😀'.repeat(ERROR_MAX_CHARS + 1) } as const;
  const { ending } = endOf(acting, { kind: 'end', report, end: null }, NOW);
  expect(ending).toEqual({ kind: 'approved', approval, outcome: { kind: 'failed', error: '😀'.repeat(ERROR_MAX_CHARS) } });
});
