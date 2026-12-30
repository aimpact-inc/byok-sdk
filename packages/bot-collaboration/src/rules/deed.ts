/**
 * What a Bot does by itself with the result of a turn, inside of its own threads.
 *
 * The main thread directs the others: it opens them, gives them work and chooses their models. Every other
 * thread can only go on with its own work. Threads never talk to each other, so work cannot go around in a
 * circle that nobody oversees.
 */
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import type { ThreadId, TurnId } from '../ids.js';
import { type Asking, type Denied, type WhyNot, whyStopped } from './ask.js';
import { type Limits, type Root, isExhausted } from './budget.js';
import { Refused, type Row } from './decision.js';
import { quoteMessage } from './quote.js';
import {
  type OpenRoutines, type Prompt, type Routine, type RoutineEdit, editRoutine, newRoutine, noRoutines, titleOfPrompt, withRoutine, withoutRoutine,
} from './routine.js';
import { isActive } from './status.js';
import { type NewTurn, type Replaced, type Thread, type Title, addTurn, isMain, isOpen, newThread, retarget } from './thread.js';
import { type Turn, isDream, isFromOutside, lowerAuthority } from './turn.js';

/** Threads that all work of one root opens. */
export const OPENED_PER_ROOT = 4;
/** Messages that the main thread sends to other threads in all work of one root. */
export const MESSAGES_PER_ROOT = 8;
/** Turns with which one thread goes on by itself in all work of one root. */
export const CONTINUED_PER_THREAD = 4;
/** The same for all threads of the root. */
export const CONTINUED_PER_ROOT = 16;
/** Threads of one Bot that have work or wait for the owner. A Bot opens no more then. */
export const ACTIVE_THREADS_MAX = 16;
/** Messages that one turn passes on. */
export const FORWARDS_PER_TURN = 4;
export const REACTIONS_PER_TURN = 3;
/** Different reactions of the Bot to one message. */
export const REACTIONS_PER_MESSAGE = 8;

/**
 * One thing to do. The Host checked its form and gave it identifiers that are not in use. `turn` is the turn
 * that the deed makes, except in `react`.
 */
export type Deed =
  /** Opens a thread for one piece of work, which is its first turn. */
  | {
    readonly kind: 'open';
    readonly thread: ThreadId;
    readonly turn: TurnId;
    readonly title: Title;
    readonly provider: string;
    /** Why this model. */
    readonly reason: string;
    readonly request: string;
  }
  /** Gives a thread more work or more to know. */
  | { readonly kind: 'message'; readonly thread: ThreadId; readonly turn: TurnId; readonly text: string }
  /** Passes on a message of the owner that this turn answers, in the owner's words. `message` is its id. */
  | {
    readonly kind: 'forward';
    readonly thread: ThreadId;
    readonly turn: TurnId;
    readonly message: string;
    readonly note: string | null;
  }
  /** Answers a message of the owner in this thread with an emoji. The Host checked that it is one. */
  | {
    readonly kind: 'react';
    /** The turn of the message. */
    readonly turn: TurnId;
    /** The id of the message. */
    readonly message: string;
    readonly emoji: string;
  }
  /** Goes on in the same thread with another turn. */
  | { readonly kind: 'continue'; readonly turn: TurnId; readonly request: string }
  | { readonly kind: 'rename'; readonly thread: ThreadId; readonly title: Title }
  /** Another model does the work of the thread from its next turn on. */
  | { readonly kind: 'retarget'; readonly thread: ThreadId; readonly provider: string; readonly reason: string }
  /** Starts work at planned times, in a new thread. */
  | {
    readonly kind: 'plan';
    readonly thread: ThreadId;
    readonly schedule: RoutineScheduleFields;
    readonly prompt: Prompt;
  }
  | { readonly kind: 'edit_routine'; readonly thread: ThreadId; readonly edit: RoutineEdit };

/** What the deeds of one turn can touch and what limits them. */
export interface Reach {
  /** The threads that the deeds name, as far as they exist. */
  readonly threads: readonly Thread[];
  /** The turns whose messages get a reaction, as far as they exist. */
  readonly reacted: readonly Reacted[];
  /** The routines that the deeds name, as far as they exist. */
  readonly routines: readonly Routine[];
  /** Of the Bot, when it ever had one. */
  readonly openRoutines: OpenRoutines | null;
  /** How many threads of the Bot are active. */
  readonly active: number;
  /** The models that the Bot can use now. */
  readonly providers: readonly string[];
  /** The model that the owner picked, when it is not among them. */
  readonly replaces: Replaced | null;
  /** Where the owner set nothing for the root. */
  readonly limits: Limits;
}

