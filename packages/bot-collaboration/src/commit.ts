import {
  type ExecutionTemplate,
  type Intent,
  type Json,
  type LedgerState,
  concludeOccurrence,
  enqueue,
  project,
  promoteOccurrence,
  taskId as taskIdOf,
} from '@byok-sdk/host';
import type { ApplicationRows, HostLedger } from '@byok-sdk/host/node';
import { intentFor, stateOf, type CollaborationState, type Turn, type TurnFailure } from './model.js';
import { admitLedgerWouldDo } from './ledger-compatibility.js';
import { intentRows } from './intents.js';
import { turnIntentRetired } from './compaction.js';
import { concludeRoutineTurn, routineOccurrence, type BotRoutine } from './routines.js';
import { dreamHolds, dreamIntentIds } from './dream.js';
import { syncTurn, type ExecutionUsageFact, type ResolveTurnExecution, type SyncFacts, type SyncOptions } from './rules/sync.js';
import { autonomousIntentIds, userFirst } from './rules/priority.js';
import { cardCallDue, cardRunning, commitCommand, endCardRun, refuseRetired, retiredIdentity, settleCardCall, startCardRun, type AdmittedIds, type Command,
  type CommandPorts } from './rules/commands.js';
import { expireCard, recordCardResultTurn, validateCardClaim, type CardClaimValidationOptions, type CardSettle } from './rules/cards.js';
import { confirmableSpecOf, outcomeOffer, type CheckedOffer, type ConfirmableSpec } from './rules/schema.js';
import type { CommandRecord, CommitRequest, CommitResult } from './rules/commit.js';
import { botDeviceRefusal } from './topology.js';
import { retainRoots, type RetentionInput, type RetentionLimits, type RetentionResult } from './retention.js';
import { refuseExported, refuseImported } from './switch.js';
import { clearFreshReaderSession, executionStartedAt, failureOfTerminal, memoryWarningOfTerminal, retryDeclinedResume, retryOnAnotherAccount,
  terminalSummaryText, usageOfExecution } from './rules/terminal-facts.js';
import { json, stampTurnEnded } from './rules/turn.js';

// The L store of the commit contract (#739 D1): one K4 ledger transaction holds the state change,
// the command record and the outbox rows. K4 deduplicates terminals and messages, so L records no callback.
// Retention (#798) moves settled rows into K4 application rows of the same transaction.
// A sync step (#793 D2b) writes in the transaction of the Host sync. It records no command and keeps the revision.
export { CommitConflict, revisionOf, type CommitRequest, type CommitResult, type Disposition, type OutboxIntent } from './rules/commit.js';
export type { Command, CommandPorts } from './rules/commands.js';

/**
 * One K8 write to an L ledger in one ledger transaction (#975). It refuses a ledger that holds an uncommitted switch import
 * before the work runs. It refuses while the domain is exported after the work, so a new command on a frozen or H-owned
 * device still gets its device refusal. A refusal the work raises first (a replayed command id, an id conflict,
 * `stale_revision`, `RetentionRefused`) also comes before the export's; each refusal rolls the transaction back.
 */
export function writeLedger<T>(ledger: Pick<HostLedger, 'transaction'>, apply: (state: LedgerState, rows: ApplicationRows) => T): T {
  return ledger.transaction((s, rows) => {
    admitLedgerWouldDo(ledger, stateOf(s.application));
    refuseImported(stateOf(s.application));
    const result = apply(s, rows);
    refuseExported(stateOf(s.application));
    return result;
  });
}
/**
 * The scope of an L ledger is its tenant. `ports` gets the transaction state, so outbox writes join the commit.
 * Moved command records and tombstones come from K4 application rows of the same transaction (#798).
 */
export function commitInLedger(ledger: HostLedger, request: CommitRequest<Command>, ports: (s: LedgerState) => CommandPorts): CommitResult {
  return writeLedger(ledger, (s, rows) => commitInRows(stateOf(s.application), ledger.tenant, request, rows, ports(s)));
}
/**
 * One command in a K4 transaction of the ledger with tenant `scope`, which holds `rows`: an owner command, or a K4 outcome,
 * message or occurrence callback.
 */
