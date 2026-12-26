import type { AskUserAction, ConfirmableAction, InputImageBlobRef } from '@byok-sdk/protocol';
import { sealAtBoundary, validateInputImages, type Authority, type BatchTurn, type CoalesceState } from './coalesce.js';
import { ThreadError, type SessionResetReason, type ThreadsState } from './threads.js';
import type { CardConfirmer, StandingRuleTarget } from './standing-rules.js';
import type { RootBudgetPolicy } from './budget.js';
export type { CardConfirmer };

/**
 * Turn rows and the rows that a Turn makes, as pure rules (#739 D1, #3524 Step 4b).
 * The functions change only the rows that the caller gives and do no I/O.
 */
/** The same JSON value type as the K4 `Json`. Rules do not import K4 types. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export function json(value: unknown): Json { return JSON.parse(JSON.stringify(value)) as Json; }
export type Publish = (id: string, value: Json) => void;
/** The same values as the K4 intent `Conclusion`. Rules do not import K4 types. */
export type Conclusion = 'succeeded' | 'failed' | 'declined' | 'cancelled' | 'expired' | 'superseded';
/** The current K4 intent of one Turn. */
export interface IntentFact { taskId: string; conclusion?: Conclusion; cancelReason?: 'expired' | 'cancelled' }
/** K4 intent lookup by Turn id. A Turn with no K4 intent has no fact. */
export interface IntentRows { intent(turnId: string): IntentFact | undefined }
/**
 * The receipt of one accepted Agent message, written while the Turn still runs. A Host shows a reply only when the intent of
 * `turnId` concluded `succeeded` with this task id (#1762): any other reply was accepted, but its Turn outcome was not applied.
 */
export interface AcceptedReply {
  /** The intent key. For a Bot Turn, it is the Turn id. */
  turnId: string; messageId: string; contentHash: string; contentType: string; acceptedAt: number;
}

/** Max queued turns + reserved open ask slots per thread (Settled #1 & #6, Correction #20). */
export const THREAD_QUEUE_LIMIT = 64;
/** Max simultaneous open questions + cards per thread (Settled #6, Correction #20). */
export const THREAD_OPEN_ASKS_LIMIT = 16;

export type TurnSource = 'user' | 'continuation' | 'answer' | 'action_result' | 'routine'
  | 'thread_open' | 'thread_message' | 'thread_report' | 'forward';
export const TURN_SOURCES: readonly TurnSource[] = ['user', 'continuation', 'answer', 'action_result', 'routine',
  'thread_open', 'thread_message', 'thread_report', 'forward'];
/** Structured failure fact captured from a terminal `task.fail` envelope (ADR-057 D9 / ADR-064). */
export interface TurnFailure {
  readonly class: string;
  readonly reason?: string;
  readonly resetsAt?: string;
  readonly scope?: 'account' | 'model' | 'unknown';
}
/** An active execution generation reserved against a root's duration budget (ADR-0083). */
export interface ActiveBudgetRun {
  readonly startedAt: number;
}
/** The message a forward Turn quotes (D4b): an owner input (`inputId`) or the Bot reply of Turn `turnId`. Never a copy of it. */
export interface MessageRef { turnId: string; inputId?: string }

/** Sum type for how a Turn concluded (Improvement #2). */
export type TurnEndingState =
  | { readonly kind: 'succeeded' }
  | { readonly kind: 'failed'; readonly failure?: TurnFailure; readonly settleCode?: 'outcome_failed' | 'coordination_input_invalid' }
  | { readonly kind: 'declined'; readonly code?: string }
  | { readonly kind: 'cancelled'; readonly reason: 'expired' | 'cancelled' | 'turn_stopped' | 'bot_stopped' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'superseded' };