/** A turn, and how the Bot reacted to its messages so far. */
export interface Reacted {
  readonly turn: Turn;
  readonly reactions: Reactions | null;
}

/** The reactions of the Bot to the messages of one turn. */
export interface Reactions {
  readonly turn: TurnId;
  /** Each message once, by its id, with the emojis in the order in which the Bot gave them. */
  readonly to: readonly { readonly message: string; readonly emojis: readonly string[] }[];
}

/** The owner said or answered something, and this turn works on just that. */
export function isAskedByOwner(turn: Turn): boolean {
  switch (turn.source.kind) {
    case 'owner':
    // The default answer of a question stays in the root of the turn that asked.
    case 'answer': return turn.root === turn.id && turn.authority === 'owner';
    case 'event':
    case 'dream':
    case 'action':
    case 'bot':
    case 'forward':
    case 'reports': return false;
  }
}

/**
 * Does what is allowed, in the given order. A deed sees what those before it changed. One refusal leaves the others
 * and the result of the turn. `thread` is that of the turn, and `root` pays for all. `rows` has neither of them.
 */
export function carryOut(
  asking: Asking, thread: Thread, root: Root, deeds: readonly Deed[], now: number,
): { thread: Thread; root: Root; rows: readonly Row[]; refused: readonly Denied[] } {
  let done: Done = { own: thread, root, woken: 0, threads: [], turns: [], reactions: [], routines: [], openRoutines: null };
  const refused: Denied[] = [];
  for (const [place, deed] of deeds.entries()) {
    const next = whyNever(asking, done.own, deed) ?? whyTooOften(deeds.slice(0, place), deed) ?? carryOutOne(asking, done, deed, now);
    if (typeof next === 'string') refused.push({ wanted: { kind: 'deed', deed }, why: next });
    else done = next;
  }
  const rows: Row[] = [
    ...done.threads.map(row => ({ kind: 'thread', row }) as const),
    ...done.turns.map(row => ({ kind: 'turn', row }) as const),
    ...done.reactions.map(row => ({ kind: 'reactions', row }) as const),
    ...done.routines.map(row => ({ kind: 'routine', row }) as const),
  ];
  if (done.openRoutines) rows.push({ kind: 'open_routines', row: done.openRoutines });
  return { thread: done.own, root: done.root, rows, refused };
}

/** What the deeds so far changed. */
interface Done {
  /** The thread of the turn. */
  readonly own: Thread;
  readonly root: Root;
  /** Threads that had no work before. */
  readonly woken: number;
  /** The other threads. */
  readonly threads: readonly Thread[];
  readonly turns: readonly Turn[];
  readonly reactions: readonly Reactions[];
  readonly routines: readonly Routine[];
  /** `null` while nobody changed the row. */
  readonly openRoutines: OpenRoutines | null;
}

/** Why the turn may not do this kind of deed at all. */
function whyNever(asking: Asking, own: Thread, deed: Deed): WhyNot | null {
  const stopped = whyStopped(asking, own);
  if (stopped) return stopped;
  if (isDream(asking.turn)) return 'dream_turn';
  // Only the owner gives work. This stands before every deed, so a new one is refused too.
  if (isFromOutside(asking.turn)) return 'from_outside';
  if (!isOpen(own)) return 'thread_closed';
  switch (deed.kind) {
    case 'react': return null;
    case 'continue': return isMain(own) ? 'main_thread' : null;
    case 'open':
    case 'message':
    case 'forward':
    case 'rename':
    case 'retarget':
    case 'plan':
    case 'edit_routine': return isMain(own) ? null : 'only_main';
  }
}

function whyTooOften(before: readonly Deed[], { kind }: Deed): WhyNot | null {
  if (kind !== 'forward' && kind !== 'react') return null;
  // What was refused counts too.
  const tries = before.filter(deed => deed.kind === kind).length;
  return tries < (kind === 'forward' ? FORWARDS_PER_TURN : REACTIONS_PER_TURN) ? null : 'limit_reached';
}