export function commitInRows(state: CollaborationState, scope: string, request: CommitRequest<Command>, rows: ApplicationRows,
  ports: CommandPorts): CommitResult {
  let admitted: AdmittedIds | undefined;
  const result = commitCommand(state, request, { scope, recordCallbacks: false,
    archived: id => rows.get('commands', id) as CommandRecord | undefined, admitted: ids => { admitted = ids; } }, ports);
  refuseRetired(admitted, (namespace, id) => rows.isRetired(namespace, id));
  return result;
}
/** One retention call in one ledger transaction. K4 facts come from the same state. */
export function retainInLedger(ledger: HostLedger, input: RetentionInput, limits: RetentionLimits): RetentionResult {
  return writeLedger(ledger, (s, rows) => retainRoots(stateOf(s.application), input, limits, {
    hasIntent: turnId => !!intentFor(s, turnId),
    occurrenceOpen: turnId => { const occurrence = s.occurrences[routineOccurrence({ id: turnId })]; return !!occurrence && !occurrence.conclusion; },
  }, rows));
}
/**
 * The intents that user input goes ahead of (#1229): a Bot Turn whose source is autonomous (`isAutonomous`)
 * and a dream (#1475). A self continuation or an answer result keeps its FIFO position.
 */
function prioritiseUser(s: LedgerState, state: ReturnType<typeof stateOf>, user: Intent): void {
  // K4 keys an intent by the hash of its key, so the priority rule compares intent ids.
  const autonomous = autonomousIntentIds(Object.values(state.turns), dreamIntentIds(state));
  const plan = userFirst(Object.values(s.intents), user.id, autonomous, s.sequence);
  if (!plan) return;
  for (const { id, sequence } of plan.assignments) s.intents[id]!.sequence = sequence;
  s.sequence = plan.sequence;
}
export function terminalFailure(s: LedgerState, turnId: string): TurnFailure | undefined {
  const row = intentFor(s, turnId);
  return failureOfTerminal(row && s.executions[row.taskId]?.terminal?.envelope);
}
function executionUsages(s: LedgerState, turnId: string): ExecutionUsageFact[] {
  const row = intentFor(s, turnId);
  if (!row) return [];
  const usages: ExecutionUsageFact[] = [];
  for (let generation = 0; generation <= row.generation; generation++) {
    const id = taskIdOf(row.key, generation), execution = s.executions[id];
    if (!execution) continue;
    const usage = usageOfExecution(id, execution.started, execution.attempt, execution.terminal?.envelope);
    if (usage) usages.push(usage);
  }
  return usages;
}
/**
 * One sync step of one Turn in the L ledger, inside the caller's transaction. The Host sync loop calls it for each Turn.
 * The K4 writes stay here: `enqueue`, `promoteOccurrence`, the intent cancel and the occurrence conclusion.
 * Returns true when the step queued work or concluded an occurrence, so that K4 drains again.
 */
