import { BOT_TURN_OUTCOME_LIMITS, isReactionEmoji, REACTION_EMOJI_MAX_BYTES } from '@byok-sdk/protocol';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import type { InputBatch } from './coalesce.js';
import type { Card, MessageRef, Question, QuestionAnsweredBy, Turn, TurnFailure } from './turn.js';

/**
 * Bot threads as pure rules (ADR-057). A thread splits one Bot's conversation; it never splits its Agent, home, memory or
 * writer queue (D2). Every Turn belongs to exactly one thread, set at insert (D1). The thread record
 * holds no status: `threadStatus` derives it each time (D6).
 */
export type ThreadOrigin = 'main' | 'owner' | 'bot' | 'routine';
/** ADR-057 D4: cross-Turn runtime session bound to an executor thread. */
export interface ThreadSession {
  readonly provider: string;
  readonly runtimeId: string;
  /** ADR-066: the managed account the session ran on (absent: the runtime's default sign-in); its sessions live in that account's folder. */
  readonly account?: string;
  readonly profileRevision: string;
  readonly sessionRef: string;
}
/** ADR-064 D6: recorded on a new thread when the owner's picked model could not take work and another provider was bound instead. */
export interface ThreadProviderFallback {
  readonly picked: string;
  readonly reason: 'reauth_required' | 'unavailable' | 'provider_exhausted';
}
export interface Thread {
  id: string; botId: string;
  /** At most `THREAD_TITLE_MAX_LENGTH` code points, never blank. */
  title: string;
  origin: ThreadOrigin;
  state: 'open' | 'closed';
  /** Highest Turn ordinal ever assigned, including Turns removed by retention. Zero until the first Turn. */
  lastTurnOrdinal: number;
  /** ADR-057 D1 / ADR-064: Host `models` template key bound to this non-main thread. */
  provider?: string;
  /** ADR-064 D6: recorded when a new thread could not take the owner's picked model and fell back to `provider`. */
  providerFallback?: ThreadProviderFallback;
  /**
   * ADR-066 D4: the account the thread runs on (null: the runtime's default sign-in), picked by the Host at the first
   * offer and kept while it can take work. Absent until then.
   */
  account?: string | null;
  /** ADR-057 D5: short selection rationale from `open_thread` or `retarget_thread`. */
  reason?: string;
  /** ADR-057 D4: the last session, compared with the next offer's provider, runtime and profile. */
  session?: ThreadSession;
  /** A `bot` thread: the thread of the Turn whose `open_thread` opened it. Its first Turn reads that thread as background (D4). */
  parentThreadId?: string;
  createdAt: number; closedAt?: number;
  /**
   * ADR-057 D9: when the thread last entered `idle` other than by a Turn's end: its latest reopen, or the view that took it
   * from `ready_for_review` to `idle`. The idle clock counts from the later of this and the latest Turn's `endedAt`.
   */
  idleFrom?: number;
  /** ADR-057 D4: reopened and not offered since; its next offer starts fresh with `sessionReset: 'reopen'`. */
  reopened?: true;
  /** ADR-057 D9: owner inbox choice. Only Later expires, and it applies to one result. */
  review?: { kind: 'park'; endSeq: number } | { kind: 'later'; endSeq: number; until: number };
  /** Improvement #1: O(1) open queue / running / last result cached directly on Thread row. */
  queue?: string[];
  running?: string;
  last?: {
    turnId: string;
    status: Turn['status'];
    conclusion?: string;
    cancelReason?: 'expired' | 'cancelled';
    endSeq?: number;
    endedAt?: number;
    failure?: TurnFailure;
    memoryWarning?: readonly string[];
    sessionReset?: SessionResetReason;
    statusNote?: string;
  };
  /** Improvement #6: unified session ownership (thread vs running run). */
  sessionSlot?: { readonly owner: 'thread'; readonly session: ThreadSession } | { readonly owner: 'run'; readonly turnId: string; readonly session?: ThreadSession };
  /** Settled #16: main-thread ClearContext marker. */
  cleared?: { readonly at: number; readonly afterOrdinal: number; readonly waitingTurnIds: readonly string[] };
  /** Settled #15: per-root untold turn IDs waiting until the root finishes work on this thread. */
  untold?: Record<string, string[]>;
}
/** Settled #16: whether `turn` is still inside the main thread's remembered context after `ClearContext`. */
export function threadRemembers(thread: Pick<Thread, 'cleared'> | undefined, turn: Pick<Turn, 'id' | 'ordinal'>): boolean {
  if (!thread?.cleared) return true;
  if (turn.ordinal > thread.cleared.afterOrdinal) return true;
  return thread.cleared.waitingTurnIds.includes(turn.id);
}
/** ADR-057 D4 / D9: why a thread's runtime session started fresh instead of resuming. */
export type SessionResetReason = 'retarget' | 'reopen' | 'resume_failed' | 'runtime_changed' | 'account_changed' | 'profile_changed' | 'opening_changed' | 'device_changed' | 'cleared';
/**
 * ADR-057 D7: durable post-close cleanup intent for a closed non-`main` thread (unpin reader session
 * and clean its git worktree if any). `waiting_turn` waits until all already-submitted running Turns conclude,
 * then transitions to `ready` so the Host/daemon layer executes the unpin and worktree cleanup.
 */
export interface ThreadCleanupIntent {
  readonly id: string;
  readonly botId: string;
  readonly threadId: string;
  readonly closedAt: number;
  session?: ThreadSession;
  readonly waitingTurnIds: readonly string[];
  status: 'waiting_turn' | 'ready';
  readyAt?: number;
}
/** ADR-057 D7: the `waiting_turn` cleanup of the close that still waits on `turnId`, if there is one. */
export function closeWaitingOn(state: Pick<ThreadsState, 'threadCleanups'>, turnId: string): ThreadCleanupIntent | undefined {
  return Object.values(state.threadCleanups ?? {}).find(row => row.status === 'waiting_turn' && row.waitingTurnIds.includes(turnId));
}
/**
 * The thread rows. Each Bot has its `main` thread from creation and each Bot routine its `routine` thread (D8).
 */