export interface Turn {
  /** The provider template bound to the frozen execution. Retargeting the thread cannot change it. */
  provider?: string;
  id: string; root: string; botId: string;
  /** ADR-057 D1: the thread of this Turn, set at insert and never changed. */
  threadId: string;
  /** Absolute 1-based position in the thread, assigned at insert. */
  readonly ordinal: number;
  source: TurnSource;
  /** Priority lane assigned on insert (Improvement #7). */
  lane?: 'foreground' | 'background';
  request: string; images?: readonly InputImageBlobRef[]; status: 'queued' | 'processing' | 'succeeded' | 'failed' | 'blocked' | 'delivered';
  /** Set at insert and never changed. Absent counts as `bot`: only `owner` turns can manage the team. */
  authority?: Authority;
  /** Input batch Turns: the user inputs that this one reply answers, in arrival order. */
  inputIds?: string[];
  /** Direct coalescing deadline on queued Turn (Improvement #3). */
  joinsUntil?: number;
  /** A forward Turn (D4b): the message it quotes. The author, thread and authority come from that record. */
  forwardedFrom?: MessageRef;
  /** Host clock timestamp (`now`) when this Turn was created (optional; used with `bot.stoppedAt`). */
  createdAt?: number;
  /** Bot stop epoch active when this Turn was created (GK4B2-010; absent before first Bot stop). */
  botEpoch?: number;
  /**
   * The `sequence` value at which this Turn concluded. `threadStatus` compares it with the owner's last viewed
   * position (ADR-057 D9). Written on every terminal path alongside `endedAt`.
   */
  endSeq?: number;
  /** Host clock timestamp (`now`) when this Turn concluded, used for 7-day auto-close (ADR-057 D9). */
  endedAt?: number;
  /** Sum-type ending populated at conclusion (Improvement #2). */
  ending?: TurnEndingState;
  /** K4 cancel reason when `conclusion === 'cancelled'`: `'expired'` means claim raced deadline (failed); `'cancelled'` or absent means owner-cancelled (idle). */
  cancelReason?: 'expired' | 'cancelled';
  /** Structured failure fact from the terminal `task.fail` envelope (ADR-057 D9). */
  failure?: TurnFailure;
  /** ADR-057 D9: workspace-relative paths when an executor Turn wrote under agent home memory (`reader-attributed`). */
  memoryWarning?: readonly string[];
  /** ADR-057 D4 / D9: set when this Turn started a fresh session instead of resuming an earlier thread session. */
  sessionReset?: SessionResetReason;
  /**
   * ADR-066 D4: how many times this executor Turn was resubmitted on another account of the same AI after its account
   * ran out of quota. Each resubmission runs under its own derived K4 intent key.
   */
  accountRetries?: number;
  /** Settled #18: number of NotStarted requeues already used (0 or 1). */
  notStartedRetries?: number;
  /** O(1) idempotency guard for root budget settlement of this Turn's settled execution (Improvement #8: no unbounded `Budget.settled` map). */
  budgetSettledTaskId?: string;
  /** History mode: the hash of the injected history that this Turn's offer froze (#739 Q4b). */
  historyDigest?: string;
  /**
   * A sealed routine Turn (#953): the occurrence's routine version, whose member-sealed template is the whole instruction.
   * Its `request` is empty. Set at insert and never changed.
   */
  sealedRoutine?: SealedRoutineRef;
  /** Set while the sync holds this Turn because its Bot's device has no active binding (#956) or is frozen for an owner switch (#957). */
  held?: 'device_not_bound' | 'device_switching';
  /**
   * The code of a refused image submission or a terminal that the owner settled with `failStuckIntent` (#1405).
   */
  settleCode?: 'outcome_failed' | 'coordination_input_invalid';
  blockedReason?: string; profileFailure?: { sequence: number; revision: string; reason: string }; outcome?: Json; conclusion?: string; reported?: boolean;
}
export interface SealedRoutineRef { routineId: string; definitionVersion: number }
const FRESH_RETRY_SUFFIX = ':fresh';
const ACCOUNT_RETRY_SUFFIX = ':account-';
/** A derived key: the Turn id, then `:fresh` after a declined resume, then `:account-<n>` after the n-th account switch. */
const DERIVED_KEY = /^(.+?)(:fresh)?(?::account-([1-9][0-9]*))?$/u;
type IntentKeyed = Pick<Turn, 'id' | 'sessionReset' | 'accountRetries'>;
/** The live K4 key of a Turn. A declined resume and each account switch resubmit under a new derived key. */
export function turnIntentKey(turn: IntentKeyed): string {
  return turn.id + (turn.sessionReset === 'resume_failed' ? FRESH_RETRY_SUFFIX : '')
    + (turn.accountRetries ? ACCOUNT_RETRY_SUFFIX + turn.accountRetries : '');
}
/**
 * Resolve a K4 callback to its K8 Turn: its live key and every key it was resubmitted from (a declined resume comes
 * first, then the account switches in order), so a superseded attempt stays the Turn's until the Turn settles.
 */