function carryOutOne(asking: Asking, done: Done, deed: Deed, now: number): Done | WhyNot {
  const { bot, turn, reach } = asking;
  const { root } = done;
  switch (deed.kind) {
    case 'open': {
      if (onlyObserves(asking)) return 'only_observes';
      if (!reach.providers.includes(deed.provider)) return 'no_provider';
      if (reach.active + done.woken >= ACTIVE_THREADS_MAX) return 'too_many_threads';
      const unpaid = whyUnpaid(asking, root, root.opened < OPENED_PER_ROOT, now);
      if (unpaid) return unpaid;
      const origin = { kind: 'bot', openedIn: done.own.id } as const;
      const opened = newThread({ id: deed.thread, bot: bot.id, origin, title: deed.title, provider: null }, now);
      const thread: Thread = { ...retarget(opened, deed.provider, deed.reason), replaces: reach.replaces };
      const given = giveWork(done, thread, workOf(asking, root, deed.turn, deed.request), now);
      if (typeof given === 'string') return given;
      return { ...withOther(given.done, given.thread), root: { ...root, opened: root.opened + 1 } };
    }
    case 'message': {
      const target = findTarget(asking, done, deed.thread);
      if (typeof target === 'string') return target;
      const unpaid = whyUnpaid(asking, root, root.messages < MESSAGES_PER_ROOT, now);
      if (unpaid) return unpaid;
      // These are words of the Bot, whoever asked for them.
      const work: NewTurn = { ...workOf(asking, root, deed.turn, deed.text), authority: lowerAuthority(turn.authority, 'bot') };
      const given = giveWork(done, target, work, now);
      if (typeof given === 'string') return given;
      return { ...withOther(given.done, given.thread), root: { ...root, messages: root.messages + 1 } };
    }
    case 'forward': {
      const quote = quoteMessage(turn, deed.message);
      if (!quote) return 'no_message';
      const target = findTarget(asking, done, deed.thread);
      if (typeof target === 'string') return target;
      // Saying it twice in one result is a slip and not a second request.
      if (done.turns.some(made => made.thread === deed.thread && passesOn(made, deed.message))) return done;
      const unpaid = whyUnpaid(asking, root, true, now);
      if (unpaid) return unpaid;
      const given = giveWork(done, target, {
        id: deed.turn,
        root: root.id,
        lane: 'background',
        authority: quote.authority,
        audience: root.audience,
        source: { kind: 'forward', quote, note: deed.note },
        joinsUntil: null,
      }, now);
      return typeof given === 'string' ? given : withOther(given.done, given.thread);
    }
    case 'react': return react(asking, done, deed);
    case 'continue': {
      const { own } = done;
      // One turn has one next step.
      if (done.turns.some(made => made.thread === own.id)) return 'limit_reached';
      const here = root.continued.find(({ thread }) => thread === own.id)?.times ?? 0;
      const all = root.continued.reduce((sum, { times }) => sum + times, 0);
      const unpaid = whyUnpaid(asking, root, here < CONTINUED_PER_THREAD && all < CONTINUED_PER_ROOT, now);
      if (unpaid) return unpaid;
      const given = giveWork(done, own, { ...workOf(asking, root, deed.turn, deed.request), lane: 'foreground' }, now);
      if (typeof given === 'string') return given;
      const continued = [...root.continued.filter(({ thread }) => thread !== own.id), { thread: own.id, times: here + 1 }];
      return { ...given.done, own: given.thread, root: { ...root, continued } };
    }
    case 'rename': {
      const target = findTarget(asking, done, deed.thread);
      return typeof target === 'string' ? target : withOther(done, { ...target, title: deed.title });
    }
    case 'retarget': {
      const target = findTarget(asking, done, deed.thread);
      if (typeof target === 'string') return target;
      if (!reach.providers.includes(deed.provider)) return 'no_provider';
      return withOther(done, retarget(target, deed.provider, deed.reason));
    }
    case 'plan': {
      if (onlyObserves(asking)) return 'only_observes';
      const openRoutines = withRoutine(openRoutinesOf(asking, done), deed.thread);
      if (!openRoutines) return 'too_many_routines';
      const unpaid = whyUnpaid(asking, root, true, now);
      if (unpaid) return unpaid;
      const { thread: id, schedule, prompt } = deed;
      const routine = newRoutine({ id, bot: bot.id, schedule, prompt, authority: turn.authority }, now);
      const thread = newThread({ id, bot: bot.id, origin: { kind: 'routine' }, title: titleOfPrompt(prompt), provider: null }, now);
      return { ...withOther(done, thread), routines: [...done.routines, routine], openRoutines };
    }
    case 'edit_routine': {
      if (onlyObserves(asking)) return 'only_observes';
      const routine = [...done.routines, ...reach.routines].find(({ id }) => id === deed.thread);
      if (routine?.bot !== bot.id) return 'no_routine';
      const next = unlessRefused(() => editRoutine(routine, deed.edit, turn.authority, now), 'no_routine');
      if (typeof next === 'string') return next;
      return {
        ...done,
        routines: [...done.routines.filter(({ id }) => id !== next.id), next],
        openRoutines: next.lifecycle === 'ended' ? withoutRoutine(openRoutinesOf(asking, done), next.id) : done.openRoutines,
      };
    }
  }
}

