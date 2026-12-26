import type { InputImageBlobRef } from '@byok-sdk/protocol';
import type { RowChange, RowCheck } from '@byok-sdk/core';
import type { Json } from '../rules/turn.js';

/**
 * Canonical row-based Bot Collaboration model (byok-rust parity, #3524 Step 4b).
 * Zero watch rows (`#3525` extracted watch into `@byok-sdk/watch-worker`).
 */

/** Max queued turns + reserved open ask slots per thread (Settled #1 & #6, Correction #20). */
export const THREAD_QUEUE_MAX = 64;
/** Max simultaneous open questions + cards per thread (Settled #6, Correction #20). */
export const THREAD_ASKS_MAX = 16;
/** Max concurrent executor worker runs per Bot (Improvement #4). */
export const BOT_WORKERS_MAX = 8;
/** Max concurrent runs per device, with 1 slot reserved for main threads (Improvement #4). */
export const DEVICE_SLOTS_MAX = 16;
export const DEVICE_SLOTS_FOR_MAIN = 1;
/** Max open active non-main threads per Bot. */
export const BOT_ACTIVE_THREADS_LIMIT = 16;
/** Per-root limits (Correction #18: BOTH per-thread 4 and per-root 16 kept). */
export const ROOT_OPEN_THREADS_MAX = 4;
export const ROOT_MESSAGES_MAX = 8;
export const ROOT_THREAD_CONTINUATIONS_MAX = 4;
export const ROOT_TOTAL_CONTINUATIONS_MAX = 16;
/** Time limits (Settled #7, #13, #15). */
export const CARD_PENDING_MS = 24 * 60 * 60 * 1000;
export const CARD_APPROVAL_START_MS = 24 * 60 * 60 * 1000;
export const CARD_UNKNOWN_FIND_MS = 24 * 60 * 60 * 1000;
export const THREAD_REPORT_DEBOUNCE_MS = 3_000;
export const THREAD_REVIEW_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
export const THREAD_AUTO_CLOSE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_ROOT_MAX_MS = 2 * 60 * 60 * 1000;
export const REACTIONS_PER_MESSAGE_MAX = 8;
export const REACTIONS_PER_TURN_MAX = 3;
export const FORWARDS_PER_TURN_MAX = 4;
export const CARD_ERROR_MAX_CHARS = 1024;
export const CARD_RUN_MIN_MS = 1_000;
export const CARD_RUN_MAX_MS = 15 * 60 * 1000;

/** Authority hierarchy: `'outside' < 'bot' < 'owner'` (Improvement #12, Settled #17). */
export type RowAuthority = 'outside' | 'bot' | 'owner';

export const ROW_AUTHORITY_RANK: Readonly<Record<RowAuthority, number>> = Object.freeze({
  outside: 0,
  bot: 1,
  owner: 2,
});

export function minRowAuthority(a: RowAuthority, b: RowAuthority): RowAuthority {
  return ROW_AUTHORITY_RANK[a] <= ROW_AUTHORITY_RANK[b] ? a : b;
}

export type BotStanding = 'active' | 'suspended' | 'archived';
export type BotMode = 'auto' | 'observe';

/** Row 1: `bot` — fixed-size Bot header row. */
export interface BotRow {
  readonly id: string;
  readonly main: string;
  readonly standing: BotStanding;
  readonly mode: BotMode;
  /** Timestamp when the owner last stopped/paused/archived the Bot (`Settled #14`). */
  readonly stoppedAt: number | null;
}

export type TurnLane = 'foreground' | 'background';

export type TurnBlock =
  | { readonly why: 'budget_exhausted' }
  | { readonly why: 'no_offer'; readonly reason: string };

export interface QueuedTurnEntry {
  readonly turn: string;
  readonly root: string;
  readonly since: number;
  readonly lane: TurnLane;
  /** Until when consecutive messages from the same sender coalesce directly into this queued turn. */
  readonly joinsUntil: number | null;
  readonly block: TurnBlock | null;
  /** Number of NotStarted requeues already used (0 or 1, Settled #18). */
  readonly tries: 0 | 1;
  /** True for default expiry answers on the main thread until owner input reorders them. */
  readonly isDefaultAnswer?: boolean;
  readonly isDream?: boolean;
}

export type AccountSelection =
  | { readonly kind: 'default' }
  | { readonly kind: 'named'; readonly name: string };