export function turnForIntent<T extends IntentKeyed>(turns: Readonly<Record<string, T>>, key: string): T | undefined {
  const direct = Object.hasOwn(turns, key) ? turns[key] : undefined;
  if (direct) return direct;
  const [, id, fresh, retry] = DERIVED_KEY.exec(key) ?? [];
  const turn = id !== undefined && id !== key && Object.hasOwn(turns, id) ? turns[id] : undefined;
  if (!turn || (fresh !== undefined && turn.sessionReset !== 'resume_failed')) return undefined;
  return Number(retry ?? 0) <= (turn.accountRetries ?? 0) ? turn : undefined;
}
/** Why a started card ended with `CONNECTOR_OUTCOME_UNKNOWN` (ADR-058 D4). */
export type CardRunEnd = 'deadline' | 'cancelled' | 'restart' | 'start_timeout';
/** Late discovery for an `unknown` card outcome (Settled #13). */
export type CardOutcomeLater =
  | { readonly kind: 'open'; readonly nextFindAt?: number }
  | { readonly kind: 'learned'; readonly at: number; readonly result?: Json; readonly error?: string }
  | { readonly kind: 'not_found_out'; readonly at: number };
/** Sum-type card outcome (Improvement #11, Settled #7 & #13). */
export type CardOutcome =
  | { readonly kind: 'done'; readonly result?: Json }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'not_run'; readonly reason: 'cancelled' | 'too_late' | 'bot_stopped' | 'thread_closed' | 'rule_revoked' | 'not_offered' | 'contract_changed'; readonly error: string }
  | { readonly kind: 'unknown'; readonly end: CardRunEnd; readonly at: number; readonly later: CardOutcomeLater };

export interface Card {
  id: string; turnId: string; action: ConfirmableAction<Json>;
  /** Contract digest of this card's action (Settled #8). */
  actionDigest?: string;
  /** Account target scoping for approval & standing rules (Settled #12). */
  target?: StandingRuleTarget;
  state: 'pending' | 'confirmed' | 'rejected' | 'expired'; expiresAt: number;
  /** Epoch ms when the owner or standing rule confirmed or rejected the card (ADR-0082, Settled #7). */
  decidedAt?: number;
  /** Bot stop epoch active when this card was proposed/confirmed (GK4B2-010; absent before first Bot stop). */
  botEpoch?: number;
  /**
   * The connector run (ADR-058 D4): written in the transaction that claims the card's one `start`, before the call. A card
   * with a run and no outcome is running until its settle, its cancel, or `deadlineAt`.
   */
  run?: { deadlineAt: number; claimId?: string };
  /** Structured outcome sum type (Improvement #11, Settled #13). */
  outcome?: CardOutcome;
  result?: Json; error?: string; conclusion?: 'succeeded' | 'failed';
  /** ADR-057 D4a: the card's thread was closed when its result came, so no `action_result` Turn reports it. */
  threadClosed?: true;
  /** Set when the run ended with `CONNECTOR_OUTCOME_UNKNOWN`. */
  runEnd?: CardRunEnd;
  /** Who confirmed this card when `state === 'confirmed'` (ADR-0084). */
  confirmedBy?: CardConfirmer;
  /** Standing rule id that auto-confirmed this card when `confirmedBy === 'rule'`. */
  confirmedRuleId?: string;
}
/**
 * A confirmable_action proposal awaiting asynchronous Host pre-staging verification
 * (`connector.prepareCard`) before becoming a visible `Card` or a `Rejection`.
 */
