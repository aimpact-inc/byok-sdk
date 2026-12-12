import { newBudget, type TurnsState } from './turn.js';

/**
 * Per-root continuation and duration/cost/token budget rules (ADR-057 D5, ADR-0083, ADR-0085).
 * Each function changes only the slice that the caller gives and does no I/O.
 */

/** Per-thread and per-root self-continuation (`continue_thread`) caps. */
export const THREAD_CONTINUATION_LIMIT = 4;
export const ROOT_CONTINUATION_LIMIT = 16;

/** Default per-root execution duration cap (2 hours); `maxCost` and `maxTokens` are unset (unlimited) by default. */
export const DEFAULT_ROOT_MAX_DURATION_MS = 2 * 60 * 60 * 1000;

/** User-adjustable per-root duration, cost, and token caps (ADR-0085). Absent fields mean no cap on that axis. */
export interface RootBudgetPolicy {
  readonly maxDurationMs?: number;
  readonly maxCost?: number;
  readonly maxTokens?: number;
}

export const DEFAULT_ROOT_BUDGET: RootBudgetPolicy = { maxDurationMs: DEFAULT_ROOT_MAX_DURATION_MS };

/** Validates and normalizes `BotOptions.rootBudget` (ADR-0085). */
export function rootBudgetPolicy(options?: RootBudgetPolicy): RootBudgetPolicy {
  if (!options) return DEFAULT_ROOT_BUDGET;
  const maxDurationMs = options.maxDurationMs === undefined ? DEFAULT_ROOT_MAX_DURATION_MS : options.maxDurationMs;
  if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0) {
    throw new Error('rootBudget.maxDurationMs must be a positive finite number');
  }
  if (options.maxCost !== undefined && (!Number.isFinite(options.maxCost) || options.maxCost <= 0)) {
    throw new Error('rootBudget.maxCost must be a positive finite number');
  }
  if (options.maxTokens !== undefined && (!Number.isFinite(options.maxTokens) || options.maxTokens < 0)) {
    throw new Error('rootBudget.maxTokens must be a non-negative finite number');
  }
  return {
    maxDurationMs,
    ...(options.maxCost === undefined ? {} : { maxCost: options.maxCost }),
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
  };
}