export interface RunSetup {
  readonly provider: string;
  readonly runtime: string;
  readonly account: AccountSelection;
  /** Digest of static opening (persona, instructions, tools/schemas, cache options). */
  readonly opening: string;
  /** True only when the runtime is proven to resume sessions for this thread's mode (Settled #5). */
  readonly canResume: boolean;
}

export type SessionPlan =
  | { readonly mode: 'fresh'; readonly reset?: RowSessionResetReason }
  | { readonly mode: 'resume'; readonly sessionRef: string };

export type RowSessionResetReason =
  | 'retarget'
  | 'reopen'
  | 'resume_failed'
  | 'runtime_changed'
  | 'account_changed'
  | 'opening_changed'
  | 'device_changed'
  | 'cleared';

export interface HeldSession {
  readonly device: string;
  readonly setup: RunSetup;
  readonly sessionRef: string;
}

/** Single-owner session slot (Improvement #6): owned by thread OR running run OR absent. */
export type SessionSlot =
  | { readonly owner: 'none' }
  | { readonly owner: 'thread'; readonly session: HeldSession }
  | { readonly owner: 'run'; readonly runId: string; readonly session: HeldSession | null };

export interface RunningTurnEntry {
  readonly turn: string;
  readonly root: string;
  readonly lane: TurnLane;
  readonly tries: 0 | 1;
  readonly isDream?: boolean;
  readonly run: string;
  readonly since: number;
  readonly claimedAt: number | null;
  readonly device: string;
  readonly setup: RunSetup;
  readonly session: SessionPlan;
  readonly cancelling: boolean;
}

export interface LastTurnSummary {
  readonly turn: string;
  readonly at: number;
  readonly kind: 'succeeded' | 'failed' | 'declined' | 'cancelled' | 'expired' | 'superseded';
  readonly viewed: boolean;
  readonly failure?: RowTurnFailure;
  readonly memoryWarning?: readonly string[];
  readonly sessionReset?: RowSessionResetReason;
  readonly statusNote?: string;
}

export type ThreadShelf =
  | { readonly kind: 'park'; readonly turn: string }
  | { readonly kind: 'later'; readonly turn: string; readonly until: number };

/** Main-thread `ClearContext` marker (Settled #16). */
export interface ClearedMarker {
  readonly at: number;
  readonly afterOrdinal: number;
  readonly waitingTurnIds: readonly string[];
}

export interface UntoldEntry {
  readonly root: string;
  readonly turn: string;
  readonly authority: RowAuthority;
  readonly at: number;
}

export type CardApprover =
  | { readonly kind: 'owner' }
  | { readonly kind: 'rule'; readonly scope: RuleScope };

export interface CardApproval {
  readonly by: CardApprover;
  readonly at: number;
}

export type CardStep =
  | { readonly step: 'pending'; readonly expiresAt: number }
  | { readonly step: 'approved'; readonly approval: CardApproval }
  | { readonly step: 'acting'; readonly approval: CardApproval; readonly claim: string; readonly until: number };

export type ThreadAsk =
  | { readonly kind: 'question'; readonly id: string; readonly root: string; readonly turn: string; readonly expiresAt: number | null; readonly createdAt: number }
  | { readonly kind: 'card'; readonly id: string; readonly root: string; readonly turn: string; readonly step: CardStep };

export type ThreadOriginKind =
  | { readonly kind: 'main' }
  | { readonly kind: 'owner' }
  | { readonly kind: 'bot'; readonly openedIn: string }
  | { readonly kind: 'routine'; readonly routineId: string };

export interface ThreadProviderReplacement {
  readonly picked: string;
  readonly reason: 'reauth_required' | 'provider_exhausted' | 'unavailable';
}

export type ThreadLifecycleState =
  | {
      readonly state: 'open';
      readonly queue: readonly QueuedTurnEntry[];
      readonly asks: readonly ThreadAsk[];
      readonly session: SessionSlot;
      readonly shelf: ThreadShelf | null;
    }
  | { readonly state: 'closed'; readonly at: number };

/** Row 2: `bot.thread` — bounded open state for one thread (O(1) status without scanning history). */
export interface ThreadRow {
  readonly id: string;
  readonly bot: string;
  readonly origin: ThreadOriginKind;
  readonly title: string;
  readonly createdAt: number;
  readonly turns: number;
  readonly provider: string | null;
  readonly providerReason: string | null;
  readonly replaces: ThreadProviderReplacement | null;
  readonly account: AccountSelection | null;
  readonly state: ThreadLifecycleState;
  readonly running: RunningTurnEntry | null;
  readonly last: LastTurnSummary | null;
  readonly quietSince: number | null;
  readonly cleared: ClearedMarker | null;
  readonly untold: readonly UntoldEntry[];
}

