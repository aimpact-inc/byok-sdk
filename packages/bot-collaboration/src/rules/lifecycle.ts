/** What happens to a whole thread: its Bot stops, its context is cleared, it closes, opens again or goes on a shelf. */
import type { TurnId } from '../ids.js';
import type { Ask } from './ask.js';
import { type Bot, hasStoppedSince } from './bot.js';
import { cutStep, stopEffects } from './card.js';
import type { Effect, Row } from './decision.js';
import { forgetStopped } from './report.js';
import { cancelRunning, keepsSession } from './running.js';
import { threadStatus } from './status.js';
import { type Cleared, type Shelf, type Thread, type ThreadChange, cancelWaiting, openState, queueOf, rest, withOpen } from './thread.js';

/**
 * Ends everything from before the stop of the Bot: what waits, and the running turn in the same way as when the owner
 * stops only that. What the thread has not told the main thread is forgotten too, so `thread` can be a new one
 * although `rows` and `effects` are empty.
 */
export function withdrawWork(thread: Thread, bot: Bot, now: number): ThreadChange {
  const ended = cancelWaiting(forgetStopped(thread, bot), queued => hasStoppedSince(bot, queued.since), now);
  const { running } = thread;
  if (!running || !hasStoppedSince(bot, running.since)) return { ...ended, effects: [] };
  return { ...cancelRunning(ended.thread, running.turn), rows: ended.rows };
}

/**
 * Forgets everything up to now. A running turn goes on, and nobody continues its session. Only a dream is stopped, also
 * when a device has taken it: it writes what it read into the memory. `null` when there is nothing to forget.
 *
 * @throws {Refused} `thread_closed`.
 */
export function clearContext(thread: Thread, now: number): { readonly thread: Thread; readonly effects: readonly Effect[] } | null {
  const { session } = openState(thread);
  const cleared: Cleared = { at: now, after: thread.turns, waiting: queueOf(thread).map(queued => queued.turn) };
  if (cleared.after === 0 || (session.kind === 'none' && isSameMark(thread.cleared, cleared))) return null;
  const { running } = thread;
  const stopped = running?.isDream ? cancelRunning(thread, running.turn) : { thread, effects: [] };
  // The end of a running turn finds that nobody takes its session back.
  const released: readonly Effect[] = session.kind === 'idle' ? [{ kind: 'release', device: session.device, session: session.session }] : [];
  return {
    thread: { ...withOpen(stopped.thread, { session: { kind: 'none', reset: 'cleared' } }), cleared },
    effects: [...stopped.effects, ...released],
  };
}

/**
 * Closes the thread. What runs ends normally, and its session goes away with it. Nobody is asked any more: a card
 * without a decision expires and an approved action is cancelled.
 *
 * @throws {Refused} `thread_closed`.
 */
export function closeThread(thread: Thread, now: number): ThreadChange {
  const { asks, session } = openState(thread);
  const ended = cancelWaiting(thread, () => true, now);
  const closed = asks.map(ask => closeAsk(ask, now));
  return {
    thread: { ...ended.thread, state: { kind: 'closed', at: now } },
    rows: [...ended.rows, ...closed.map(({ row }) => row)],
    effects: [
      ...closed.flatMap(({ effects }) => effects),
      ...(session.kind === 'idle' ? [{ kind: 'release', device: session.device, session: session.session } as const] : []),
    ],
  };
}

/** Opens the thread again with a new session. Nothing that the close ended comes back. */
export function reopenThread(thread: Thread, now: number): Thread {
  const reset = keepsSession(thread) ? 'reopen' : null;
  const open: Thread = { ...thread, state: { kind: 'open', queue: [], asks: [], session: { kind: 'none', reset }, shelf: null } };
  return thread.quietSince === null ? open : rest(open, now);
}

/** Marks a result as seen. `null` when it is seen already, and when a newer turn has ended since. */
export function viewResult(thread: Thread, result: TurnId, now: number): Thread | null {
  const { last } = thread;
  if (last?.turn !== result || last.seen) return null;
  const seen: Thread = { ...thread, last: { ...last, seen: true } };
  return threadStatus(thread).kind === 'ready_for_review' ? rest(seen, now) : seen;
}

/**
 * Takes a message of the owner as a sign that the thread is in use again.
 *
 * @throws {Refused} `thread_closed`.
 */
export function unshelve(thread: Thread): Thread {
  openState(thread);
  return withOpen(thread, { shelf: null });
}

/**
 * Keeps the choice of the owner about the result. `null` takes the thread back into use.
 *
 * @throws {Refused} `thread_closed`.
 */
export function shelve(thread: Thread, shelf: Shelf | null, now: number): Thread {
  if (shelf === null) return rest(unshelve(thread), now);
  openState(thread);
  return withOpen(thread, { shelf });
}

function isSameMark(before: Cleared | null, now: Cleared): boolean {
  return before !== null && before.after === now.after && before.waiting.join('\0') === now.waiting.join('\0');
}

function closeAsk(ask: Ask, at: number): { readonly row: Row; readonly effects: readonly Effect[] } {
  switch (ask.kind) {
    case 'question': return { row: { kind: 'question_end', row: { question: ask.question, at, ending: { kind: 'closed' } } }, effects: [] };
    case 'card': {
      const ending = cutStep(ask.step, 'cancelled', 'cancelled');
      return { row: { kind: 'card_end', row: { card: ask.card, at, ending } }, effects: stopEffects(ask.card, ending) };
    }
  }
}
