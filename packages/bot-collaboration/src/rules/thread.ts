/**
 * One thread: what waits in it, what runs, how the last turn ended and which session of the runtime it
 * continues.
 *
 * The row holds the open work of the thread and nothing of its history, so every command and the status need
 * this one row, however long the conversation is.
 */
import { type InstallationId, type RunId, canonical } from '@byok-sdk/kernel';
import type { BotId, CardId, QuestionId, ThreadId, TurnId } from '../ids.js';
import type { Ask } from './ask.js';
import { newRoot } from './budget.js';
import { type Decision, type Effect, Refused, type Row, UnfitError, commit } from './decision.js';
import type { Audience } from './messaging.js';
import type { Untold } from './report.js';
import { type Step, stepEndsAt } from './step.js';
import { isBlankUnicode } from './whitespace.js';
import type { Authority, Ending, Source, Turn } from './turn.js';

/** Questions and cards of one thread that can be open at the same time. It bounds the thread row. */
export const ASKS_MAX = 16;
/**
 * Turns that can wait in one thread, together with the open asks: the end of an ask becomes a turn. It bounds
 * the rows of every command.
 */
export const QUEUE_MAX = 64;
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
  readonly account: Account | null;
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
  readonly account: Account;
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
export type Account = { readonly kind: 'default' } | { readonly kind: 'named'; readonly name: string };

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
  /** As in `TurnEnd`. */
  readonly memoryChanged: readonly string[];
}

/** The owner's choice about a result that waits for review. */
export type Shelf =
  /** No reminder and no automatic close, until the owner writes or resumes. */
  | { readonly kind: 'parked'; readonly result: TurnId }
  /** It holds for this result only. */
  | { readonly kind: 'later'; readonly result: TurnId; readonly until: number };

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

/**
 * The title, when it is one.
 *
 * @throws {UnfitError}
 */
export function toTitle(value: string): Title {
  if (isBlankUnicode(value) || [...value].length > TITLE_MAX_CHARS) throw new UnfitError('a title has 1 to 80 characters and is not blank');
  return value as Title;
}

