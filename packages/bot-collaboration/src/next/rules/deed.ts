/**
 * What a Bot does by itself with the result of a turn, inside of its own threads.
 *
 * The main thread directs the others: it opens them, gives them work and chooses their models. Every other
 * thread can only go on with its own work. Threads never talk to each other, so work cannot go around in a
 * circle that nobody oversees.
 */
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import type { ThreadId, TurnId } from '../ids.js';
import type { Limits } from './budget.js';
import type { OpenRoutines, Prompt, Routine, RoutineEdit } from './routine.js';
import type { Replaced, Thread, Title } from './thread.js';
import type { Turn } from './turn.js';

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