export interface ThreadsState {
  threads: Record<string, Thread>;
  /**
   * D9: the owner's last viewed position of each thread, by thread id and then owner principal id. A position is a value
   * of the K8 `sequence` counter.
   */
  threadViews: Record<string, Record<string, number>>;
  /**
   * #2751: the Bot's emoji reactions on live human input messages of its threads, keyed by `reactionMessageKey(ref)` in
   * insertion order. Empty entries are never stored.
   */
  reactions: Record<string, string[]>;
  /** ADR-057 D7: durable session-unpin and worktree-cleanup intents emitted by `closeThread`. */
  threadCleanups?: Record<string, ThreadCleanupIntent>;
}

/** D5: `open_thread` items of one root. A `thread_open` Turn inherits its root, so a child thread spends the same budget. */
export const THREAD_OPEN_LIMIT = 4;
/** D5: `message_thread` items of one root. */
export const THREAD_MESSAGE_LIMIT = 8;
/** D9: max open non-`main` threads of one Bot that have open work (`working`, `waiting`, `needs_you`). */
export const BOT_ACTIVE_THREADS_MAX = 16;
/** D9: `idle` `owner`/`bot` threads auto-close after 7 days in `idle` (see `Thread.idleFrom`). */
export const THREAD_AUTO_CLOSE_MS = 7 * 24 * 60 * 60 * 1000;
/** D4: the Turns of the opening thread that a `bot` thread's first Turn gets as background. */
export const THREAD_BACKGROUND_TURNS = 8;
export const THREAD_TITLE_MAX_LENGTH = BOT_TURN_OUTCOME_LIMITS.threadTitleMaxLength;
export const THREAD_REASON_MAX_LENGTH = BOT_TURN_OUTCOME_LIMITS.threadReasonMaxLength;
export const THREAD_MESSAGE_MAX_LENGTH = BOT_TURN_OUTCOME_LIMITS.messageThreadTextMaxLength;
/** D5 / D7 R5 / D9: shared thread-overview cap for `main` ContextPack and all thread-target action enums. */
export const THREAD_OVERVIEW_MAX = BOT_ACTIVE_THREADS_MAX;
const THREAD_OVERVIEW_SUMMARY_MAX_LENGTH = 300;
/** Host slots of `open_thread.localId`. */
export const NEW_THREADS = ['new_thread_1', 'new_thread_2', 'new_thread_3', 'new_thread_4'] as const;

/** #2751: maximum human input messageRefs the Host offers in a Turn's `react` schema. */
export const REACT_TARGETS_MAX = BOT_TURN_OUTCOME_LIMITS.reactTargetsMaxItems;
/** #2751: maximum distinct emoji the Bot may keep on one human input message. */
export const REACTION_MAX_PER_MESSAGE = 8;

export type ThreadErrorCode = 'thread_not_found' | 'thread_closed' | 'thread_open' | 'main_thread' | 'routine_open' | 'invalid_title'
  | 'invalid_reason' | 'invalid_text' | 'provider_unavailable' | 'tool_authorization_unsupported' | 'not_main_thread' | 'not_own_thread'
  | 'thread_bot_mismatch' | 'message_not_found' | 'content_mismatch' | 'not_forwardable' | 'not_reactable' | 'thread_budget_exhausted'
  | 'thread_message_budget_exhausted' | 'budget_exhausted' | 'bot_active_thread_limit' | 'forward_limit' | 'invalid_emoji' | 'reaction_limit'
  | 'queue_full' | 'open_asks_limit' | 'outside_authority';
/**
 * A refused thread command or action. `code` is stable; the message names no model text. A refused outcome action records
 * `code` as its rejection reason.
 */
export class ThreadError extends Error {
  constructor(readonly code: ThreadErrorCode, message: string) { super(`${code}: ${message}`); this.name = 'ThreadError'; }
}

/** The one `main` thread of a Bot. Every IM input of the Bot goes here (D4a). */
export function mainThreadId(botId: string): string { return hash(['thread', 'main', botId]); }
/** An owner thread: its `requestId` makes `openThread` idempotent. */
export function ownerThreadId(botId: string, requestId: string): string { return hash(['thread', 'owner', botId, requestId]); }
/** A thread that one `open_thread` item of task `taskId` opened. */
export function botThreadId(taskId: string, localId: string): string { return hash(['thread', 'bot', taskId, localId]); }
/** D8: the thread of one Bot routine. */
export function routineThreadId(botId: string, routineId: string): string { return hash(['thread', 'routine', botId, routineId]); }
/** D5: the Turn id of one `message_thread` item of task `taskId`. */
export function threadMessageTurnId(taskId: string, index: number): string { return hash(['thread_message', taskId, index]); }
/** Whether `threadId` is `botId`'s coordinator `main` thread. */
export function isMainThread(state: Pick<ThreadsState, 'threads'>, botId: string, threadId: string | undefined): boolean {
  return threadId !== undefined && (state.threads[threadId]?.origin === 'main' || threadId === mainThreadId(botId));
}