function react({ reach }: Asking, done: Done, { turn: id, message, emoji }: Extract<Deed, { kind: 'react' }>): Done | WhyNot {
  const heard = reach.reacted.find(({ turn }) => turn.id === id);
  if (heard?.turn.thread !== done.own.id || !quoteMessage(heard.turn, message)) return 'no_message';
  const before = done.reactions.find(({ turn }) => turn === id) ?? heard.reactions ?? { turn: id, to: [] };
  const emojis = before.to.find(given => given.message === message)?.emojis ?? [];
  if (emojis.includes(emoji)) return done;
  if (emojis.length >= REACTIONS_PER_MESSAGE) return 'limit_reached';
  const to = [...before.to.filter(given => given.message !== message), { message, emojis: [...emojis, emoji] }];
  return { ...done, reactions: [...done.reactions.filter(({ turn }) => turn !== id), { turn: id, to }] };
}

/** A Bot that only observes opens no threads and changes no plan by itself. */
function onlyObserves({ bot, turn }: Asking): boolean {
  return bot.mode === 'observe' && !isAskedByOwner(turn);
}

function whyUnpaid({ reach }: Asking, root: Root, isBelowLimit: boolean, now: number): WhyNot | null {
  if (!isBelowLimit) return 'limit_reached';
  return isExhausted(root, reach.limits, now) ? 'budget_exhausted' : null;
}

/** Another open thread of the Bot. */
function findTarget({ bot, reach }: Asking, done: Done, id: ThreadId): Thread | WhyNot {
  const thread = [...done.threads, ...reach.threads].find(thread => thread.id === id);
  if (thread?.bot !== bot.id) return 'no_thread';
  if (isMain(thread)) return 'main_thread';
  return isOpen(thread) ? thread : 'thread_closed';
}

/** Work in the words of the Bot, with the authority of the turn that hands it out. */
function workOf({ turn }: Asking, root: Root, id: TurnId, request: string): NewTurn {
  return {
    id,
    root: root.id,
    lane: 'background',
    authority: turn.authority,
    audience: root.audience,
    source: { kind: 'bot', thread: turn.thread, turn: turn.id, request },
    joinsUntil: null,
  };
}

function giveWork(done: Done, to: Thread, work: NewTurn, now: number): { done: Done; thread: Thread } | WhyNot {
  // The thread is open, so only its queue can refuse.
  const added = unlessRefused(() => addTurn(to, work, now), 'queue_full');
  if (typeof added === 'string') return added;
  return {
    done: { ...done, woken: done.woken + (isActive(to) ? 0 : 1), turns: [...done.turns, added.turn] },
    thread: added.thread,
  };
}

function withOther(done: Done, thread: Thread): Done {
  return { ...done, threads: [...done.threads.filter(({ id }) => id !== thread.id), thread] };
}

function openRoutinesOf({ bot, reach }: Asking, done: Done): OpenRoutines {
  return done.openRoutines ?? reach.openRoutines ?? noRoutines(bot.id);
}

/** Whether the turn passes on the message with this id. All that one result passes on stands in the same turn. */
function passesOn({ source }: Turn, message: string): boolean {
  return source.kind === 'forward' && source.quote.said.kind === 'message' && source.quote.said.message.id === message;
}

/** The answer of a rule, or `why` when it refuses. */
function unlessRefused<Answer>(rule: () => Answer, why: WhyNot): Answer | WhyNot {
  try {
    return rule();
  } catch (error) {
    if (error instanceof Refused) return why;
    throw error;
  }
}
