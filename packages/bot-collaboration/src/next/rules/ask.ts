/** What a Bot asks of the owner with the result of a turn, and the turn that brings the answer back to the Bot. */
import type { CardId, PersonId, QuestionId, ThreadId, TurnId } from '../ids.js';
import type { Bot } from './bot.js';
import type { Proposal, Step } from './card.js';
import type { Deed, Reach } from './deed.js';
import type { Audience } from './messaging.js';
import type { Answers } from './question.js';
import type { Rule } from './rule.js';
import type { Authority, Turn } from './turn.js';

/** Questions and cards of one thread that can be open at the same time. It bounds the thread row. */
export const ASKS_MAX = 16;

/**
 * Something that the owner has not answered, or an action that has not ended. The thread row holds where it
 * stands. What was asked is in the row of the question or the card, which never changes.
 */
export type Ask =
  | {
    readonly kind: 'question';
    readonly question: QuestionId;
    /** The work that waits for this, as in {@link About}. */
    readonly root: TurnId;
    /** When the default answer holds. */
    readonly expiresAt: number | null;
  }
  | {
    readonly kind: 'card';
    readonly card: CardId;
    readonly root: TurnId;
    readonly step: Step;
  };

/** Which turn asked, and whom. */
export interface About {
  readonly thread: ThreadId;
  readonly turn: TurnId;
  /** The budget that pays for what follows. */
  readonly root: TurnId;
  /** Whether the main thread hears how the work ends. See `Root.ofMain`. */
  readonly ofMain: boolean;
  /** Of the turn that asked. */
  readonly authority: Authority;
  readonly audience: Audience;
  /** Only this person can answer. */
  readonly owner: PersonId;
}

/** What the Bot asks. The Host checked its form and gave it an id that is not in use. */
export type NewAsk =
  | { readonly kind: 'question'; readonly id: QuestionId; readonly text: string; readonly answers: Answers }
  /** The Bot wants to do something outside, or to be allowed to do it for good. */
  | {
    readonly kind: 'card';
    readonly id: CardId;
    /** Of the whole proposal, as the owner's device computes it from what it shows. */
    readonly digest: string;
    readonly proposal: Proposal;
  };

/**
 * Something that the Bot asked for or wanted to do, and that did not happen. The next turn of the thread tells
 * the Bot, so this says what it was.
 */
export interface Denied {
  readonly wanted: Wanted;
  readonly why: WhyNot;
}

/** What a denied request was about, in the words of the Bot. */
export type Wanted =
  | { readonly kind: 'question'; readonly text: string }
  | { readonly kind: 'action'; readonly action: string; readonly summary: string }
  | { readonly kind: 'rule'; readonly action: string; readonly reason: string }
  | { readonly kind: 'deed'; readonly deed: Deed };

/**
 * - `bot_stopped`: the owner stopped the Bot before the turn ended.
 * - `turn_stopped`: the owner stopped the turn, which was done before the stop reached the device.
 * - `main_thread`: the main thread directs the others. It does not act itself and nobody directs it.
 * - `only_main`: only the main thread directs other threads.
 * - `only_observes`: the Bot only observes, and the owner did not ask for this.
 * - `no_thread`: the Bot has no such thread.
 * - `no_routine`: the Bot has no such routine, or it has ended.
 * - `no_message`: it is not a message of the owner that this turn can use.
 * - `no_provider`: the Bot cannot use this model now.
 * - `too_many_threads`: the Bot has enough threads with open work.
 * - `limit_reached`: the root did this as often as it may.
 * - `from_outside`: the turn works on content from outside, and only the owner gives work.
 * - `too_many`: the owner has enough to answer in this thread.
 * - `always_ask`: the Host does not let this action be allowed for good.
 * - `dream_turn`: the turn cares for the memory. It opens no threads, changes no routines and asks nothing.
 */
export type WhyNot =
  | 'bot_stopped'
  | 'turn_stopped'
  | 'thread_closed'
  | 'main_thread'
  | 'only_main'
  | 'only_observes'
  | 'no_thread'
  | 'no_routine'
  | 'too_many_routines'
  | 'no_message'
  | 'no_provider'
  | 'too_many_threads'
  | 'limit_reached'
  | 'budget_exhausted'
  | 'queue_full'
  | 'from_outside'
  | 'too_many'
  | 'always_ask'
  | 'dream_turn';

/** The turn that asks, and what decides whether it may. */
export interface Asking {
  readonly bot: Bot;
  readonly turn: Turn;
  /** Who has to answer. */
  readonly owner: PersonId;
  /**
   * The rules of this owner for the actions that the Bot asks for: for each action and connection at most one
   * for this Bot and one for all.
   */
  readonly rules: readonly Rule[];
  readonly reach: Reach;
}