/** A title that is not blank and has at most THREAD_TITLE_MAX_LENGTH code points. */
export function threadTitle(title: unknown): string {
  if (typeof title !== 'string' || !title.trim() || [...title].length > THREAD_TITLE_MAX_LENGTH) {
    throw new ThreadError('invalid_title', `A thread title has 1 to ${THREAD_TITLE_MAX_LENGTH} code points and is not blank`);
  }
  return title;
}
/** A provider-selection reason that is not blank and has at most THREAD_REASON_MAX_LENGTH code points. */
export function threadReason(reason: unknown): string {
  if (typeof reason !== 'string' || !reason.trim() || [...reason].length > THREAD_REASON_MAX_LENGTH) {
    throw new ThreadError('invalid_reason', `A thread reason has 1 to ${THREAD_REASON_MAX_LENGTH} code points and is not blank`);
  }
  return reason;
}
/** A `message_thread` body that is not blank and has at most THREAD_MESSAGE_MAX_LENGTH code points. */
export function threadMessageText(text: unknown): string {
  if (typeof text !== 'string' || !text.trim() || [...text].length > THREAD_MESSAGE_MAX_LENGTH) {
    throw new ThreadError('invalid_text', `A thread message has 1 to ${THREAD_MESSAGE_MAX_LENGTH} code points and is not blank`);
  }
  return text;
}
/** The first `max` code points of the first line of `text`, for a title that a Host derives (a routine prompt). */
export function cutTitle(text: string, max = THREAD_TITLE_MAX_LENGTH): string {
  const cut = [...text.trim().split('\n')[0]!.trim()].slice(0, max).join('');
  return cut || 'Untitled';
}
/** Idempotent by id: an existing thread is returned as it is. */
export function addThread(state: Pick<ThreadsState, 'threads'>, fields: Omit<Thread, 'state' | 'closedAt' | 'lastTurnOrdinal'>): Thread {
  const existing = Object.hasOwn(state.threads, fields.id) ? state.threads[fields.id] : undefined;
  if (existing) {
    if (existing.botId !== fields.botId || existing.origin !== fields.origin) throw new Error('Thread identity conflict');
    return existing;
  }
  const thread: Thread = { ...fields, title: threadTitle(fields.title), state: 'open', lastTurnOrdinal: 0 };
  state.threads[thread.id] = thread;
  return thread;
}
/** D1: each Bot has its `main` thread from creation. It never closes. */
export function addMainThread(state: Pick<ThreadsState, 'threads'>, botId: string, now: number): Thread {
  return addThread(state, { id: mainThreadId(botId), botId, title: 'Main', origin: 'main', createdAt: now });
}
export function threadOf(state: Pick<ThreadsState, 'threads'>, threadId: string): Thread {
  const thread = typeof threadId === 'string' && Object.hasOwn(state.threads, threadId) ? state.threads[threadId] : undefined;
  if (!thread) throw new ThreadError('thread_not_found', 'No thread has this id');
  return thread;
}
/** D4: admission records the target thread. A closed thread refuses with a visible reason; nothing moves to `main`. */
export function openThreadOf(state: Pick<ThreadsState, 'threads'>, threadId: string, botId?: string): Thread {
  const thread = threadOf(state, threadId);
  if (botId !== undefined && thread.botId !== botId) throw new ThreadError('thread_bot_mismatch', 'The thread belongs to another Bot');
  if (thread.state !== 'open') throw new ThreadError('thread_closed', 'The thread is closed');
  return thread;
}

function isHumanInputTurn(turn: Partial<Pick<Turn, 'source' | 'authority' | 'forwardedFrom'>>): boolean {
  return turn.source === 'user' && turn.authority === 'owner' && !turn.forwardedFrom;
}
/**
 * D4b: the message refs that a Bot Turn may forward, as `forward_to_thread` enum values. Only an owner `user` Turn that is
 * not itself a forward offers any: its own inputs, so a Bot can never quote an earlier message, another thread's or another
 * author's. A batch Turn offers each input id; a Turn without a batch offers its own id.
 */
export function forwardRefs(turn: Pick<Turn, 'id' | 'source' | 'authority' | 'forwardedFrom' | 'inputIds'>): string[] {
  if (!isHumanInputTurn(turn)) return [];
  return turn.inputIds ? [...turn.inputIds] : [turn.id];
}
/** The message that a `forward_to_thread` enum value of `turn` names. Refuses a value that `forwardRefs` does not offer. */
export function forwardRef(turn: Pick<Turn, 'id' | 'source' | 'authority' | 'forwardedFrom' | 'inputIds'>, ref: string): MessageRef {
  if (!forwardRefs(turn).includes(ref)) throw new ThreadError('not_forwardable', 'A Bot forwards only the owner inputs of its own Turn');
  return { turnId: turn.id, inputId: ref };
}
/** Optional per-thread status and summary facts computed outside `ContextState` (from `threadStatus` and inbox reports). */
export interface ThreadOverviewMeta {
  readonly status?: ThreadStatusValue;
  readonly reason?: ThreadStatusReason;
  readonly openingRequest?: string;
  readonly latestReportSummary?: string;
}
/** One row of `main`'s thread overview (ADR-057 D7 R5). All thread-target action enums share this exact list. */
export interface ThreadOverviewEntry {
  readonly id: string;
  readonly title: string;
  readonly origin: Exclude<ThreadOrigin, 'main'>;
  readonly status: ThreadStatusValue;
  readonly reason?: ThreadStatusReason;
  readonly provider?: string;
  openingRequest?: string;
  latestReportSummary?: string;
  /** The owner's latest message written directly in this thread after its opening request, so `main` knows it too. */
  latestOwnerInput?: string;
}
type OverviewTurnRow = Pick<Turn, 'botId' | 'threadId'>
  & Partial<Pick<Turn, 'id' | 'source' | 'authority' | 'forwardedFrom' | 'status' | 'conclusion' | 'cancelReason' | 'blockedReason' | 'request' | 'endSeq' | 'failure'>>;
const cutCodePoints = (text: string, max: number): string => [...text].slice(0, max).join('');
/**
 * ADR-057 D5 / D7 R5 / D9: the single source of truth for `main`'s `threads` overview and every thread-target enum
 * (`forward_to_thread`, `message_thread`, `retitle_thread`, `retarget_thread`).
 * Lists all `needs_you` open non-`main` threads of `botId` first, then the most recently active remaining open non-`main`
 * threads, capped at `THREAD_OVERVIEW_MAX` (16, shared with `BOT_ACTIVE_THREADS_MAX`).
 */
