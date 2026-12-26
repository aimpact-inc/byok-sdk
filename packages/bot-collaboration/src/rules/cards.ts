import { hash } from '@byok-sdk/server/execution-core/canonical';
import {
  addTurn,
  json,
  type Card,
  type CardOutcome,
  type CardRunEnd,
  type Json,
  type Publish,
  type TurnsState,
} from './turn.js';
import {
  confirmableActionDigest,
  isValidActionDigest,
  isValidStandingRuleTarget,
  NO_ACCOUNT_TARGET,
  sameStandingRuleTarget,
  verifyApprovedStandingRule,
  type MatchStandingRule,
  type StandingRulesState,
} from './standing-rules.js';
import type { ConfirmableSpec } from './schema.js';
import { botStoppedSince, inactive } from './team.js';

// Confirmation card rules (#793 S5, #3524 Step 4b):
// - Correction #13: every card terminal write (`settleCardRun`, `cancelCardRun`, `decide('rejected')`, `endCardRun`,
//   approval expiry) emits its projection AND creates its `action_result` Turn in ONE commit (`decisionReported` removed!).
// - Settled #7: 24h `Approved` start deadline (`CARD_APPROVAL_START_MS`) -> ends `not_run` (`too_late`).
// - Settled #13: `Unknown` outcome accepts FIRST later `find` result (`recordCardLaterOutcome`) without spawning a new Turn,
//   or ends `not_found_out` after 24h (`CARD_UNKNOWN_FIND_MS`).

/** 24h deadline for an approved card to start before ending `not_run` (`too_late`, Settled #7). */
export const CARD_APPROVAL_START_MS = 24 * 60 * 60 * 1000;
/** 24h window to learn the outcome of an `unknown` card via `find` before `not_found_out` (Settled #13). */
export const CARD_UNKNOWN_FIND_MS = 24 * 60 * 60 * 1000;

/**
 * The error of a card whose connector run ended with no settle (ADR-058 D4): its run deadline passed, the owner cancelled it,
 * the Host restarted, or `start` outlasted its timeout. The effect may have happened, so the card fails, the connector is never
 * started again, and a later settle is refused unless recording a late `find` outcome on an `unknown` card (Settled #13).
 */
export const CONNECTOR_OUTCOME_UNKNOWN = 'Connector run ended with no settle; external outcome is unknown';
/** The error of a confirmed card that the owner cancelled before its connector started. Nothing ran. */
export const CARD_CANCELLED_BEFORE_START = 'Cancelled by the owner before the connector started';
/** The error of an approved card that was not started within 24 hours (Settled #7). */
export const CARD_APPROVAL_EXPIRED = 'Approved card did not start within 24 hours; action did not run';
/** The bounds of `ConfirmableSpec.runDeadlineMs`: 1 s to 15 min. */
export const RUN_DEADLINE_MIN_MS = 1_000;
export const RUN_DEADLINE_MAX_MS = 900_000;

const settled = (card: Card): boolean => card.result !== undefined || card.error !== undefined || card.outcome !== undefined;

export type CardReportState = TurnsState & { readonly cards: Readonly<Record<string, Card>> };

export interface CardClaimValidationState extends CardReportState, StandingRulesState {
  readonly team: {
    readonly bots: Readonly<Record<string, {
      readonly archived: boolean;
      readonly participation?: 'suspended';
      readonly stoppedAt?: number;
      readonly stopEpoch?: number;
    }>>;
  };
}
export interface CardClaimValidationOptions {
  readonly owner?: string;
  /**
   * Optional restrictive Host filter invoked only after the card's exact approving stored rule
   * (`card.confirmedRuleId`) passes canonical validation; claim requires the filter to return that exact rule id.
   */
  readonly matchStandingRule?: MatchStandingRule;
}
export type CardClaimValidation =
  | { readonly ok: true; readonly runDeadlineMs: number }
  | { readonly ok: false; readonly reason: Extract<CardOutcome, { kind: 'not_run' }>['reason']; readonly error: string };

/** Shared approval timestamp validator (`GK4B3-012` / `GK4B4-009`): finite, non-negative, and not in the future. */
function isValidApprovalTimestamp(decidedAt: unknown, now: number): decidedAt is number {
  return typeof decidedAt === 'number' && Number.isFinite(decidedAt) && decidedAt >= 0 && decidedAt <= now;
}

/**
 * Shared B-2 `Card::Start` claim authorization check (single source of truth for L and H):
 * enforces live Bot standing, open thread, 24h approval window (Settled #7), live offer + contract digest (Settled #8),
 * account target match (Settled #12), and live standing-rule validity for rule-confirmed cards.
 */
