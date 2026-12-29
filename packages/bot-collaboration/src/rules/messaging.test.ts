import { expect, it } from 'vitest';
import { botId, cardId, personId, questionId, threadId, turnId } from '../ids.js';
import type { About, Ask } from './ask.js';
import type { Proposal } from './card.js';
import type { Row } from './decision.js';
import {
  type Delivery, DIRECT_OWNER, type Received, STRANGERS_KEPT_MS, STRANGERS_MAX, type Strangers, type Way, contentsOf, deliverAgain,
  deliverInstead, echoed, forgetStrangersAt, newDelivery, noStrangers, routeClosed, sendEnded, sendUnclear, sendingUntil, withStranger,
} from './messaging.js';
import type { Origin, Thread, Title } from './thread.js';
import type { Ending, Source, Turn } from './turn.js';

const bot = botId('bot');
const owner = personId('owner');
const push: Way = { route: { kind: 'push', id: 'p' }, platform: 'chat' };
const delivery = newDelivery(
  { id: 'd1', bot, turn: turnId('t'), content: { kind: 'answer', text: 'Hi' }, way: { route: { kind: 'reply', key: 'in' }, platform: 'chat' } },
  500,
);

function threadOf(origin: Origin, asks: readonly Ask[] = []): Thread {
  return {
    id: threadId('thread'), bot, origin, title: 'Search' as Title, createdAt: 0, turns: 1, provider: null, providerReason: null,
    replaces: null, account: null, state: { kind: 'open', queue: [], asks, session: { kind: 'none', reset: null }, shelf: null },
    running: null, last: null, quietSince: null, cleared: null, untold: [],
  };
}

function turnOf(source: Source): Turn {
  const id = turnId('t');
  return { id, thread: threadId('thread'), root: id, ordinal: 1, authority: 'owner', audience: DIRECT_OWNER, source };
}

const main = threadOf({ kind: 'main' });
const worker = threadOf({ kind: 'owner' });
const event = turnOf({ kind: 'event', request: 'x' });
const dream = turnOf({ kind: 'dream', request: 'x' });
const about: About = {
  thread: main.id, turn: event.id, root: event.id, ofMain: true, authority: 'owner', audience: DIRECT_OWNER, owner,
};
const send = { action: { name: 'send', contract: 'x', repeatable: true }, target: { kind: 'no_account' as const } };

function ended(ending: Ending): Row {
  return { kind: 'turn_end', row: { turn: event.id, at: 1, ending, claimed: true, refused: [], memoryChanged: [] } };
}

const succeeded = ended({ kind: 'succeeded', note: null });
const failed = ended({ kind: 'failed', failure: { kind: 'no_result' } });
const needsYou = (why: string) => ({ kind: 'needs_you', thread: 'thread', title: 'Search', why });

it.each<[string, Thread, Turn, string, Row, readonly unknown[]]>([
  ['an answer of the main thread', main, event, 'Hi', succeeded, [{ name: 'answer', content: { kind: 'answer', text: 'Hi' } }]],
  ['a blank one', main, event, ' \n', succeeded, []],
  ['the answer of another thread', worker, event, 'Hi', succeeded, []],
  ['a failure of the main thread', main, event, 'Hi', failed, [{ name: 'failed', content: needsYou('failed') }]],
  ['a failure of another thread', worker, event, 'Hi', failed, [{ name: 'failed', content: needsYou('failed') }]],
  ['the reply of a dream', main, dream, 'Hi', succeeded, []],
  ['a dream that failed', main, dream, 'Hi', failed, []],
])('tells the owner of %s', (_, thread, turn, text, end, contents) => {
  expect(contentsOf(thread, turn, text, [end])).toEqual(contents);
});

function card(id: string, proposal: Proposal): Row {
  return { kind: 'card', row: { id: cardId(id), about, digest: 'x', proposal } };
}