export function threadOverview(
  state: Pick<ThreadsState, 'threads'> & { readonly turns: Readonly<Record<string, OverviewTurnRow>> },
  botId: string,
  meta?: Readonly<Record<string, ThreadOverviewMeta>>,
): ThreadOverviewEntry[] {
  const last = new Map<string, number>();
  const firstRequest = new Map<string, string>();
  const ownerInput = new Map<string, string>();
  const fallback = new Map<string, { status: ThreadStatusValue; reason?: ThreadStatusReason }>();
  const endedByThread = new Map<string, OverviewTurnRow & { id: string }>();
  Object.entries(state.turns).forEach(([turnId, row], index) => {
    if (row.botId !== botId || row.threadId === undefined) return;
    last.set(row.threadId, index);
    if (!firstRequest.has(row.threadId) && typeof row.request === 'string' && row.request.trim()) {
      firstRequest.set(row.threadId, row.request);
    } else if (isHumanInputTurn(row) && typeof row.request === 'string' && row.request.trim()) {
      ownerInput.set(row.threadId, row.request);
    }
    if (!row.conclusion) {
      const current = fallback.get(row.threadId);
      if (row.status === 'blocked') {
        if (current?.status !== 'needs_you') {
          fallback.set(row.threadId, { status: 'needs_you', reason: { kind: 'blocked', turnId: row.id ?? turnId, reason: row.blockedReason ?? 'blocked' } });
        }
      } else if (row.status === 'processing') {
        if (!current || current.status === 'waiting') {
          fallback.set(row.threadId, { status: 'working', reason: { kind: 'running', turnId: row.id ?? turnId } });
        }
      } else if (!current) {
        fallback.set(row.threadId, { status: 'waiting' });
      }
    } else {
      const prev = endedByThread.get(row.threadId);
      const id = row.id ?? turnId;
      if (!prev || (row.endSeq !== undefined && (prev.endSeq === undefined || row.endSeq > prev.endSeq))
        || (row.endSeq === undefined && prev.endSeq === undefined)) {
        endedByThread.set(row.threadId, { ...row, id });
      }
    }
  });
  return Object.values(state.threads)
    .filter((thread): thread is Thread & { origin: Exclude<ThreadOrigin, 'main'> } =>
      thread.botId === botId && thread.state === 'open' && thread.origin !== 'main')
    .map((thread, order) => {
      const info = meta && Object.hasOwn(meta, thread.id) ? meta[thread.id] : undefined;
      let derived = fallback.get(thread.id);
      if (!derived) {
        const ended = endedByThread.get(thread.id);
        if (ended && isFailedTurnConclusion(ended)) {
          derived = { status: 'needs_you', reason: failedTurnReason(thread, ended) };
        }
      }
      const status: ThreadStatusValue = info?.status ?? derived?.status ?? 'idle';
      const reason = info?.status !== undefined ? info.reason : derived?.reason;
      const rawOpening = info?.openingRequest ?? firstRequest.get(thread.id);
      const openingRequest = rawOpening && rawOpening.trim() ? cutCodePoints(rawOpening, THREAD_OVERVIEW_SUMMARY_MAX_LENGTH) : undefined;
      const latestReportSummary = info?.latestReportSummary && info.latestReportSummary.trim()
        ? cutCodePoints(info.latestReportSummary, THREAD_OVERVIEW_SUMMARY_MAX_LENGTH) : undefined;
      const rawOwnerInput = ownerInput.get(thread.id);
      const latestOwnerInput = rawOwnerInput === undefined ? undefined : cutCodePoints(rawOwnerInput, THREAD_OVERVIEW_SUMMARY_MAX_LENGTH);
      const entry: ThreadOverviewEntry = {
        id: thread.id,
        title: thread.title,
        origin: thread.origin,
        status,
        ...(reason === undefined ? {} : { reason }),
        ...(thread.provider === undefined ? {} : { provider: thread.provider }),
        ...(openingRequest === undefined ? {} : { openingRequest }),
        ...(latestReportSummary === undefined ? {} : { latestReportSummary }),
        ...(latestOwnerInput === undefined ? {} : { latestOwnerInput }),
      };
      return { entry, needsYou: status === 'needs_you' ? 1 : 0, rank: last.get(thread.id) ?? -1, created: thread.createdAt, order };
    })
    .sort((a, b) => b.needsYou - a.needsYou || b.rank - a.rank || b.created - a.created || b.order - a.order)
    .slice(0, THREAD_OVERVIEW_MAX)
    .map(row => row.entry);
}
/** The forward Turn id: one per (quoted message, target thread), so a repeat forward is the same Turn (D4b). */
export function forwardTurnId(ref: MessageRef, threadId: string): string {
  return hash(['forward', ref.turnId, ref.inputId ?? null, threadId]);
}
/** Stable key of a message's reaction bucket in `ThreadsState.reactions` (#2751). */
export function reactionMessageKey(ref: MessageRef): string {
  return hash(['reaction', ref.turnId, ref.inputId ?? null]);
}
/** Every live human-input `MessageRef` of `turn` that can hold Bot reactions (#2751). */
export function turnReactionRefs(turn: Pick<Turn, 'id' | 'source' | 'authority' | 'inputIds' | 'forwardedFrom'>): MessageRef[] {
  if (!isHumanInputTurn(turn)) return [];
  return turn.inputIds ? turn.inputIds.map(inputId => ({ turnId: turn.id, inputId })) : [{ turnId: turn.id, inputId: turn.id }];
}
type ReactTurnRow = Pick<Turn, 'botId' | 'threadId'> & Partial<Pick<Turn, 'id' | 'source' | 'authority' | 'forwardedFrom' | 'inputIds'>>;
/**
 * #2751: the human input messageRefs of `turn`'s own thread that a Bot Turn may react to, as `react` enum values: at most
 * `REACT_TARGETS_MAX` most recent live owner `user` inputs of that Bot and thread (not forwarded). When `allowedTurnIds`
 * is passed (external history mode), earlier turns outside that set are excluded so cleared messages are never offered.
 */
