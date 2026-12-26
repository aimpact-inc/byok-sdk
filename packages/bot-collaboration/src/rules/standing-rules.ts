import { hash } from '@byok-sdk/server/execution-core/canonical';
import type { Card } from './turn.js';

/** Reserved card action name for a Bot's `propose_rule` proposal; never auto-confirmed by any standing rule. */
export const PROPOSE_RULE_ACTION = 'propose_rule';

/** Who confirmed a card: the owner directly, or a Host standing rule matching `(owner, scope, action, actionDigest, target)`. */
export type CardConfirmer = 'owner' | 'rule';

/** Account target scoping for card approvals and standing rules (Settled #12). */
export type StandingRuleTarget =
  | { readonly target: 'no_account' }
  | { readonly target: 'connection'; readonly id: string; readonly label: string };

export type StandingRuleScope =
  | { readonly scope: 'bot'; readonly botId: string }
  | { readonly scope: 'all' };

/**
 * Standing rule row stored inside the Bot row store (`bot.rule`, ADR-0084 + #3524 Improvements #14/#15 & Settled #8/#9/#12).
 * Keyed by `(owner, scope, action, actionDigest, account)`. Revoked rows keep `revokedAt` so row revisions never repeat.
 */
export interface StoredStandingRule {
  readonly id: string;
  readonly owner: string;
  readonly scope: StandingRuleScope;
  readonly action: string;
  readonly actionDigest: string;
  readonly target: StandingRuleTarget;
  readonly createdAt: number;
  readonly changedAt: number;
  readonly revokedAt?: number;
}

export interface StandingRulesState {
  standingRules?: Record<string, StoredStandingRule>;
}

/**
 * Optional restrictive Host filter for standing auto-confirm rules (ADR-0084 §4, Settled #12).
 * Invoked only after canonical stored-rule validation in `state.standingRules` finds an active rule
 * matching `(owner, scope, action, actionDigest, target)`. Both staging and claim require this filter
 * to return the exact validated stored rule id (returning `undefined` or a different id refuses auto-confirm/claim).
 * Never called for `propose_rule` cards or `'outside'` authority turns.
 */
export type MatchStandingRule = (
  botId: string,
  action: string,
  actionDigest?: string,
  target?: StandingRuleTarget,
  storedRules?: Readonly<Record<string, StoredStandingRule>>,
) => string | undefined;

/** Draft stored on a `propose_rule` card (applied atomically in the owner's `decide` commit, Improvement #14). */
export interface ProposeRuleDraft {
  readonly botId: string;
  readonly action: string;
  readonly reason: string;
  readonly actionDigest?: string;
  readonly target?: StandingRuleTarget;
}

export const NO_ACCOUNT_TARGET: StandingRuleTarget = Object.freeze({ target: 'no_account' });

/** Single nonblank contract-digest validator shared across offer admission, card approval, claim, and rule storage (`GK4B5-004`). */
export function isValidActionDigest(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Runtime shape check for persisted `StandingRuleTarget` before rule-key derivation or comparison (`GK4B3-012`, `GK4B4-004`, `GK4B5-005`). */
export function isValidStandingRuleTarget(value: unknown): value is StandingRuleTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as { target?: unknown; id?: unknown; label?: unknown };
  if (candidate.target === 'no_account') return true;
  return candidate.target === 'connection'
    && typeof candidate.id === 'string' && candidate.id.trim().length > 0
    && typeof candidate.label === 'string' && candidate.label.trim().length > 0;
}

/** Account target identity comparison (Settled #12: compares connection `id`, ignoring mutable display `label`). */
export function sameStandingRuleTarget(
  a: StandingRuleTarget = NO_ACCOUNT_TARGET,
  b: StandingRuleTarget = NO_ACCOUNT_TARGET,
): boolean {
  if (a.target !== b.target) return false;
  if (a.target === 'no_account') return true;
  return a.id === (b as Extract<StandingRuleTarget, { target: 'connection' }>).id;
}

export function defaultActionDigest(action: string): string {
  return hash(['action-contract', action]);
}

/**
 * Canonical contract digest for a `ConfirmableSpec` (Settled #8).
 * Uses an explicit `spec.actionDigest` when supplied, otherwise hashes `(action, draft)` so any draft-schema
 * change invalidates prior standing rules and blocks unstarted card claims fail-closed.
 */
export function confirmableActionDigest(spec: {
  readonly action: string;
  readonly draft: unknown;
  readonly actionDigest?: string;
}): string {
  return spec.actionDigest === undefined ? hash(['action-contract', spec.action, spec.draft]) : spec.actionDigest;
}