export function validateCardClaim(
  state: CardClaimValidationState,
  card: Card,
  spec: ConfirmableSpec | undefined,
  now: number,
  options?: CardClaimValidationOptions,
): CardClaimValidation {
  const origin = state.turns[card.turnId];
  if (!origin) return { ok: false, reason: 'bot_stopped', error: 'Card origin turn not found' };
  const bot = state.team.bots[origin.botId];
  if (inactive(bot)) return { ok: false, reason: 'bot_stopped', error: 'Bot is archived or suspended' };
  if (state.threads[origin.threadId]?.state === 'closed') {
    return { ok: false, reason: 'thread_closed', error: 'The card thread is closed' };
  }
  // GK4B2-011 / GK4B3-012: require finite, non-negative, non-future approval timestamp before window or stop checks.
  if (!isValidApprovalTimestamp(card.decidedAt, now)) {
    return { ok: false, reason: 'contract_changed', error: `Card ${card.id} has an invalid approval timestamp` };
  }
  // GK4B2-010: pre-stop approvals cannot start even after the Bot resumes.
  if (botStoppedSince(bot, card.decidedAt, card.botEpoch) || botStoppedSince(bot, origin.createdAt, origin.botEpoch)) {
    return { ok: false, reason: 'bot_stopped', error: 'Bot stopped after card approval' };
  }
  if (now >= card.decidedAt + CARD_APPROVAL_START_MS) {
    return { ok: false, reason: 'too_late', error: CARD_APPROVAL_EXPIRED };
  }
  if (!spec) {
    return { ok: false, reason: 'not_offered', error: `The Host no longer offers ${card.action.action}` };
  }
  // GK4B2-011 / GK4B3-012 / GK4B5-004: validate frozen contract digest and target shape before rule-key derivation or comparison.
  if (!isValidActionDigest(card.actionDigest) || !isValidStandingRuleTarget(card.target)) {
    return { ok: false, reason: 'contract_changed', error: `Card ${card.id} is missing a valid frozen contract digest or target` };
  }
  const liveDigest = confirmableActionDigest(spec);
  if (!isValidActionDigest(liveDigest) || card.actionDigest !== liveDigest) {
    return { ok: false, reason: 'contract_changed', error: `Contract changed for ${card.action.action}; re-approval required` };
  }
  const liveTarget = spec.target === undefined ? NO_ACCOUNT_TARGET : spec.target;
  if (!isValidStandingRuleTarget(liveTarget) || !sameStandingRuleTarget(card.target, liveTarget)) {
    return { ok: false, reason: 'contract_changed', error: `Account target changed for ${card.action.action}; re-approval required` };
  }
  if (card.confirmedBy === 'rule') {
    const activeRuleId = verifyApprovedStandingRule(state, {
      confirmedRuleId: card.confirmedRuleId,
      owner: options?.owner ?? 'owner',
      botId: origin.botId,
      action: card.action.action,
      actionDigest: card.actionDigest,
      target: card.target,
      ...(options?.matchStandingRule ? { matchStandingRule: options.matchStandingRule } : {}),
    });
    if (activeRuleId === undefined) {
      return { ok: false, reason: 'rule_revoked', error: 'Standing rule is no longer active' };
    }
  }
  return { ok: true, runDeadlineMs: spec.runDeadlineMs };
}

/**
 * Single-commit card conclusion helper (Correction #13): publishes the decided card projection once AND
 * creates its `action_result` Turn in the SAME transaction (no `decisionReported` flag or delayed scan!).
 */
export function recordCardResultTurn(
  state: CardReportState,
  card: Card,
  publish?: Publish,
  options?: { readonly silent?: boolean },
): void {
  if (card.state === 'pending') return;
  if (card.state === 'confirmed' && !settled(card)) return;
  publish?.(`card:${card.id}:${card.state}`, json(card));
  // Passive expiry or pre-stop silent end never creates a paid Turn.
  if (card.state === 'expired' || card.threadClosed || options?.silent) return;
  const origin = state.turns[card.turnId];
  if (!origin) return;
  // GK4B2-010: settling a pre-stop card after suspend/resume keeps the outcome & projection but spawns no paid Turn.
  const ownerBot = state.team?.bots?.[origin.botId] as { readonly stoppedAt?: number; readonly stopEpoch?: number } | undefined;
  if (botStoppedSince(ownerBot, card.decidedAt, card.botEpoch) || botStoppedSince(ownerBot, origin.createdAt, origin.botEpoch)) {
    return;
  }
  const turnId = hash(['action_result', card.id]);
  if (Object.hasOwn(state.turns, turnId)) return;
  // ADR-057 D4a: the result of a card whose thread is closed is recorded and starts no Turn, also after a reopen.
  if (state.threads[origin.threadId]?.state === 'closed') {
    card.threadClosed = true;
    return;
  }
  addTurn(state, {
    id: turnId,
    root: origin.root,
    source: 'action_result',
    botId: origin.botId,
    threadId: origin.threadId,
    request: JSON.stringify({
      cardId: card.id,
      state: card.state,
      conclusion: card.conclusion,
      result: card.result,
      error: card.error,
      runEnd: card.runEnd,
    }),
    authority: origin.authority ?? 'bot',
  });
}