export interface PendingCard {
  readonly id: string;
  readonly turnId: string;
  readonly botId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly action: { readonly action: string; readonly summary: string; readonly draft: Json };
  /** Contract digest resolved when the Turn proposed the card (Settled #8). */
  readonly actionDigest?: string;
  /** Account target resolved when the Turn proposed the card (Settled #12). */
  readonly target?: StandingRuleTarget;
  readonly createdAt: number;
}
/** Who answered an `ask_user` question: the owner directly, or K8's expiry timer with `expires.default`. */
export type QuestionAnsweredBy = 'owner' | 'expiry';
/** `closed`: the owner closed the question's thread before an answer (D4a). A later answer refuses with `thread_closed`. */
export interface Question {
  id: string;
  turnId: string;
  value: AskUserAction;
  /** Authority of the Turn that asked (Settled #17: lets product surface `'outside'`). */
  authority?: Authority;
  /** Creation time of the question (Settled #14: pre-stop questions never auto-expire). */
  createdAt?: number;
  /** Bot stop epoch active when this question was asked (GK4B2-010; absent before first Bot stop). */
  botEpoch?: number;
  /** Epoch ms when an unanswered `single_choice` question with `value.expires` auto-answers with `value.expires.default`. */
  expiresAt?: number;
  answer?: string;
  answeredBy?: QuestionAnsweredBy;
  /** Epoch ms when the question was answered (owner or expiry; ADR-0082). */
  answeredAt?: number;
  closed?: true;
  /** Terminal disposal reason when `closed` is true (`thread_closed` vs `bot_stopped`, GK4B3-004). */
  closedReason?: 'thread_closed' | 'bot_stopped';
}
/**
 * A refused or observed (`reason: 'observe'`) action on `TurnEnd` (Improvement #16).
 * `threadId` is the thread of the Turn that proposed it: only the next Turn of the same thread consumes it (D4).
 */
export interface Rejection {
  botId: string;
  threadId: string;
  taskId: string;
  action: string;
  reason: string;
  /** Full frozen-schema action payload when available (Improvement #16, merged wouldDo). */
  detail?: Json;
  turnId?: string;
  at?: number;
  consumedBy?: string;
}
/**
 * Per root (ADR-057 D5, ADR-0083, ADR-0085, #3524):
 * - Correction #18: drops duplicate stored `continuation`; sums `threadContinuations` for `ROOT_CONTINUATION_LIMIT = 16`.
 * - Improvement #8: drops unbounded `settled` map; removes settled runs from `active`.
 * - Improvement #10: drops `spentCost`.
 * - Settled #15: `ofMain` marks main-origin roots eligible for executor thread reports.
 */
export interface Budget {
  thread: number;
  threadMessage: number;
  spentDurationMs: number;
  spentTokens: number;
  /** True when the root originated on the Bot's `main` thread (Settled #15). */
  ofMain?: boolean;
  policy?: RootBudgetPolicy;
  threadContinuations?: Record<string, number>;
  active?: Record<string, ActiveBudgetRun>;
}
export function newBudget(ofMain?: boolean): Budget {
  return {
    thread: 0,
    threadMessage: 0,
    spentDurationMs: 0,
    spentTokens: 0,
    ...(ofMain === undefined ? {} : { ofMain }),
  };
}
/** The rows that adding a Turn changes. */
export interface TurnsState extends CoalesceState, Pick<ThreadsState, 'threads'> {
  turns: Record<string, Turn>;
  budgets: Record<string, Budget>;
  questions?: Readonly<Record<string, Question>>;
  cards?: Readonly<Record<string, Card>>;
  pendingCards?: Readonly<Record<string, PendingCard>>;
  team?: { readonly bots?: Readonly<Record<string, object>> };
}
/** An `answer` Turn that the owner's own answer started. It is the root of its work; an expiry default continues the asking root. */
export function isOwnerAnswer(turn: Pick<Turn, 'id' | 'root' | 'source'>): boolean {
  return turn.source === 'answer' && turn.root === turn.id;
}
export interface TurnFields {
  id: string; root: string; source: Turn['source']; request: string; images?: readonly InputImageBlobRef[]; botId: string; authority: Authority;
  threadId: string;
  inputIds?: string[]; sealedRoutine?: SealedRoutineRef;
  forwardedFrom?: MessageRef;
}

