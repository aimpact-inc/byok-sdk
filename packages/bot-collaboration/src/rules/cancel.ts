import type { IntentRows, Turn } from './turn.js';

/**
 * Pure cancel answer rules for Bot Turns and Host intents (#1405).
 * `cancelled` confirms the cancel committed, not necessarily its settlement.
 * Replays that return `cancel_pending` or `already_settled` write nothing and send no cancel.
 */
export type CancelOutcome = 'cancelled' | 'cancel_pending' | 'already_settled';
export interface TurnCancelResult { turnId: string; result: CancelOutcome; conclusion?: string }

/**
 * A refused intent key. `cancelHostIntent` (#1320): `unknown_intent` for a key with no Host intent, or `not_host_intent` for a
 * Bot Turn. `failStuckIntent` (#1405): `unknown_intent` for a key with no K4 intent, `already_settled`, or `not_stuck` for an
 * intent whose terminal K8 did not refuse. `cancelHostIntents` (#2003) also refuses `inflight`, and `rejected` lists every
 * refused key in input order. `key` and `code` name the first refusal.
 */
export class HostIntentError extends Error {
  readonly rejected: readonly { key: string; code: HostIntentError['code'] }[];
  constructor(readonly key: string, readonly code: 'unknown_intent' | 'not_host_intent' | 'already_settled' | 'not_stuck' | 'inflight', message: string,
    rejected: readonly { key: string; code: HostIntentError['code'] }[] = [{ key, code }]) {
    super(message); this.name = 'HostIntentError'; this.rejected = rejected;
  }
}

/**
 * `cancelled`: the intent was not submitted and its cancel committed. `conclusion` is optional: a `drainError` or
 * `wakePending` result can precede settlement, which waits for a later successful drain. Replay then returns
 * `already_settled` with the conclusion. `cancel_pending`: the SDK cancel was requested and K4 awaits its terminal;
 * `conclusion` is absent until settlement. `already_settled`: no cancel was sent; `conclusion` is the earlier one.
 */
export interface IntentCancelResult<C extends string> { key: string; result: CancelOutcome; conclusion?: C }

/**
 * The answer of a Host intent cancel that sends nothing, or `undefined` when the cancel goes to K4 (#1320). `intent` is the
 * open or settled intent of a key that has a Host intent record, or `undefined`. Refuses a Bot Turn key and an unknown key.
 */
export function hostIntentCancelAnswer<C extends string>(key: string, turn: boolean, intent: { conclusion?: C } | undefined):
  Omit<IntentCancelResult<C>, 'key'> | undefined {
  if (turn) throw new HostIntentError(key, 'not_host_intent', 'The key is a Bot Turn: use cancelTurn');
  if (!intent) throw new HostIntentError(key, 'unknown_intent', 'No Host intent has this key');
  return intent.conclusion ? { result: 'already_settled', conclusion: intent.conclusion } : undefined;
}

/**
 * The answer of a Turn cancel that writes nothing, or `undefined` when the cancel commits. It follows the `cancel_turn` rule:
 * an input names its batch, and an open batch commits its seal. A missing Turn commits, so the rule refuses it.
 * `intents` holds the K4 intent of the Turn that the cancel targets.
 */
export function turnCancelAnswer(
  state: { turns: Readonly<Record<string, Turn>>; inputs?: Record<string, { batchId: string }>; inputBatches?: Record<string, { id: string; state: string }> },
  intents: IntentRows,
  id: string,
): Omit<TurnCancelResult, 'turnId'> | undefined {
  const input = state.inputs?.[id], batch = input && state.inputBatches![input.batchId]!;
  if (batch?.state === 'open') return undefined;
  const target = batch ? batch.id : id, turn = state.turns[target], intent = intents.intent(target);
  if (!turn) return undefined;
  if (intent) return intent.conclusion ? { result: 'already_settled', conclusion: intent.conclusion } : intent.cancelReason ? { result: 'cancel_pending' } : undefined;
  return turn.conclusion ? { result: 'already_settled', conclusion: turn.conclusion } : undefined;
}