export function standingRuleKey(
  owner: string,
  scope: StandingRuleScope,
  action: string,
  actionDigest: string,
  target: StandingRuleTarget = NO_ACCOUNT_TARGET,
): string {
  if (!isValidActionDigest(actionDigest)) {
    throw new Error('Invalid standing rule actionDigest');
  }
  if (!isValidStandingRuleTarget(target)) {
    throw new Error('Invalid standing rule target');
  }
  const scopePart = scope.scope === 'all' ? 'all' : `bot:${scope.botId}`;
  const accountPart = target.target === 'connection' ? `conn:${target.id}` : 'none';
  return hash(['standing-rule', owner, scopePart, action, actionDigest, accountPart]);
}

function matchesStoredRuleContract(
  rule: StoredStandingRule | undefined,
  expectedId: string,
  owner: string,
  expectedScope: StandingRuleScope,
  action: string,
  actionDigest: string,
  target: StandingRuleTarget,
): rule is StoredStandingRule {
  if (!rule || typeof rule !== 'object' || rule.revokedAt !== undefined) return false;
  if (rule.id !== expectedId || rule.owner !== owner || rule.action !== action) return false;
  if (!isValidActionDigest(rule.actionDigest) || rule.actionDigest !== actionDigest) return false;
  if (!isValidStandingRuleTarget(rule.target) || !sameStandingRuleTarget(rule.target, target)) return false;
  if (expectedScope.scope === 'all') {
    if (rule.scope?.scope !== 'all') return false;
  } else if (rule.scope?.scope !== 'bot' || rule.scope.botId !== expectedScope.botId) {
    return false;
  }
  return standingRuleKey(rule.owner, rule.scope, rule.action, rule.actionDigest, rule.target) === expectedId;
}

/** Matches an active standing rule stored in the Bot row store (Settled #8 `actionDigest`, #9 `bot`+`owner`, #12 `target.id`). */
export function matchStoredStandingRule(
  state: StandingRulesState,
  owner: string,
  botId: string,
  action: string,
  actionDigest = defaultActionDigest(action),
  target: StandingRuleTarget = NO_ACCOUNT_TARGET,
): StoredStandingRule | undefined {
  const rules = state.standingRules;
  if (!rules || action === PROPOSE_RULE_ACTION || !isValidActionDigest(actionDigest) || !isValidStandingRuleTarget(target)) return undefined;
  const botScope: StandingRuleScope = { scope: 'bot', botId };
  const botKey = standingRuleKey(owner, botScope, action, actionDigest, target);
  const botRule = Object.hasOwn(rules, botKey) ? rules[botKey] : undefined;
  if (matchesStoredRuleContract(botRule, botKey, owner, botScope, action, actionDigest, target)) return botRule;
  const allScope: StandingRuleScope = { scope: 'all' };
  const allKey = standingRuleKey(owner, allScope, action, actionDigest, target);
  const allRule = Object.hasOwn(rules, allKey) ? rules[allKey] : undefined;
  if (matchesStoredRuleContract(allRule, allKey, owner, allScope, action, actionDigest, target)) return allRule;
  return undefined;
}

/**
 * Authoritative standing-rule lookup shared across immediate card staging (`rules/outcome.ts`),
 * prepared-card staging (`host-flush.ts`), and card claim (`rules/cards.ts`) (ADR-0084 §4, Settled #12, `GK4B7-002`).
 * Always requires a canonical active stored rule in `state.standingRules` first; an optional product
 * `matchStandingRule` callback acts strictly as an additional restrictive filter whose returned id must agree.
 */
export function resolveActiveStandingRuleId(
  state: StandingRulesState,
  input: {
    readonly owner: string;
    readonly botId: string;
    readonly action: string;
    readonly actionDigest: string;
    readonly target: StandingRuleTarget;
    readonly matchStandingRule?: MatchStandingRule;
  },
): string | undefined {
  const stored = matchStoredStandingRule(
    state,
    input.owner,
    input.botId,
    input.action,
    input.actionDigest,
    input.target,
  );
  if (!stored) return undefined;
  if (input.matchStandingRule !== undefined) {
    const callbackId = input.matchStandingRule(
      input.botId,
      input.action,
      input.actionDigest,
      input.target,
      state.standingRules ?? {},
    );
    if (callbackId !== stored.id) return undefined;
  }
  return stored.id;
}

/**
 * Validates that the exact approving standing rule (`confirmedRuleId`) recorded on a rule-confirmed card
 * is still active and matches `(owner, botId, action, actionDigest, target)` and its original scope at claim time
 * (`GK4B8-001`, B-2 `Card::Start`). Rejects missing, revoked, tampered, or different-scope replacement rules.
 * When an optional product `matchStandingRule` filter is supplied, its returned id must agree with `confirmedRuleId`.
 */
