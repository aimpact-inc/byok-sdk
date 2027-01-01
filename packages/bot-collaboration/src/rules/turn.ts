import type { InputImageBlobRef } from '@byok-sdk/wire';
import { isBlankUnicode } from './whitespace.js';
import type { CardId, PersonId, QuestionId, ThreadId, TurnId } from '../ids.js';
import type { Denied } from './ask.js';
import { Refused, UnfitError } from './decision.js';
import type { Audience } from './messaging.js';
import type { Quote } from './quote.js';

/**
 * What was asked for. It is written once, except that a turn that still waits can take more messages of the
 * owner, or more news. {@link TurnEnd} says how it ended.
 */
export interface Turn {
  readonly id: TurnId;
  readonly thread: ThreadId;
  /** The turn whose request caused this one, and whose budget pays for it. */
  readonly root: TurnId;
  /** The position in the thread, from 1. It stays when older turns are removed. */
  readonly ordinal: number;
  readonly authority: Authority;
  readonly audience: Audience;
  readonly source: Source;
}

export type Source =
  /** Messages of one person, in the order of arrival, answered together. */
  | { readonly kind: 'owner'; readonly sender: PersonId; readonly messages: readonly Message[] }
  /** Something outside the conversation happened: a schedule came due, or a product reports an event. */
  | { readonly kind: 'event'; readonly request: string }
  /**
   * The nightly care for the memory, on the main thread. It never sends a message, never asks the owner, opens
   * no threads and runs in a fresh session of its own.
   */
  | { readonly kind: 'dream'; readonly request: string }
  /**
   * Another turn of the Bot asked for it. It opened this thread, gave it more work, or goes on with its own
   * work when `thread` is this one.
   */
  | { readonly kind: 'bot'; readonly thread: ThreadId; readonly turn: TurnId; readonly request: string }
  /**
   * Something that was said elsewhere. The owner passed it on when the turn is its own root, and the main
   * thread of the Bot otherwise. `note` has words of whoever passed it on. They weigh no more than the turn.
   */
  | { readonly kind: 'forward'; readonly quote: Quote; readonly note: string | null }
  /** Other threads ended work for the same root: these turns, whose {@link TurnEnd} says how. */
  | { readonly kind: 'reports'; readonly of: readonly TurnId[] }
  /** A question of the Bot has its answer: see the `QuestionEnd`. */
  | { readonly kind: 'answer'; readonly question: QuestionId }
  /** The owner refused an action, or the action ended: see the `CardEnd`. */
  | { readonly kind: 'action'; readonly card: CardId };

/**
 * Whose word a request carries. Work never has more authority than what caused it: see {@link lowerAuthority}.
 *
 * `outside` is content that nobody here wrote. Such work can answer, and it can ask the owner. It cannot
 * propose actions or do any `Deed`.
 */
export type Authority = 'outside' | 'bot' | 'owner';

/** One message of the owner. */
export interface Message {
  /** The name that a quote or a reaction uses. */
  readonly id: string;
  readonly text: string;
  /**
   * Words of somebody else that the owner sent along: what he forwarded, or what he replied to. They are data
   * for the Bot and ask for nothing.
   */
  readonly quoted: readonly string[];
  /** Stored images. They stay as long as the message. */
  readonly images: readonly InputImageBlobRef[];
  readonly receivedAt: number;
}

/** How a turn ended. It is written once. */
export interface TurnEnd {
  readonly turn: TurnId;
  readonly at: number;
  readonly ending: Ending;
  /** Whether a device had claimed the run before the turn ended. */
  readonly claimed: boolean;
  /** What the turn asked for and did not get. */
  readonly refused: readonly Denied[];
  /** Files of the memory that it changed although it may only read them. */
  readonly memoryChanged: readonly string[];
}

export type Ending =
  /** `note` is what the Bot says about the state of the thread. */
  | { readonly kind: 'succeeded'; readonly note: string | null }
  | { readonly kind: 'failed'; readonly failure: Failure }
  /** The owner stopped it, closed its thread or stopped its Bot. */
  | { readonly kind: 'cancelled' }
  /** A newer event took its place before it started. */
  | { readonly kind: 'superseded' };

export type Failure =
  /** The account of the provider has no quota left. */
  | { readonly kind: 'quota'; readonly quota: Quota }
  /** The device refused the run. `code` is its `TaskDeclineCode`, when it gave one. */
  | { readonly kind: 'declined'; readonly code?: string }
  /** No device took the run in time. */
  | { readonly kind: 'expired' }
  /** The Host has no result of the run any more. */
  | { readonly kind: 'no_result' }
  /** The run worked and failed. */
  | { readonly kind: 'run'; readonly class: string; readonly reason: string | null };

