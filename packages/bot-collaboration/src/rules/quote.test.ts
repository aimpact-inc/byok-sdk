import { expect, it } from 'vitest';
import { MAIN, newBotWorld, playedIn, runIn, sayTo } from '../__tests__/support/bot-world.js';
import { NOW, found, only, rowsIn } from '../__tests__/support/world.js';
import { turnId } from '../ids.js';
import { DIRECT_OWNER, type Ending, type Forwarded, type Turn, decide } from './index.js';

const world = playedIn(newBotWorld(), [before => sayTo(before, MAIN), before => runIn(before, MAIN)]);
const main = found(world.threads, MAIN);
const own = found(world.turns, 't0');

function reply(ending: Ending): Forwarded {
  return { kind: 'reply', thread: main, turn: own, end: { turn: own.id, at: NOW, ending, claimed: true, refused: [], memoryChanged: [] }, text: 'Done' };
}

/** The turn that the owner makes when he passes this on. */
function forwarded(what: Forwarded): Turn {
  const command = { kind: 'forward', bot: world.bot, thread: main, new: turnId('f'), audience: DIRECT_OWNER, what, note: null } as const;
  return only(rowsIn(decide(command, NOW), 'turn'));
}

it('keeps the words and the authority of who said them, also when it is passed on again', () => {
  const first = forwarded(reply({ kind: 'succeeded', note: null }));
  const said = { kind: 'reply', bot: world.bot.id, text: 'Done' };
  expect(first).toMatchObject({ root: 'f', authority: 'bot', source: { kind: 'forward', quote: { turn: own.id, authority: 'bot', said } } });
  expect(forwarded({ kind: 'quote', turn: first }).source).toEqual(first.source);
});

it.each<[string, Forwarded]>([
  ['the reply of a turn that was stopped', reply({ kind: 'cancelled' })],
  ['the quote of a turn that has none', { kind: 'quote', turn: own }],
  ['a message that is not in the turn', { kind: 'message', turn: own, id: 'other' }],
])('does not pass on %s', (_, what) => {
  expect(() => forwarded(what)).toThrow(expect.objectContaining({ refusal: 'no_message' }));
});
