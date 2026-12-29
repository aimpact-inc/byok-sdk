/** Talks over a chat platform: who is heard, what the owner is told, and one message on its way out. */
import type { BotId, CardId, PersonId, QuestionId, ThreadId, TurnId } from '../ids.js';
import type { Block } from './thread.js';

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
  /** The owner sent it again. What becomes of this one is history. */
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