const mail = card('mail', { kind: 'action', ...send, summary: 'Send the mail', draft: '{}' });
const rule = card('rule', { kind: 'rule', ...send, reason: 'You always say yes' });
const question: Row = { kind: 'question', row: { id: questionId('q'), about, text: 'Which?', answers: { kind: 'text' } } };

it('sends each question and card of the main thread, and only one message for all of another thread', () => {
  const made = [succeeded, mail, question, rule];
  expect(contentsOf(main, event, null, made)).toEqual([
    { name: 'mail', content: { kind: 'card', card: 'mail', summary: 'Send the mail' } },
    { name: 'q', content: { kind: 'question', question: 'q', text: 'Which?' } },
    { name: 'rule', content: { kind: 'card', card: 'rule', summary: 'You always say yes' } },
  ]);
  expect(contentsOf(worker, event, null, made)).toEqual([{ name: 'needs_you', content: needsYou('card') }]);
});

it('does not ask about a card that a rule has approved', () => {
  const approval = { by: { kind: 'rule' as const, scope: { kind: 'bot' as const, bot } }, at: 1 };
  const asks: readonly Ask[] = [{ kind: 'card', card: cardId('mail'), root: event.id, step: { kind: 'approved', approval } }];
  expect(contentsOf(main, event, null, [succeeded, mail, { kind: 'thread', row: threadOf({ kind: 'main' }, asks) }])).toEqual([]);
});

it('keeps the latest messages of strangers, and each of them once', () => {
  const message = (at: number): Received => ({
    key: `m${at}`, thread: main.id, platform: 'chat', message: `m${at}`, at, became: { kind: 'unheard', why: 'not_the_owner' },
  });
  let strangers: Strangers = noStrangers(main.id);
  expect(forgetStrangersAt(strangers)).toBeNull();
  for (let at = 0; at <= STRANGERS_MAX; at += 1) strangers = withStranger(strangers, message(at), at);
  strangers = withStranger(strangers, message(STRANGERS_MAX), STRANGERS_MAX);
  expect(strangers.messages.map(({ at }) => at)).toEqual(Array.from({ length: STRANGERS_MAX }, (_, index) => index + 1));
  expect(forgetStrangersAt(strangers)).toBe(1 + STRANGERS_KEPT_MS);
  // The first one is too old then, and the others are not.
  expect(withStranger(strangers, message(60), 1 + STRANGERS_KEPT_MS).messages).toHaveLength(STRANGERS_MAX);
});

/** Nobody knows whether the first attempt arrived. */
function unclear(): Delivery {
  const next = sendUnclear(sendingUntil(delivery, 9_000), 1, 1_000);
  if (!next) throw new Error('it is no news');
  return next;
}

it('lets a message that the owner sent again arrive late, and does not repeat it', () => {
  const again = deliverAgain(unclear(), 'd2', push, 1_000);
  if (!again) throw new Error('it cannot be sent again');
  expect(sendEnded(again.old, 1, { kind: 'failed', why: { kind: 'not_there' } }, 2_000)).toBeNull();
  expect(sendEnded(again.old, 1, { kind: 'arrived', message: 'm' }, 2_000)?.state).toEqual({ kind: 'arrived', message: 'm' });
});

it('still says which message a repeated one stands for, when it goes another way', () => {
  const again = deliverAgain(unclear(), 'd2', { route: delivery.route, platform: 'chat' }, 1_000);
  if (!again) throw new Error('it cannot be sent again');
  const closed = routeClosed(again.new, 'too_late');
  expect(deliverInstead(closed, 'd3', push, 2_000)).toEqual({
    old: { ...closed, isReplaced: true },
    new: { ...delivery, id: 'd3', createdAt: 2_000, again: 'd1', route: push.route, state: { kind: 'waiting', at: 2_000 } },
  });
  expect(deliverInstead(routeClosed(again.new, 'switched_off'), 'd3', push, 2_000)).toBeNull();
});

it('takes no echo for a message that nobody has tried to send', () => {
  expect(echoed(delivery, 'm')).toBeNull();
});