export function syncTurnInLedger(ledger: HostLedger, s: LedgerState, rows: ApplicationRows, turn: Turn, options: SyncOptions<BotRoutine>,
  resolveExecution?: ResolveTurnExecution<ExecutionTemplate>): boolean {
  const state = stateOf(s.application);
  refuseImported(state);
  const prior = intentFor(s, turn.id);
  const terminal = prior && s.executions[prior.taskId]?.terminal?.envelope;
  if (retryDeclinedResume(state, turn, prior?.conclusion, prior?.execution.payload.session.mode, terminal)
    || retryOnAnotherAccount(state, turn, prior?.conclusion, failureOfTerminal(terminal), options.anotherAccount)) {
    refuseExported(state);
    return true;
  }
  const facts: SyncFacts = {
    intent: intentRows(s).intent,
    declineCode: () => terminal?.type === 'task.decline' ? terminal.payload.code : undefined,
    executionStarted: id => { const row = intentFor(s, id); return !!row && !!s.executions[row.taskId]?.started; },
    executionStartedAt: id => { const row = intentFor(s, id); return row ? executionStartedAt(s.executions[row.taskId]?.attempt) : undefined; },
    executionUsages: id => executionUsages(s, id),
    failure: id => terminalFailure(s, id),
    memoryWarning: id => {
      const row = intentFor(s, id);
      return memoryWarningOfTerminal(row && s.executions[row.taskId]?.terminal?.envelope);
    },
    terminalText: id => {
      const row = intentFor(s, id);
      return terminalSummaryText(row && s.executions[row.taskId]?.terminal?.envelope);
    },
    preparationError: id => intentFor(s, id)?.preparationError,
    retired: id => turnIntentRetired(ledger, s, turn, options.now) ? 'result_retired' : retiredIdentity(id, (namespace, row) => rows.isRetired(namespace, row)) ? 'turn_retired' : undefined,
    // #957: a Turn whose Bot's device is frozen for a switch, or owned by H, is held and never frozen into an intent.
    deviceRefusal: botId => botDeviceRefusal(state, botId),
    dreamHold: botId => dreamHolds(s).get(botId),
  };
  const step = syncTurn(state, turn, facts, options, (key, value) => project(s, key, value), resolveExecution);
  const more = applyStep();
  const offer = step?.kind === 'freeze' ? step.input.execution : step?.kind === 'routine' ? step.execution : undefined;
  clearFreshReaderSession(state, turn, offer);
  // The caller's transaction rolls the step back on an uncommitted import or an exported domain (#975).
  refuseExported(state);
  return more;
  function applyStep(): boolean {
    switch (step?.kind) {
      case 'freeze': {
        const input = step.input;
        // A reader-capacity decline is a scheduler defect, so this lane never queues a K4 retry.
        const intent = enqueue(s, ledger.tenant, input.execution.payload.homeAccess === 'memory-reader'
          ? { ...input, retry: { maxAttempts: 1, delaysMs: [], retryFailures: false } }
          : input);
        // #1229 item 1: a user-source intent goes ahead of queued, never-submitted autonomous intents
        // of the same Agent FIFO. Submitted work keeps its order and its taskId generation; the order lives in the ledger.
        if (step.input.source === 'user') prioritiseUser(s, stateOf(s.application), intent);
        return true;
      }
      case 'routine': promoteOccurrence(s, ledger.tenant, routineOccurrence(turn), step.execution); return true;
      case 'cancel': intentFor(s, turn.id)!.cancelReason = 'cancelled'; return false;
      // A concluded occurrence can make a staged version due, so the next pass drains K4 again.
      case 'ended': return turn.source === 'routine' && concludeRoutineTurn(s, turn);
      default: return false;
    }
  }
}

/** K4 marks an older unpromoted slot at wake admission. K8 settles it without waiting for the running Turn. */
export function supersedeWaitingRoutine(s: LedgerState, turn: Turn, now: number,
  publish: (key: string, value: Json) => void = (key, value) => project(s, key, value)): boolean {
  if (turn.source !== 'routine' || turn.conclusion) return false;
  const occurrence = s.occurrences[routineOccurrence(turn)];
  if (!occurrence?.hook?.executionSuperseded || occurrence.intentId || occurrence.conclusion) return false;
  concludeOccurrence(s, occurrence.key, 'superseded');
  turn.status = 'failed'; turn.conclusion = 'superseded';
  stampTurnEnded(stateOf(s.application), turn, now);
  delete turn.blockedReason;
  publish(`bot-turn:${turn.id}`, json({ owner: turn.botId, ...turn }));
  turn.reported = true;
  return true;
}
/** What a connector's `start` receives (ADR-058 D4): the card id, the confirmed branch and draft, and the run deadline. */
export interface CardStart { readonly id: string; readonly action: string; readonly draft: Json; readonly deadlineAt: number }
/** What a connector's optional `find` receives (T31, Settled #13) to look up an `unknown` card's outcome. */
export interface Find { readonly id: string; readonly action: string; readonly draft: Json }
/**
 * The two-phase card connector of L and H (ADR-058 D4, T31). `start` returns once it has taken the card over; a throw
 * means it did not. The effect ends with the Host's `settleCard`. `signal` aborts when the Host gives the run up.
 * Optional `find` looks up the later outcome of an `unknown` card (Settled #13): returning `undefined` means still
 * unknown, returning `CardSettle` records the first learned result/error without starting a new Turn.
 */
