/**
 * Passing on what somebody said, in the words of the one who said it.
 *
 * A quote is content and not a request of whoever passes it on. It keeps the authority of its author, so
 * passing something on never makes it weigh more.
 */
import type { BotId, TurnId } from '../ids.js';
import { checkTakesWork } from './bot.js';
import { type Decision, Refused } from './decision.js';
import type { CommandOf } from './index.js';
import { yieldDream } from './running.js';
import { type Thread, checkBot, startRoot } from './thread.js';
import { type Authority, type Message, type Turn, type TurnEnd, checkTurn, lowerAuthority } from './turn.js';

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

/** The message of the owner with this id in this turn. */
export function quoteMessage(turn: Turn, id: string): Quote | null {
  if (turn.source.kind !== 'owner') return null;
  const message = turn.source.messages.find(message => message.id === id);
  return message ? { turn: turn.id, authority: turn.authority, said: { kind: 'message', message } } : null;
}

/** The owner passes something on, as a new request with a budget of its own. See the command `forward`. */
export function decideForward({ bot, thread, new: id, audience, what, note }: CommandOf<'forward'>, now: number): Decision {
  checkBot(thread, bot.id);
  checkTakesWork(bot);
  const quote = quoteOf(what);
  if (!quote) throw new Refused('no_message');
  return startRoot(yieldDream(thread), {
    id,
    root: id,
    lane: 'foreground',
    authority: quote.authority,
    audience,
    source: { kind: 'forward', quote, note },
    joinsUntil: null,
  }, now);
}

/** `null` when nobody said this. */
function quoteOf(what: Forwarded): Quote | null {
  switch (what.kind) {
    case 'message': return quoteMessage(what.turn, what.id);
    case 'quote': return what.turn.source.kind === 'forward' ? what.turn.source.quote : null;
    case 'reply': {
      const { thread, turn, end, text } = what;
      checkTurn(turn, end.turn);
      if (turn.thread !== thread.id) throw new Refused('wrong_row');
      if (end.ending.kind !== 'succeeded') return null;
      return { turn: turn.id, authority: lowerAuthority(turn.authority, 'bot'), said: { kind: 'reply', bot: thread.bot, text } };
    }
  }
}
