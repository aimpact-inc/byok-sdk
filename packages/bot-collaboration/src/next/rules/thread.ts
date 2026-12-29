/**
 * One thread: what waits in it, what runs, how the last turn ended and which session of the runtime it
 * continues.
 *
 * The row holds the open work of the thread and nothing of its history, so every command and the status need
 * this one row, however long the conversation is.
 */
import type { InstallationId, RunId } from '@byok-sdk/kernel';
import type { BotId, CardId, QuestionId, ThreadId, TurnId } from '../ids.js';
import type { Ask } from './ask.js';
import type { Effect, Full, Row } from './decision.js';
import type { Audience } from './messaging.js';
import type { Untold } from './report.js';
import type { Authority, Ending, Failure, Quota, Source } from './turn.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Turns that can wait in one thread, together with the open asks: the end of an ask becomes a turn. It bounds
 * the rows of every command.
 */
export const QUEUE_MAX = 64;
/** An idle thread that nobody shelved closes after this time. */
export const AUTO_CLOSE_MS = 7 * DAY_MS;
/** The owner is asked what to do with a result that stayed unread this long. */
export const REVIEW_AFTER_MS = 3 * DAY_MS;
/** The characters (code points) of a {@link Title}. */
export const TITLE_MAX_CHARS = 80;

export interface Thread {
  readonly id: ThreadId;
  readonly bot: BotId;
  readonly origin: Origin;
  readonly title: Title;
  readonly createdAt: number;
  /** Turns that were ever queued here. The newest one has this `ordinal`. */
  readonly turns: number;
  /**
   * The key of the model that the thread works with. The first run sets it when it is `null`. The main thread
   * has none: it uses the model that the owner chose for coordinating.
   */
  readonly provider: string | null;
  /** Why the Bot chose that model. `null` when it did not. */
  readonly providerReason: string | null;
  /**
   * The model that the thread would have, if it could have taken work. `null` once the Bot chose another one
   * for the open thread, and when the owner named the model of the thread.
   */
  readonly replaces: Replaced | null;
  /**
   * The sign-in of the last run. The Host stays with it while it can take work, because another one cannot
   * continue the session or use the cache of the vendor.
   */
  readonly account: SignIn | null;
  readonly state: ThreadState;
  readonly running: Running | null;
  readonly last: Last | null;
  /** Since when the thread can have been idle. A thread in which no turn has ended has no time. */
  readonly quietSince: number | null;
  readonly cleared: Cleared | null;
  /** Each of them has work for its root here, and the limits of a root bound that. */
  readonly untold: readonly Untold[];
}

/** 1 to 80 characters that are not all blank. */
export type Title = string & { readonly __byokTitle: unique symbol };

/** The owner picked a model for new threads of the Bot, and it could take no work when the thread got its own. */
export interface Replaced {
  readonly picked: string;
  readonly reason: WhyReplaced;
}

/**
 * - `reauth_required`: the owner has to sign in again.
 * - `unavailable`: every other reason, for example that the device does not have it.
 */
export type WhyReplaced = 'reauth_required' | 'provider_exhausted' | 'unavailable';

/** Where the owner cleared the context the last time. Every message stays, and the Bot starts anew. */
export interface Cleared {
  readonly at: number;
  /** The position of the last turn before the mark. */
  readonly after: number;
  /**
   * Turns before the mark that the Bot answers in the new context: they had not started, or had to start
   * again.
   */
  readonly waiting: readonly TurnId[];
}

export type Origin =
  /** Each Bot has one from its creation. It coordinates the others and never closes. */
  | { readonly kind: 'main' }
  | { readonly kind: 'owner' }
  /** The Bot opened it from another thread. */
  | { readonly kind: 'bot'; readonly openedIn: ThreadId }
  /** It belongs to a routine and closes only after the routine ends. */
  | { readonly kind: 'routine' };

export type ThreadState = OpenState | { readonly kind: 'closed'; readonly at: number };

export interface OpenState {
  readonly kind: 'open';
  /**
   * The next turn is the first. Work of the owner stands before background work. Only a default answer in the
   * main thread stands behind all that came before it, until the owner writes.
   */
  readonly queue: readonly Queued[];
  /** In the order in which the Bot asked. */
  readonly asks: readonly Ask[];
  readonly session: SessionSlot;
  readonly shelf: Shelf | null;
}

/** A turn that waits in its thread. */
export interface Queued {
  readonly turn: TurnId;
  readonly root: TurnId;
  readonly since: number;
  readonly lane: Lane;
  /** Until when the owner's next message joins this turn. */
  readonly joinsUntil: number | null;
  readonly block: Block | null;
  /** How many of its runs a device did not start. */
  readonly tries: 0 | 1;
  readonly isDream: boolean;
}