export interface CardConnector {
  start(card: CardStart, signal: AbortSignal): Promise<void> | void;
  find?(card: Find, signal: AbortSignal): Promise<CardSettle | undefined> | CardSettle | undefined;
}
export function hasClaimableCardRun(
  cards: CollaborationState['cards'],
  live: (cardId: string) => boolean,
): boolean {
  return Object.values(cards).some(card => (cardRunning(card) && !live(card.id)) || cardCallDue(card));
}
/**
 * L's card claim step (ADR-058 D4, Correction #13, Settled #7). One transaction ends each running card that `live`
 * does not own as `restart` (emitting its `action_result` Turn atomically), expires approved cards past their 24h
 * start deadline, and claims each due card's one `start` with the run deadline of its branch in `offer`. A card whose
 * branch the offer no longer has fails with no start (and creates its `action_result` Turn atomically). The caller
 * starts the returned cards after the commit, so a claim always precedes its call and a crash leaves a run that the
 * next Host ends.
 */
export function claimCardRuns(
  ledger: HostLedger,
  offer: CheckedOffer,
  now: number,
  live: (cardId: string) => boolean,
  snapshot?: LedgerState,
  confirmableForBot?: (botId: string, base: readonly ConfirmableSpec[]) => readonly ConfirmableSpec[],
  validation?: CardClaimValidationOptions,
): CardStart[] {
  const pre = snapshot ?? ledger.snapshot();
  const cards = (pre.application.collaboration as unknown as CollaborationState | undefined)?.cards;
  if (!cards || !hasClaimableCardRun(cards, live)) return [];
  return writeLedger(ledger, s => {
    const starts: CardStart[] = [];
    const state = stateOf(s.application);
    const emit = (key: string, value: Json) => project(s, key, value);
    const botOffers = new Map<string, CheckedOffer>();
    const specFor = (card: CollaborationState['cards'][string]): ConfirmableSpec | undefined => {
      if (confirmableForBot) {
        const botId = state.turns[card.turnId]?.botId;
        if (botId !== undefined) {
          let botOffer = botOffers.get(botId);
          if (botOffer === undefined) {
            botOffer = outcomeOffer({
              ...(offer.actions ? { actions: offer.actions } : {}),
              ...(offer.timeZones ? { timeZones: offer.timeZones } : {}),
              confirmable: confirmableForBot(botId, offer.confirmable ?? []),
            });
            botOffers.set(botId, botOffer);
          }
          return confirmableSpecOf(botOffer, card.action.action);
        }
      }
      return confirmableSpecOf(offer, card.action.action);
    };
    for (const card of Object.values(state.cards)) {
      if (cardRunning(card) && !live(card.id)) endCardRun(card, 'restart', now, state, emit);
      expireCard(card, now, state, emit);
      if (!cardCallDue(card)) continue;
      const check = validateCardClaim(state, card, specFor(card), now, validation);
      if (!check.ok) {
        settleCardCall(card, { error: new Error(check.error) });
        card.outcome = { kind: 'not_run', reason: check.reason, error: check.error };
        recordCardResultTurn(state, card, emit);
        continue;
      }
      startCardRun(card, now, check.runDeadlineMs);
      starts.push({ id: card.id, action: card.action.action, draft: card.action.draft, deadlineAt: card.run!.deadlineAt });
    }
    return starts;
  });
}