export function verifyApprovedStandingRule(
  state: StandingRulesState,
  input: {
    readonly confirmedRuleId: string | undefined;
    readonly owner: string;
    readonly botId: string;
    readonly action: string;
    readonly actionDigest: string;
    readonly target: StandingRuleTarget;
    readonly matchStandingRule?: MatchStandingRule;
  },
): string | undefined {
  const { confirmedRuleId, owner, botId, action, actionDigest, target } = input;
  const rules = state.standingRules;
  if (
    !rules
    || typeof confirmedRuleId !== 'string'
    || confirmedRuleId.length === 0
    || action === PROPOSE_RULE_ACTION
    || !isValidActionDigest(actionDigest)
    || !isValidStandingRuleTarget(target)
  ) {
    return undefined;
  }
  const botScope: StandingRuleScope = { scope: 'bot', botId };
  const botKey = standingRuleKey(owner, botScope, action, actionDigest, target);
  const allScope: StandingRuleScope = { scope: 'all' };
  const allKey = standingRuleKey(owner, allScope, action, actionDigest, target);
  let expectedScope: StandingRuleScope | undefined;
  if (confirmedRuleId === botKey) expectedScope = botScope;
  else if (confirmedRuleId === allKey) expectedScope = allScope;
  else return undefined;
  const stored = Object.hasOwn(rules, confirmedRuleId) ? rules[confirmedRuleId] : undefined;
  if (!matchesStoredRuleContract(stored, confirmedRuleId, owner, expectedScope, action, actionDigest, target)) {
    return undefined;
  }
  if (input.matchStandingRule !== undefined) {
    // Pass only the exact approving rule so a bot-over-all product matcher evaluates policy for that rule
    // without being shadowed when another scope also exists.
    const callbackId = input.matchStandingRule(
      botId,
      action,
      actionDigest,
      target,
      { [stored.id]: stored },
    );
    if (callbackId !== stored.id) return undefined;
  }
  return stored.id;
}

/** Adds or re-enables a standing rule directly in the Bot row store in the caller's commit (Improvements #14 & #15). */
export function allowStoredStandingRule(
  state: StandingRulesState,
  input: {
    readonly owner: string;
    readonly scope: StandingRuleScope;
    readonly action: string;
    readonly actionDigest?: string;
    readonly target?: StandingRuleTarget;
    readonly now: number;
  },
): StoredStandingRule {
  if (input.action === PROPOSE_RULE_ACTION) {
    throw new Error('Cannot create a standing rule for propose_rule');
  }
  if (input.target !== undefined && !isValidStandingRuleTarget(input.target)) {
    throw new Error('Invalid standing rule target');
  }
  if (input.actionDigest !== undefined && !isValidActionDigest(input.actionDigest)) {
    throw new Error('Invalid standing rule actionDigest');
  }
  const actionDigest = input.actionDigest ?? defaultActionDigest(input.action);
  const target = input.target ?? NO_ACCOUNT_TARGET;
  const id = standingRuleKey(input.owner, input.scope, input.action, actionDigest, target);
  const rules = state.standingRules ??= {};
  const existing = Object.hasOwn(rules, id) ? rules[id] : undefined;
  const rule: StoredStandingRule = {
    id,
    owner: input.owner,
    scope: input.scope,
    action: input.action,
    actionDigest,
    target,
    createdAt: existing?.createdAt ?? input.now,
    changedAt: input.now,
  };
  rules[id] = rule;
  return rule;
}

/** Revokes a standing rule by id in the Bot row store (keeps row with `revokedAt`). */
export function revokeStoredStandingRule(state: StandingRulesState, id: string, now: number): boolean {
  const rules = state.standingRules;
  if (!rules || !Object.hasOwn(rules, id)) return false;
  const existing = rules[id]!;
  if (existing.revokedAt !== undefined) return false;
  rules[id] = { ...existing, changedAt: now, revokedAt: now };
  return true;
}

/** Lists all active (non-revoked) standing rules in the Bot row store. */
export function activeStandingRules(state: StandingRulesState, owner?: string): StoredStandingRule[] {
  return Object.values(state.standingRules ?? {})
    .filter((rule) => rule.revokedAt === undefined && (owner === undefined || rule.owner === owner))
    .sort((a, b) => b.changedAt - a.changedAt || a.id.localeCompare(b.id));
}

/**
 * Applies a standing rule to a newly staged `confirmable_action` card if `match` returns a rule id.
 * Returns `true` when the card was auto-confirmed. Callers never pass `propose_rule` cards or `'outside'` turns.
 */
export function applyStandingRule(
  card: Card,
  botId: string,
  match: MatchStandingRule | undefined,
  now: number,
  storedRules?: Readonly<Record<string, StoredStandingRule>>,
): boolean {
  if (!match || card.action.action === PROPOSE_RULE_ACTION) return false;
  const ruleId = match(botId, card.action.action, card.actionDigest, card.target, storedRules);
  if (ruleId === undefined) return false;
  card.state = 'confirmed';
  card.decidedAt = now;
  card.confirmedBy = 'rule';
  card.confirmedRuleId = ruleId;
  return true;
}
