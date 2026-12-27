/**
 * Per-topic token budget rules and view shapes (#3049 item 9, ADR-0085).
 *
 * Every runtime in the SDK reports token counts on `TerminalInferenceUsage`, while none report USD cost on the wire.
 * Topic budgets therefore account in `'tokens'` across all runtimes.
 */
import { BridgeError } from '../../bridge/protocol.ts';
import type { TopicRow } from '../store/types.ts';

export const TOPIC_BUDGET_UNIT = 'tokens' as const;
/** Threshold ratio at which a topic enters `needs_you` with reason `budget` (80 % = 4 / 5). */
export const TOPIC_BUDGET_WARN_NUMERATOR = 4;
export const TOPIC_BUDGET_WARN_DENOMINATOR = 5;

export interface TopicBudget {
  readonly limit: number;
  readonly spent: number;
  readonly unit: typeof TOPIC_BUDGET_UNIT;
}

/** Why a topic itself needs the owner (beyond an individual worker's thread status). */
export type TopicReason = { readonly kind: 'budget' };

/** One topic needing owner action (e.g. spend >= 80 % of its budget), projected onto `board.view` for the overview inbox. */
export interface TopicNeedsYou {
  readonly topicId: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly title: string;
  readonly reason: TopicReason;
  readonly budget: TopicBudget;
  readonly at: number;
}

/** Validates `topic.setBudget` params: `{ topicId: non-empty string, budget: positive safe integer | null }`. */
export function budgetParams(params: unknown): { topicId: string; budget: number | null } {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new BridgeError('invalid_params', 'topic.setBudget needs an object');
  }
  const value = params as Record<string, unknown>;
  if (typeof value.topicId !== 'string' || value.topicId.trim() === '') {
    throw new BridgeError('invalid_params', 'topicId must be a non-empty string');
  }
  const budget = value.budget;
  if (budget !== null && (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget <= 0)) {
    throw new BridgeError('invalid_params', 'budget must be a positive integer or null');
  }
  return { topicId: value.topicId, budget };
}

/** Exact integer check: `spent >= 80% of limit` (`spent * 5 >= limit * 4`). */
export function topicBudgetNeedsYou(spent: number, limit: number): boolean {
  return spent * TOPIC_BUDGET_WARN_DENOMINATOR >= limit * TOPIC_BUDGET_WARN_NUMERATOR;
}

/** Whether spend has reached or passed 100 % of the topic limit. */
export function topicBudgetExhausted(spent: number, limit: number): boolean {
  return spent >= limit;
}

/**
 * Per-root K8 token cap for one root of a topic with budget `limit`.
 * Other roots already spent `totalSpend - rootSpend`, so this root may spend at most `max(0, limit - (totalSpend - rootSpend))`.
 * Returns `null` when the topic has no budget (clears any K8 per-root override).
 */
export function rootTokenLimit(limit: number | null, totalSpend: number, rootSpend: number): number | null {
  if (limit === null) return null;
  return Math.max(0, limit - (totalSpend - rootSpend));
}

export function topicBudgetView(topic: Pick<TopicRow, 'budget'>, spent: number): TopicBudget | null {
  if (topic.budget === null) return null;
  return { limit: topic.budget, spent, unit: TOPIC_BUDGET_UNIT };
}
