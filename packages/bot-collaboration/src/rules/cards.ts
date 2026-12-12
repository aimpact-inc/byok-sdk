import { hash } from '@byok-sdk/server/execution-core/canonical';
import { addTurn, json, type Card, type CardRunEnd, type Json, type Publish, type TurnsState } from './turn.js';

// The confirmation card steps of a Host sync (#793 S5). L runs them in its sync; H runs them in each sync round.

/** Passive expiry: a pending card expires at its `expiresAt`. */
export function expireCard(card: Card, now: number): void {
  if (card.state === 'pending' && now >= card.expiresAt) card.state = 'expired';
}
/** Runs before the Turn steps, so a ContextPack frozen in the same sync shows each expiry. */
export function expireCards(state: { readonly cards: Readonly<Record<string, Card>> }, now: number): void {
  for (const card of Object.values(state.cards)) expireCard(card, now);
}
/**
 * The error of a card whose connector run ended with no settle (ADR-058 D4): its run deadline passed, the owner cancelled it,
 * the Host restarted, or `start` outlasted its timeout. The effect may have happened, so the card fails, the connector is never
 * started again, and a later settle is refused. `Card.runEnd` says which.
 */
export const CONNECTOR_OUTCOME_UNKNOWN = 'Connector run ended with no settle; external outcome is unknown';
/** The error of a confirmed card that the owner cancelled before its connector started. Nothing ran. */
export const CARD_CANCELLED_BEFORE_START = 'Cancelled by the owner before the connector started';
/** The bounds of `ConfirmableSpec.runDeadlineMs`: 1 s to 15 min. */
export const RUN_DEADLINE_MIN_MS = 1_000;
export const RUN_DEADLINE_MAX_MS = 900_000;
const settled = (card: Card): boolean => card.result !== undefined || card.error !== undefined;
/** A confirmed card waits for its one connector `start` until it has a run or an outcome. */
export function cardCallDue(card: Card): boolean {
  return card.state === 'confirmed' && !card.run && !settled(card);
}
/** A started card runs until it has an outcome: a settle, a cancel, a restart or its deadline. */
export function cardRunning(card: Card): boolean {
  return card.state === 'confirmed' && !!card.run && !settled(card);
}
/** Claims the card's one `start`, in the transaction before the call. The deadline counts from the claim. */
export function startCardRun(card: Card, now: number, runDeadlineMs: number): void {
  if (!cardCallDue(card)) throw new Error('The card is not due for its connector start');
  card.run = { deadlineAt: now + runDeadlineMs };
}
/** Ends a running card with `CONNECTOR_OUTCOME_UNKNOWN`. */
export function endCardRun(card: Card, end: CardRunEnd): void {
  settleCardCall(card, { error: new Error(CONNECTOR_OUTCOME_UNKNOWN) });
  card.runEnd = end;
}
/** Runs in the sync head beside `expireCards`: a running card whose deadline has come ends with the unknown outcome. */
export function expireCardRuns(state: { readonly cards: Readonly<Record<string, Card>> }, now: number): void {
  for (const card of Object.values(state.cards)) if (cardRunning(card) && now >= card.run!.deadlineAt) endCardRun(card, 'deadline');
}
/** What a connector reports at the end of a run: a JSON result, or an error. */
export type CardSettle = { result: Json } | { error: string };
/** `card_not_running`: unknown card, a card that never started, or one that already has its outcome (a late settle). */
export type CardSettleResult = { outcome: 'settled' } | { outcome: 'refused'; reasonCode: 'card_not_running'; reason: string };
/**
 * The Host `settleCard` step (ADR-058 D4). A running card takes the outcome. A settle at or after the deadline first ends the
 * card as `deadline`, so it is refused as late, whether or not the sync has expired the run yet.
 */
export function settleCardRun(card: Card | undefined, outcome: CardSettle, now: number): CardSettleResult {
  if (card && cardRunning(card) && now >= card.run!.deadlineAt) endCardRun(card, 'deadline');
  if (!card || !cardRunning(card)) return { outcome: 'refused', reasonCode: 'card_not_running', reason: card?.runEnd
    ? `The card run already ended (${card.runEnd})` : card && settled(card) ? 'The card already has its outcome' : 'The card is not running' };
  settleCardCall(card, 'error' in outcome ? { error: outcome.error } : { result: outcome.result });
  return { outcome: 'settled' };
}
/**
 * The owner `cancel_card` step (ADR-058 D4). A running card ends as `cancelled` with the unknown outcome; the Host aborts its
 * start signal and a later settle is refused. A confirmed card that never started fails with `CARD_CANCELLED_BEFORE_START`.
 * Returns false for any other card, a card whose run deadline has come among them (it ends as `deadline`).
 */
export function cancelCardRun(card: Card | undefined, now: number): boolean {
  if (card && cardRunning(card) && now >= card.run!.deadlineAt) endCardRun(card, 'deadline');
  if (card && cardRunning(card)) { endCardRun(card, 'cancelled'); return true; }
  if (card && cardCallDue(card)) { settleCardCall(card, { error: new Error(CARD_CANCELLED_BEFORE_START) }); return true; }
  return false;
}
/**
 * Writes the outcome of a card: the result, or the error cut to 1024 characters, and the conclusion. A result that is not
 * JSON is an error. The next sync's `reportCardDecisions` reports the card.
 */
export function settleCardCall(card: Card, outcome: { result: unknown } | { error: unknown }): void {
  let result: Json | undefined, error: string | undefined;
  if ('error' in outcome) error = errorText(outcome.error);
  else try { result = json(outcome.result); } catch (cause) { error = errorText(cause); }
  if (error !== undefined) card.error = error; else card.result = result!;
  card.conclusion = error === undefined ? 'succeeded' : 'failed';
}
const errorText = (cause: unknown): string => String(cause instanceof Error ? cause.message : cause).slice(0, 1024);
/**
 * Runs after the Turn steps. A decided card is projected once as `card:<id>:<state>`; a confirmed card waits for its
 * result or error. A confirmed or rejected card then gets its `action_result` Turn under the root of the Turn that made it.
 */
export function reportCardDecisions(state: TurnsState & { readonly cards: Readonly<Record<string, Card>> }, publish: Publish): void {
  for (const card of Object.values(state.cards)) {
    if (card.state !== 'pending' && (card.state !== 'confirmed' || settled(card))) {
      if (!card.decisionReported) {
        publish(`card:${card.id}:${card.state}`, json(card));
        card.decisionReported = true;
      }
      // Passive expiry is visible in ContextPack. It cannot start a paid turn.
      if (card.state === 'expired' || card.threadClosed) continue;
      const origin = state.turns[card.turnId]!;
      // ADR-057 D4a: the result of a card whose thread is closed is recorded and starts no Turn, also after a reopen.
      if (state.threads[origin.threadId!]?.state === 'closed' && !state.turns[hash(['action_result', card.id])]) { card.threadClosed = true; continue; }
      addTurn(state, { id: hash(['action_result', card.id]), root: origin.root, source: 'action_result', botId: origin.botId, threadId: origin.threadId,
        request: JSON.stringify({ cardId: card.id, state: card.state, conclusion: card.conclusion, result: card.result, error: card.error, runEnd: card.runEnd }),
        authority: origin.authority ?? 'bot' });
    }
  }
}