export function reactRefs(
  state: { readonly turns: Readonly<Record<string, ReactTurnRow>> },
  turn: Pick<Turn, 'id' | 'botId' | 'threadId' | 'source' | 'authority' | 'forwardedFrom' | 'inputIds'>,
  allowedTurnIds?: ReadonlySet<string>,
): string[] {
  if (turn.threadId === undefined) return [];
  const seen = new Set<string>();
  const refs: string[] = [];
  const pushTurn = (id: string, row: ReactTurnRow) => {
    if (row.botId !== turn.botId || row.threadId !== turn.threadId || !isHumanInputTurn(row)) return;
    if (allowedTurnIds !== undefined && id !== turn.id && !allowedTurnIds.has(id)) return;
    for (const ref of row.inputIds ?? [id]) {
      if (!seen.has(ref)) { seen.add(ref); refs.push(ref); }
    }
  };
  let includedCurrent = false;
  for (const [id, row] of Object.entries(state.turns)) {
    if (id === turn.id) { pushTurn(turn.id, turn); includedCurrent = true; }
    else pushTurn(id, row);
  }
  if (!includedCurrent) pushTurn(turn.id, turn);
  return refs.slice(-REACT_TARGETS_MAX);
}
/** The human input message of `turn`'s own thread that a `react` `messageRef` names. Refuses any other message. */
export function reactRef(
  state: { readonly turns: Readonly<Record<string, ReactTurnRow>> },
  turn: Pick<Turn, 'id' | 'botId' | 'threadId' | 'source' | 'authority' | 'forwardedFrom' | 'inputIds'>,
  ref: string,
): MessageRef {
  if (turn.threadId !== undefined && typeof ref === 'string') {
    const check = (id: string, row: ReactTurnRow): MessageRef | undefined => {
      if (row.botId !== turn.botId || row.threadId !== turn.threadId || !isHumanInputTurn(row)) return undefined;
      return (row.inputIds ?? [id]).includes(ref) ? { turnId: id, inputId: ref } : undefined;
    };
    let checkedCurrent = false;
    for (const [id, row] of Object.entries(state.turns)) {
      const found = id === turn.id ? (checkedCurrent = true, check(turn.id, turn)) : check(id, row);
      if (found) return found;
    }
    if (!checkedCurrent) {
      const found = check(turn.id, turn);
      if (found) return found;
    }
  }
  throw new ThreadError('not_reactable', 'A Bot reacts only to human input messages of its own thread');
}
/** Validates one RGI emoji grapheme of at most `REACTION_EMOJI_MAX_BYTES` UTF-8 bytes via the shared protocol rule (#2751). */
export function reactionEmoji(emoji: unknown): string {
  if (!isReactionEmoji(emoji)) {
    throw new ThreadError('invalid_emoji', `A reaction must be one RGI emoji grapheme of at most ${REACTION_EMOJI_MAX_BYTES} UTF-8 bytes`);
  }
  return emoji;
}
const AUTHORITY_RANK = { outside: 0, bot: 1, owner: 2 } as const;
/** The lower of two authorities: `'outside' < 'bot' < 'owner'` (Improvement #12, Settled #17). */
export function lowerAuthority(a: 'outside' | 'bot' | 'owner', b: 'outside' | 'bot' | 'owner'): 'outside' | 'bot' | 'owner' {
  return AUTHORITY_RANK[a] <= AUTHORITY_RANK[b] ? a : b;
}

/** D9 status values, in priority order. */
export const THREAD_STATUSES = ['resolved', 'needs_you', 'working', 'waiting', 'ready_for_review', 'idle'] as const;
export type ThreadStatusValue = typeof THREAD_STATUSES[number];
/** D9: statuses that represent open work counted toward `BOT_ACTIVE_THREADS_MAX`. */
export const ACTIVE_THREAD_STATUSES: ReadonlySet<ThreadStatusValue> = new Set(['working', 'waiting', 'needs_you']);
/** The structural reason of a status. The Host shows it; a downstream maps it to its own UI and never computes another. */
export type ThreadStatusReason =
  | { kind: 'closed'; closedAt: number }
  | { kind: 'question'; questionId: string }
  | { kind: 'card'; cardId: string }
  | { kind: 'blocked'; turnId: string; reason: string }
  | { kind: 'failed'; turnId: string; conclusion: string; failureClass?: string; reason?: string }
  | { kind: 'tool_approval'; taskId: string; approvalId: string }
  | { kind: 'provider_exhausted'; turnId?: string; provider?: string; resetsAt?: string; scope?: 'account' | 'model' | 'unknown' }
  | { kind: 'running'; turnId: string }
  | { kind: 'action'; cardId: string }
  | { kind: 'concurrency_full'; turnId: string; scope?: 'bot' | 'device' }
  | { kind: 'queued'; turnId: string; behind: QueueItem | null; ahead: number }
  | { kind: 'batch'; batchId: string; sealAt: number }
  | { kind: 'reply'; turnId: string; seq: number }
  | { kind: 'scheduled'; nextRunAt: number };
