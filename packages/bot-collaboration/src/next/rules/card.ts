/**
 * Cards: an action outside that a Bot wants, and the owner's word about it.
 *
 * A {@link Card} never changes, so an approval cannot come to mean something else. The thread row says at which
 * {@link Step} it is. {@link CardEnd} is written once, and once more when somebody learns {@link Later} what
 * became of an action.
 */
import type { CardId, ClaimId, PersonId } from '../ids.js';
import { type About, checkOwner, checkThread, followUp } from './ask.js';
import { checkTakesWork, hasStoppedSince } from './bot.js';
import { DONE, type Decision, type Effect, Refused, type Row, commit, unchanged } from './decision.js';
import type { CommandOf } from './index.js';
import { forgetStopped } from './report.js';
import { type ActionKind, type Rule, type Scope, type Target, allowAction, isSameScope, ruleCovers } from './rule.js';
import { cardIn, checkBot, setCard, settleCard } from './thread.js';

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

type On<Kind extends OnCard['kind']> = Extract<OnCard, { readonly kind: Kind }>;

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

/**
 * How the card ends when nothing more can happen in this step. `notRun` is for an action that has not started, and
 * `lost` for one that somebody carries out.
 */
export function cutStep(step: Step, notRun: NotRun, lost: Lost): CardEnding {
  switch (step.kind) {
    case 'pending': return { kind: 'expired' };
    case 'approved': return approved(step.approval, { kind: 'not_run', why: notRun });
    case 'acting': return approved(step.approval, { kind: 'unknown', why: lost, later: { kind: 'open' } });
  }
}

/**
 * The effect `stop_action`, when nobody wants the action any more but somebody may still carry it out. Its deadline
 * belongs to whoever does that, so the card asks for no stop when the time is over.
 */
export function stopEffects(card: CardId, ending: CardEnding): readonly Effect[] {
  if (ending.kind !== 'approved' || ending.outcome.kind !== 'unknown') return [];
  const { why } = ending.outcome;
  return why === 'cancelled' || why === 'start_timeout' ? [{ kind: 'stop_action', card }] : [];
}

/** Answers the command `card`. */
export function decideCard(command: CommandOf<'card'>, now: number): Decision {
  const { bot, thread, card, step: on } = command;
  checkBot(thread, bot.id);
  checkThread(card.about, thread);
  const step = cardIn(thread, card.id)?.step ?? null;
  switch (on.kind) {
    case 'decide': return decideVerdict(command, on, step, now);
    case 'start': return startAction(command, on, step, now);
    case 'end': return endAction(command, on, step, now);
    case 'lose': return loseAction(command, on, step, now);
    case 'cancel': {
      checkOwner(card.about, on.by);
      if (!step || step.kind === 'pending') throw new Refused('card_not_ready');
      return endCard(command, isOver(step, now) ? timeOver(step) : cutStep(step, 'cancelled', 'cancelled'), now);
    }
    case 'expire': {
      if (!step || !isOver(step, now)) throw new Refused('not_due');
      return endCard(command, timeOver(step), now);
    }
  }
}

function decideVerdict(command: CommandOf<'card'>, on: On<'decide'>, step: Step | null, now: number): Decision {
  const { bot, thread, card } = command;
  const { by, verdict } = on;
  checkOwner(card.about, by);
  if (on.shown !== card.digest) throw new Refused('card_differs');
  if (!step) return repeatedAfterEnd(card, verdict, on.end);
  if (step.kind !== 'pending') return repeated(verdict, true);
  if (isOver(step, now)) throw new Refused('too_late');
  checkTakesWork(bot);
  if (verdict === 'reject') return endCard(command, { kind: 'rejected' }, now);

  const { proposal } = card;
  const approval: Approval = { by: { kind: 'owner' }, at: now };
  const allowed = (): readonly Row[] => {
    const scope: Scope = { kind: 'bot', bot: bot.id };
    const row = allowAction(on.rule, { owner: by, scope, action: proposal.action, target: proposal.target }, now);
    return row ? [{ kind: 'rule', row }] : [];
  };
  switch (proposal.kind) {
    case 'rule':
      if (verdict === 'approve_always') throw new Refused('always_ask');
      return endCard(command, approved(approval, { kind: 'done', result: null }), now, allowed());
    case 'action': {
      const next = setCard(thread, card.id, { kind: 'approved', approval });
      return commit([{ kind: 'thread', row: next }, ...(verdict === 'approve_always' ? allowed() : [])]);
    }
  }
}

function startAction(command: CommandOf<'card'>, on: On<'start'>, step: Step | null, now: number): Decision {
  const { thread, card } = command;
  if (step?.kind !== 'approved' || card.proposal.kind !== 'action') throw new Refused('card_not_ready');
  const { approval } = step;
  const ready = readyToStart(command, card.proposal.action, card.proposal.target, on, step, now);
  if (ready.kind === 'not_run') return endCard(command, approved(approval, ready), now);
  const { until } = ready;
  const next = setCard(thread, card.id, { kind: 'acting', approval, claim: on.claim, until });
  return commit([{ kind: 'thread', row: next }], { kind: 'act', card: card.id, until });
}

