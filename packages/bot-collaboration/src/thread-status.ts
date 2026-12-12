import { occurrenceIntentKey, type LedgerState } from '@byok-sdk/server/execution-core';
import { intentFor, stateOf } from './model.js';
import { cardCallDue, cardRunning } from './rules/cards.js';
import type { BotRoutine } from './routines.js';
import { cardFact, questionFact, routineThreadId, type QueueItem, type ThreadFacts, type ThreadRuntimeFacts } from './rules/threads.js';
import { turnForIntent } from './rules/turn.js';
import { watchThreadFact, type WatchFacts } from './rules/watches.js';

/**
 * The facts of `threadStatus` (ADR-057 D9) from one ledger snapshot: the K8 rows of the thread, the K4 intents of its
 * Bot's writer queue, and optional runtime/scheduler facts (`concurrencyFull`, `providerExhausted`, `memoryWarning`,
 * `sessionReset`). A Host builds them here and never stores the status. `watches` are the Host's watch facts: a watch
 * thread's idle reason reads its last status read (ADR-059 D7).
 */
export function threadFacts(ledger: LedgerState, threadId: string, viewer: string, routines: readonly BotRoutine[], watches?: WatchFacts,
  runtime?: ThreadRuntimeFacts): ThreadFacts {
  const state = stateOf(ledger.application), thread = state.threads[threadId]!;
  const turns = Object.values(state.turns).filter(turn => turn.threadId === threadId);
  const inThread = (turnId: string) => Object.hasOwn(state.turns, turnId) && state.turns[turnId]!.threadId === threadId;
  const intentOf = (key: string) => intentFor(ledger, key);
  const running = turns.find(turn => !turn.conclusion && intentOf(turn.id)?.phase === 'inflight');
  const queued = turns.find(turn => !turn.conclusion && turn.status !== 'blocked' && turn !== running);
  // Reader Turns share only their own thread queue. Main waits on the Agent's writer queue.
  const mine = queued && intentOf(queued.id);
  const agent = Object.values(state.turns).map(turn => turn.botId === thread.botId ? intentOf(turn.id)?.agent : undefined).find(id => id !== undefined);
  const dreams = new Set(Object.keys(state.dreams?.open ?? {}).map(key => occurrenceIntentKey(key)));
  const ahead: QueueItem[] = queued === undefined || agent === undefined ? [] : Object.values(ledger.intents)
    .filter(intent => intent.agent === agent && !intent.conclusion && intent.id !== mine?.id && (!mine || intent.sequence < mine.sequence))
    .sort((a, b) => b.sequence - a.sequence)
    .flatMap((intent): QueueItem[] => {
      const turn = turnForIntent(state.turns, intent.key);
      if (turn && (turn.threadId === threadId || thread.origin === 'main' && intent.execution.payload.homeAccess !== 'memory-reader')) {
        return [{ kind: 'turn', id: turn.id, ...(turn.threadId === undefined ? {} : { threadId: turn.threadId }) }];
      }
      return thread.origin === 'main' && dreams.has(intent.key) ? [{ kind: 'dream', id: intent.key }] : [];
    });
  const batch = Object.values(state.inputBatches ?? {}).find(row => row.threadId === threadId && row.state === 'open');
  const routine = thread.origin === 'routine' ? routines.find(row => routineThreadId(row.owner, row.id) === threadId) : undefined;
  const nextRunAt = routine && routine.lifecycle !== 'completed'
    ? Object.values(ledger.routines).find(row => row.definition.id === routine.id)?.next?.availableAt : undefined;
  const viewed = state.threadViews[threadId]?.[viewer];
  const watch = thread.origin === 'watch' ? watchThreadFact(state, threadId, watches) : undefined;
  const threadQuestions = Object.values(state.questions).filter(q => inThread(q.turnId));
  const threadCards = Object.values(state.cards).filter(card => inThread(card.turnId));
  return {
    turns: turns.map(turn => ({
      id: turn.id, status: turn.status,
      ...(turn.conclusion === undefined ? {} : { conclusion: turn.conclusion }),
      ...(turn.cancelReason === undefined ? {} : { cancelReason: turn.cancelReason }),
      ...(turn.blockedReason === undefined ? {} : { blockedReason: turn.blockedReason }),
      ...(turn.endSeq === undefined ? {} : { endSeq: turn.endSeq }),
      ...(turn.endedAt === undefined ? {} : { endedAt: turn.endedAt }),
      ...(statusNote(turn.outcome) === undefined ? {} : { statusNote: statusNote(turn.outcome)! }),
      ...(turn.failure === undefined ? {} : { failure: turn.failure }),
      ...(turn.memoryWarning === undefined ? {} : { memoryWarning: turn.memoryWarning }),
      ...(turn.sessionReset === undefined ? {} : { sessionReset: turn.sessionReset }),
    })),
    questions: threadQuestions.filter(q => q.answer === undefined && !q.closed).map(q => q.id),
    questionFacts: threadQuestions.map(questionFact),
    cards: threadCards.filter(card => card.state === 'pending').map(card => card.id),
    cardFacts: threadCards.map(cardFact),
    actions: threadCards.filter(card => cardCallDue(card) || cardRunning(card)).map(card => card.id),
    delegations: Object.values(state.delegations).filter(d => !d.verdict && inThread(d.fromTurnId)).map(d => d.id),
    ...(batch ? { batch: { id: batch.id, sealAt: batch.sealAt } } : {}),
    ...(running ? { running: running.id } : {}),
    ahead,
    ...(typeof nextRunAt === 'number' ? { nextRunAt } : {}),
    ...(watch ? { watch } : {}),
    ...(viewed === undefined ? {} : { lastViewedSeq: viewed }),
    ...(runtime?.toolApproval === undefined ? {} : { toolApproval: runtime.toolApproval }),
    ...(runtime?.concurrencyFull === undefined ? {} : { concurrencyFull: runtime.concurrencyFull }),
    ...(runtime?.providerExhausted === undefined ? {} : { providerExhausted: runtime.providerExhausted }),
    ...(runtime?.memoryWarning === undefined ? {} : { memoryWarning: runtime.memoryWarning }),
    ...(runtime?.sessionReset === undefined ? {} : { sessionReset: runtime.sessionReset }),
  };
}
function statusNote(outcome: unknown): string | undefined {
  const note = outcome && typeof outcome === 'object' && !Array.isArray(outcome) ? (outcome as { status_note?: unknown }).status_note : undefined;
  return typeof note === 'string' ? note : undefined;
}