/** One item of the Bot's writer queue ahead of a thread's work: another thread's Turn, an open batch, or a dream. */
export interface QueueItem { kind: 'turn' | 'batch' | 'dream'; id: string; threadId?: string }
/** ADR-057 D9: reader-attributed memory write detected on an executor Turn, surfaced next to status. */
export interface ThreadMemoryWarning {
  readonly turnId: string;
  readonly paths: readonly string[];
}
/** ADR-057 D4 / D9: session reset fact surfaced next to status when a thread started a fresh session. */
export interface ThreadSessionReset {
  readonly turnId?: string;
  readonly reason: SessionResetReason;
}
/** One Turn row as read by `threadStatus` (ADR-057 D9). */
export interface ThreadTurnFact {
  readonly id: string;
  readonly status: string;
  readonly conclusion?: string;
  readonly cancelReason?: 'expired' | 'cancelled';
  readonly blockedReason?: string;
  readonly endSeq?: number;
  readonly endedAt?: number;
  readonly statusNote?: string;
  readonly failure?: TurnFailure;
  readonly memoryWarning?: readonly string[];
  readonly sessionReset?: SessionResetReason;
}
/** Runtime/scheduler facts supplied beside the ledger rows for `threadStatus` (ADR-057 D3, D9). */
export interface ThreadRuntimeFacts {
  /** The current device approval cycle from the SDK task snapshot. */
  readonly toolApproval?: { readonly taskId: string; readonly approvalId: string };
  /** Queued Turn held because Bot or device concurrency slots are full. */
  readonly concurrencyFull?: { readonly turnId: string; readonly scope?: 'bot' | 'device' };
  /** Bound provider hit quota and is awaiting retarget or reset. */
  readonly providerExhausted?: { readonly turnId?: string; readonly provider?: string; readonly resetsAt?: string; readonly scope?: 'account' | 'model' | 'unknown' } | null;
  /** Explicit side-fact override for reader-attributed memory writes. */
  readonly memoryWarning?: ThreadMemoryWarning;
  /** Explicit side-fact override for runtime session reset. */
  readonly sessionReset?: ThreadSessionReset;
}
/** Summary facts of one `ask_user` question of a thread, for Host projections (ADR-0082). */
export interface ThreadQuestionFact {
  readonly id: string;
  readonly turnId: string;
  readonly answerKind: Question['value']['answerKind'];
  readonly undoable?: boolean;
  readonly expiresAt?: number;
  readonly default?: string;
  readonly answer?: string;
  readonly answeredBy?: QuestionAnsweredBy;
  readonly answeredAt?: number;
  readonly closed?: true;
}
/** Projects one stored `Question` into its Host-readable `ThreadQuestionFact`. */
export function questionFact(question: Question): ThreadQuestionFact {
  const choice = question.value.answerKind === 'single_choice' ? question.value : undefined;
  return {
    id: question.id,
    turnId: question.turnId,
    answerKind: question.value.answerKind,
    ...(choice === undefined ? {} : { undoable: choice.undoable }),
    ...(question.expiresAt === undefined ? {} : { expiresAt: question.expiresAt }),
    ...(choice?.expires === undefined ? {} : { default: choice.expires.default }),
    ...(question.answer === undefined ? {} : { answer: question.answer }),
    ...(question.answeredBy === undefined ? {} : { answeredBy: question.answeredBy }),
    ...(question.answeredAt === undefined ? {} : { answeredAt: question.answeredAt }),
    ...(question.closed ? { closed: true as const } : {}),
  };
}
/** Summary facts of one `confirmable_action` card of a thread, for Host projections (ADR-0082). */
export interface ThreadCardFact {
  readonly id: string;
  readonly turnId: string;
  readonly action: string;
  readonly summary: string;
  readonly state: Card['state'];
  readonly expiresAt: number;
  readonly decidedAt?: number;
  readonly conclusion?: Card['conclusion'];
}
/** Projects one stored `Card` into its Host-readable `ThreadCardFact`. */
export function cardFact(card: Card): ThreadCardFact {
  return {
    id: card.id,
    turnId: card.turnId,
    action: card.action.action,
    summary: card.action.summary,
    state: card.state,
    expiresAt: card.expiresAt,
    ...(card.decidedAt === undefined ? {} : { decidedAt: card.decidedAt }),
    ...(card.conclusion === undefined ? {} : { conclusion: card.conclusion }),
  };
}
/**
 * Everything `threadStatus` reads (ADR-057 D9). The Host builds it from the ledger, K4 and runtime scheduler;
 * `turns` are this thread's Turns in ledger order.
 */
export interface ThreadFacts extends ThreadRuntimeFacts {
  turns: readonly ThreadTurnFact[];
  /** Unanswered ask_user questions of this thread, oldest first. */
  questions: readonly string[];
  /** All ask_user questions of this thread (open and answered) with undoability, expiry and answerer facts (ADR-0082). */
  readonly questionFacts?: readonly ThreadQuestionFact[];
  /** Pending confirmation cards of this thread, oldest first. */
  cards: readonly string[];
  /** All confirmation cards of this thread with state, expiry and decision timestamp facts (ADR-0082). */
  readonly cardFacts?: readonly ThreadCardFact[];
  /** This thread's open input batch. */
  batch?: { readonly id: string; readonly sealAt: number };
  /** The Turn of this thread that is running now. */
  running?: string;
  /** ADR-058 D4: confirmed cards of this thread whose external action has not ended, oldest first. */
  actions: readonly string[];
  /** The items ahead of this thread's first queued Turn, nearest first. */
  ahead: readonly QueueItem[];
  /** A routine thread: its next run time. */
  nextRunAt?: number;
  /** The owner's last viewed position, in `sequence` values. */
  lastViewedSeq?: number;
}
export interface ThreadStatus {
  threadId: string; status: ThreadStatusValue; reason?: ThreadStatusReason;
  /** The model's `status_note` of the thread's last ended Turn, only when no structural reason applies. */
  note?: string;
  /** ADR-057 D9: `main` never enters `ready_for_review`; set when `main` has an unviewed completed Turn. */
  unread?: true;
  /** ADR-057 D9: side fact exposed alongside status when a reader-attributed memory write occurred. */
  memoryWarning?: ThreadMemoryWarning;
  /** ADR-057 D9: side fact exposed alongside status when the thread's session started fresh. */
  sessionReset?: ThreadSessionReset;
  /** ADR-064 D6: side fact exposed alongside status when a new thread fell back from the owner's picked model. */
  providerFallback?: ThreadProviderFallback;
}
function isOwnerCancelledTurn(turn: Pick<ThreadTurnFact, 'conclusion' | 'cancelReason'>): boolean {
  return turn.conclusion === 'cancelled' && turn.cancelReason !== 'expired';
}
function isFailedTurnConclusion(turn: Pick<ThreadTurnFact, 'conclusion' | 'cancelReason'>): boolean {
  return turn.conclusion !== undefined && turn.conclusion !== 'succeeded' && turn.conclusion !== 'delivered' && !isOwnerCancelledTurn(turn);
}
function isSucceededTurnConclusion(turn: Pick<ThreadTurnFact, 'conclusion'>): boolean {
  return turn.conclusion === 'succeeded' || turn.conclusion === 'delivered';
}
function failedTurnReason(thread: Pick<Thread, 'provider'>, turn: Pick<ThreadTurnFact, 'id' | 'conclusion' | 'failure'>): ThreadStatusReason {
  if (turn.failure?.class === 'quota') {
    return {
      kind: 'provider_exhausted',
      turnId: turn.id,
      ...(thread.provider === undefined ? {} : { provider: thread.provider }),
      ...(turn.failure.resetsAt === undefined ? {} : { resetsAt: turn.failure.resetsAt }),
      ...(turn.failure.scope === undefined ? {} : { scope: turn.failure.scope }),
    };
  }
  return {
    kind: 'failed',
    turnId: turn.id,
    conclusion: turn.conclusion!,
    ...(turn.failure === undefined ? {} : { failureClass: turn.failure.class, ...(turn.failure.reason === undefined ? {} : { reason: turn.failure.reason }) }),
  };
}
/** Latest concluded Turn by ledger `endSeq` (Turns can end out of insertion order); falls back to last concluded Turn when `endSeq` is absent. */
export function latestEndedTurn(turns: readonly ThreadTurnFact[]): ThreadTurnFact | undefined {
  let latestBySeq: ThreadTurnFact | undefined;
  let latestFallback: ThreadTurnFact | undefined;
  for (const turn of turns) {
    if (turn.endSeq !== undefined) {
      if (latestBySeq === undefined || turn.endSeq > latestBySeq.endSeq!) latestBySeq = turn;
    } else if (turn.conclusion !== undefined) {
      latestFallback = turn;
    }
  }
  return latestBySeq ?? latestFallback;
}
/**
 * ADR-057 D9: the status of one thread, a pure function of its record and facts. Several can hold; the first in
 * `resolved > needs_you > working > waiting > ready_for_review > idle` wins. `main` never enters `ready_for_review`
 * and carries `unread: true` instead. Side facts (`memoryWarning`, `sessionReset`) ride next to the status.
 * Nothing stores or caches the result.
 */
