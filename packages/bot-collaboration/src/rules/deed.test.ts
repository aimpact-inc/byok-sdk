import { describe, expect, it } from 'vitest';
import {
  type BotWorld, MAIN, NEW_YEAR, PLANNED, afterIn, endIn, eventFor, forwardsTo, goesOnIn, newBotWorld, opens, playedIn, retargets, runIn, sayTo,
  stepIn, workerOf, writesTo,
} from '../__tests__/support/bot-world.js';
import { NOW, found, only, rowsIn } from '../__tests__/support/world.js';
import { type ThreadId, threadId, turnId } from '../ids.js';
import {
  type Authority, type Decision, type Deed, type Mode, QUEUE_MAX, type RoutineEdit, type Standing, type WhyNot, decide, isActive, nextTurn, queueOf, toPrompt,
  toTitle,
} from './index.js';

/** The main thread works on what the owner said. */
const asked = playedIn(newBotWorld(), [world => sayTo(world, MAIN), world => runIn(world, MAIN)]);
/** It opened a thread, whose turn waits. */
const opened = playedIn(asked, [world => endIn(world, MAIN, [opens(world)])]);
const worker = workerOf(opened).id;
/** The same, and a device works on that turn. */
const works = playedIn(opened, [world => runIn(world, worker)]);

function askedAgain(world: BotWorld): BotWorld {
  return playedIn(world, [before => sayTo(before, MAIN), before => runIn(before, MAIN)]);
}

function whyNot(decision: Decision): readonly WhyNot[] {
  return only(rowsIn(decision, 'turn_end')).refused.map(({ why }) => why);
}

function stood(world: BotWorld, ...standings: readonly Standing[]): BotWorld {
  return standings.reduce((before, standing, place) => afterIn(before, decide({ kind: 'set_standing', bot: before.bot, standing }, NOW + place)), world);
}

describe('a routine', () => {
  const change = (edit: RoutineEdit): Deed => ({ kind: 'edit_routine', thread: PLANNED.id, edit });
  const plan: Deed = { kind: 'plan', thread: threadId('r'), schedule: { minute: 0, hour: 12, tz: 'UTC' }, prompt: toPrompt('Report') };
  const deeds: readonly Deed[] = [plan, change({ kind: 'pause' }), change({ kind: 'end' })];
  const worksOnEvent = (mode: Mode, authority: Authority) => playedIn(newBotWorld(), [
    ...(mode === 'observe' ? [({ bot }: BotWorld) => ({ kind: 'set_mode', bot, mode }) as const] : []),
    world => eventFor(world, authority),
    world => runIn(world, MAIN),
  ]);

  it.each<[string, BotWorld, ThreadId, readonly WhyNot[]]>([
    ['for the owner', asked, MAIN, []],
    ['only in the main thread', works, worker, ['only_main']],
    ['not for words from outside', worksOnEvent('auto', 'outside'), MAIN, ['from_outside']],
    ['not when the Bot only observes', worksOnEvent('observe', 'owner'), MAIN, ['only_observes']],
  ])('is planned, paused and ended %s', (_, world, thread, refused) => {
    for (const deed of deeds) {
      const decision = decide(endIn(world, thread, [deed]), NEW_YEAR);
      expect([whyNot(decision), rowsIn(decision, 'routine').length]).toEqual([refused, refused.length === 0 ? 1 : 0]);
    }
  });

  it('has no more authority than the turn that plans or changes it', () => {
    const rows = [plan, change({ kind: 'change', schedule: null, prompt: toPrompt('Else') })]
      .flatMap(deed => rowsIn(decide(endIn(worksOnEvent('auto', 'bot'), MAIN, [deed]), NEW_YEAR), 'routine'));
    expect(rows.map(({ prompt, authority }) => [prompt, authority])).toEqual([['Report', 'bot'], ['Else', 'bot']]);
  });
});

describe('a deed of the main thread', () => {
  it('sees what those before it changed', () => {
    const rename: Deed = { kind: 'rename', thread: worker, title: toTitle('Better') };
    const { threads } = playedIn(askedAgain(opened), [world => endIn(world, MAIN, [writesTo(world, worker), rename, writesTo(world, worker, 1)])]);
    const { title, state } = found(threads, worker);
    expect([title, state.kind === 'open' && state.queue.length]).toEqual(['Better', 3]);
  });

  it('gives a thread another model, and every turn that waits there is tried again', () => {
    // The message of the owner goes ahead of the blocked turn.
    const blocked = playedIn(opened, [world => stepIn(world, worker, { kind: 'block' }), world => sayTo(world, worker)]);
    const waits = (world: BotWorld) => queueOf(found(world.threads, worker)).map(({ turn, block }) => [turn, block?.kind ?? null]);
    expect(waits(blocked)).toEqual([['t2', null], ['t1', 'no_offer']]);
    const next = playedIn(askedAgain(blocked), [world => endIn(world, MAIN, [retargets(worker)])]);
    expect(waits(next)).toEqual([['t2', null], ['t1', null]]);
    expect(found(next.threads, worker)).toMatchObject({ provider: 'deep', providerReason: 'It is hard' });
  });

  it('gives no work to a thread that is full, and the root does not count it', () => {
    const full = playedIn(opened, Array.from({ length: QUEUE_MAX - 1 }, () => (world: BotWorld) => sayTo(world, worker)));
    const world = askedAgain(full);
    const decision = decide(endIn(world, MAIN, [writesTo(world, worker)]), NOW);
    expect([whyNot(decision), only(rowsIn(decision, 'root')).messages]).toEqual([['queue_full'], 0]);
  });
});

