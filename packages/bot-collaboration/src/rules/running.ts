/** The turn of a thread that runs, and the session of the runtime that it uses. */
import { type InstallationId, type RunId, canonical } from '@byok-sdk/kernel';
import type { TurnId } from '../ids.js';
import type { Denied } from './ask.js';
import { type Effect, Refused, type Row } from './decision.js';
import {
  type Plan, type Queued, type Replaced, type Reset, type Running, type SessionSlot, type Setup, type Thread, type ThreadChange, isMain,
  isOccurrence, openState, rest, stopJoiningWhenIdle, unblockNext, withOpen,
} from './thread.js';
import type { Ending } from './turn.js';

/**
 * Starts the next turn. The caller has checked the Bot, the budget and the slots.
 *
 * @throws {Refused} `thread_closed`, `nothing_to_start`.
 */
export function startNext(
  thread: Thread,
  start: { readonly run: RunId; readonly setup: Setup; readonly replaces: Replaced | null; readonly device: InstallationId },
  now: number,
): { readonly thread: Thread; readonly effects: readonly Effect[] } {
  const open = openState(thread);
  const [next, ...queue] = open.queue;
  if (!next) throw new Refused('nothing_to_start');
  const { run, setup, device } = start;
  // A dream has a session of its own, and the conversation of the owner stays untouched.
  const { plan, released } = next.isDream ? { plan: fresh(null), released: [] } : planSession(open.session, setup, device);
  const lends = keepsSession(thread) && setup.canResume;
  const session: SessionSlot = next.isDream ? open.session : lends ? { kind: 'lent' } : { kind: 'none', reset: null };
  const getsModel = !isMain(thread) && thread.provider === null;
  const { turn, root, lane, tries, isDream } = next;
  return {
    thread: {
      ...withOpen(thread, { queue, session }),
      ...(getsModel ? { provider: setup.provider, replaces: start.replaces } : {}),
      account: isDream ? thread.account : setup.account,
      running: { turn, root, lane, tries, isDream, run, since: now, claimedAt: null, device, setup, session: plan, cancelling: false },
    },
    effects: [...released, { kind: 'start_run', run, turn, session: plan }],
  };
}

/** Notes that the device took the run. `null` when it is not the one that waits for it. */
export function claimRunning(thread: Thread, run: RunId, now: number): { readonly thread: Thread; readonly root: TurnId } | null {
  const { running } = thread;
  if (running?.run !== run || running.claimedAt !== null) return null;
  return { thread: { ...thread, running: { ...running, claimedAt: now } }, root: running.root };
}

/** Asks the Host to stop the running turn. `effects` is empty when the turn does not run, or when the Host knows already. */
export function cancelRunning(thread: Thread, turn: TurnId): { readonly thread: Thread; readonly effects: readonly Effect[] } {
  const { running } = thread;
  if (running?.turn !== turn || running.cancelling) return { thread, effects: [] };
  return { thread: { ...thread, running: { ...running, cancelling: true } }, effects: [{ kind: 'cancel_run', run: running.run }] };
}

/**
 * Stops a dream that no device has taken, because the owner brings work into the thread: he writes, passes something on
 * or answers a question. Else a device that is off at night would let the first message of the morning wait behind the
 * dream. A dream that a device has taken goes on.
 */
export function yieldDream(thread: Thread): ThreadChange {
  const { running } = thread;
  if (!running?.isDream || running.claimedAt !== null) return { thread, rows: [], effects: [] };
  return { ...cancelRunning(thread, running.turn), rows: [] };
}

/**
 * Puts the running turn back in front of its lane, because the device did not start its run. `null` when the turn must
 * end instead: this happened once before, the owner stopped it, or the thread is closed. The queue can then be longer
 * than its limit by this one turn.
 */
export function takeBack(thread: Thread, sessionLost: boolean, now: number): ThreadChange | null {
  const { state, running } = thread;
  if (state.kind === 'closed' || !running || running.tries !== 0 || running.cancelling) return null;
  const { queue, session } = state;
  const { slot, released } = returnedSession(running, session.kind === 'lent' && !sessionLost);
  const wasCleared = session.kind === 'none' && session.reset === 'cleared';
  const back: Thread = {
    ...thread,
    running: null,
    // The turn starts in the new context.
    cleared: thread.cleared && wasCleared ? { ...thread.cleared, waiting: [...thread.cleared.waiting, running.turn] } : thread.cleared,
  };
  const isReplaced = isOccurrence(thread, running)
    ? queue.some(queued => isOccurrence(thread, queued))
    : running.isDream && queue.some(queued => queued.isDream);
  const next = withOpen(back, {
    session: session.kind === 'lent' ? slot : session,
    queue: isReplaced ? queue : withReturned(queue, running),
  });
  return {
    thread: stopJoiningWhenIdle(unblockNext(next)),
    rows: isReplaced ? [endOf(running, { kind: 'superseded' }, [], [], now)] : [],
    effects: released,
  };
}

