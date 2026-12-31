/** Talks over a chat platform: who is heard, what the owner is told, and one message on its way out. */
import type { BotId, CardId, PersonId, QuestionId, ThreadId, TurnId } from '../ids.js';
import { isPending } from './ask.js';
import type { Row } from './decision.js';
import { type Block, type Thread, asksOf, isMain } from './thread.js';
import { type Turn, isDream } from './turn.js';
import { isBlankUnicode } from './whitespace.js';

const ATTEMPTS_MAX = 3;
const PAUSE_MS = 1_000;
/** Nobody waits longer for the platform. The owner can send the message again. */
const PAUSE_MAX_MS = 60_000;

/** For whom the work of a turn is. Today only the owner talks with a Bot. */
export type Audience = { readonly kind: 'direct_owner' };

export const DIRECT_OWNER: Audience = Object.freeze({ kind: 'direct_owner' });

/** Who sent a message, from authenticated data of the platform. A name or a text proves nothing. */
export type Sender =
  /** The adapter knows which person of the product this account belongs to. */
  | { readonly kind: 'person'; readonly person: PersonId }
  /** The platform shows what this Host sent. */
  | { readonly kind: 'ourselves'; readonly delivery: string }
  | { readonly kind: 'other_bot' }
  | { readonly kind: 'not_verified' };

/**
 * Why a message starts nothing.
 * - `not_verified`: nobody could verify who sent it.
 * - `from_bot`: Bots must not set each other off.
 * - `in_group`: nobody can say yet who may talk with a Bot in a group.
 */
export type Unheard = 'not_verified' | 'not_the_owner' | 'from_bot' | 'in_group';

/** A message that came in, without its text: that stands in the turn. */
export interface Received {
  /** The same platform message has the same key. */
  readonly key: string;
  readonly thread: ThreadId;
  readonly platform: string;
  /** The id of the message on the platform. */
  readonly message: string;
  readonly at: number;
  readonly became: BecameOfMessage;
}

/** The owner can see what became of every message of a person. */
export type BecameOfMessage =
  /** It has not reached its thread. The platform delivers it again. */
  | { readonly kind: 'nothing' }
  /** The turn that answers it. */
  | { readonly kind: 'turn'; readonly turn: TurnId }
  | { readonly kind: 'unheard'; readonly why: Unheard };

/** The messages that {@link Strangers} keeps for one conversation. */
export const STRANGERS_MAX = 50;
export const STRANGERS_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The latest messages in one conversation that started nothing. They have a row of their own, so nobody else can
 * change what the Host keeps of a message of the owner, or fill its store.
 */
export interface Strangers {
  readonly thread: ThreadId;
  /** The oldest first. */
  readonly messages: readonly Received[];
}

/** By which way a message leaves. It names the row that says whether the way is still open. */
export type Route =
  /** As the answer to the message of the owner with this key. */
  | { readonly kind: 'reply'; readonly key: string }
  /** To the address that the owner allowed, by the id of the permission. */
  | { readonly kind: 'push'; readonly id: string };

/** A route on its platform. */
export interface Way {
  readonly route: Route;
  readonly platform: string;
}

/** Why the way of a message is closed. {@link WhyNotSent} says what each means for the owner. */
export type NoRoute = 'too_late' | 'switched_off';

/** What the owner reads. The product writes the words around it, and the link to the thread. */
export type Content =
  | { readonly kind: 'answer'; readonly text: string }
  | { readonly kind: 'question'; readonly question: QuestionId; readonly text: string }
  /** `summary` has words of the Bot. The card has the whole proposal. */
  | { readonly kind: 'card'; readonly card: CardId; readonly summary: string }
  /** A thread waits for the owner. What it asks stands in the thread. */
  | { readonly kind: 'needs_you'; readonly thread: ThreadId; readonly title: string; readonly why: WaitsFor };

/** What a thread waits for. The kinds of {@link Block} mean that its next turn cannot start. */
export type WaitsFor = 'question' | 'card' | 'failed' | Block['kind'];

/** A content with a name that no other content of the same turn has. */
export interface NamedContent {
  readonly name: string;
  readonly content: Content;
}