/** Validates a per-root budget override persisted on `Budget.policy` (ADR-0085). Absent fields inherit the Host default. */
export function rootBudgetOverride(options: RootBudgetPolicy): RootBudgetPolicy {
  const { maxDurationMs, maxCost, maxTokens } = options;
  if (maxDurationMs === undefined && maxCost === undefined && maxTokens === undefined) {
    throw new Error('Per-root budget override must set at least one limit');
  }
  if (maxDurationMs !== undefined && (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0)) {
    throw new Error('rootBudget.maxDurationMs must be a positive finite number');
  }
  if (maxCost !== undefined && (!Number.isFinite(maxCost) || maxCost <= 0)) {
    throw new Error('rootBudget.maxCost must be a positive finite number');
  }
  if (maxTokens !== undefined && (!Number.isFinite(maxTokens) || maxTokens < 0)) {
    throw new Error('rootBudget.maxTokens must be a non-negative finite number');
  }
  return {
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    ...(maxCost === undefined ? {} : { maxCost }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

/** Effective budget policy for `root`: its persisted per-root override merged over the Host default `policy`. */
export function effectiveRootBudget(
  state: Pick<TurnsState, 'budgets'>,
  root: string,
  policy: RootBudgetPolicy = DEFAULT_ROOT_BUDGET,
): RootBudgetPolicy {
  const override = state.budgets[root]?.policy;
  return override ? { ...policy, ...override } : policy;
}

function budget(state: Pick<TurnsState, 'budgets'>, root: string) {
  return state.budgets[root] ??= newBudget();
}

/** Reserves an active execution run against `root` so in-flight elapsed duration/cost counts immediately. Idempotent by `executionId`. */
export function reserveRootBudget(state: Pick<TurnsState, 'budgets'>, root: string, executionId: string, startedAt: number, estimatedCost?: number): void {
  const row = budget(state, root);
  if (row.settled?.[executionId] || row.active?.[executionId]) return;
  (row.active ??= {})[executionId] = { startedAt, ...(estimatedCost === undefined ? {} : { estimatedCost }) };
}

/** Releases an active reservation that never ran (e.g., cancelled before claim or declined without execution). */
export function releaseRootBudget(state: Pick<TurnsState, 'budgets'>, root: string, executionId: string): void {
  const row = state.budgets[root];
  if (!row?.active || !Object.hasOwn(row.active, executionId)) return;
  delete row.active[executionId];
  if (!Object.keys(row.active).length) delete row.active;
}

/** Settles observed duration, cost, and tokens of one execution into `budgets[root]`. Idempotent by `executionId`. */
export function settleRootBudget(
  state: Pick<TurnsState, 'budgets'>,
  root: string,
  executionId: string,
  usage: { readonly durationMs?: number; readonly cost?: number; readonly tokens?: number; readonly endedAt?: number },
): void {
  const row = budget(state, root);
  if (row.settled?.[executionId]) return;
  const active = row.active && Object.hasOwn(row.active, executionId) ? row.active[executionId] : undefined;
  if (active) {
    delete row.active![executionId];
    if (!Object.keys(row.active!).length) delete row.active;
  }
  const durationMs = usage.durationMs !== undefined && Number.isFinite(usage.durationMs) && usage.durationMs >= 0
    ? usage.durationMs
    : active && usage.endedAt !== undefined ? Math.max(0, usage.endedAt - active.startedAt) : 0;
  const cost = usage.cost !== undefined && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : 0;
  const tokens = usage.tokens !== undefined && Number.isFinite(usage.tokens) && usage.tokens >= 0 ? usage.tokens : 0;
  row.spentDurationMs += durationMs;
  row.spentCost += cost;
  row.spentTokens += tokens;
  (row.settled ??= {})[executionId] = true;
}

/** Cumulative spent + live active duration, cost, and tokens for `root` at `now` (ADR-0085). */
export function rootBudgetSpent(state: Pick<TurnsState, 'budgets'>, root: string, now: number): {
  durationMs: number; cost: number; tokens: number; settledDurationMs: number; settledCost: number; settledTokens: number;
} {
  const row = state.budgets[root];
  if (!row) return { durationMs: 0, cost: 0, tokens: 0, settledDurationMs: 0, settledCost: 0, settledTokens: 0 };
  let activeDurationMs = 0;
  let activeCost = 0;
  for (const run of Object.values(row.active ?? {})) {
    activeDurationMs += Math.max(0, now - run.startedAt);
    if (run.estimatedCost !== undefined && Number.isFinite(run.estimatedCost) && run.estimatedCost > 0) activeCost += run.estimatedCost;
  }
  return {
    durationMs: row.spentDurationMs + activeDurationMs,
    cost: row.spentCost + activeCost,
    tokens: row.spentTokens,
    settledDurationMs: row.spentDurationMs,
    settledCost: row.spentCost,
    settledTokens: row.spentTokens,
  };
}

/** Whether `root` has reached its effective `maxDurationMs`, `maxCost`, or `maxTokens` limit at `now` (ADR-0085). */
export function rootBudgetExhausted(state: Pick<TurnsState, 'budgets'>, root: string, policy: RootBudgetPolicy = DEFAULT_ROOT_BUDGET, now = 0): boolean {
  const effective = effectiveRootBudget(state, root, policy);
  const spent = rootBudgetSpent(state, root, now);
  return (effective.maxDurationMs !== undefined && spent.durationMs >= effective.maxDurationMs)
    || (effective.maxCost !== undefined && spent.cost >= effective.maxCost)
    || (effective.maxTokens !== undefined && spent.tokens >= effective.maxTokens);
}