export function threadStatus(thread: Thread, facts: ThreadFacts): ThreadStatus {
  const fallback = thread.providerFallback;
  if (thread.state === 'closed') {
    return {
      threadId: thread.id, status: 'resolved', reason: { kind: 'closed', closedAt: thread.closedAt! },
      ...(fallback ? { providerFallback: fallback } : {}),
    };
  }
  const ended = thread.last
    ? {
        id: thread.last.turnId,
        status: thread.last.status,
        ...(thread.last.conclusion === undefined ? {} : { conclusion: thread.last.conclusion }),
        ...(thread.last.cancelReason === undefined ? {} : { cancelReason: thread.last.cancelReason }),
        ...(thread.last.endSeq === undefined ? {} : { endSeq: thread.last.endSeq }),
        ...(thread.last.endedAt === undefined ? {} : { endedAt: thread.last.endedAt }),
        ...(thread.last.failure === undefined ? {} : { failure: thread.last.failure }),
        ...(thread.last.memoryWarning === undefined ? {} : { memoryWarning: thread.last.memoryWarning }),
        ...(thread.last.sessionReset === undefined ? {} : { sessionReset: thread.last.sessionReset }),
        ...(thread.last.statusNote === undefined ? {} : { statusNote: thread.last.statusNote }),
      }
    : latestEndedTurn(facts.turns);
  const runningTurn = facts.running === undefined ? undefined : facts.turns.find(turn => turn.id === facts.running);
  const unread = thread.origin === 'main' && ended !== undefined && isSucceededTurnConclusion(ended)
    && ended.endSeq !== undefined && ended.endSeq > (facts.lastViewedSeq ?? -1) ? true as const : undefined;
  const memoryWarning: ThreadMemoryWarning | undefined = facts.memoryWarning !== undefined
    ? (facts.memoryWarning.paths.length ? facts.memoryWarning : undefined)
    : ended?.memoryWarning?.length ? { turnId: ended.id, paths: ended.memoryWarning } : undefined;
  const sessionReset: ThreadSessionReset | undefined = facts.sessionReset !== undefined
    ? facts.sessionReset
    : runningTurn?.sessionReset !== undefined ? { turnId: runningTurn.id, reason: runningTurn.sessionReset }
    : ended?.sessionReset !== undefined ? { turnId: ended.id, reason: ended.sessionReset } : undefined;
  const of = (status: ThreadStatusValue, reason?: ThreadStatusReason): ThreadStatus => ({
    threadId: thread.id,
    status,
    ...(reason ? { reason } : {}),
    ...(unread ? { unread } : {}),
    ...(memoryWarning ? { memoryWarning } : {}),
    ...(sessionReset ? { sessionReset } : {}),
    ...(fallback ? { providerFallback: fallback } : {}),
  });
  if (facts.questions.length) return of('needs_you', { kind: 'question', questionId: facts.questions[0]! });
  if (facts.cards.length) return of('needs_you', { kind: 'card', cardId: facts.cards[0]! });
  if (facts.toolApproval) return of('needs_you', { kind: 'tool_approval', ...facts.toolApproval });
  const blocked = facts.turns.find(turn => turn.status === 'blocked' && !turn.conclusion);
  if (blocked) return of('needs_you', { kind: 'blocked', turnId: blocked.id, reason: blocked.blockedReason ?? 'blocked' });
  if (facts.providerExhausted) {
    return of('needs_you', {
      kind: 'provider_exhausted',
      ...(facts.providerExhausted.turnId === undefined ? {} : { turnId: facts.providerExhausted.turnId }),
      ...(facts.providerExhausted.provider !== undefined ? { provider: facts.providerExhausted.provider }
        : thread.provider !== undefined ? { provider: thread.provider } : {}),
      ...(facts.providerExhausted.resetsAt === undefined ? {} : { resetsAt: facts.providerExhausted.resetsAt }),
      ...(facts.providerExhausted.scope === undefined ? {} : { scope: facts.providerExhausted.scope }),
    });
  }
  if (facts.running !== undefined) return of('working', { kind: 'running', turnId: facts.running });
  if (facts.actions.length) return of('working', { kind: 'action', cardId: facts.actions[0]! });
  if (facts.concurrencyFull) {
    return of('waiting', {
      kind: 'concurrency_full',
      turnId: facts.concurrencyFull.turnId,
      ...(facts.concurrencyFull.scope === undefined ? {} : { scope: facts.concurrencyFull.scope }),
    });
  }
  const queued = facts.turns.find(turn => !turn.conclusion && turn.status !== 'blocked');
  if (queued) return of('waiting', { kind: 'queued', turnId: queued.id, behind: facts.ahead[0] ?? null, ahead: facts.ahead.length });
  if (facts.batch) return of('waiting', { kind: 'batch', batchId: facts.batch.id, sealAt: facts.batch.sealAt });
  if (ended && isFailedTurnConclusion(ended) && (ended.failure?.class !== 'quota' || facts.providerExhausted !== null)) {
    return of('needs_you', failedTurnReason(thread, ended));
  }
  if (thread.origin !== 'main' && ended && isSucceededTurnConclusion(ended) && ended.endSeq !== undefined && ended.endSeq > (facts.lastViewedSeq ?? -1)) {
    return of('ready_for_review', { kind: 'reply', turnId: ended.id, seq: ended.endSeq });
  }
  if (facts.nextRunAt !== undefined) return of('idle', { kind: 'scheduled', nextRunAt: facts.nextRunAt });
  const note = ended?.statusNote;
  return { ...of('idle'), ...(note ? { note } : {}) };
}

