/**
 * Passing on what somebody said, in the words of the one who said it.
 *
 * A quote is content and not a request of whoever passes it on. It keeps the authority of its author, so
 * passing something on never makes it weigh more.
 */
import type { BotId, TurnId } from '../ids.js';
import type { Thread } from './thread.js';
import type { Authority, Message, Turn, TurnEnd } from './turn.js';

export interface Quote {
  /** Where it was said first. A forward of a forward keeps this. */
  readonly turn: TurnId;
  /** Of what was said. */
  readonly authority: Authority;
  readonly said: QuotedWords;
}

export type QuotedWords =
  /** By the owner. Always the whole message: a part of it can say the opposite. */
  | { readonly kind: 'message'; readonly message: Message }
  | { readonly kind: 'reply'; readonly bot: BotId; readonly text: string };

/** What the owner forwards. */
export type Forwarded =
  /** The message of the owner with this id in this turn. */
  | { readonly kind: 'message'; readonly turn: Turn; readonly id: string }
  /** What this turn quotes itself. */
  | { readonly kind: 'quote'; readonly turn: Turn }
  /** The reply of the turn. */
  | {
    readonly kind: 'reply';
    /** The thread of the turn. */
    readonly thread: Thread;
    readonly turn: Turn;
    readonly end: TurnEnd;
    /** As it is stored. */
    readonly text: string;
  };