/** One message to the owner, from the end of its turn to the answer of the platform. */
export interface Delivery {
  /** The platform gets it as its idempotency key. */
  readonly id: string;
  readonly bot: BotId;
  /** The turn that made it. */
  readonly turn: TurnId;
  readonly createdAt: number;
  readonly platform: string;
  readonly content: Content;
  /** The one that the owner sent again with this one. */
  readonly again: string | null;
  readonly route: Route;
  readonly state: DeliveryState;
  readonly attempts: number;
  /** Another one took its place: the owner sent it again, or it went another way. What becomes of this one is history. */
  readonly isReplaced: boolean;
}

export type DeliveryState =
  | { readonly kind: 'waiting'; readonly at: number }
  /** After this time nobody sends it any more, and nobody knows whether it arrived. */
  | { readonly kind: 'sending'; readonly until: number }
  /** `message` is its id on the platform, when that told one. */
  | { readonly kind: 'arrived'; readonly message: string | null }
  | { readonly kind: 'refused'; readonly why: WhyNotSent };

/** Why a message certainly did not arrive. */
export type WhyNotSent =
  /** The platform did not take it. The owner reads `words`, which say what he can do. */
  | { readonly kind: 'platform'; readonly code: string; readonly words: string }
  /** It got lost on the way each time. The owner can send it again. */
  | { readonly kind: 'lost' }
  /**
   * Too late for an answer to the message of the owner, and he has allowed no other messages. He can allow them
   * and send it again.
   */
  | { readonly kind: 'too_late' }
  /** The owner switched these messages off. */
  | { readonly kind: 'switched_off' };

/** What the owner sees of a delivery. */
export type DeliveryShown =
  | { readonly kind: 'on_its_way' }
  | { readonly kind: 'arrived' }
  | { readonly kind: 'refused'; readonly why: WhyNotSent }
  /**
   * Perhaps it did not arrive. The reason stands in the record of its action, because the owner can do the same
   * in every case: look, and send it again.
   */
  | { readonly kind: 'unknown' };

/** Why one attempt certainly sent nothing. It is stored as the reason of the action that sends. */
export type SendFailure =
  | {
    readonly kind: 'platform';
    readonly code: string;
    readonly words: string;
    /** After how many milliseconds to try again. `null`: not at all. */
    readonly again: number | null;
  }
  | { readonly kind: 'not_there' }
  | { readonly kind: 'no_route'; readonly why: NoRoute };

/** How one attempt ended. `message` is the id of the message on the platform, when that told one. */
export type SendEnd =
  | { readonly kind: 'arrived'; readonly message: string | null }
  | { readonly kind: 'failed'; readonly why: SendFailure };

export function noStrangers(thread: ThreadId): Strangers {
  return { thread, messages: [] };
}

/** With one more, and without those that are too old or too many. One that comes again changes nothing. */
export function withStranger(strangers: Strangers, message: Received, now: number): Strangers {
  const { messages } = recentStrangers(strangers, now);
  const isKnown = messages.some(known => known.key === message.key);
  return { ...strangers, messages: (isKnown ? messages : [...messages, message]).slice(-STRANGERS_MAX) };
}

/** Without those that are too old. */
export function recentStrangers(strangers: Strangers, now: number): Strangers {
  return { ...strangers, messages: strangers.messages.filter(message => message.at + STRANGERS_KEPT_MS > now) };
}

/** When the next one is too old. */
export function forgetStrangersAt(strangers: Strangers): number | null {
  if (strangers.messages.length === 0) return null;
  return Math.min(...strangers.messages.map(message => message.at)) + STRANGERS_KEPT_MS;
}

/**
 * Only the owner of the Bot gives it work, and only in a conversation of the two. `null` means that the message
 * is heard.
 */
export function unheardBecause(sender: Sender, isInGroup: boolean, owner: PersonId): Unheard | null {
  if (sender.kind === 'not_verified') return 'not_verified';
  if (isInGroup) return 'in_group';
  if (sender.kind === 'person') return sender.person === owner ? null : 'not_the_owner';
  return 'from_bot';
}

/** A route as one text, for an index or an id. */
export function routeKey(route: Route): string {
  switch (route.kind) {
    case 'reply': return `reply/${route.key}`;
    case 'push': return `push/${route.id}`;
  }
}

/**
 * The way of a new message, and why it is closed. `answer` is the way back to the message of the owner, with
 * whether that can still be answered. When it cannot, and he allowed no others, the new message waits closed
 * until he sends it again. `null`: there was never a way, and he reads it in the app.
 */