export interface CoalescedMessage {
  readonly id: string;
  readonly text: string;
  readonly receivedAt: number;
  readonly images?: readonly InputImageBlobRef[];
}

export interface ForwardQuote {
  readonly turnId: string;
  readonly messageId?: string;
  readonly text: string;
  readonly authority: RowAuthority;
  readonly fromBotId?: string;
}

export type RowTurnSource =
  | { readonly kind: 'send'; readonly sender: string; readonly messages: readonly CoalescedMessage[]; readonly bodyBytes: number }
  | { readonly kind: 'trigger'; readonly request: string }
  | { readonly kind: 'dream'; readonly request: string }
  | { readonly kind: 'forward'; readonly quote: ForwardQuote; readonly note?: string }
  | { readonly kind: 'answer'; readonly questionId: string; readonly answer: string; readonly by: 'owner' | 'default' }
  | { readonly kind: 'action_result'; readonly cardId: string }
  | { readonly kind: 'continuation'; readonly request: string }
  | { readonly kind: 'thread_open'; readonly request: string }
  | { readonly kind: 'thread_message'; readonly request: string }
  | { readonly kind: 'reports'; readonly turnIds: readonly string[] };

/** Row 3: `bot.turn` — one Turn's request, source, authority, and root. */
export interface TurnRow {
  readonly id: string;
  readonly bot: string;
  readonly thread: string;
  readonly root: string;
  readonly ordinal: number;
  readonly authority: RowAuthority;
  readonly source: RowTurnSource;
  readonly createdAt: number;
}

export interface RowTurnFailure {
  readonly class: string;
  readonly reason?: string;
  readonly resetsAt?: string;
  readonly scope?: 'account' | 'model' | 'unknown';
}

/** Rejected deed / ask / observed would-do recorded on `TurnEnd` (Improvement #16). */
export interface TurnEndRefusal {
  readonly action: string;
  readonly reason: string;
  readonly detail?: Json;
}

/** Sum type for how a Turn ended (Improvement #2). */
export type TurnEnding =
  | { readonly kind: 'succeeded'; readonly reply?: string; readonly statusNote?: string }
  | { readonly kind: 'failed'; readonly failure?: RowTurnFailure; readonly reason?: string }
  | { readonly kind: 'declined'; readonly reason?: string }
  | { readonly kind: 'cancelled'; readonly by: 'turn_stopped' | 'bot_stopped' | 'thread_closed' | 'expired' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'superseded' };

/** Row 4: `bot.turn_end` — written once when a Turn ends. */
export interface TurnEndRow {
  readonly turn: string;
  readonly thread: string;
  readonly bot: string;
  readonly at: number;
  readonly ending: TurnEnding;
  readonly refused: readonly TurnEndRefusal[];
  readonly memoryWarning?: readonly string[];
  readonly sessionReset?: RowSessionResetReason;
}

/** Action contract metadata for standing rule invalidation (Settled #8). */
export interface ActionKind {
  readonly action: string;
  readonly actionDigest: string;
  readonly repeatable: boolean;
}

/** Account target scoping for approvals & standing rules (Settled #12). */
export type CardTarget =
  | { readonly target: 'no_account' }
  | { readonly target: 'connection'; readonly id: string; readonly label: string };

export type CardProposal =
  | {
      readonly proposal: 'action';
      readonly kind: ActionKind;
      readonly target: CardTarget;
      readonly summary: string;
      readonly draft: Json;
    }
  | {
      readonly proposal: 'rule';
      readonly kind: ActionKind;
      readonly target: CardTarget;
      readonly reason: string;
    };

/** Row 5: `bot.card` — immutable card content written once. */
export interface CardRow {
  readonly id: string;
  readonly bot: string;
  readonly thread: string;
  readonly turn: string;
  readonly root: string;
  readonly owner: string;
  readonly authority: RowAuthority;
  readonly digest: string;
  readonly proposal: CardProposal;
  readonly createdAt: number;
}

export type CardNotRunReason = 'cancelled' | 'too_late' | 'bot_stopped' | 'thread_closed' | 'rule_revoked' | 'not_offered' | 'contract_changed';
export type CardLostReason = 'deadline' | 'cancelled' | 'host_restarted' | 'start_timeout';

export type CardActionReport =
  | { readonly kind: 'done'; readonly result?: Json }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'not_found_out' };