/** What a provider says about its exhausted quota, as the Host read it. */
export interface Quota {
  readonly resetsAt: string | null;
  readonly scope: string | null;
}

/**
 * When a message joins a turn that waits, so that several messages to a busy Bot get one reply. Make one with
 * {@link toCoalesce}.
 */
export interface Coalesce {
  readonly windowMs: number;
  readonly maxMessages: number;
  readonly maxBytes: number;
}

export const DEFAULT_COALESCE: Coalesce = Object.freeze({ windowMs: 10_000, maxMessages: 8, maxBytes: 8192 });
/** The images of one turn, as wire v10 allows them. */
export const IMAGES_PER_TURN = 16;

/**
 * `contextBytes` is the space for everything that a turn reads. The messages of one turn take at most a quarter
 * of it.
 *
 * @throws {UnfitError} for a window that is not 1 to 60 seconds, for less than 2 or more than 16 messages, and
 * for less than 1024 bytes or more than the quarter.
 */
export function toCoalesce({ windowMs, maxMessages, maxBytes }: Coalesce, contextBytes: number): Coalesce {
  const isWithin = (value: number, min: number, max: number) => Number.isSafeInteger(value) && value >= min && value <= max;
  if (!isWithin(windowMs, 1_000, 60_000)) throw new UnfitError('windowMs is out of range');
  if (!isWithin(maxMessages, 2, 16)) throw new UnfitError('maxMessages is out of range');
  if (!isWithin(maxBytes, 1024, contextBytes / 4)) throw new UnfitError('maxBytes is out of range');
  return { windowMs, maxMessages, maxBytes };
}

const AUTHORITIES: readonly Authority[] = ['outside', 'bot', 'owner'];

/** The one of the two that weighs less. */
export function lowerAuthority(one: Authority, other: Authority): Authority {
  return AUTHORITIES.indexOf(one) <= AUTHORITIES.indexOf(other) ? one : other;
}

/** Who sends on the words of somebody else, and says nothing himself, has asked for nothing. */
export function messageAuthority(message: Message): Authority {
  return isBlankUnicode(message.text) && message.quoted.length > 0 ? 'outside' : 'owner';
}

/** The turn works on words that nobody here wrote. It can answer and ask the owner, and it changes nothing. */
export function isFromOutside({ authority }: Pick<Turn, 'authority'>): boolean {
  return authority === 'outside';
}

export function isDream(turn: Turn): boolean {
  return turn.source.kind === 'dream';
}

/** The images that its messages name, or the message that it passes on. */
export function turnImages(turn: Turn): readonly InputImageBlobRef[] {
  const { source } = turn;
  switch (source.kind) {
    case 'owner': return source.messages.flatMap(message => message.images);
    case 'forward': return source.quote.said.kind === 'message' ? source.quote.said.message.images : [];
    case 'event':
    case 'dream':
    case 'bot':
    case 'reports':
    case 'answer':
    case 'action': return [];
  }
}

/** This turn with one more message, or `null` when the message needs a turn of its own. */
export function joinTurn(turn: Turn, sender: PersonId, audience: Audience, message: Message, limits: Coalesce): Turn | null {
  const { source } = turn;
  if (source.kind !== 'owner') return null;
  const messages = [...source.messages, message];
  const bytes = messages.reduce((sum, each) => sum + messageBytes(each), 0);
  const images = messages.reduce((sum, each) => sum + each.images.length, 0);
  const fits = messages.length <= limits.maxMessages && bytes <= limits.maxBytes && images <= IMAGES_PER_TURN;
  if (!fits || source.sender !== sender || turn.audience.kind !== audience.kind) return null;
  // Words that weigh nothing do not get weight from the company that they are in.
  if (messageAuthority(message) !== turn.authority) return null;
  return { ...turn, source: { ...source, messages } };
}

/** @throws {Refused} when this is another turn. */
export function checkTurn(turn: Turn, id: TurnId): void {
  if (turn.id !== id) throw new Refused('wrong_row');
}

function messageBytes(message: Message): number {
  const utf8 = new TextEncoder();
  return [message.text, ...message.quoted].reduce((sum, text) => sum + utf8.encode(text).length, 0);
}