export function wayOut(
  answer: { readonly way: Way; readonly isOpen: boolean } | null, push: Way | null,
): { readonly way: Way; readonly closed: NoRoute | null } | null {
  if (answer?.isOpen) return { way: answer.way, closed: null };
  if (push) return { way: push, closed: null };
  return answer && { way: answer.way, closed: 'too_late' };
}

/**
 * What a turn that ends has for the owner. `text` is its answer, and `made` is what the decision that ends it
 * wrote. Only the main thread talks with him. Any other thread says at most that it needs him.
 */
export function contentsOf(thread: Thread, turn: Turn, text: string | null, made: readonly Row[]): readonly NamedContent[] {
  const contents: NamedContent[] = [];
  const needsYou = (why: WaitsFor): Content => ({ kind: 'needs_you', thread: thread.id, title: thread.title, why });
  const ending = made.flatMap(({ kind, row }) => (kind === 'turn_end' && row.turn === turn.id ? [row.ending.kind] : [])).at(0);
  // Nobody waits for a dream.
  if (!isDream(turn)) {
    if (ending === 'succeeded' && isMain(thread) && text !== null && !isBlankUnicode(text)) {
      contents.push({ name: 'answer', content: { kind: 'answer', text } });
    }
    if (ending === 'failed') contents.push({ name: 'failed', content: needsYou('failed') });
  }
  const asked = askedIn(thread, made);
  if (isMain(thread)) return [...contents, ...asked];
  // The owner has to open the thread in any case, so one of these is enough.
  const [first] = asked;
  return first ? [...contents, { name: 'needs_you', content: needsYou(first.content.kind) }] : contents;
}

interface Asked {
  readonly name: string;
  readonly content: Extract<Content, { kind: 'question' | 'card' }>;
}

/** The questions and the cards that wait for the owner. */
function askedIn(thread: Thread, made: readonly Row[]): readonly Asked[] {
  const asks = made.flatMap(({ kind, row }) => (kind === 'thread' && row.id === thread.id ? asksOf(row) : []));
  // A rule of the owner has approved these already.
  const approved = new Set(asks.flatMap(ask => (ask.kind === 'card' && !isPending(ask) ? [ask.card] : [])));
  return made.flatMap<Asked>(({ kind, row }) => {
    if (kind === 'question') return [{ name: row.id, content: { kind, question: row.id, text: row.text } }];
    if (kind !== 'card' || approved.has(row.id)) return [];
    const { proposal } = row;
    const summary = proposal.kind === 'action' ? proposal.summary : proposal.reason;
    return [{ name: row.id, content: { kind, card: row.id, summary } }];
  });
}

export function newDelivery(
  of: { readonly id: string; readonly bot: BotId; readonly turn: TurnId; readonly content: Content; readonly way: Way }, now: number,
): Delivery {
  return {
    id: of.id,
    bot: of.bot,
    turn: of.turn,
    createdAt: now,
    platform: of.way.platform,
    content: of.content,
    again: null,
    route: of.way.route,
    state: { kind: 'waiting', at: now },
    attempts: 0,
    isReplaced: false,
  };
}

/** The same content on another way. For the platform it is a new message. */
function anew(delivery: Delivery, id: string, way: Way, now: number): Delivery {
  return { ...newDelivery({ ...delivery, id, way }, now), again: delivery.again };
}

/** One message in the place of another one. */
export interface ReplacedDelivery {
  readonly old: Delivery;
  readonly new: Delivery;
}

/**
 * The message is not lost with the time for an answer, when the owner allowed others. `null` when it did not
 * end as too late.
 */
export function deliverInstead(delivery: Delivery, id: string, push: Way, now: number): ReplacedDelivery | null {
  const { state } = delivery;
  if (state.kind !== 'refused' || state.why.kind !== 'too_late') return null;
  return { old: { ...delivery, isReplaced: true }, new: anew(delivery, id, push, now) };
}

/** The owner sends it again. `null` when it arrived, is on its way, or another one took its place before. */
export function deliverAgain(delivery: Delivery, id: string, way: Way, now: number): ReplacedDelivery | null {
  if (!canBeReplaced(delivery, now)) return null;
  return { old: { ...delivery, isReplaced: true }, new: { ...anew(delivery, id, way, now), again: delivery.id } };
}

/** What the owner sees of it now. */
export function deliveryShown(delivery: Delivery, now: number): DeliveryShown {
  const { state } = delivery;
  switch (state.kind) {
    case 'waiting': return { kind: 'on_its_way' };
    case 'sending': return { kind: now < state.until ? 'on_its_way' : 'unknown' };
    case 'arrived': return { kind: 'arrived' };
    case 'refused': return { kind: 'refused', why: state.why };
  }
}

