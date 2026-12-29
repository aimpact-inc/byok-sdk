/** What the owner is asked to allow, and the actions that follow. */
import { cardId, claimId, threadId, turnId } from '../../ids.js';
import {
  type About, type ActionReport, type Card, type CardEnd, type CardEnding, DIRECT_OWNER, type Decision, type OnCard, Refused, type Step,
  type Thread, asksOf,
} from '../../rules/index.js';
import { accepted, ask, written } from '../support/asked.js';
import {
  type CardRow, type Compare, type Comparison, type NotPorted, type Recorded, type State, type Table, type TurnRow, rowOf, rowsOf, words,
} from '../support/recorded.js';
import { OWNER, newBot, threadOf } from '../support/rows.js';

const CLAIM = claimId('claim');

/** Where a recorded card stands. */
export function cardWords(card: CardRow): string {
  const { error, result, run, runEnd } = card;
  if (card.state === 'pending') return `pending until ${card.expiresAt}`;
  if (card.state !== 'confirmed') return card.state;
  if (runEnd !== undefined) return `unknown: ${runEnd === 'restart' ? 'host_restarted' : runEnd}`;
  if (error === 'Cancelled by the owner before the connector started') return 'not run: cancelled';
  if (error?.startsWith('The Host no longer offers')) return 'not run: not_offered';
  if (error !== undefined) return `failed: ${error}`;
  if (result !== undefined) return `done: ${JSON.stringify(result)}`;
  return run ? `acting until ${run.deadlineAt}` : `approved by ${card.confirmedBy ?? 'owner'}`;
}

export function stepWords(step: Step): string {
  switch (step.kind) {
    case 'pending': return `pending until ${step.expiresAt}`;
    case 'approved': return `approved by ${step.approval.by.kind}`;
    case 'acting': return `acting until ${step.until}`;
  }
}

export function endingWords(ending: CardEnding): string {
  if (ending.kind !== 'approved') return ending.kind;
  const { outcome } = ending;
  switch (outcome.kind) {
    case 'done': return `done: ${outcome.result}`;
    case 'failed': return `failed: ${outcome.error}`;
    case 'not_run': return `not run: ${outcome.why}`;
    case 'unknown': return outcome.later.kind === 'learned' ? `unknown, then ${outcome.later.report.kind}` : `unknown: ${outcome.why}`;
  }
}

/** Which turn asked, and whom. */
export function aboutOf(turn: Pick<TurnRow, 'id' | 'threadId' | 'root' | 'authority'>): About {
  return {
    thread: threadId(turn.threadId),
    turn: turnId(turn.id),
    root: turnId(turn.root),
    ofMain: true,
    authority: turn.authority,
    audience: DIRECT_OWNER,
    owner: OWNER,
  };
}

/** The rows of one card. */
interface Asked {
  readonly thread: Thread;
  readonly card: Card;
  readonly end: CardEnd | null;
}

function askedIn(state: State, row: CardRow): Asked {
  const turn = rowOf(state.turns, row.turnId);
  const { action, summary, draft } = row.action;
  const ending = endingOfCard(row);
  return {
    thread: threadOf(state, turn.threadId),
    card: {
      id: cardId(row.id),
      about: aboutOf(turn),
      digest: 'digest',
      proposal: {
        kind: 'action',
        action: { name: action, contract: '1', repeatable: true },
        target: { kind: 'no_account' },
        summary,
        draft: JSON.stringify(draft),
      },
    },
    end: ending && { card: cardId(row.id), at: 0, ending },
  };
}

/** `null` for a card that is open. How a known end came about makes no difference to what follows. */
function endingOfCard(row: CardRow): CardEnding | null {
  const approval = { by: { kind: 'owner' }, at: 0 } as const;
  if (row.state === 'rejected' || row.state === 'expired') return { kind: row.state };
  if (row.runEnd !== undefined) return { kind: 'approved', approval, outcome: { kind: 'unknown', why: 'deadline', later: { kind: 'open' } } };
  if (row.result === undefined && row.error === undefined) return null;
  return { kind: 'approved', approval, outcome: { kind: 'done', result: '' } };
}

