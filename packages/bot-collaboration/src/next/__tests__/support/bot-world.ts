/** A Bot with its main thread and the threads that it opens, and what the turns of these do by themselves. */
import { runId } from '@byok-sdk/kernel';
import { type ThreadId, type TurnId, botId, threadId } from '../../ids.js';
import {
  type Authority, type Bot, type Command, type CommandOf, DEFAULT_LIMITS, type Decision, type Deed, type Limits, type Outcome, type Routine, type Root,
  type Thread, type Turn, type TurnEnd, type Usage, decide, isActive, isMain, newRoutine, newSlots, nextTurn, toPrompt, toTitle, untoldRoots,
} from '../../rules/index.js';
import { DEVICES, NOW, NO_REACH, type Step, type World, commandOf, endOf, ended, found, message, newTurnIn, newWorld, sendTo, startOf } from './world.js';

export const MAIN = threadId('main');
/** The time of the {@link PLANNED} routine. The rules plan nothing for the years before 2000. */
export const NEW_YEAR = Date.parse('2026-01-01T00:00:00Z');
/** A routine that the owner made. */
export const PLANNED: Routine = newRoutine(
  { id: threadId('planned'), bot: botId('bot'), schedule: { minute: 0, hour: 9, tz: 'UTC' }, prompt: toPrompt('Report'), authority: 'owner' }, NEW_YEAR,
);
export const NOTHING_LEFT: Limits = { ms: null, tokens: 0 };

export interface BotWorld {
  readonly bot: Bot;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly ends: Readonly<Record<string, TurnEnd>>;
  readonly roots: Readonly<Record<string, Root>>;
}

export function newBotWorld(): BotWorld {
  const { bot, thread } = newWorld('main');
  return { bot, threads: { [thread.id]: thread }, turns: {}, ends: {}, roots: {} };
}

/** One thread of it. */
export function seenFrom({ bot, threads, turns, ends, roots }: BotWorld, id: ThreadId): World {
  return {
    bot,
    thread: found(threads, id),
    turns,
    ends,
    roots,
    workers: newSlots({ kind: 'bot', bot: bot.id }),
    devices: [newSlots({ kind: 'device', device: DEVICES[0] }), newSlots({ kind: 'device', device: DEVICES[1] })],
    runs: 0,
    cards: {},
    cardEnds: {},
    questions: {},
    questionEnds: {},
    rules: {},
  };
}

/** The world after the commit of a decision. Nobody asks for the rows of slots here, or for those of routines and reactions. */
export function afterIn(world: BotWorld, decision: Decision): BotWorld {
  if (decision.kind === 'unchanged') return world;
  let next = world;
  for (const row of decision.rows) {
    switch (row.kind) {
      case 'bot': next = { ...next, bot: row.row }; break;
      case 'thread': next = { ...next, threads: { ...next.threads, [row.row.id]: row.row } }; break;
      case 'turn': next = { ...next, turns: { ...next.turns, [row.row.id]: row.row } }; break;
      case 'turn_end': next = { ...next, ends: { ...next.ends, [row.row.turn]: row.row } }; break;
      case 'root': next = { ...next, roots: { ...next.roots, [row.row.id]: row.row } }; break;
      case 'slots':
      case 'routine':
      case 'open_routines':
      case 'reactions': break;
      default: throw new Error(`a row of the kind ${row.kind}`);
    }
  }
  return next;
}

/** The world after these commands. Each sees what the one before it left. */
export function playedIn(world: BotWorld, commands: readonly ((world: BotWorld) => Command)[]): BotWorld {
  return commands.reduce((before, command) => afterIn(before, decide(command(before), NOW)), world);
}

/** A step of one thread that needs no more than its kind. */
export function stepIn(world: BotWorld, id: ThreadId, step: Step): Command {
  return commandOf(seenFrom(world, id), step, NOW);
}

/** The owner writes the message `m` to this thread. */
export function sayTo(world: BotWorld, id: ThreadId): CommandOf<'send'> {
  return sendTo(seenFrom(world, id), { new: newTurnIn(world), message: message('m') });
}

/** Something happens that the main thread has to work on. */
export function eventFor(world: BotWorld, authority: Authority): Command {
  const trigger = stepIn(world, MAIN, { kind: 'trigger' });
  return trigger.kind === 'trigger' ? { ...trigger, authority } : trigger;
}

/** The start of the next turn. Its run has the name of the turn. */
export function runIn(world: BotWorld, id: ThreadId, limits = DEFAULT_LIMITS): CommandOf<'start'> {
  return startOf(seenFrom(world, id), { run: runId(nextTurn(found(world.threads, id))?.turn ?? 'none'), limits });
}

/** The running turn ends with this, while `beside` other threads of the Bot have work. */
export function endIn(
  world: BotWorld, id: ThreadId, outcome: Outcome | readonly Deed[],
  { limits = DEFAULT_LIMITS, beside = 0, used = null, memoryChanged = [] }: {
    readonly limits?: Limits; readonly beside?: number; readonly used?: Usage | null; readonly memoryChanged?: readonly string[];
  } = {},
): CommandOf<'end'> {
  const threads = Object.values(world.threads);
  const did: Outcome = 'kind' in outcome ? outcome : { kind: 'succeeded', note: null, asks: [], deeds: outcome };
  const end = endOf(seenFrom(world, id), ended(did, { used, memoryChanged }));
  const active = beside + threads.filter(isActive).length;
  const reacted = [{ turn: end.turn, reactions: null }];
  return { ...end, reach: { ...NO_REACH, threads, reacted, routines: [PLANNED], active, providers: ['fast', 'deep'], limits } };
}

/** The main thread hears what other threads did for this root. */
export function reportOf(world: BotWorld, root: Root, limits = DEFAULT_LIMITS): CommandOf<'report'> {
  const waiting = root.toldIn === null ? null : found(world.turns, root.toldIn);
  return { kind: 'report', bot: world.bot, main: found(world.threads, MAIN), root, waiting, new: newTurnIn(world), limits };
}

/** The only thread beside the main one. */
export function workerOf({ threads }: BotWorld): Thread {
  const [worker, ...others] = Object.values(threads).filter(thread => !isMain(thread));
  if (!worker || others.length > 0) throw new Error('not one worker');
  return worker;
}

/** `place` counts the turns that the deeds before this one make. */
export function opens(world: BotWorld, place = 0): Deed {
  const turn = newTurnIn(world, place);
  return { kind: 'open', thread: threadId(`of ${turn}`), turn, title: toTitle('Work'), provider: 'fast', reason: 'It is small', request: 'Work' };
}

export function writesTo(world: BotWorld, thread: ThreadId, place = 0): Deed {
  return { kind: 'message', thread, turn: newTurnIn(world, place), text: 'More' };
}

/** Passes on what the owner said to the turn. */
export function forwardsTo(world: BotWorld, thread: ThreadId, place = 0): Deed {
  return { kind: 'forward', thread, turn: newTurnIn(world, place), message: 'm', note: null };
}

export function goesOnIn(world: BotWorld, place = 0): Deed {
  return { kind: 'continue', turn: newTurnIn(world, place), request: 'Next' };
}

export function retargets(thread: ThreadId): Deed {
  return { kind: 'retarget', thread, provider: 'deep', reason: 'It is hard' };
}
