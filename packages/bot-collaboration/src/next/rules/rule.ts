/** What the owner allowed for good. */
import type { BotId, PersonId } from '../ids.js';
import { Refused } from './decision.js';

/** One kind of action that the Host offers, as its registry describes it now. */
export interface ActionKind {
  readonly name: string;
  /**
   * Digest of what the action does and of the schema of its draft. An approval holds only for the contract that
   * it was given for.
   */
  readonly contract: string;
  /** The owner may allow this action for good. False for what must be asked every time. */
  readonly repeatable: boolean;
}

/** The account that an action works with. Who approves an action approves it for this one only. */
export type Target =
  /** The action has no connector. */
  | { readonly kind: 'no_account' }
  | {
    readonly kind: 'connection';
    /** Stands for one account for ever. */
    readonly id: string;
    /** What the owner reads of the account. */
    readonly label: string;
  };

/**
 * The owner's standing answer for one action. There is one row for each owner, scope, action and connection. It
 * stays after the owner takes the answer back, so that both changes have a version.
 */
export interface Rule {
  /** Whose word it is. It holds only for actions that this person would be asked about. */
  readonly owner: PersonId;
  readonly scope: Scope;
  /** The {@link ActionKind.name}. */
  readonly action: string;
  /** With the label that the owner saw. */
  readonly target: Target;
  /** The contract that the owner allowed. `null` after the owner took it back. */
  readonly allowed: string | null;
  readonly changedAt: number;
}

export type Scope =
  | { readonly kind: 'bot'; readonly bot: BotId }
  /** Every Bot of the owner. Only the owner's settings make such a rule, never the proposal of a Bot. */
  | { readonly kind: 'all' };

/** The id of the account, or `null` for an action without a connector. */
export function connectionOf(target: Target): string | null {
  return target.kind === 'connection' ? target.id : null;
}

/** Whether the owner still allows the action. */
export function isAllowed(rule: Rule): boolean {
  return rule.allowed !== null;
}

export function isSameScope(one: Scope, other: Scope): boolean {
  return one.kind === 'bot' ? other.kind === 'bot' && one.bot === other.bot : other.kind === 'all';
}

/** Whether this owner allowed exactly this kind of action on this account for the Bot. */
export function ruleCovers(
  rule: Rule, wanted: { readonly owner: PersonId; readonly bot: BotId; readonly action: ActionKind; readonly target: Target },
): boolean {
  const { owner, bot, action, target } = wanted;
  return (rule.scope.kind === 'all' || rule.scope.bot === bot)
    && rule.owner === owner
    && action.repeatable
    && rule.action === action.name
    && connectionOf(rule.target) === connectionOf(target)
    && rule.allowed === action.contract;
}

/**
 * The row after the owner allowed the action, or `null` when it says so already. `rule` is the stored row for
 * the same owner, scope, action and connection.
 *
 * @throws {Refused} `always_ask` for an action that must be asked every time, and `wrong_row`.
 */
export function allowAction(
  rule: Rule | null,
  wanted: { readonly owner: PersonId; readonly scope: Scope; readonly action: ActionKind; readonly target: Target },
  now: number,
): Rule | null {
  const { owner, scope, action, target } = wanted;
  if (!action.repeatable) throw new Refused('always_ask');
  if (rule) {
    const isSame = rule.owner === owner
      && isSameScope(rule.scope, scope)
      && rule.action === action.name
      && connectionOf(rule.target) === connectionOf(target);
    if (!isSame) throw new Refused('wrong_row');
    if (rule.allowed === action.contract) return null;
  }
  return { owner, scope, action: action.name, target, allowed: action.contract, changedAt: now };
}

/**
 * The row after the owner took the answer back, or `null` when nothing is allowed.
 *
 * @throws {Refused} `not_the_owner`.
 */
export function revokeRule(rule: Rule, by: PersonId, now: number): Rule | null {
  if (rule.owner !== by) throw new Refused('not_the_owner');
  return isAllowed(rule) ? { ...rule, allowed: null, changedAt: now } : null;
}