function take(asked: Asked, step: OnCard, now: number): Decision | Refused {
  return ask({ kind: 'card', bot: newBot(), thread: asked.thread, card: asked.card, new: turnId('new'), step }, now);
}

/** Where the card stands after a step. `null` when it had ended before, and the step did not change that. */
function standsAt({ thread, card }: Asked, answer: Decision | null): string | null {
  const [end] = answer ? written(answer, 'card_end') : [];
  if (end) return endingWords(end.ending);
  const now = (answer && written(answer, 'thread')[0]) ?? thread;
  const open = asksOf(now).find(each => each.kind === 'card' && each.card === card.id);
  return open?.kind === 'card' ? stepWords(open.step) : null;
}

/** The report that leads to where a recorded card stands. */
function reportOf({ error, result }: { readonly error?: string; readonly result?: object }): ActionReport {
  return error === undefined ? { kind: 'done', result: JSON.stringify(result) ?? null } : { kind: 'failed', error };
}

/** One step for all cards that wait, and another one for all actions that run. */
function expire({ rule, args: [now], before, after }: Recorded<readonly [number]>): Comparison {
  const cards = rowsOf(before.cards);
  return {
    recorded: () => words(cards.map(({ id }) => cardWords(rowOf(after.cards, id)))),
    here: () => words(cards.map(row => {
      const asked = askedIn(before, row);
      const answer = take(asked, { kind: 'expire' }, now);
      const isMeant = (rule === 'expireCards') === (row.state === 'pending');
      return standsAt(asked, isMeant && !(answer instanceof Refused) ? answer : null) ?? cardWords(row);
    })),
  };
}

/**
 * The turn that tells the Bot how a card ended. In the recording a later step queues it. Here the end of the
 * card does, so this ends the card again.
 */
function tellBot({ before, after }: Recorded): Comparison {
  const cards = rowsOf(before.cards);
  const made = rowsOf(after.turns).filter(({ id }) => before.turns?.[id] === undefined).map(({ root, authority }) => words(root, authority));
  return {
    recorded: () => words(cards.map(() => made.join())),
    here: () => words(cards.map(row => {
      const end = row.decisionReported === true ? null : endAgain(row);
      if (!end) return '';
      const answer = take(askedIn({ ...before, cards: { ...before.cards, [row.id]: end.open } }, end.open), end.step, end.now);
      const [turn] = answer instanceof Refused ? [] : written(answer, 'turn');
      return turn ? words(turn.root, turn.authority) : '';
    })),
  };
}

/** The card before its end, and the step that ended it. `null` for a card that is open. */
function endAgain(row: CardRow): { readonly open: CardRow; readonly step: OnCard; readonly now: number } | null {
  const { result, error, runEnd, ...open } = row;
  if (row.state === 'rejected') {
    const step: OnCard = { kind: 'decide', by: OWNER, shown: 'digest', verdict: 'reject', rule: null, end: null };
    return { open: { ...open, state: 'pending', expiresAt: Number.MAX_SAFE_INTEGER }, step, now: 1000 };
  }
  if (row.state === 'expired') return { open: { ...open, state: 'pending' }, step: { kind: 'expire' }, now: row.expiresAt };
  if (result === undefined && error === undefined && runEnd === undefined) return null;
  const step: OnCard = { kind: 'end', report: reportOf(row), end: null };
  return { open: { ...open, run: { deadlineAt: Number.MAX_SAFE_INTEGER } }, step, now: 1000 };
}

type CardStep = (asked: Asked, recorded: Recorded<readonly unknown[]>) => { readonly step: OnCard; readonly now: number };

