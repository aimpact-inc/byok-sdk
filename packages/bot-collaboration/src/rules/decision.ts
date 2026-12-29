/** What a command answers: rows to write, effects to store in the same commit and a reply, or a refusal. */
import type { InstallationId, RunId } from '@byok-sdk/kernel';
import type { BotId, CardId, ThreadId, TurnId } from '../ids.js';
import type { Bot } from './bot.js';
import type { Root } from './budget.js';
import type { Card, CardEnd } from './card.js';
import type { Reactions } from './deed.js';
import type { Question, QuestionEnd } from './question.js';
import type { Receipt } from './retention.js';
import type { OpenRoutines, Routine } from './routine.js';
import type { Rule } from './rule.js';
import type { Slots } from './slots.js';
import type { Plan, Thread } from './thread.js';
import type { Turn, TurnEnd } from './turn.js';

/** The stored rows that a rule can write, by the `kind` of their {@link Row}. Each value is stored as the JSON that it is. */
export interface RowTypes {
  readonly bot: Bot;
  readonly thread: Thread;
  readonly turn: Turn;
  readonly turn_end: TurnEnd;
  readonly reactions: Reactions;
  readonly routine: Routine;
  readonly open_routines: OpenRoutines;
  readonly root: Root;
  readonly slots: Slots;
  readonly question: Question;
  readonly question_end: QuestionEnd;
  readonly card: Card;
  readonly card_end: CardEnd;
  readonly rule: Rule;
  readonly receipt: Receipt;
}

/** A row to write, for example `{ kind: 'thread', row: thread }`. */
export type Row = { [Kind in keyof RowTypes]: { readonly kind: Kind; readonly row: RowTypes[Kind] } }[keyof RowTypes];

/** Work outside of these rows. It is stored in the same commit and done at least once. */
export type Effect =
  | {
    readonly kind: 'start_run';
    readonly run: RunId;
    readonly turn: TurnId;
    readonly session: Plan;
  }
  | { readonly kind: 'cancel_run'; readonly run: RunId }
  /** Whoever carries out the action should stop, if it still can. */
  | { readonly kind: 'stop_action'; readonly card: CardId }
  /** No turn will use this session again. The device can remove it with its working directory. */
  | { readonly kind: 'release'; readonly device: InstallationId; readonly session: string }
  /** The Bot stopped. The Host sends the command `withdraw` for each of its threads that has work. */
  | { readonly kind: 'withdraw_work'; readonly bot: BotId }
  /** The root may have room again. The Host starts the turns that a used up budget keeps back. */
  | { readonly kind: 'retry_blocked'; readonly root: TurnId };

/** How a turn ended before somebody asked to stop it. */
export type TurnConclusion = 'succeeded' | 'declined' | 'expired' | 'failed' | 'cancelled' | 'superseded';

/** It names the turn that the owner saw, also when the turn that goes on with its work was stopped. */
export type TurnCancelResult = { readonly turnId: TurnId } & (
  /** The stop is stored. The device may still be stopping. */
  | { readonly result: 'cancelled' }
  | { readonly result: 'cancel_pending' }
  | { readonly result: 'already_settled'; readonly conclusion: TurnConclusion }
);

/** What the caller learns. A repeated request gets the same. */
export type Reply =
  | { readonly kind: 'done' }
  | { readonly kind: 'cancel'; readonly result: TurnCancelResult }
  | { readonly kind: 'thread'; readonly thread: ThreadId }
  /** The turn that answers the message. Several messages can get the same. */
  | { readonly kind: 'turn'; readonly turn: TurnId }
  /**
   * The caller, and nobody else, now carries out the action of the card. It is a reply and not an effect,
   * because an effect can arrive twice and an action outside must not. When the caller dies, the action has
   * an unknown end.
   */
  | { readonly kind: 'act'; readonly card: CardId; readonly until: number };

export type Decision =
  | { readonly kind: 'commit'; readonly rows: readonly Row[]; readonly effects: readonly Effect[]; readonly reply: Reply }
  /** The command has nothing left to change. Nothing is written. */
  | { readonly kind: 'unchanged'; readonly reply: Reply };

export const DONE: Reply = Object.freeze({ kind: 'done' });

export function commit(rows: readonly Row[], reply: Reply = DONE, effects: readonly Effect[] = []): Decision {
  return { kind: 'commit', rows, effects, reply };
}

export function unchanged(reply: Reply = DONE): Decision {
  return { kind: 'unchanged', reply };
}

/** What a turn waits for. `home`: another run writes in the home of the Bot. */
export type Full = 'bot' | 'device' | 'home';

/** What each {@link Refusal} without data means, in words for a person. */
const REFUSALS = {
  bot_suspended: 'the Bot is suspended',
  bot_archived: 'the Bot is archived',
  thread_closed: 'the thread is closed',
  main_thread: 'the main thread does not allow this',
  only_main: 'only the main thread allows this',
  routine_active: 'the routine of the thread has not ended',
  routine_ended: 'the routine has ended',
  queue_full: 'too many turns wait in the thread',
  thread_busy: 'a turn of the thread already runs',
  no_message: 'nobody said this',
  nothing_to_start: 'no turn waits, or another one is next',
  budget_exhausted: 'the root has used up its budget',
  not_due: 'it is not time for this yet',
  not_for_review: 'the owner is not asked about this result now',
  not_the_owner: 'the owner is asked, and this is somebody else',
  card_differs: 'the card is not the one that was shown',
  already_decided: 'the card was decided in another way',
  already_answered: 'the question has another answer',
  too_late: 'the time to decide is over',
  invalid_answer: 'the question does not take this answer',
  card_not_ready: 'the action of the card cannot start or end now',
  claimed_by_another: 'somebody else carries out the action',
  always_ask: 'the owner has to be asked about this every time',
  provider_unavailable: 'the selected provider is not available',
  tool_authorization_unsupported: 'the user on this device does not let agents run without asking',
  request_reused: 'the request was already used for something else',
  // It was carried out. Only its answer is gone.
  request_expired: 'the request is so old that its answer is forgotten',
  // The caller loaded a row that the command is not about.
  wrong_row: 'the rows do not belong together',
} as const;

/** Why a command changes nothing. */
export type Refusal = keyof typeof REFUSALS | { readonly kind: 'no_slot'; readonly full: Full };

/** A refusal in words for a person. */
export function refusalText(refusal: Refusal): string {
  return typeof refusal === 'string' ? REFUSALS[refusal] : 'no slot is free';
}

/** A rule throws it instead of an answer. */
export class Refused extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusalText(refusal));
    this.name = 'Refused';
  }
}

/** A value is outside of its limits, for example a title that is too long. */
export class UnfitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnfitError';
  }
}