it('counts a thread that a message wakes as active, and never the main thread', () => {
  const idle = playedIn(works, [world => endIn(world, worker, [])]);
  const world = askedAgain(idle);
  expect(Object.values(world.threads).filter(isActive)).toEqual([]);
  const deeds = [writesTo(world, worker), opens(world, 1)];
  expect([14, 15].map(beside => whyNot(decide(endIn(world, MAIN, deeds, { beside }), NOW)))).toEqual([[], ['too_many_threads']]);
});

it('goes on once after a turn', () => {
  const decision = decide(endIn(works, worker, [goesOnIn(works), goesOnIn(works, 1)]), NOW);
  expect(whyNot(decision)).toEqual(['limit_reached']);
  expect(rowsIn(decision, 'turn')).toHaveLength(1);
});

it.each([['the main thread', MAIN], ['another thread', worker]])('does nothing for content from outside in %s', (_, own) => {
  const both = askedAgain(works);
  const running = found(both.threads, own).running;
  if (!running) throw new Error('nothing runs');
  const world: BotWorld = { ...both, turns: { ...both.turns, [running.turn]: { ...found(both.turns, running.turn), authority: 'outside' } } };
  // One of each kind, so a new kind needs a place here.
  const deeds: Readonly<Record<Deed['kind'], Deed>> = {
    open: opens(world),
    message: writesTo(world, worker, 1),
    forward: forwardsTo(world, worker, 2),
    react: { kind: 'react', turn: turnId('t0'), message: 'm', emoji: '1' },
    continue: goesOnIn(world, 3),
    rename: { kind: 'rename', thread: worker, title: toTitle('Mine') },
    retarget: retargets(worker),
    plan: { kind: 'plan', thread: threadId('r'), schedule: PLANNED.schedule, prompt: PLANNED.prompt },
    edit_routine: { kind: 'edit_routine', thread: PLANNED.id, edit: { kind: 'pause' } },
  };
  const decision = decide(endIn(world, own, Object.values(deeds)), NEW_YEAR);
  expect(whyNot(decision)).toEqual(Object.values(deeds).map(() => 'from_outside'));
  expect([rowsIn(decision, 'turn'), rowsIn(decision, 'reactions'), rowsIn(decision, 'routine')]).toEqual([[], [], []]);
  expect(rowsIn(decision, 'thread').map(({ id }) => id)).toEqual([own]);
});

describe('a result after a stop', () => {
  it.each<[string, (world: BotWorld, thread: ThreadId) => BotWorld, WhyNot]>([
    ['of the Bot', world => stood(world, 'suspended'), 'bot_stopped'],
    ['of the Bot, which works again', world => stood(world, 'suspended', 'active'), 'bot_stopped'],
    ['of its turn', (world, thread) => playedIn(world, [before => stepIn(before, thread, { kind: 'cancel', turn: turnId(thread === MAIN ? 't0' : 't1') })]), 'turn_stopped'],
  ])('%s starts nothing, and says what it wanted', (_, stop, why) => {
    for (const [world, thread, deed] of [[works, worker, goesOnIn(works)], [asked, MAIN, opens(asked)]] as const) {
      const decision = decide(endIn(stop(world, thread), thread, [deed]), NOW);
      expect(rowsIn(decision, 'turn')).toEqual([]);
      const { ending, refused } = only(rowsIn(decision, 'turn_end'));
      expect([ending, refused]).toEqual([{ kind: 'succeeded', note: null }, [{ wanted: { kind: 'deed', deed }, why }]]);
    }
  });

  it('never leaves work that starts later', () => {
    const goesOn = playedIn(works, [world => endIn(world, worker, [goesOnIn(world)])]);
    expect(nextTurn(found(goesOn.threads, worker))?.turn).toBe('t2');
    // The owner pressed it for the turn that has just ended, while the next one waits or runs.
    const cancel = (world: BotWorld) => stepIn(world, worker, { kind: 'cancel', turn: turnId('t1') });
    expect(found(playedIn(goesOn, [cancel]).ends, 't2').ending).toEqual({ kind: 'cancelled' });
    const running = playedIn(goesOn, [world => runIn(world, worker), cancel]);
    expect(found(running.threads, worker).running).toMatchObject({ turn: 't2', cancelling: true });
  });
});