/** Passive expiry: a pending card expires at its `expiresAt`, or an approved card expires 24h after `decidedAt` (Settled #7). */
export function expireCard(card: Card, now: number, state?: CardReportState, publish?: Publish): void {
  if (card.state === 'pending' && now >= card.expiresAt) {
    card.state = 'expired';
    publish?.(`card:${card.id}:expired`, json(card));
    return;
  }
  // GK4B4-009: apply passive `too_late` only to valid approval timestamps; invalid timestamps settle as `contract_changed` on claim.
  if (cardCallDue(card) && isValidApprovalTimestamp(card.decidedAt, now) && now >= card.decidedAt + CARD_APPROVAL_START_MS) {
    settleCardCall(card, { error: new Error(CARD_APPROVAL_EXPIRED) });
    card.outcome = { kind: 'not_run', reason: 'too_late', error: CARD_APPROVAL_EXPIRED };
    if (state) recordCardResultTurn(state, card, publish);
  }
}

/** Runs before the Turn steps, so a ContextPack frozen in the same sync shows each expiry. */
export function expireCards(
  state: { readonly cards: Readonly<Record<string, Card>> } & Partial<TurnsState>,
  now: number,
  publish?: Publish,
): void {
  const reportState = state.turns && state.threads && state.budgets ? (state as CardReportState) : undefined;
  for (const card of Object.values(state.cards)) expireCard(card, now, reportState, publish);
}

/** A confirmed card waits for its one connector `start` until it has a run or an outcome. */
export function cardCallDue(card: Card): boolean {
  return card.state === 'confirmed' && !card.run && !settled(card);
}
/** A started card runs until it has an outcome: a settle, a cancel, a restart or its deadline. */
export function cardRunning(card: Card): boolean {
  return card.state === 'confirmed' && !!card.run && !settled(card);
}
/** Claims the card's one `start`, in the transaction before the call. The deadline counts from the claim. */
export function startCardRun(card: Card, now: number, runDeadlineMs: number, claimId?: string): void {
  if (!cardCallDue(card)) throw new Error('The card is not due for its connector start');
  card.run = { deadlineAt: now + runDeadlineMs, ...(claimId === undefined ? {} : { claimId }) };
}
/** Ends a running card with `CONNECTOR_OUTCOME_UNKNOWN` and creates its `action_result` Turn in the same commit when `state` is passed. */
export function endCardRun(card: Card, end: CardRunEnd, now = 0, state?: CardReportState, publish?: Publish): void {
  settleCardCall(card, { error: new Error(CONNECTOR_OUTCOME_UNKNOWN) });
  card.runEnd = end;
  card.outcome = { kind: 'unknown', end, at: now, later: { kind: 'open' } };
  if (state) recordCardResultTurn(state, card, publish);
}
/** Runs in the sync head beside `expireCards`: a running card whose deadline has come ends with the unknown outcome. */
export function expireCardRuns(
  state: { readonly cards: Readonly<Record<string, Card>> } & Partial<TurnsState>,
  now: number,
  publish?: Publish,
): void {
  const reportState = state.turns && state.threads && state.budgets ? (state as CardReportState) : undefined;
  for (const card of Object.values(state.cards)) {
    if (cardRunning(card) && now >= card.run!.deadlineAt) endCardRun(card, 'deadline', now, reportState, publish);
  }
}

/** Settled #13: after 24h, closes an open `unknown` card as `not_found_out`. Never spawns a new Turn. */
export function expireUnknownCards(state: { readonly cards: Readonly<Record<string, Card>> }, now: number): number {
  let closed = 0;
  for (const card of Object.values(state.cards)) {
    if (card.outcome?.kind === 'unknown' && card.outcome.later.kind === 'open' && now >= card.outcome.at + CARD_UNKNOWN_FIND_MS) {
      card.outcome = { ...card.outcome, later: { kind: 'not_found_out', at: now } };
      closed += 1;
    }
  }
  return closed;
}

/**
 * Settled #13: records the FIRST late `find` outcome for a card that ended with `unknown`.
 * Spawns NO new Turn and ignores any subsequent discovery once known or `not_found_out`.
 */