/** Late discovery for an `unknown` card outcome (Settled #13). */
export type CardLater =
  | { readonly later: 'open' }
  | { readonly later: 'learned'; readonly at: number; readonly report: CardActionReport };

export type CardActionOutcome =
  | { readonly outcome: 'done'; readonly result?: Json }
  | { readonly outcome: 'failed'; readonly error: string }
  | { readonly outcome: 'not_run'; readonly why: CardNotRunReason }
  | { readonly outcome: 'unknown'; readonly why: CardLostReason; readonly at: number; readonly later: CardLater };

export type CardEnding =
  | { readonly ending: 'approved'; readonly approval: CardApproval; readonly outcome: CardActionOutcome }
  | { readonly ending: 'rejected' }
  | { readonly ending: 'expired' };

/** Row 6: `bot.card_end` — written once, plus at most one update when `unknown.later` moves from `open` to `learned`. */
export interface CardEndRow {
  readonly card: string;
  readonly bot: string;
  readonly thread: string;
  readonly at: number;
  readonly ending: CardEnding;
}

export interface QuestionOption {
  readonly id: string;
  readonly label: string;
  readonly consequence?: string;
}

export interface QuestionDefaultAnswer {
  readonly option: string;
  readonly afterMs: number;
}

export type QuestionAnswers =
  | { readonly answers: 'text' }
  | {
      readonly answers: 'choice';
      readonly options: readonly QuestionOption[];
      readonly recommended: string;
      readonly undoable: boolean;
      readonly default?: QuestionDefaultAnswer;
    };

/** Row 7: `bot.question` — immutable question content written once. */
export interface QuestionRow {
  readonly id: string;
  readonly bot: string;
  readonly thread: string;
  readonly turn: string;
  readonly root: string;
  readonly owner: string;
  readonly authority: RowAuthority;
  readonly text: string;
  readonly answers: QuestionAnswers;
  readonly createdAt: number;
}

export type QuestionEnding =
  | { readonly ending: 'answered'; readonly answer: string; readonly by: 'owner' | 'default' }
  | { readonly ending: 'closed'; readonly reason?: 'thread_closed' | 'bot_stopped' };

/** Row 8: `bot.question_end` — written once when a question closes or is answered. */
export interface QuestionEndRow {
  readonly question: string;
  readonly bot: string;
  readonly thread: string;
  readonly at: number;
  readonly ending: QuestionEnding;
}

export type RuleScope =
  | { readonly scope: 'bot'; readonly botId: string }
  | { readonly scope: 'all' };

/**
 * Row 9: `bot.rule` — owner standing rule keyed by `(owner, scope, action, action_digest, target)`.
 * Row remains after revocation (`allowedDigest: null`) so revisions monotonically advance.
 */
export interface RuleRow {
  readonly id: string;
  readonly owner: string;
  readonly scope: RuleScope;
  readonly action: string;
  readonly target: CardTarget;
  /** Allowed contract `actionDigest`, or `null` when revoked. */
  readonly allowedDigest: string | null;
  readonly changedAt: number;
}

export interface RootLimits {
  readonly maxDurationMs?: number;
  readonly maxTokens?: number;
}

export interface RootReports {
  readonly bot: string;
  /** Turn IDs in completion order — rendered on read, zero duplicated summary storage (Correction #19). */
  readonly turns: readonly string[];
  readonly authority: RowAuthority;
  readonly since: number;
  readonly dueAt: number;
}

/**
 * Row 10: `bot.root` — per-root budget & reports.
 * - Drops duplicate `continuation` field (Correction #18: sum `threadContinuations`!).
 * - Drops unbounded `settled` list (Improvement #8: remove from `running` on settle!).
 * - Drops `maxCost`/`spentCost` (Improvement #10).
 * - Adds `ofMain` and `reports` (`turnId` only, Settled #15 & Correction #19).
 */
export interface RootRow {
  readonly id: string;
  readonly bot: string;
  readonly ofMain: boolean;
  readonly spentDurationMs: number;
  readonly spentTokens: number;
  /** Active claimed runs (`runId -> claimedAt`). Settled runs are removed immediately. */
  readonly running: Readonly<Record<string, number>>;
  readonly limits: RootLimits;
  readonly openedThreads: number;
  readonly sentMessages: number;
  /** Per-thread self-continuation counts (sum <= 16, each <= 4). */
  readonly threadContinuations: Readonly<Record<string, number>>;
  readonly reports: RootReports | null;
  readonly toldInTurnId: string | null;
}