/** A thread in which nothing has happened. */
export function newThread(
  of: { readonly id: ThreadId; readonly bot: BotId; readonly origin: Origin; readonly title: Title; readonly provider: string | null }, now: number,
): Thread {
  return {
    ...of,
    createdAt: now,
    turns: 0,
    providerReason: null,
    replaces: null,
    account: null,
    state: { kind: 'open', queue: [], asks: [], session: { kind: 'none', reset: null }, shelf: null },
    running: null,
    last: null,
    quietSince: null,
    cleared: null,
    untold: [],
  };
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

/** @throws {Refused} when it is the thread of another Bot. */
export function checkBot(thread: Thread, bot: BotId): void {
  if (thread.bot !== bot) throw new Refused('wrong_row');
}

/** When a turn last came, began or ended here, or the thread closed. */
export function movedAt(thread: Thread): number {
  const times = queueOf(thread).map(queued => queued.since);
  if (thread.state.kind === 'closed') times.push(thread.state.at);
  if (thread.running) times.push(thread.running.since);
  if (thread.last) times.push(thread.last.at);
  return Math.max(thread.createdAt, ...times);
}

/**
 * The roots with results that the main thread has not heard of, each once. A command that can end their work
 * needs their rows.
 */
export function untoldRoots(thread: Thread): readonly TurnId[] {
  return [...new Set(thread.untold.map(({ root }) => root))];
}

/**
 * When the first open question takes its default answer. While the Bot is stopped it does not, however late it
 * is.
 */
export function questionDueAt(thread: Thread): number | null {
  return earliest(asksOf(thread).flatMap(ask => ask.kind === 'question' && ask.expiresAt !== null ? [ask.expiresAt] : []));
}

/** When the first step of an open card is over. */
export function cardDueAt(thread: Thread): number | null {
  return earliest(asksOf(thread).flatMap(ask => ask.kind === 'card' ? [stepEndsAt(ask.step)] : []));
}

/** Whether the Bot can be told about this turn of the thread, which has this `ordinal`. */
export function remembers(thread: Thread, turn: TurnId, ordinal: number): boolean {
  const { cleared } = thread;
  return cleared === null || ordinal > cleared.after || cleared.waiting.includes(turn);
}

// The queue

/**
 * The turn that starts next, or `null` while one runs. A store that has room for one more run takes the thread
 * whose next turn is in the foreground, and of these the one that waits longest.
 */
export function nextTurn(thread: Thread): Queued | null {
  return thread.running ? null : queueOf(thread)[0] ?? null;
}

/** The turn that the owner's next message can join. */
export function joinableTurn(thread: Thread, now: number): TurnId | null {
  return queueOf(thread).find(({ joinsUntil }) => joinsUntil !== null && now < joinsUntil)?.turn ?? null;
}

/** Whether a new message has to wait for something. Blocked work does not count: it waits for the owner. */
export function isBusy(thread: Thread): boolean {
  return thread.running !== null || queueOf(thread).some(queued => queued.block === null);
}

/**
 * The turn that goes on with the work of `turn`, while it runs or waits here. Else `turn`.
 *
 * The owner can stop a turn at the moment when it ends and another one takes over. A turn that was cancelled in
 * the queue stays in `last.next`, so that name alone does not say that the work goes on.
 */
export function cancelTarget(thread: Thread, turn: TurnId): TurnId {
  const next = thread.last?.turn === turn ? thread.last.next : null;
  const goesOn = next !== null && (thread.running?.turn === next || queueOf(thread).some(queued => queued.turn === next));
  return goesOn ? next : turn;
}

/**
 * Queues a new turn in its place.
 *
 * @throws {Refused} `thread_closed`, `queue_full`.
 */
export function addTurn(thread: Thread, turn: NewTurn, now: number): { readonly thread: Thread; readonly turn: Turn } {
  const { queue, asks } = openState(thread);
  if (!hasRoom(queue, asks)) throw new Refused('queue_full');
  const { id, root, lane, authority, audience, source, joinsUntil } = turn;
  const queued: Queued = { turn: id, root, since: now, lane, joinsUntil, block: null, tries: 0, isDream: source.kind === 'dream' };
  // Messages join the newest turn only, so that the conversation keeps its order.
  const waiting = queue.map(other => ({ ...other, joinsUntil: null }));
  // When the owner asks for something, what went last before goes ahead of background work again.
  const others = lane === 'foreground' && root === id ? [...inLane(waiting, 'foreground'), ...inLane(waiting, 'background')] : waiting;
  // An answer of the owner is a root of its own.
  const isDefaultAnswer = source.kind === 'answer' && root !== id;
  const isLast = lane === 'background' || (isDefaultAnswer && isMain(thread));
  const place = isLast ? others.length : others.map(other => other.lane).lastIndexOf('foreground') + 1;
  const ordinal = thread.turns + 1;
  return {
    thread: withOpen({ ...thread, turns: ordinal }, { queue: [...others.slice(0, place), queued, ...others.slice(place)] }),
    turn: { id, thread: thread.id, root, ordinal, authority, audience, source },
  };
}

/**
 * Queues a turn that starts a root of its own. `change` is what the same command did to the thread before.
 *
 * @throws {Refused} `thread_closed`, `queue_full`.
 */
export function startRoot(change: ThreadChange, turn: NewTurn, now: number): Decision {
  const added = addTurn(change.thread, turn, now);
  const root = newRoot(turn.id, isMain(change.thread), turn.audience);
  const rows: readonly Row[] = [
    ...change.rows, { kind: 'thread', row: added.thread }, { kind: 'turn', row: added.turn }, { kind: 'root', row: root },
  ];
  return commit(rows, { kind: 'turn', turn: turn.id }, change.effects);
}

/**
 * Drops the occurrence of a routine that still waits. A newer one takes its place. Work that another turn handed
 * over stays: it is charged to the root of that turn, and an occurrence is its own root. A thread without a
 * routine stays as it is.
 *
 * @throws {Refused} `thread_closed`.
 */
export function supersedeOccurrence(thread: Thread, now: number): ThreadChange {
  if (thread.origin.kind !== 'routine') return { thread, rows: [], effects: [] };
  const { queue } = openState(thread);
  const [old, kept] = split(queue, queued => isOccurrence(thread, queued));
  return { thread: withOpen(thread, { queue: kept }), rows: old.map(({ turn }) => endOfWaiting(turn, { kind: 'superseded' }, now)), effects: [] };
}

/** Whether the turn is a start of the routine that the thread belongs to. */
export function isOccurrence(thread: Thread, { lane, root, turn }: Pick<Queued, 'lane' | 'root' | 'turn'>): boolean {
  return thread.origin.kind === 'routine' && lane === 'background' && root === turn;
}

/**
 * Drops a dream that still waits, so that a device that is off for days does not get one for each night.
 *
 * @throws {Refused} `thread_closed`.
 */
export function supersedeDream(thread: Thread, now: number): ThreadChange {
  openState(thread);
  return { ...endWaiting(thread, queued => queued.isDream, { kind: 'superseded' }, now), effects: [] };
}

/**
 * Ends one turn that waits, and leaves the last result as it is: what never started has none. `rows` is empty when
 * the turn does not wait here.
 */
export function cancelQueued(thread: Thread, turn: TurnId, now: number): { readonly thread: Thread; readonly rows: readonly Row[] } {
  return cancelWaiting(thread, queued => queued.turn === turn, now);
}

/** Ends the turns that wait and that `ends` names. */
export function cancelWaiting(
  thread: Thread, ends: (queued: Queued) => boolean, now: number,
): { readonly thread: Thread; readonly rows: readonly Row[] } {
  const ended = endWaiting(thread, ends, { kind: 'cancelled' }, now);
  return ended.rows.length === 0 ? ended : { ...ended, thread: rest(ended.thread, now) };
}

/**
 * Notes why the next turn cannot start. `null` when it has this block already.
 *
 * @throws {Refused} `thread_closed`, `nothing_to_start`.
 */
export function blockNext(thread: Thread, block: Block): Thread | null {
  const [next, ...others] = openState(thread).queue;
  if (!next) throw new Refused('nothing_to_start');
  if (canonical(next.block) === canonical(block)) return null;
  // A blocked turn takes no more messages: a larger request does not fit better.
  return stopJoiningWhenIdle(withOpen(thread, { queue: [{ ...next, block, joinsUntil: null }, ...others] }));
}

/**
 * Takes the block from the next turn, so that it is tried again. A turn that got the first place back needs this
 * too: what blocked it can be over since another one went ahead of it.
 */
export function unblockNext(thread: Thread): Thread {
  return withOpen(thread, { queue: queueOf(thread).map((queued, place) => place === 0 ? { ...queued, block: null } : queued) });
}

/** Messages join a turn only while it waits for other work. Without any, it starts at once. */
export function stopJoiningWhenIdle(thread: Thread): Thread {
  const queue = queueOf(thread);
  if (thread.running || queue.some(({ block, joinsUntil }) => block === null && joinsUntil === null)) return thread;
  return withOpen(thread, { queue: queue.map(queued => ({ ...queued, joinsUntil: null })) });
}

/** Lets another model do the work from the next turn on. What waited for the old one can start again. */
export function retarget(thread: Thread, provider: string, reason: string): Thread {
  // A turn of the owner can wait in front of the blocked one.
  const queue = queueOf(thread).map(queued => ({ ...queued, block: null }));
  return withOpen({ ...thread, provider, providerReason: reason, replaces: null }, { queue });
}

// What was asked

type AskOf<Kind extends Ask['kind']> = Extract<Ask, { readonly kind: Kind }>;

/** The question, if it is open here. */
export function questionIn(thread: Thread, id: QuestionId): AskOf<'question'> | null {
  return asksOf(thread).find((ask): ask is AskOf<'question'> => ask.kind === 'question' && ask.question === id) ?? null;
}

/** The card, if it is open here. */
export function cardIn(thread: Thread, id: CardId): AskOf<'card'> | null {
  return asksOf(thread).find((ask): ask is AskOf<'card'> => ask.kind === 'card' && ask.card === id) ?? null;
}

/** Whether the thread has room for one more ask and for the turn that follows from it. */
export function canAsk(thread: Thread): boolean {
  return thread.state.kind === 'open' && thread.state.asks.length < ASKS_MAX && hasRoom(thread.state.queue, thread.state.asks);
}

/** The caller has asked {@link canAsk}. */
export function withAsk(thread: Thread, ask: Ask): Thread {
  return withOpen(thread, { asks: [...asksOf(thread), ask] });
}

/** Moves an open card to this step. */
export function setCard(thread: Thread, id: CardId, step: Step): Thread {
  return withOpen(thread, { asks: asksOf(thread).map(ask => ask.kind === 'card' && ask.card === id ? { ...ask, step } : ask) });
}

/** The card has ended. */
export function settleCard(thread: Thread, id: CardId): Thread {
  return withOpen(thread, { asks: asksOf(thread).filter(ask => ask.kind !== 'card' || ask.card !== id) });
}

/** The question has ended. */
export function settleQuestion(thread: Thread, id: QuestionId): Thread {
  return withOpen(thread, { asks: asksOf(thread).filter(ask => ask.kind !== 'question' || ask.question !== id) });
}

/** The question stays open until the owner answers. */
export function dropDefault(thread: Thread, id: QuestionId): Thread {
  return withOpen(thread, { asks: asksOf(thread).map(ask => ask.kind === 'question' && ask.question === id ? { ...ask, expiresAt: null } : ask) });
}

// For the other files about threads

/** @throws {Refused} `thread_closed`. */
export function openState(thread: Thread): OpenState {
  if (thread.state.kind === 'closed') throw new Refused('thread_closed');
  return thread.state;
}

/** The thread with other open work. A closed one has none and stays as it is. */
export function withOpen(thread: Thread, change: Partial<Omit<OpenState, 'kind'>>): Thread {
  return thread.state.kind === 'open' ? { ...thread, state: { ...thread.state, ...change } } : thread;
}

/** Starts the time to the automatic close again. */
export function rest(thread: Thread, now: number): Thread {
  return { ...thread, quietSince: Math.max(thread.quietSince ?? now, now) };
}

function endWaiting(
  thread: Thread, ends: (queued: Queued) => boolean, ending: Ending, now: number,
): { readonly thread: Thread; readonly rows: readonly Row[] } {
  const queue = queueOf(thread);
  const [ended, kept] = split(queue, ends);
  if (ended.length === 0) return { thread, rows: [] };
  const left = withOpen(thread, { queue: kept });
  return {
    thread: stopJoiningWhenIdle(kept[0] === queue[0] ? left : unblockNext(left)),
    rows: ended.map(({ turn }) => endOfWaiting(turn, ending, now)),
  };
}

function endOfWaiting(turn: TurnId, ending: Ending, at: number): Row {
  return { kind: 'turn_end', row: { turn, at, ending, claimed: false, refused: [], memoryChanged: [] } };
}

function hasRoom(queue: readonly Queued[], asks: readonly Ask[]): boolean {
  return queue.length + asks.length < QUEUE_MAX;
}

function inLane(queue: readonly Queued[], lane: Lane): readonly Queued[] {
  return queue.filter(queued => queued.lane === lane);
}

function split(queue: readonly Queued[], isFirst: (queued: Queued) => boolean): readonly [readonly Queued[], readonly Queued[]] {
  return [queue.filter(isFirst), queue.filter(queued => !isFirst(queued))];
}

function earliest(times: readonly number[]): number | null {
  return times.length === 0 ? null : Math.min(...times);
}
