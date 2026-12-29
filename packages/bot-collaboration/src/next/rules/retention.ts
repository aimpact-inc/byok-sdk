/**
 * What a Bot forgets, and when.
 *
 * What the owner wrote or saw stays: messages, turns, cards, questions and how each of them ended. Only the
 * answer to a request goes. Its key stays for ever, so a repetition never acts again.
 */
import type { TurnId } from '../ids.js';
import type { Reply } from './decision.js';
import type { TurnEnd } from './turn.js';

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

/** What stays of a request that is carried out now. */
export function newReceipt(key: string, digest: string, reply: Reply, now: number): Receipt {
  return { key, answer: { digest, reply, at: now, lookAt: now + RECEIPT_KEEP_MS } };
}

/** The turn whose end {@link forgetReceipt} needs. */
export function receiptTurn(receipt: Receipt): TurnId | null {
  const reply = receipt.answer?.reply;
  return reply?.kind === 'turn' ? reply.turn : null;
}

/**
 * This receipt without its answer, or with a later time to look again. `null` when it is not time yet.
 *
 * An answer stays for `keepMs` after the request and after the end of its turn. `keepMs` is {@link RECEIPT_KEEP_MS} or
 * longer, and `end` is that of {@link receiptTurn}.
 */
export function forgetReceipt(receipt: Receipt, end: TurnEnd | null, keepMs: number, now: number): Receipt | null {
  const { key, answer } = receipt;
  if (answer === null || answer.lookAt > now) return null;
  const turn = receiptTurn(receipt);
  const until = turn === null ? answer.at + keepMs
    : end?.turn === turn ? Math.max(answer.at, end.at) + keepMs
      // It waits or runs, and nobody knows for how long.
      : now + RECEIPT_KEEP_MS;
  return { key, answer: until > now ? { ...answer, lookAt: until } : null };
}