/** A step of one card, in a case without the state around it. */
function oneCard(stepOf: CardStep): Compare {
  return (recorded: Recorded<readonly unknown[]>): Comparison | NotPorted => {
    const { card } = recorded.before;
    if (!card) return { notPorted: 'a card without a row' };
    const turn: TurnRow = {
      id: card.turnId, botId: 'main', threadId: 't', root: card.turnId, ordinal: 1, source: 'user', authority: 'owner', conclusion: 'succeeded',
    };
    const asked = askedIn({
      threads: { t: { id: 't', botId: 'main', title: 'T', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 1 } },
      turns: { [turn.id]: turn },
      cards: { [card.id]: card },
    }, card);
    return {
      recorded: () => {
        if (!recorded.after.card) throw new Error('the card is gone');
        return cardWords(recorded.after.card);
      },
      here: () => {
        const { step, now } = stepOf(asked, recorded);
        const answer = take(asked, step, now);
        if (answer instanceof Refused && answer.refusal === 'card_not_ready') return cardWords(card);
        const decision = accepted(answer);
        // Only this reply allows the caller to act.
        const mayAct = step.kind === 'start' && step.offer !== null;
        if (mayAct !== (decision.reply.kind === 'act')) throw new Error(`the reply is ${decision.reply.kind}`);
        return standsAt(asked, decision) ?? cardWords(card);
      },
    };
  };
}

const start: CardStep = ({ card }, { args }) => {
  const [now, runMs] = args as readonly [number, number];
  return { step: { kind: 'start', claim: CLAIM, offer: { action: card.proposal.action, runMs }, rule: null }, now };
};

const lose: CardStep = (_, { args }) => {
  if (args[0] !== 'restart') throw new Error('another reason');
  return { step: { kind: 'lose', claim: CLAIM, why: 'host_restarted' }, now: 0 };
};

/** The Host does not offer the action any more, or the call of its connector ended. */
const settleCall: CardStep = ({ end }, { before, after }) => before.card?.run
  ? { step: { kind: 'end', report: reportOf(after.card ?? {}), end }, now: 0 }
  : { step: { kind: 'start', claim: CLAIM, offer: null, rule: null }, now: 0 };

const settleRun: CardStep = ({ end }, { args }) => {
  const [ended, now] = args as readonly [{ readonly error?: string; readonly result?: object }, number];
  return { step: { kind: 'end', report: reportOf(ended), end }, now };
};

export type CardCommand =
  | { readonly kind: 'decide'; readonly cardId: string; readonly decision: 'confirmed' | 'rejected' }
  | { readonly kind: 'cancel_card'; readonly cardId: string };

/** The owner decides about a card, or cancels its action. */
export function commandCard(
  { before, after }: Pick<Recorded, 'before' | 'after'>, command: CardCommand, now: number, isAccepted: boolean,
): Comparison {
  const row = rowOf(before.cards, command.cardId);
  return {
    recorded: () => words(isAccepted, cardWords(rowOf(after.cards, row.id))),
    here: () => {
      const asked = askedIn(before, row);
      const verdict = command.kind === 'decide' && command.decision === 'confirmed' ? 'approve' : 'reject';
      const answer = take(asked, command.kind === 'decide'
        ? { kind: 'decide', by: OWNER, shown: 'digest', verdict, rule: null, end: asked.end }
        : { kind: 'cancel', by: OWNER }, now);
      // The time of the card is over. There the refusal expires it, here a command of its own does.
      const isLate = answer instanceof Refused && answer.refusal === 'too_late' && asked.end === null;
      const place = isLate ? take(asked, { kind: 'expire' }, now) : answer;
      return words(!(answer instanceof Refused), standsAt(asked, place instanceof Refused ? null : place) ?? cardWords(row));
    },
  };
}

export const CARDS: Table<Compare> = {
  expireCards: expire,
  expireCardRuns: expire,
  reportCardDecisions: tellBot,
  startCardRun: oneCard(start),
  endCardRun: oneCard(lose),
  settleCardCall: oneCard(settleCall),
  settleCardRun: oneCard(settleRun),
};
