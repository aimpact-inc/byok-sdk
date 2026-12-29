/**
 * Cards: an action outside that a Bot wants, and the owner's word about it.
 *
 * A {@link Card} never changes, so an approval cannot come to mean something else. The thread row says at which
 * {@link Step} it is. {@link CardEnd} is written once, and once more when somebody learns {@link Later} what
 * became of an action.
 */
import type { CardId, ClaimId, PersonId } from '../ids.js';
import type { About } from './ask.js';
import type { ActionKind, Rule, Scope, Target } from './rule.js';

/** How long the owner can decide about a card. */
export const CARD_MS = 24 * 60 * 60 * 1000;
/**
 * How long an approval waits for the start of its action. An action that could not start for this long is not
 * what the owner has in mind any more.
 */
export const APPROVAL_MS = CARD_MS;
/** The longest text of an error that is kept, in characters (code points). */
export const ERROR_MAX_CHARS = 1024;

export interface Card {
  readonly id: CardId;
  readonly about: About;
  /** Digest of the whole proposal, with the account. The owner's decision names it. */
  readonly digest: string;
  readonly proposal: Proposal;
}

export type Proposal =
  /** To do this once. */
  | {
    readonly kind: 'action';
    readonly action: ActionKind;
    readonly target: Target;
    /** Words of the Bot. They can say something else than the draft, so the owner has to see the draft too. */
    readonly summary: string;
    /** The parameters as JSON, byte for byte as they are shown and carried out. */
    readonly draft: string;
  }
  /** To allow this kind of action of this Bot on this account for good. */
  | {
    readonly kind: 'rule';
    readonly action: ActionKind;
    readonly target: Target;
    /** Words of the Bot. */
    readonly reason: string;
  };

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

/** How a card ended. */
export interface CardEnd {
  readonly card: CardId;
  readonly at: number;
  readonly ending: CardEnding;
}

export type CardEnding =
  | { readonly kind: 'rejected' }
  /** Nobody decided in time, or the thread closed first. */
  | { readonly kind: 'expired' }
  | { readonly kind: 'approved'; readonly approval: Approval; readonly outcome: ActionOutcome };

export type ActionOutcome =
  /** `result` is in the words of the action, byte for byte. */
  | { readonly kind: 'done'; readonly result: string | null }
  /** The action started, did not happen and cannot happen later. */
  | { readonly kind: 'failed'; readonly error: string }
  /** The action never started, and does not any more. */
  | { readonly kind: 'not_run'; readonly why: NotRun }
  /**
   * It started, and nobody knew how it ended when the card ended. It may have happened, so it is never
   * repeated.
   */
  | { readonly kind: 'unknown'; readonly why: Lost; readonly later: Later };

/** What somebody learned about an action after its card ended. */
export type Later =
  | { readonly kind: 'open' }
  /** The first report. It stays. */
  | { readonly kind: 'learned'; readonly at: number; readonly report: ActionReport };

/**
 * - `not_offered`: the Host does not offer the action any more.
 * - `contract_changed`: the action means something else than when the owner approved it.
 * - `too_late`: it could not start within {@link APPROVAL_MS}.
 * - `bot_stopped`: the Bot stopped after the approval. It does not matter whether it works again.
 * - `rule_revoked`: the rule that approved it does not cover it any more, and the owner saw no card.
 */
export type NotRun = 'cancelled' | 'not_offered' | 'contract_changed' | 'too_late' | 'bot_stopped' | 'rule_revoked';

/**
 * - `host_restarted`: the process that held the claim is gone.
 * - `start_timeout`: whoever carries it out did not take it over in time.
 */
export type Lost = 'cancelled' | 'deadline' | 'host_restarted' | 'start_timeout';

/** An action that the Host offers now. Its registry has checked the time. */
export interface Offer {
  readonly action: ActionKind;
  /** How long the action can run. */
  readonly runMs: number;
}

/** `approve_always` also allows this kind of action of this Bot on this account for good. */
export type Verdict = 'approve' | 'approve_always' | 'reject';

/** What became of an action, from whoever carried it out or looked for it. See {@link ActionOutcome} for the first two. */
export type ActionReport =
  | { readonly kind: 'done'; readonly result: string | null }
  | { readonly kind: 'failed'; readonly error: string }
  /** Nobody could find out, and nobody looks any more. It may have happened. */
  | { readonly kind: 'not_found_out' };

/** Why the holder of a claim cannot say any more how the action ended. */
export type Gone = Extract<Lost, 'host_restarted' | 'start_timeout'>;

/** What happens to a card. */
export type OnCard =
  | {
    readonly kind: 'decide';
    readonly by: PersonId;
    /** The digest of what the person saw. */
    readonly shown: string;
    readonly verdict: Verdict;
    /** The rule of this Bot for the action, when the verdict can write one. */
    readonly rule: Rule | null;
    /** The end of the card, when the thread does not list it any more. */
    readonly end: CardEnd | null;
  }
  /** Claims the action. Only the reply `act` allows the caller to carry it out. */
  | {
    readonly kind: 'start';
    readonly claim: ClaimId;
    /** The action as the Host offers it now. */
    readonly offer: Offer | null;
    /** The row of the rule that approved the card, when a rule did. */
    readonly rule: Rule | null;
  }
  /**
   * Whoever carries out actions learned how this one ended. It is never too late: a card that ended as unknown
   * takes the first report, and a known end does not change.
   */
  | {
    readonly kind: 'end';
    readonly report: ActionReport;
    /** The end of the card, when the thread does not list it any more. */
    readonly end: CardEnd | null;
  }
  /** Nobody waits for the action any more. A later `end` can still tell how it ended. */
  | {
    readonly kind: 'lose';
    /**
     * Of the step `acting` that ends. A process that starts again ends only the claims of the process that it
     * replaces.
     */
    readonly claim: ClaimId;
    readonly why: Gone;
  }
  | { readonly kind: 'cancel'; readonly by: PersonId }
  /** Ends the step whose time is over. */
  | { readonly kind: 'expire' };
