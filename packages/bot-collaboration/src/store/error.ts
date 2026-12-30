import { type Refusal, Refused, refusalText } from '../rules/index.js';

const MESSAGES = {
  not_found: 'there is no such row',
  id_taken: 'the new id is already used for something else',
  outdated: 'a row changed that the caller had read',
  too_many: 'the Bot has enough routines',
} as const;

/**
 * Why a command wrote nothing.
 * - `not_found`: the tenant has nothing with this id.
 * - `id_taken`: a new id is in use already.
 * - `outdated`: a row in `Call.basis` changed. The caller reads it again, and decides again.
 * - `too_many`: the Bot has as many routines that have not ended as it can have.
 * - `refused`: a rule does not allow it. {@link BotError.refusal} says which one.
 */
export type BotErrorCode = keyof typeof MESSAGES | 'refused';

export class BotError extends Error {
  readonly code: BotErrorCode;
  /** `null` unless the code is `refused`. */
  readonly refusal: Refusal | null;

  constructor(why: keyof typeof MESSAGES | { readonly refusal: Refusal }) {
    super(typeof why === 'string' ? MESSAGES[why] : refusalText(why.refusal));
    this.name = 'BotError';
    this.code = typeof why === 'string' ? why : 'refused';
    this.refusal = typeof why === 'string' ? null : why.refusal;
  }
}

/** What the rules refuse, as an error of the store. Any other error comes back as it is. */
export function toBotError(error: unknown): unknown {
  return error instanceof Refused ? new BotError({ refusal: error.refusal }) : error;
}