export function recordCardLaterOutcome(card: Card | undefined, outcome: CardSettle, now: number): boolean {
  if (!card || card.outcome?.kind !== 'unknown' || card.outcome.later.kind !== 'open') return false;
  // GK4B2-018: at or beyond the 24h cutoff, close as not_found_out and reject the late result without creating a turn.
  if (now >= card.outcome.at + CARD_UNKNOWN_FIND_MS) {
    card.outcome = { ...card.outcome, later: { kind: 'not_found_out', at: now } };
    return false;
  }
  if ('error' in outcome) {
    card.outcome = {
      ...card.outcome,
      later: { kind: 'learned', at: now, error: errorText(outcome.error) },
    };
  } else {
    try {
      card.outcome = {
        ...card.outcome,
        later: { kind: 'learned', at: now, result: json(outcome.result) },
      };
    } catch (cause) {
      card.outcome = {
        ...card.outcome,
        later: { kind: 'learned', at: now, error: errorText(cause) },
      };
    }
  }
  return true;
}

/** What a connector reports at the end of a run: a JSON result, or an error. */
export type CardSettle = { result: Json } | { error: string };
/** `card_not_running`: unknown card, a card that never started, or one that already has its outcome (a late settle). */
export type CardSettleResult = { outcome: 'settled' } | { outcome: 'refused'; reasonCode: 'card_not_running'; reason: string };

/**
 * The Host `settleCard` step (ADR-058 D4 + Correction #13). A running card takes the outcome AND creates its
 * `action_result` Turn in ONE commit when `state` is provided. A settle at or after the deadline first ends the
 * card as `deadline`, so it is refused as late, whether or not the sync has expired the run yet.
 */
export function settleCardRun(
  card: Card | undefined,
  outcome: CardSettle,
  now: number,
  state?: CardReportState,
  publish?: Publish,
): CardSettleResult {
  if (card && cardRunning(card) && now >= card.run!.deadlineAt) endCardRun(card, 'deadline', now, state, publish);
  if (!card || !cardRunning(card)) {
    return {
      outcome: 'refused',
      reasonCode: 'card_not_running',
      reason: card?.runEnd
        ? `The card run already ended (${card.runEnd})`
        : card && settled(card)
          ? 'The card already has its outcome'
          : 'The card is not running',
    };
  }
  settleCardCall(card, 'error' in outcome ? { error: outcome.error } : { result: outcome.result });
  if (state) recordCardResultTurn(state, card, publish);
  return { outcome: 'settled' };
}

/**
 * The owner `cancel_card` step (ADR-058 D4 + Correction #13). A running card ends as `cancelled` with the unknown outcome;
 * a confirmed card that never started fails with `CARD_CANCELLED_BEFORE_START` (`not_run`). Creates the `action_result`
 * Turn in the SAME commit when `state` is provided!
 */
export function cancelCardRun(
  card: Card | undefined,
  now: number,
  state?: CardReportState,
  publish?: Publish,
): boolean {
  if (card && cardRunning(card) && now >= card.run!.deadlineAt) endCardRun(card, 'deadline', now, state, publish);
  if (card && cardRunning(card)) {
    endCardRun(card, 'cancelled', now, state, publish);
    return true;
  }
  if (card && cardCallDue(card)) {
    settleCardCall(card, { error: new Error(CARD_CANCELLED_BEFORE_START) });
    card.outcome = { kind: 'not_run', reason: 'cancelled', error: CARD_CANCELLED_BEFORE_START };
    if (state) recordCardResultTurn(state, card, publish);
    return true;
  }
  return false;
}

/**
 * Writes the outcome of a card: the result, or the error cut to 1024 characters, and the conclusion + sum-type `outcome`.
 * A result that is not JSON is an error. When `state` is supplied, emits the card projection and creates its
 * `action_result` Turn in the SAME commit (Correction #13).
 */
export function settleCardCall(
  card: Card,
  outcome: { result: unknown } | { error: unknown },
  state?: CardReportState,
  publish?: Publish,
): void {
  let result: Json | undefined;
  let error: string | undefined;
  if ('error' in outcome) error = errorText(outcome.error);
  else {
    try { result = json(outcome.result); } catch (cause) { error = errorText(cause); }
  }
  if (error !== undefined) {
    card.error = error;
    card.outcome = { kind: 'failed', error };
  } else {
    card.result = result!;
    card.outcome = { kind: 'done', result: result! };
  }
  card.conclusion = error === undefined ? 'succeeded' : 'failed';
  if (state) recordCardResultTurn(state, card, publish);
}
const errorText = (cause: unknown): string => String(cause instanceof Error ? cause.message : cause).slice(0, 1024);