/** Row 11: `bot.reactions` — keyed by turn id, max 8 reactions per message. */
export interface ReactionsRow {
  readonly turn: string;
  readonly bot: string;
  readonly thread: string;
  readonly byMessage: Readonly<Record<string, readonly string[]>>;
}

export type SlotHolder =
  | { readonly by: 'thread'; readonly id: string }
  | { readonly by: 'run'; readonly id: string };

export type SlotsOf =
  | { readonly of: 'bot'; readonly id: string }
  | { readonly of: 'device'; readonly id: string };

/** Row 12: `bot.slots` — optimistic concurrency slot ledger per Bot (8) and per Device (16, 1 reserved for main). */
export interface SlotsRow {
  readonly of: SlotsOf;
  readonly holders: readonly SlotHolder[];
}

/** Row 13: `bot.receipt` — fixed-size request idempotency receipt. */
export interface ReceiptRow {
  readonly key: string;
  readonly digest: string;
  readonly reply: BotRowReply;
  readonly turnId?: string;
  readonly expiresAt: number | null;
}

/** Auxiliary rows for outgoing effects, routines, dreaming, and channel delivery. */
export type BotEffect =
  | { readonly effect: 'withdraw_work'; readonly bot: string }
  | { readonly effect: 'cancel_run'; readonly run: string; readonly device: string }
  | { readonly effect: 'release_session'; readonly device: string; readonly sessionRef: string }
  | { readonly effect: 'retry_blocked'; readonly root?: string; readonly bot?: string }
  | { readonly effect: 'stop_action'; readonly card: string };

export interface OutgoingRow {
  readonly key: string;
  readonly effect: BotEffect;
  readonly waitsSince: number | null;
}

export interface RoutineLinkRow {
  readonly id: string;
  readonly bot: string;
  readonly threadId: string;
  readonly active: boolean;
  readonly updatedAt: number;
}

export interface DreamTrackRow {
  readonly bot: string;
  readonly since: number;
  readonly throughTurn?: string;
  readonly lastOutcome?: string;
  readonly userInputCancels?: number;
}

export interface ChannelRouteRow {
  readonly id: string;
  readonly bot: string;
  readonly channel: string;
  readonly target: string;
  readonly owner: string;
  readonly revokedAt: number | null;
}

export type BotRowReply =
  | { readonly kind: 'done' }
  | { readonly kind: 'turn'; readonly turnId: string }
  | { readonly kind: 'thread'; readonly threadId: string }
  | { readonly kind: 'act'; readonly cardId: string; readonly claim: string; readonly until: number }
  | { readonly kind: 'rule'; readonly ruleId: string };

export interface BotCommandRequest {
  readonly key: string;
  readonly digest: string;
}

export interface BotCallOptions {
  readonly request?: BotCommandRequest;
  /** Caller-supplied read-only RowChecks (e.g. config row version for Block / budget limits). */
  readonly basis?: readonly RowCheck[];
  /** Caller-supplied side rows written atomically in the same transaction. */
  readonly beside?: readonly RowChange[];
}

export type BotRefusalCode =
  | 'not_found'
  | 'id_taken'
  | 'outdated'
  | 'bot_suspended'
  | 'bot_stopped'
  | 'bot_archived'
  | 'thread_closed'
  | 'thread_open'
  | 'main_thread'
  | 'not_main_thread'
  | 'routine_open'
  | 'queue_full'
  | 'open_asks_limit'
  | 'budget_exhausted'
  | 'not_due'
  | 'too_late'
  | 'card_differs'
  | 'card_not_ready'
  | 'already_decided'
  | 'already_answered'
  | 'invalid_answer'
  | 'always_ask'
  | 'not_the_owner'
  | 'claimed_by_another'
  | 'request_conflict'
  | 'slot_full_bot'
  | 'slot_full_device'
  | 'slot_full_home'
  | 'turn_not_next'
  | 'invalid_input'
  | 'outside_authority';

export class BotRowRefusalError extends Error {
  constructor(readonly code: BotRefusalCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'BotRowRefusalError';
  }
}

export type ThreadRowStatusValue =
  | 'resolved'
  | 'needs_you'
  | 'working'
  | 'acting'
  | 'waiting'
  | 'ready_for_review'
  | 'idle';

export interface ThreadRowStatus {
  readonly threadId: string;
  readonly status: ThreadRowStatusValue;
  readonly reason?: string;
  readonly unread?: true;
}
