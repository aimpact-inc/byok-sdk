import { expect, it } from 'vitest';
import { turnId } from '../ids.js';
import type { Reply } from './decision.js';
import { RECEIPT_KEEP_MS, forgetReceipt, newReceipt } from './retention.js';
import type { TurnEnd } from './turn.js';

const WEEK = RECEIPT_KEEP_MS;
const DONE: Reply = { kind: 'done' };
const TURN: Reply = { kind: 'turn', turn: turnId('turn') };
const end = (at: number, turn = 'turn'): TurnEnd => ({ turn: turnId(turn), at, ending: { kind: 'cancelled' }, claimed: false, refused: [], memoryChanged: [] });

it.each<[string, Reply, TurnEnd | null, number, number, number | 'forgotten' | 'too early']>([
  ['nothing before a week', DONE, null, WEEK, WEEK - 1, 'too early'],
  ['a request after a week', DONE, null, WEEK, WEEK, 'forgotten'],
  ['nothing before the time of the product', DONE, null, 2 * WEEK, WEEK, 2 * WEEK],
  ['a turn a week after its end', TURN, end(5), WEEK, WEEK + 5, 'forgotten'],
  ['nothing before that', TURN, end(5), WEEK, WEEK, WEEK + 5],
  // Nobody knows how long a turn waits.
  ['no turn that has not ended', TURN, null, 2 * WEEK, WEEK, 2 * WEEK],
  ['no turn by the end of another', TURN, end(5, 'other'), WEEK, 3 * WEEK, 4 * WEEK],
])('forgets %s', (_, reply, ended, keepMs, now, expected) => {
  const receipt = newReceipt('key', 'digest', reply, 0);
  const next = forgetReceipt(receipt, ended, keepMs, now);
  if (expected === 'too early') expect(next).toBeNull();
  else expect(next).toEqual({ key: 'key', answer: expected === 'forgotten' ? null : { ...receipt.answer, lookAt: expected } });
});
