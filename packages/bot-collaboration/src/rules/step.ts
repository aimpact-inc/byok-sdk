/** Where an open card stands, and when that step is over. The thread row holds it. */
import type { ClaimId } from '../ids.js';
import type { Rule, Scope } from './rule.js';

/** How long the owner can decide about a card. */
export const CARD_MS = 24 * 60 * 60 * 1000;
/**
 * How long an approval waits for the start of its action. An action that could not start for this long is not
 * what the owner has in mind any more.
 */
export const APPROVAL_MS = CARD_MS;

/** Where an open card stands. The steps have this order and none comes twice. */
export type Step =
  /** The owner has to decide. */
  | { readonly kind: 'pending'; readonly expiresAt: number }
  /** Approved. The action has not started. */
  | { readonly kind: 'approved'; readonly approval: Approval }
  /** The holder of the claim carries the action out. Nobody else ever does. */
  | { readonly kind: 'acting'; readonly approval: Approval; readonly claim: ClaimId; readonly until: number };

export interface Approval {
  readonly by: Approver;
  readonly at: number;
}

export type Approver =
  | { readonly kind: 'owner' }
  /** The owner's rule of this scope for the action of the card. */
  | { readonly kind: 'rule'; readonly scope: Scope };

/** The first step of a card. `rule` is the one that approves it, and `null` asks the owner. */
export function newStep(rule: Rule | null, now: number): Step {
  return rule
    ? { kind: 'approved', approval: { by: { kind: 'rule', scope: rule.scope }, at: now } }
    : { kind: 'pending', expiresAt: now + CARD_MS };
}

/** When the step is over, if nothing happens before. */
export function stepEndsAt(step: Step): number {
  switch (step.kind) {
    case 'pending': return step.expiresAt;
    case 'approved': return step.approval.at + APPROVAL_MS;
    case 'acting': return step.until;
  }
}