/** Until when the approved action can run now, or why it does not start any more. */
function readyToStart(
  { bot, card }: CommandOf<'card'>, action: ActionKind, target: Target, { offer, rule }: On<'start'>,
  step: Extract<Step, { readonly kind: 'approved' }>, now: number,
): { readonly kind: 'ready'; readonly until: number } | Extract<ActionOutcome, { readonly kind: 'not_run' }> {
  const notRun = (why: NotRun) => ({ kind: 'not_run', why }) as const;
  const { by, at } = step.approval;
  const { owner } = card.about;
  let isRevoked = false;
  if (by.kind === 'rule') {
    if (!rule || !isSameScope(rule.scope, by.scope) || rule.owner !== owner) throw new Refused('wrong_row');
    isRevoked = !ruleCovers(rule, { owner, bot: bot.id, action, target });
  }
  if (hasStoppedSince(bot, at)) return notRun('bot_stopped');
  if (isOver(step, now)) return notRun('too_late');
  if (isRevoked) return notRun('rule_revoked');
  if (!offer) return notRun('not_offered');
  if (offer.action.name !== action.name) throw new Refused('wrong_row');
  if (offer.action.contract !== action.contract) return notRun('contract_changed');
  // The Host now wants the owner to be asked every time, and here nobody was.
  if (!offer.action.repeatable && by.kind === 'rule') return notRun('rule_revoked');
  return { kind: 'ready', until: now + offer.runMs };
}

function endAction(command: CommandOf<'card'>, on: On<'end'>, step: Step | null, now: number): Decision {
  const report = cutReport(on.report);
  if (!step) return learn(command.card, on.end, report, now);
  if (step.kind !== 'acting') throw new Refused('card_not_ready');
  const outcome: ActionOutcome = report.kind === 'not_found_out'
    ? { kind: 'unknown', why: 'deadline', later: { kind: 'learned', at: now, report } }
    : report;
  return endCard(command, approved(step.approval, outcome), now);
}

function loseAction(command: CommandOf<'card'>, on: On<'lose'>, step: Step | null, now: number): Decision {
  if (step?.kind !== 'acting') throw new Refused('card_not_ready');
  if (step.claim !== on.claim) throw new Refused('claimed_by_another');
  const why = isOver(step, now) ? 'deadline' : on.why;
  return endCard(command, approved(step.approval, { kind: 'unknown', why, later: { kind: 'open' } }), now);
}

/** The answer to a decision about a card that has ended. */
function repeatedAfterEnd(card: Card, verdict: Verdict, end: CardEnd | null): Decision {
  if (end?.card !== card.id) throw new Refused('wrong_row');
  switch (end.ending.kind) {
    case 'expired': throw new Refused('too_late');
    case 'rejected': return repeated(verdict, false);
    case 'approved': return repeated(verdict, true);
  }
}

/** The answer to a decision about a card that was decided before. */
function repeated(verdict: Verdict, wasApproved: boolean): Decision {
  // The rule that `approve_always` also asks for may not exist, so nobody can say that it does.
  if (verdict !== (wasApproved ? 'approve' : 'reject')) throw new Refused('already_decided');
  return unchanged();
}

/**
 * The Bot worked on with an unknown end. A turn that still waits reads what is learned now, and no turn starts for
 * it: what changed is for the owner to see.
 */
function learn(card: Card, end: CardEnd | null, report: ActionReport, now: number): Decision {
  if (end?.card !== card.id) throw new Refused('wrong_row');
  const { ending } = end;
  if (ending.kind !== 'approved' || ending.outcome.kind !== 'unknown' || ending.outcome.later.kind !== 'open') return unchanged();
  const outcome: ActionOutcome = { ...ending.outcome, later: { kind: 'learned', at: now, report } };
  return commit([{ kind: 'card_end', row: { ...end, ending: { ...ending, outcome } } }]);
}

/** `rows` go before the others. */
function endCard(command: CommandOf<'card'>, ending: CardEnding, now: number, rows: readonly Row[] = []): Decision {
  const { bot, thread, card } = command;
  const next = settleCard(thread, card.id);
  const end: Row = { kind: 'card_end', row: { card: card.id, at: now, ending } };
  // When nobody decided, there is nothing that the Bot has to work on. After a stop, the work that wanted the
  // action stopped with the Bot, and the card shows the end.
  const isSilent = ending.kind === 'expired' || (ending.kind === 'approved' && hasStoppedSince(bot, ending.approval.at));
  const follows: readonly Row[] = isSilent
    ? [{ kind: 'thread', row: forgetStopped(next, bot) }]
    : followUp(next, card.about, command.new, { kind: 'action', card: card.id }, now);
  return commit([...rows, end, ...follows], DONE, stopEffects(card.id, ending));
}

function approved(approval: Approval, outcome: ActionOutcome): CardEnding {
  return { kind: 'approved', approval, outcome };
}

function isOver(step: Step, now: number): boolean {
  return stepEndsAt(step) <= now;
}

function timeOver(step: Step): CardEnding {
  return cutStep(step, 'too_late', 'deadline');
}

function cutReport(report: ActionReport): ActionReport {
  return report.kind === 'failed' ? { ...report, error: Array.from(report.error).slice(0, ERROR_MAX_CHARS).join('') } : report;
}