/**
 * Which work goes first. What runs is never interrupted.
 * - `foreground`: the owner waits for it.
 * - `background`: nobody waits for it. A schedule or an event started it, or the main thread handed it out.
 */
export type Lane = 'foreground' | 'background';

/** Why the next turn cannot start until somebody acts. The Host tries again after a change. */
export type Block =
  | { readonly kind: 'budget_exhausted' }
  /** The Host cannot make an offer, for example because the model is gone. */
  | { readonly kind: 'no_offer'; readonly reason: string };

export interface Running {
  readonly turn: TurnId;
  readonly root: TurnId;
  readonly lane: Lane;
  /** See {@link Queued.tries}. */
  readonly tries: 0 | 1;
  readonly isDream: boolean;
  readonly run: RunId;
  readonly since: number;
  /** When the device took the run. Until then the run only waits for the device. */
  readonly claimedAt: number | null;
  readonly device: InstallationId;
  readonly setup: Setup;
  readonly session: Plan;
  /** The owner asked to stop it. The Host has the request. */
  readonly cancelling: boolean;
}

/**
 * What a session of a runtime depends on. A session continues only while all of it is the same. Vendors charge
 * the cached price only for a request that starts exactly like the one before.
 */
export interface Setup {
  readonly provider: string;
  readonly runtime: string;
  readonly account: SignIn;
  /**
   * Digest of everything that stands before the first message: the persona, the standing instructions, the
   * tools with their schemas, and options that a vendor's cache depends on. What changes from turn to turn has
   * no place there. It goes into the new message.
   */
  readonly opening: string;
  /**
   * The runtime can continue a session in the mode that this thread needs. The main thread needs a mode that
   * not every runtime can continue.
   */
  readonly canResume: boolean;
}

/** Which sign-in of the runtime pays. `default` is the one that the runtime uses by itself. */
export type SignIn = { readonly kind: 'default' } | { readonly kind: 'named'; readonly name: string };

/** How a run gets its session. */
export type Plan =
  /** A new one. `reset` says why an earlier one does not continue. */
  | { readonly kind: 'fresh'; readonly reset: Reset | null }
  | { readonly kind: 'resume'; readonly session: string };

/** Why a thread got a new session. `device_changed`: the old one is on another device. */
export type Reset =
  | 'cleared'
  | 'retarget'
  | 'device_changed'
  | 'reopen'
  | 'resume_failed'
  | 'runtime_changed'
  | 'account_changed'
  | 'opening_changed';

/**
 * Who holds the session of an open thread. A device keeps a session until the effect `release`, so each session
 * has exactly one holder.
 */
export type SessionSlot =
  | { readonly kind: 'none'; readonly reset: Reset | null }
  | { readonly kind: 'idle'; readonly device: InstallationId; readonly setup: Setup; readonly session: string }
  /**
   * The running turn has it and gives it back. A thread that was closed in between does not take it back.
   */
  | { readonly kind: 'lent' };

/** How the last turn ended, and whether the owner has seen it. */
export interface Last {
  readonly turn: TurnId;
  readonly at: number;
  readonly ending: Ending;
  /** The turn with which the thread goes on by itself. */
  readonly next: TurnId | null;
  readonly seen: boolean;
  readonly reset: Reset | null;
  /** Files of the Bot's memory that a worker changed although it may only read them. */
  readonly memoryChanged: readonly string[];
}

/** The owner's choice about a result that waits for review. */
export type Shelf =
  /** No reminder and no automatic close, until the owner writes or resumes. */
  | { readonly kind: 'parked'; readonly result: TurnId }
  /** It holds for this result only. */
  | { readonly kind: 'later'; readonly result: TurnId; readonly until: number };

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

/** A turn that is not in the thread yet. */
export interface NewTurn {
  readonly id: TurnId;
  readonly root: TurnId;
  readonly lane: Lane;
  readonly authority: Authority;
  readonly audience: Audience;
  readonly source: Source;
  readonly joinsUntil: number | null;
}

/** A thread after a change, with the other rows and the effects that belong into the same commit. */
export interface ThreadChange {
  readonly thread: Thread;
  /** Without the row of the thread. */
  readonly rows: readonly Row[];
  readonly effects: readonly Effect[];
}

export function isMain(thread: Thread): boolean {
  return thread.origin.kind === 'main';
}

export function isOpen(thread: Thread): boolean {
  return thread.state.kind === 'open';
}

/** The turns that wait. The next one is the first. */
export function queueOf(thread: Thread): readonly Queued[] {
  return thread.state.kind === 'open' ? thread.state.queue : [];
}

/** What the thread asked and what has not ended. */
export function asksOf(thread: Thread): readonly Ask[] {
  return thread.state.kind === 'open' ? thread.state.asks : [];
}
