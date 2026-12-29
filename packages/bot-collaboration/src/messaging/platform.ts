/** What the adapter of a chat platform does for the Host. */
import type { TenantId } from '@byok-sdk/kernel';
import type { Content } from '../rules/index.js';

/** The adapter of the chat platforms. It verifies and translates, and the Host decides. */
export interface Platform {
  /**
   * Sends one message. Whoever is not sure whether it arrived says `unknown`, and an error says the same. The Host never
   * repeats a call that ended this way before {@link find} said that the message is not there.
   */
  send(message: Outgoing): Promise<Sent>;
  /**
   * Whether the platform has the delivery with this id. The answer has to be certain: after `not_there` the message is
   * sent again. It is asked at once after a {@link send} without a clear answer, so what that call sent can still be on its
   * way. `unknown` is right as long as it may arrive, and for a platform that cannot tell.
   */
  find(tenant: TenantId, platform: string, delivery: string): Promise<Found>;
}

export interface Outgoing {
  readonly tenant: TenantId;
  /**
   * The same in every attempt, so it can be the idempotency key of the platform. It is unique in its tenant: an adapter
   * that sends for several tenants with one account puts the tenant into the key too.
   */
  readonly delivery: string;
  readonly platform: string;
  readonly to: To;
  readonly content: Content;
  /** The time for this message is over. Nothing may be sent any more, because somebody looks for it already. */
  readonly signal: AbortSignal;
}

export type To =
  /** An answer to this message of the platform. `token` is the secret that came with it. */
  | { readonly kind: 'reply'; readonly message: string; readonly token: string }
  /** The address where the owner allowed messages. */
  | { readonly kind: 'push'; readonly target: string };

export type Sent =
  /** `message` is the id of the message on the platform, or `null` when that tells none. */
  | { readonly kind: 'taken'; readonly message: string | null }
  /** The platform certainly did not take it, and what was sent cannot arrive later. */
  | {
    readonly kind: 'refused';
    readonly code: string;
    /** Why, and what the owner can do, in words for him. */
    readonly words: string;
    /** After how many milliseconds to try again at the earliest, as a whole number. `null`: it is no use. */
    readonly again: number | null;
  }
  /** It may have arrived. The reason is for whoever looks into a problem. */
  | { readonly kind: 'unknown'; readonly why: string };

export type Found = 'there' | 'not_there' | 'unknown';

/**
 * Milliseconds from an adapter, as the store can keep them: a whole number that is not negative. What is no number becomes
 * 0, so a pause gets the length that the Host chooses, and the time for an answer is over.
 */
export function wholeMs(ms: number, round: (ms: number) => number): number {
  return Math.min(Math.max(round(ms) || 0, 0), Number.MAX_SAFE_INTEGER);
}
