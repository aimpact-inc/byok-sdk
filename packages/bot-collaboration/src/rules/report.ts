/**
 * How the main thread hears about the work of the other threads.
 *
 * A thread keeps the results of work which the main thread handed out until it has nothing more to do for the
 * same root. Then it leaves a note in that root. After a short time one turn of the main thread takes all notes
 * of the root, so several threads that finish together cost one run. Notes of different roots stay apart: each
 * root pays for its own turn.
 */
import type { BotId, TurnId } from '../ids.js';
import { isPending } from './ask.js';
import { type Bot, hasStoppedSince } from './bot.js';
import { type Root, isExhausted } from './budget.js';
import { type Decision, Refused, type Row, commit } from './decision.js';
import type { CommandOf } from './index.js';
import { type Thread, addTurn, asksOf, checkBot, isMain, isOpen, queueOf, untoldRoots } from './thread.js';
import { type Authority, type Turn, checkTurn, lowerAuthority } from './turn.js';

/** From the first note until the main thread gets a turn. */
export const REPORT_MS = 3_000;

/** Turns of other threads that the main thread has not heard of. */
export interface Reports {
  readonly bot: BotId;
  /** In the order in which they ended. */
  readonly turns: readonly TurnId[];
  /** The lowest of the turns. */
  readonly authority: Authority;
  /** When the first of them ended. */
  readonly since: number;
  /** When the main thread gets a turn. */
  readonly dueAt: number;
}

/** A result that waits in its thread while the thread goes on with work for the same root. */
export interface Untold {
  readonly root: TurnId;
  readonly turn: TurnId;
  readonly authority: Authority;
  readonly at: number;
}

/** The turn that just ended left something for the main thread. */
export function keepForMain(thread: Thread, turn: Turn, now: number): Thread {
  return { ...thread, untold: [...thread.untold, { root: turn.root, turn: turn.id, authority: turn.authority, at: now }] };
}

/** The main thread does not hear of results from before a stop of the Bot. */
export function forgetStopped(thread: Thread, bot: Bot): Thread {
  return { ...thread, untold: thread.untold.filter(({ at }) => !hasStoppedSince(bot, at)) };
}

/**
 * Moves the results of this root from the thread to the root, unless the thread still works for it. Work that waits
 * for the owner is news too. With a `bot`, results from before its stop are dropped. `root` is `null` when the main
 * thread has nothing to hear. The thread can have lost results then too, so always take it.
 */
export function tellMain(thread: Thread, root: Root, bot: Bot | null, now: number): { thread: Thread; root: Root | null } {
  if (worksFor(thread, root.id)) return { thread, root: null };
  const told = thread.untold.filter(it => it.root === root.id && !(bot && hasStoppedSince(bot, it.at)));
  return {
    thread: { ...thread, untold: thread.untold.filter(it => it.root !== root.id) },
    root: told.length > 0 ? withNews(root, thread.bot, told, bot, now) : null,
  };
}

/**
 * Tells the main thread about every root for which the thread has nothing more to do now. `roots` holds at least
 * those whose work the command can end: see {@link untoldRoots}. `rows` has the changed roots.
 *
 * @throws {Refused} `wrong_row` when a root is missing.
 */
export function tellRoots(thread: Thread, roots: readonly Root[], now: number): { thread: Thread; rows: readonly Row[] } {
  const rows: Row[] = [];
  let rest = thread;
  for (const id of untoldRoots(thread).filter(id => !worksFor(thread, id))) {
    const root = roots.find(root => root.id === id);
    if (!root) throw new Refused('wrong_row');
    const told = tellMain(rest, root, null, now);
    rest = told.thread;
    if (told.root) rows.push({ kind: 'root', row: told.root });
  }
  return { thread: rest, rows };
}

/** The turn `toldIn` of the main thread, if it can still take news. */
export function takesNews(root: Root, bot: Bot, main: Thread): TurnId | null {
  const waiting = queueOf(main).find(queued => queued.turn === root.toldIn && !hasStoppedSince(bot, queued.since));
  return waiting?.turn ?? null;
}

/** See the command `report`. */
export function decideReport({ bot, main, root, waiting, new: id, limits }: CommandOf<'report'>, now: number): Decision {
  checkBot(main, bot.id);
  const { reports } = root;
  if (!reports) throw new Refused('not_due');
  if (!isMain(main) || reports.bot !== bot.id) throw new Refused('wrong_row');
  if (now < reports.dueAt) throw new Refused('not_due');
  const told: Root = { ...root, reports: null };
  // The threads still show what they did.
  if (hasStoppedSince(bot, reports.since)) return commit([{ kind: 'root', row: told }]);
  if (isExhausted(root, limits, now)) throw new Refused('budget_exhausted');

  const joined = takesNews(root, bot, main);
  if (joined !== null) {
    if (!waiting) throw new Refused('wrong_row');
    checkTurn(waiting, joined);
    if (waiting.source.kind !== 'reports') throw new Refused('wrong_row');
    const turn: Turn = {
      ...waiting,
      authority: lowerAuthority(waiting.authority, reports.authority),
      source: { kind: 'reports', of: [...waiting.source.of, ...reports.turns] },
    };
    return commit([{ kind: 'turn', row: turn }, { kind: 'root', row: told }], { kind: 'turn', turn: turn.id });
  }

  const { thread, turn } = addTurn(main, {
    id,
    root: root.id,
    lane: 'foreground',
    authority: reports.authority,
    audience: root.audience,
    source: { kind: 'reports', of: reports.turns },
    joinsUntil: null,
  }, now);
  return commit(
    [{ kind: 'thread', row: thread }, { kind: 'turn', row: turn }, { kind: 'root', row: { ...told, toldIn: turn.id } }],
    { kind: 'turn', turn: turn.id },
  );
}

/** Whether the thread goes on for this root without the owner. */
function worksFor(thread: Thread, root: TurnId): boolean {
  const asks = asksOf(thread).filter(ask => ask.root === root);
  const queue = queueOf(thread).filter(queued => queued.root === root);
  const needsOwner = asks.some(isPending) || queue.some(queued => queued.block !== null);
  const goesOn = thread.running?.root === root || asks.length > 0 || queue.length > 0;
  return isOpen(thread) && goesOn && !needsOwner;
}

function withNews(root: Root, of: BotId, told: readonly Untold[], bot: Bot | null, now: number): Root {
  // What came before a stop of the Bot does not go on by itself.
  const kept = root.reports && !(bot && hasStoppedSince(bot, root.reports.since)) ? root.reports : null;
  const before: Reports = kept ?? { bot: of, turns: [], authority: 'owner', since: now, dueAt: now + REPORT_MS };
  const reports: Reports = {
    ...before,
    turns: [...before.turns, ...told.map(({ turn }) => turn)],
    authority: told.reduce((lowest, { authority }) => lowerAuthority(lowest, authority), before.authority),
    since: Math.min(before.since, ...told.map(({ at }) => at)),
  };
  return { ...root, reports };
}
