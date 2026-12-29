import { describe, expect, it } from 'vitest';
import { action, ruleOf, starts } from '../__tests__/support/asks.js';
import {
  MAIN, NOTHING_LEFT, endIn, newBotWorld, opens, playedIn, runIn, sayTo, seenFrom, stepIn, workerOf, writesTo,
} from '../__tests__/support/bot-world.js';
import {
  NOW, type Step, type World, after, endOf, ended, found, onCard, played, succeededWith, withRule,
} from '../__tests__/support/world.js';
import { cardId, threadId, turnId } from '../ids.js';
import { decide, queueOf, untoldRoots } from './index.js';

/** The main thread opened a thread and gave it two pieces of work, for the root `t0`. */
const opened = playedIn(newBotWorld(), [
  world => sayTo(world, MAIN), world => runIn(world, MAIN), world => endIn(world, MAIN, [opens(world), writesTo(world, threadId('of t1'), 1)]),
]);
const { id } = workerOf(opened);

it('comes after both parts of the work, when a turn without budget stands between them', () => {
  const blocked = playedIn(opened, [
    world => runIn(world, id), world => endIn(world, id, []), world => sayTo(world, id), world => runIn(world, id, NOTHING_LEFT),
  ]);
  const thread = found(blocked.threads, id);
  expect(untoldRoots(thread)).toEqual(['t0']);
  // The message of the owner went ahead of the work for the main thread, and has a budget of its own.
  expect(queueOf(thread).map(({ turn, block }) => [turn, block?.kind ?? null])).toEqual([['t3', 'budget_exhausted'], ['t2', null]]);
  const done = playedIn(blocked, [world => runIn(world, id), world => endIn(world, id, []), world => runIn(world, id), world => endIn(world, id, [])]);
  expect(found(done.roots, 't0').reports?.turns).toEqual(['t1', 't2']);
});

// A thread that keeps a result closes only with the row of its root, so it could never close by itself.
describe('a stop of the Bot leaves nothing to tell', () => {
  const pause: readonly Step[] = [{ kind: 'standing', standing: 'suspended' }, { kind: 'standing', standing: 'active' }];

  it('when the work that the result waits for is withdrawn', () => {
    const waits = seenFrom(playedIn(opened, [world => runIn(world, id), world => endIn(world, id, [])]), id);
    expect(untoldRoots(waits.thread)).toEqual(['t0']);
    const { thread, ends } = played([...pause, { kind: 'withdraw' }], waits);
    expect([untoldRoots(thread), queueOf(thread), ends['t2']?.ending]).toEqual([[], [], { kind: 'cancelled' }]);
  });

  it('when the action that the result waits for does not start any more', () => {
    const working = seenFrom(playedIn(opened, [world => runIn(world, id), world => stepIn(world, id, { kind: 'cancel', turn: turnId('t2') })]), id);
    const rule = ruleOf(working.bot);
    const acts = after(working, decide(endOf(withRule(working, rule), ended(succeededWith([action('c')]))), NOW));
    expect(untoldRoots(acts.thread)).toEqual(['t0']);
    const paused: World = played(pause, acts);
    const { thread, cardEnds } = after(paused, decide(onCard(paused, cardId('c'), starts(rule)), NOW));
    expect([untoldRoots(thread), cardEnds['c']?.ending]).toMatchObject([[], { kind: 'approved', outcome: { kind: 'not_run', why: 'bot_stopped' } }]);
  });
});