/** Counts currently open questions + open cards + preparing pending cards on `threadId` (Settled #6 & Correction #20). */
export function openAskCountForThread(
  state: Pick<TurnsState, 'turns' | 'questions' | 'cards' | 'pendingCards'>,
  threadId: string,
): number {
  let count = 0;
  for (const q of Object.values(state.questions ?? {})) {
    if (q.answer === undefined && !q.closed && state.turns[q.turnId]?.threadId === threadId) count += 1;
  }
  for (const c of Object.values(state.cards ?? {})) {
    const open = c.state === 'pending' || (c.state === 'confirmed' && c.result === undefined && c.error === undefined);
    if (open && state.turns[c.turnId]?.threadId === threadId) count += 1;
  }
  for (const p of Object.values(state.pendingCards ?? {})) {
    if ((p.threadId ?? state.turns[p.turnId]?.threadId) === threadId) count += 1;
  }
  return count;
}

/** Counts open input batches on `threadId`; each open batch reserves 1 queue slot until sealed (GK4B2-006). */
export function openBatchCountForThread(
  state: Pick<CoalesceState, 'inputBatches'>,
  threadId: string,
): number {
  let count = 0;
  for (const batch of Object.values(state.inputBatches ?? {})) {
    if (batch.threadId === threadId && batch.state === 'open') count += 1;
  }
  return count;
}

/** Single authority for per-thread queue load: queued turns + reserved open asks (incl. pendingCards) + open batches. */
export function threadQueueLoad(
  state: Pick<TurnsState, 'turns' | 'questions' | 'cards' | 'pendingCards' | 'inputBatches'>,
  threadId: string,
): { readonly queued: number; readonly openAsks: number; readonly openBatches: number; readonly total: number } {
  const openTurns = Object.values(state.turns).filter(
    (t) => t.threadId === threadId && !t.conclusion,
  );
  // At most one turn runs on a thread at a time; on `main`, additional K4-frozen turns (`status === 'processing'`)
  // are still waiting in the FIFO queue and MUST count against the 64-slot thread limit.
  const hasRunning = openTurns.some((t) => t.status === 'processing');
  const queued = openTurns.length - (hasRunning ? 1 : 0);
  const openAsks = openAskCountForThread(state, threadId);
  const openBatches = openBatchCountForThread(state, threadId);
  return { queued, openAsks, openBatches, total: queued + openAsks + openBatches };
}

/**
 * ADR-057 D9 + Settled #4: stamps `endSeq`, `endedAt`, and sum-type `ending` on Turn conclusion.
 * Pass `options.unstartedCancel = true` when cancelling an unstarted queued Turn so `thread.last`
 * keeps the prior result & unseen reminder while updating `thread.idleFrom` (Settled #4).
 */
export function stampTurnEnded(
  state: { sequence: number; threads?: Record<string, { last?: unknown; idleFrom?: number; queue?: string[]; running?: string }> },
  turn: Turn,
  now: number,
  options?: { readonly unstartedCancel?: boolean },
): void {
  if (turn.endSeq === undefined) turn.endSeq = ++state.sequence;
  if (turn.endedAt === undefined) turn.endedAt = now;
  if (turn.ending === undefined && turn.conclusion !== undefined) {
    switch (turn.conclusion) {
      case 'succeeded':
      case 'delivered':
        turn.ending = { kind: 'succeeded' };
        break;
      case 'declined':
        turn.ending = { kind: 'declined' };
        break;
      case 'cancelled':
        turn.ending = { kind: 'cancelled', reason: turn.cancelReason ?? 'cancelled' };
        break;
      case 'expired':
        turn.ending = { kind: 'expired' };
        break;
      case 'superseded':
        turn.ending = { kind: 'superseded' };
        break;
      default:
        turn.ending = {
          kind: 'failed',
          ...(turn.failure === undefined ? {} : { failure: turn.failure }),
          ...(turn.settleCode === undefined ? {} : { settleCode: turn.settleCode }),
        };
    }
  }
  const thread = state.threads?.[turn.threadId];
  if (thread) {
    if (thread.queue) thread.queue = thread.queue.filter(id => id !== turn.id);
    if (thread.running === turn.id) delete thread.running;
    if (options?.unstartedCancel) {
      // Settled #4: cancelling an unstarted turn does NOT overwrite `last`; updates idle clock instead.
      thread.idleFrom = Math.max(thread.idleFrom ?? 0, now);
    } else {
      const outcomeObj = turn.outcome && typeof turn.outcome === 'object' && !Array.isArray(turn.outcome)
        ? (turn.outcome as { status_note?: unknown })
        : undefined;
      const statusNote = typeof outcomeObj?.status_note === 'string' ? outcomeObj.status_note : undefined;
      thread.last = {
        turnId: turn.id,
        status: turn.status,
        ...(turn.conclusion === undefined ? {} : { conclusion: turn.conclusion }),
        ...(turn.cancelReason === undefined ? {} : { cancelReason: turn.cancelReason }),
        endSeq: turn.endSeq,
        endedAt: turn.endedAt,
        ...(turn.failure === undefined ? {} : { failure: turn.failure }),
        ...(turn.memoryWarning === undefined ? {} : { memoryWarning: turn.memoryWarning }),
        ...(turn.sessionReset === undefined ? {} : { sessionReset: turn.sessionReset }),
        ...(statusNote === undefined ? {} : { statusNote }),
      };
    }
  }
}

