/**
 * What a Bot forgets, and when.
 *
 * What the owner wrote or saw stays: messages, turns, cards, questions and how each of them ended. Only the
 * answer to a request goes. Its key stays for ever, so a repetition never acts again.
 */
import type { Reply } from './decision.js';

/** The shortest time that the answer to a request stays: whoever got no answer may ask again for days. */
export const RECEIPT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** What is left of a request that was carried out. */
export interface Receipt {
  readonly key: string;
  /** `null` when it is forgotten. */
  readonly answer: ReceiptAnswer | null;
}

export interface ReceiptAnswer {
  /** Of the request. */
  readonly digest: string;
  readonly reply: Reply;
  /** When the request was carried out. */
  readonly at: number;
  /** When to see whether it can be forgotten. */
  readonly lookAt: number;
}