/** The id of the message on the platform, when that told one. */
export function arrivedAs(delivery: Delivery): string | null {
  return delivery.state.kind === 'arrived' ? delivery.state.message : null;
}

/** It can still use its route. */
export function isOnRoute(delivery: Delivery): boolean {
  return delivery.state.kind === 'waiting' || (delivery.state.kind === 'sending' && !delivery.isReplaced);
}

/** The time of its next attempt has come. */
export function isDue(delivery: Delivery, now: number): boolean {
  const at = waitsUntil(delivery);
  return at !== null && at <= now;
}

/** The next attempt. It has until this time. */
export function sendingUntil(delivery: Delivery, until: number): Delivery {
  return { ...delivery, attempts: delivery.attempts + 1, state: { kind: 'sending', until } };
}

/** Nobody sends this attempt any more, and it may have arrived. `null` when that is no news. */
export function sendUnclear(delivery: Delivery, attempt: number, now: number): Delivery | null {
  const { state } = delivery;
  const isIt = state.kind === 'sending' && state.until > now && delivery.attempts === attempt;
  return isIt ? { ...delivery, state: { kind: 'sending', until: now } } : null;
}

/**
 * An attempt has ended. `null` when it does not count any more: an echo was faster, another attempt runs, or the
 * owner sent the message again.
 */
export function sendEnded(delivery: Delivery, attempt: number, end: SendEnd, now: number): Delivery | null {
  if (delivery.state.kind !== 'sending' || delivery.attempts !== attempt) return null;
  if (end.kind === 'arrived') return { ...delivery, state: { kind: 'arrived', message: end.message } };
  // The new one is on its way.
  if (delivery.isReplaced) return null;
  const { again, why } = afterFailure(end.why);
  const pause = again === null ? null : Math.max(again, PAUSE_MS * 2 ** (attempt - 1));
  const isRepeated = pause !== null && attempt < ATTEMPTS_MAX && pause <= PAUSE_MAX_MS;
  return { ...delivery, state: isRepeated ? { kind: 'waiting', at: now + pause } : { kind: 'refused', why } };
}

/** After how long to try again, and why the message did not arrive when nobody does. */
function afterFailure(failure: SendFailure): { readonly again: number | null; readonly why: WhyNotSent } {
  switch (failure.kind) {
    case 'platform': return { again: failure.again, why: { kind: 'platform', code: failure.code, words: failure.words } };
    case 'not_there': return { again: 0, why: { kind: 'lost' } };
    case 'no_route': return { again: null, why: { kind: failure.why } };
  }
}

/** The platform shows the message. `null` when it cannot be this one, or when that is no news. */
export function echoed(delivery: Delivery, message: string): Delivery | null {
  return canBeThere(delivery) ? { ...delivery, state: { kind: 'arrived', message } } : null;
}

function canBeThere({ state, attempts }: Delivery): boolean {
  switch (state.kind) {
    case 'waiting': return attempts > 0;
    case 'sending': return true;
    case 'arrived': return state.message === null;
    case 'refused': return false;
  }
}

/** Its way is closed. Only one that waits finds that out. */
export function routeClosed(delivery: Delivery, why: NoRoute): Delivery {
  return { ...delivery, state: { kind: 'refused', why: { kind: why } } };
}

/** The owner can send it again: it did not arrive, or nobody knows. */
export function canBeReplaced(delivery: Delivery, now: number): boolean {
  const from = canBeReplacedFrom(delivery);
  return from !== null && from <= now;
}

/** From when {@link canBeReplaced} says so, if nothing changes until then. */
export function canBeReplacedFrom({ state, isReplaced, createdAt }: Delivery): number | null {
  if (isReplaced) return null;
  switch (state.kind) {
    case 'refused': return createdAt;
    case 'sending': return state.until;
    case 'waiting':
    case 'arrived': return null;
  }
}

/** Whether it is known what became of it. */
export function isSettled(delivery: Delivery): boolean {
  return delivery.state.kind === 'arrived' || delivery.state.kind === 'refused';
}

/** The time of its first or next attempt, while it waits for that. */
export function waitsUntil(delivery: Delivery): number | null {
  return delivery.state.kind === 'waiting' ? delivery.state.at : null;
}
