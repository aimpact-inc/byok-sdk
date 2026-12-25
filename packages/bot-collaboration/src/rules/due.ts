import type { Card } from './turn.js';
import { CARD_APPROVAL_START_MS, CARD_UNKNOWN_FIND_MS, cardCallDue, cardRunning } from './cards.js';
import type { CoalesceState } from './coalesce.js';
import { mailboxDue, type MailboxState } from './mailbox.js';
import { questionDue, type QuestionState } from './questions.js';
import type { StateThreadFactsSlice, Thread, ThreadStatus } from './threads.js';
import { autoCloseDue } from './thread-actions.js';

/**
 * The times when a Host sync has collaboration work to do (#793 S4, ADR-057 D6/D9, ADR-0082, #3524):
 * each open input batch's seal, each pending card's expiry, each approved card's 24h start deadline (Settled #7),
 * each running card's run deadline (ADR-058 D4), each open unknown card's 24h `find` expiry (Settled #13),
 * expiring questions (`questionDue`), mailbox report debounce flushes (`mailboxDue`), and 7-day idle thread
 * auto-close (`autoCloseDue`). L arms its timer with them; H stores their minimum as its scope's due time.
 */
export function collaborationDue(
  state: CoalesceState & {
    readonly cards: Readonly<Record<string, Card>>;
    readonly mailbox?: MailboxState;
    readonly threads?: QuestionState['threads'];
    readonly threadViews?: StateThreadFactsSlice['threadViews'];
    readonly turns?: QuestionState['turns'];
    readonly budgets?: QuestionState['budgets'];
    readonly questions?: QuestionState['questions'];
    readonly team?: QuestionState['team'];
  },
  statusOf?: (thread: Thread) => ThreadStatus,
  canDispatch?: (botId: string, root: string) => boolean,
): number[] {
  return [
    ...Object.values(state.inputBatches ?? {}).filter(batch => batch.state === 'open').map(batch => batch.sealAt),
    ...Object.values(state.cards).filter(card => card.state === 'pending').map(card => card.expiresAt),
    ...Object.values(state.cards).filter(card => cardCallDue(card) && card.decidedAt !== undefined).map(card => card.decidedAt! + CARD_APPROVAL_START_MS),
    ...Object.values(state.cards).filter(cardRunning).map(card => card.run!.deadlineAt),
    ...Object.values(state.cards).filter(card => card.outcome?.kind === 'unknown' && card.outcome.later.kind === 'open').map(card => card.outcome!.kind === 'unknown' ? card.outcome!.at + CARD_UNKNOWN_FIND_MS : 0),
    ...(state.questions && state.turns && state.threads && state.budgets && state.team
      ? questionDue({
        questions: state.questions,
        turns: state.turns,
        threads: state.threads,
        budgets: state.budgets,
        team: state.team,
      })
      : []),
    ...mailboxDue(state, canDispatch),
    ...(state.threads && state.threadViews && state.turns
      ? autoCloseDue({
        threads: state.threads,
        threadViews: state.threadViews,
        turns: state.turns,
        cards: state.cards,
        ...(state.questions ? { questions: state.questions } : {}),
        ...(state.inputBatches ? { inputBatches: state.inputBatches } : {}),
      }, statusOf)
      : []),
  ];
}