/** Drops the session that the device of the running turn does not have any more, so that no later turn asks for it. */
export function forgetSession(thread: Thread): { readonly thread: Thread; readonly effects: readonly Effect[] } {
  const { state, running } = thread;
  if (running?.session.kind !== 'resume') return { thread, effects: [] };
  const isLent = state.kind === 'open' && state.session.kind === 'lent';
  const forgotten: Thread = { ...thread, running: { ...running, session: fresh(null) } };
  return {
    thread: isLent ? withOpen(forgotten, { session: { kind: 'none', reset: 'resume_failed' } }) : forgotten,
    effects: [release(running.device, running.session.session)],
  };
}

/** Ends the running turn. Nothing changes when nothing runs. */
export function endRunning(
  thread: Thread,
  end: {
    readonly ending: Ending;
    readonly refused: readonly Denied[];
    readonly session: string | null;
    readonly memoryChanged: readonly string[];
  },
  now: number,
): ThreadChange {
  const { state, running } = thread;
  if (!running) return { thread, rows: [], effects: [] };
  const { ending, memoryChanged } = end;
  const { device, setup, turn } = running;
  const rows = [endOf(running, ending, end.refused, memoryChanged, now)];
  const idle: Thread = { ...thread, running: null };
  if (running.isDream) {
    return { thread: stopJoiningWhenIdle(unblockNext(idle)), rows, effects: end.session === null ? [] : [release(device, end.session)] };
  }
  const resumed = running.session.kind === 'resume' ? running.session.session : null;
  // Only a turn that succeeded leaves a session that the next one can continue. After any other end the thread keeps
  // what it had before.
  const [held, dropped] = ending.kind === 'succeeded' && end.session !== null ? [end.session, resumed] : [resumed, end.session];
  const takesBack = state.kind === 'open' && state.session.kind === 'lent';
  const slot: SessionSlot = held === null ? { kind: 'none', reset: null } : { kind: 'idle', device, setup, session: held };
  const released = [dropped === held ? null : dropped, takesBack ? null : held].filter(session => session !== null);
  const ended = stopJoiningWhenIdle(unblockNext(takesBack ? withOpen(idle, { session: slot }) : idle));
  const reset = running.session.kind === 'fresh' ? running.session.reset : null;
  return {
    thread: rest({ ...ended, last: { turn, at: now, ending, next: null, seen: false, reset, memoryChanged } }, now),
    rows,
    effects: released.map(session => release(device, session)),
  };
}

/** Notes which turn continues the one that just ended. */
export function goesOnIn(thread: Thread, next: TurnId | null): Thread {
  return thread.last ? { ...thread, last: { ...thread.last, next } } : thread;
}

/** Whether a later turn can continue the session of this one. A routine starts each run the same way. */
export function keepsSession(thread: Thread): boolean {
  return thread.origin.kind !== 'routine';
}

/** How the next run gets its session, and what no turn uses any more. */
function planSession(slot: SessionSlot, setup: Setup, device: InstallationId): { readonly plan: Plan; readonly released: readonly Effect[] } {
  switch (slot.kind) {
    case 'none': return { plan: fresh(slot.reset), released: [] };
    // Nothing runs, so no turn has the session.
    case 'lent': return { plan: fresh(null), released: [] };
    case 'idle': {
      const reset = resetBy(slot.setup, setup) ?? (slot.device === device ? null : 'device_changed');
      if (reset === null) return { plan: { kind: 'resume', session: slot.session }, released: [] };
      return { plan: fresh(reset), released: [release(slot.device, slot.session)] };
    }
  }
}

/** Why a session that was made with the setup `before` cannot continue with `now`. */
function resetBy(before: Setup, now: Setup): Reset | null {
  if (before.provider !== now.provider) return 'retarget';
  if (before.runtime !== now.runtime || !now.canResume) return 'runtime_changed';
  if (canonical(before.account) !== canonical(now.account)) return 'account_changed';
  return before.opening === now.opening ? null : 'opening_changed';
}

/** What the thread has of the session of a run that did not start. */
function returnedSession(
  { device, setup, session }: Running, isUsable: boolean,
): { readonly slot: SessionSlot; readonly released: readonly Effect[] } {
  if (session.kind === 'fresh') return { slot: { kind: 'none', reset: session.reset }, released: [] };
  if (isUsable) return { slot: { kind: 'idle', device, setup, session: session.session }, released: [] };
  return { slot: { kind: 'none', reset: 'resume_failed' }, released: [release(device, session.session)] };
}

/** The queue with a turn that ran once, in front of its lane. */
function withReturned(queue: readonly Queued[], { turn, root, since, lane, isDream }: Running): readonly Queued[] {
  const returned: Queued = { turn, root, since, lane, joinsUntil: null, block: null, tries: 1, isDream };
  const behind = lane === 'foreground' ? 0 : queue.findIndex(other => other.lane === 'background');
  const place = behind === -1 ? queue.length : behind;
  return [...queue.slice(0, place), returned, ...queue.slice(place)];
}

function fresh(reset: Reset | null): Plan {
  return { kind: 'fresh', reset };
}

function release(device: InstallationId, session: string): Effect {
  return { kind: 'release', device, session };
}

function endOf({ turn, claimedAt }: Running, ending: Ending, refused: readonly Denied[], memoryChanged: readonly string[], at: number): Row {
  return { kind: 'turn_end', row: { turn, at, ending, claimed: claimedAt !== null, refused, memoryChanged } };
}