/** Pure K8 state slice used to derive `ThreadFacts` and count active threads without I/O. */
export interface StateThreadFactsSlice extends Pick<ThreadsState, 'threads' | 'threadViews'> {
  readonly turns: Readonly<Record<string, Turn>>;
  readonly questions?: Readonly<Record<string, Question>>;
  readonly cards?: Readonly<Record<string, Card>>;
  readonly inputBatches?: Readonly<Record<string, InputBatch>>;
}
function outcomeStatusNote(outcome: unknown): string | undefined {
  const note = outcome && typeof outcome === 'object' && !Array.isArray(outcome) ? (outcome as { status_note?: unknown }).status_note : undefined;
  return typeof note === 'string' ? note : undefined;
}
/** Derives `ThreadFacts` purely from K8 state rows plus optional runtime/viewer facts (ADR-057 D9). */
export function stateThreadFacts(
  state: StateThreadFactsSlice,
  threadId: string,
  options?: ThreadRuntimeFacts & { readonly viewer?: string; readonly running?: string; readonly nextRunAt?: number },
): ThreadFacts {
  const turns = Object.values(state.turns).filter(turn => turn.threadId === threadId);
  const inThread = (turnId: string) => Object.hasOwn(state.turns, turnId) && state.turns[turnId]!.threadId === threadId;
  const running = options?.running ?? turns.find(turn => !turn.conclusion && turn.status === 'processing')?.id;
  const batch = Object.values(state.inputBatches ?? {}).find(row => row.threadId === threadId && row.state === 'open');
  const views = state.threadViews[threadId];
  const lastViewedSeq = options?.viewer !== undefined
    ? views?.[options.viewer]
    : views && Object.keys(views).length ? Math.max(...Object.values(views)) : undefined;
  const thread = state.threads[threadId];
  const threadQuestions = Object.values(state.questions ?? {}).filter(q => inThread(q.turnId));
  const threadCards = Object.values(state.cards ?? {}).filter(c => inThread(c.turnId));
  return {
    turns: turns.map(turn => {
      const note = outcomeStatusNote(turn.outcome);
      return {
        id: turn.id,
        status: turn.status,
        ...(turn.conclusion === undefined ? {} : { conclusion: turn.conclusion }),
        ...(turn.cancelReason === undefined ? {} : { cancelReason: turn.cancelReason }),
        ...(turn.blockedReason === undefined ? {} : { blockedReason: turn.blockedReason }),
        ...(turn.endSeq === undefined ? {} : { endSeq: turn.endSeq }),
        ...(turn.endedAt === undefined ? {} : { endedAt: turn.endedAt }),
        ...(note === undefined ? {} : { statusNote: note }),
        ...(turn.failure === undefined ? {} : { failure: turn.failure }),
        ...(turn.memoryWarning === undefined ? {} : { memoryWarning: turn.memoryWarning }),
        ...(turn.sessionReset === undefined ? {} : { sessionReset: turn.sessionReset }),
      };
    }),
    questions: threadQuestions.filter(q => q.answer === undefined && !q.closed).map(q => q.id),
    questionFacts: threadQuestions.map(questionFact),
    cards: threadCards.filter(c => c.state === 'pending').map(c => c.id),
    cardFacts: threadCards.map(cardFact),
    actions: threadCards.filter(c => c.state === 'confirmed' && c.result === undefined && c.error === undefined).map(c => c.id),
    ...(batch ? { batch: { id: batch.id, sealAt: batch.sealAt } } : {}),
    ...(running === undefined ? {} : { running }),
    ahead: [],
    ...(options?.nextRunAt === undefined ? {} : { nextRunAt: options.nextRunAt }),
    ...(lastViewedSeq === undefined ? {} : { lastViewedSeq }),
    ...(options?.toolApproval === undefined ? {} : { toolApproval: options.toolApproval }),
    ...(options?.concurrencyFull === undefined ? {} : { concurrencyFull: options.concurrencyFull }),
    ...(options?.providerExhausted === undefined ? {} : { providerExhausted: options.providerExhausted }),
    ...(options?.memoryWarning === undefined ? {} : { memoryWarning: options.memoryWarning }),
    ...(options?.sessionReset === undefined ? {} : { sessionReset: options.sessionReset }),
  };
}
/**
 * ADR-057 D9: open non-`main` threads of `botId` that currently have open work (`working`, `waiting`, `needs_you`),
 * derived through `threadStatus` as the single source of truth for `BOT_ACTIVE_THREADS_MAX`.
 */
export function activeThreads(
  state: StateThreadFactsSlice,
  botId: string,
  runtimeOf?: (threadId: string) => ThreadRuntimeFacts | undefined,
): Thread[] {
  return Object.values(state.threads).filter(thread => {
    if (thread.botId !== botId || thread.state !== 'open' || thread.origin === 'main') return false;
    return ACTIVE_THREAD_STATUSES.has(threadStatus(thread, stateThreadFacts(state, thread.id, runtimeOf?.(thread.id))).status);
  });
}
