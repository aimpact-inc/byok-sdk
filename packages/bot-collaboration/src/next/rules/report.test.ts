import { expect, it } from 'vitest';
import {
  MAIN, NOTHING_LEFT, endIn, newBotWorld, opens, playedIn, runIn, sayTo, workerOf, writesTo,
} from '../__tests__/support/bot-world.js';
import { found } from '../__tests__/support/world.js';
import { threadId } from '../ids.js';
import { queueOf, untoldRoots } from './index.js';

it('comes after both parts of the work, when a turn without budget stands between them', () => {
  const opened = playedIn(newBotWorld(), [
    world => sayTo(world, MAIN), world => runIn(world, MAIN), world => endIn(world, MAIN, [opens(world), writesTo(world, threadId('of t1'), 1)]),
  ]);
  const { id } = workerOf(opened);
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
