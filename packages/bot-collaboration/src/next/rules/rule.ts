/** What the owner allowed for good. */
import type { BotId, PersonId } from '../ids.js';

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