function laneForNewTurn(fields: Pick<TurnFields, 'source' | 'authority'>): 'foreground' | 'background' {
  if (
    fields.source === 'routine'
    || fields.source === 'thread_open'
    || fields.source === 'thread_message'
    || fields.source === 'forward'
    || (fields.source === 'user' && fields.authority !== 'owner')
  ) {
    return 'background';
  }
  return 'foreground';
}

/**
 * Idempotent by id. Authority and thread come from the caller; nothing resets them.
 * A new Turn first seals its thread's open input batch, keeping arrival order.
 * Enforces Settled #1 & #6 (Correction #20): max 64 queued turns + reserved open ask slots per thread.
 */
export function addTurn(state: TurnsState, fields: TurnFields): Turn {
  const turn = validateInputImages(fields);
  const bot = state.team?.bots?.[turn.botId] as { readonly stoppedAt?: number; readonly stopEpoch?: number } | undefined;
  if (!state.turns[turn.id]) addBatchTurns(state, sealAtBoundary(state, turn.botId, turn.threadId, bot));
  return insertTurn(state, turn);
}
/** One user Turn per sealed input batch, in order. A batch Turn id is new and its batch is sealed, so no boundary seal applies. */
export function addBatchTurns(state: TurnsState, sealed: readonly BatchTurn[]): void {
  for (const batch of sealed) insertTurn(state, { id: batch.id, root: batch.id, source: 'user', request: batch.request, botId: batch.botId,
    authority: batch.authority, threadId: batch.threadId, inputIds: batch.inputIds, ...(batch.images === undefined ? {} : { images: batch.images }) });
}
function insertTurn(state: TurnsState, fields: TurnFields): Turn {
  const existing = state.turns[fields.id];
  if (existing) return existing;
  // D1: a Turn belongs to one thread of its own Bot.
  const thread = state.threads[fields.threadId];
  if (thread?.botId !== fields.botId) throw new Error('A Turn belongs to a thread of its own Bot');
  // D4a: a closed thread takes no new Turn.
  if (thread.state === 'closed') throw new ThreadError('thread_closed', 'The thread is closed');
  // Settled #1 & #6 (Correction #20): cap queued turns + reserved open asks + open batches at 64.
  // Answer and action_result turns consume a slot already reserved by their open ask.
  if (fields.source !== 'answer' && fields.source !== 'action_result') {
    if (threadQueueLoad(state, fields.threadId).total >= THREAD_QUEUE_LIMIT) {
      throw new ThreadError('queue_full', `Thread queue reached limit of ${THREAD_QUEUE_LIMIT} items`);
    }
  }
  const lane = laneForNewTurn(fields);
  const botEpoch = (state.team?.bots?.[fields.botId] as { readonly stopEpoch?: number } | undefined)?.stopEpoch;
  const created: Turn = {
    ...fields,
    lane,
    status: 'queued',
    ordinal: ++thread.lastTurnOrdinal,
    ...(botEpoch === undefined ? {} : { botEpoch }),
  };
  state.turns[fields.id] = created;
  (thread.queue ??= []).push(created.id);
  state.budgets[fields.root] ??= newBudget(
    thread.origin === 'main' || fields.source === 'thread_open' || fields.source === 'thread_message',
  );
  return created;
}
