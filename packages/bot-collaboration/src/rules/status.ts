/** What a thread shows, when the owner is asked about its result, and when it closes by itself. */
import type { CardId, QuestionId, TurnId } from '../ids.js';
import { isPending } from './ask.js';
import type { Full } from './decision.js';
import { type Block, type Thread, isMain } from './thread.js';
import type { Failure, Quota } from './turn.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** An idle thread that nobody shelved closes after this time. */
export const AUTO_CLOSE_MS = 7 * DAY_MS;
/** The owner is asked what to do with a result that stayed unread this long. */
export const REVIEW_AFTER_MS = 3 * DAY_MS;

/** Facts of this moment that no row holds. */
export interface Live {
  /** The id of the question of the running turn whether it may use a tool. */
  readonly approval: string | null;
  readonly quota: QuotaNow;
  /** The next turn waits for a slot. */
  readonly full: Full | null;
  /** When the routine of the thread runs next. */
  readonly nextRunAt: number | null;
}

/** The quota of the thread's provider now. `unread`: nobody knows. */
export type QuotaNow =
  | { readonly kind: 'unread' }
  | { readonly kind: 'available' }
  | { readonly kind: 'exhausted'; readonly quota: Quota };

/** {@link Live} when nobody knows more than the row. */
export const NOTHING_LIVE: Live = Object.freeze({ approval: null, quota: Object.freeze({ kind: 'unread' }), full: null, nextRunAt: null });

/** What a thread shows. The first that holds in this order wins, and no row stores it. */
export type Status =
  | { readonly kind: 'resolved'; readonly closedAt: number }
  | { readonly kind: 'needs_you'; readonly need: Need }
  | { readonly kind: 'working'; readonly turn: TurnId }
  /** The action of an approved card has not ended. */
  | { readonly kind: 'acting'; readonly card: CardId }
  | { readonly kind: 'waiting'; readonly turn: TurnId; readonly full: Full | null }
  /** A result that the owner has not seen. The main thread never shows it: ask `isUnread` there. */
  | { readonly kind: 'ready_for_review'; readonly turn: TurnId }
  | { readonly kind: 'idle'; readonly idle: Idle };

/** What the owner has to do. */
export type Need =
  | { readonly kind: 'question'; readonly question: QuestionId }
  | { readonly kind: 'card'; readonly card: CardId }
  | { readonly kind: 'approval'; readonly approval: string }
  | { readonly kind: 'blocked'; readonly turn: TurnId; readonly block: Block }
  | { readonly kind: 'quota'; readonly quota: Quota }
  | { readonly kind: 'failed'; readonly turn: TurnId; readonly failure: Failure };

export type Idle =
  | { readonly kind: 'scheduled'; readonly nextRunAt: number }
  | { readonly kind: 'note'; readonly note: string }
  | { readonly kind: 'quiet' };

/** A result that the owner can close, park or put off. */
export interface Review {
  readonly result: TurnId;
  /** `null` for a parked thread. */
  readonly due: number | null;
}

/** What `live` does not say is that of {@link NOTHING_LIVE}. */
export function threadStatus(thread: Thread, live: Partial<Live> = NOTHING_LIVE): Status {
  const { approval, quota, full, nextRunAt } = { ...NOTHING_LIVE, ...live };
  const { state, running, last } = thread;
  if (state.kind === 'closed') return { kind: 'resolved', closedAt: state.at };
  const needsYou = (need: Need): Status => ({ kind: 'needs_you', need });
  const idle = (note: string | null): Status => {
    if (nextRunAt !== null) return { kind: 'idle', idle: { kind: 'scheduled', nextRunAt } };
    return { kind: 'idle', idle: note === null ? { kind: 'quiet' } : { kind: 'note', note } };
  };

  for (const ask of state.asks) if (ask.kind === 'question') return needsYou({ kind: 'question', question: ask.question });
  for (const ask of state.asks) if (ask.kind === 'card' && isPending(ask)) return needsYou({ kind: 'card', card: ask.card });
  if (approval !== null) return needsYou({ kind: 'approval', approval });
  for (const { turn, block } of state.queue) if (block) return needsYou({ kind: 'blocked', turn, block });
  if (quota.kind === 'exhausted') return needsYou({ kind: 'quota', quota: quota.quota });
  if (running) return { kind: 'working', turn: running.turn };
  for (const ask of state.asks) if (ask.kind === 'card') return { kind: 'acting', card: ask.card };
  const [next] = state.queue;
  if (next) return { kind: 'waiting', turn: next.turn, full };
  if (!last) return idle(null);

  const { ending, turn } = last;
  switch (ending.kind) {
    case 'succeeded': return !isMain(thread) && !last.seen ? { kind: 'ready_for_review', turn } : idle(ending.note);
    case 'cancelled':
    case 'superseded': return idle(null);
    case 'failed':
      if (ending.failure.kind !== 'quota') return needsYou({ kind: 'failed', turn, failure: ending.failure });
      return quota.kind === 'available' ? idle(null) : needsYou({ kind: 'quota', quota: ending.failure.quota });
  }
}

/**
 * Another thread than the main one works, waits for something, or needs the owner. A store counts these threads
 * for each Bot, so nothing but the row decides it. The quota of now is not in the row: a thread without work is
 * not active when its model has none, and one whose last turn failed for want of it is active until its next turn,
 * even when it is back.
 */
export function isActive(thread: Thread): boolean {
  if (isMain(thread)) return false;
  switch (threadStatus(thread).kind) {
    case 'needs_you':
    case 'working':
    case 'acting':
    case 'waiting': return true;
    case 'resolved':
    case 'ready_for_review':
    case 'idle': return false;
  }
}

/** The main thread has a result that the owner has not seen. */
export function isUnread(thread: Thread): boolean {
  return isMain(thread) && thread.last?.ending.kind === 'succeeded' && !thread.last.seen;
}

/**
 * When the thread can close by itself, whatever the live facts are. A store finds idle threads by this time and then
 * asks {@link closesAt}.
 */
export function mayCloseAt(thread: Thread): number | null {
  // A quota that is available again ends the need of a thread that failed for it.
  return closesAt(thread, { ...NOTHING_LIVE, quota: { kind: 'available' } });
}

/** When the thread closes by itself. */
export function closesAt(thread: Thread, live: Live): number | null {
  const { state, quietSince } = thread;
  if (state.kind === 'closed' || state.shelf?.kind === 'parked' || !isForOnePiece(thread)) return null;
  if (quietSince === null || threadStatus(thread, live).kind !== 'idle') return null;
  return quietSince + AUTO_CLOSE_MS;
}

/** The result that the owner is asked about. */
export function reviewOf(thread: Thread, live: Live): Review | null {
  const { state, last } = thread;
  if (state.kind === 'closed' || !isForOnePiece(thread)) return null;
  const { shelf } = state;
  if (shelf?.kind === 'parked') return { result: shelf.result, due: null };
  if (!last || threadStatus(thread, live).kind !== 'ready_for_review') return null;
  const isLater = shelf?.kind === 'later' && shelf.result === last.turn;
  return { result: last.turn, due: isLater ? shelf.until : last.at + REVIEW_AFTER_MS };
}

/** Whether it exists for one piece of work. The others stay as long as what they belong to. */
function isForOnePiece(thread: Thread): boolean {
  return thread.origin.kind === 'owner' || thread.origin.kind === 'bot';
}
