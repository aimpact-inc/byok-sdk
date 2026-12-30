/** What follows from a run that ended: the end of its turn, and what the Bot asks and does with the result. */
import type { RunId } from '@byok-sdk/kernel';
import type { TurnId } from '../ids.js';
import { type Asking, openAsks, whyStopped } from './ask.js';
import { hasStoppedSince } from './bot.js';
import { type Root, checkRoot, settleRun, spentBy } from './budget.js';
import { DONE, type Decision, type Effect, type Row, commit, unchanged } from './decision.js';
import { carryOut } from './deed.js';
import type { CommandOf, Outcome, RunReport } from './index.js';
import { keepForMain, tellMain } from './report.js';
import { endRunning, forgetSession, goesOnIn, takeBack } from './running.js';
import { checkSlots, withoutThread } from './slots.js';
import { type Thread, checkBot, isMain, isOpen } from './thread.js';
import { type Ending, checkTurn } from './turn.js';

type Ended = Omit<Extract<RunReport, { readonly kind: 'ended' }>, 'kind'>;

/** See the command `end`. */
export function decideEnd({ bot, thread, root, workers, device, run, turn, owner, rules, reach, report }: CommandOf<'end'>, now: number): Decision {
  checkBot(thread, bot.id);
  const { running } = thread;
  if (running?.run !== run) return unchanged();
  checkRoot(root, running.root);
  checkTurn(turn, running.turn);
  checkSlots(workers, { kind: 'bot', bot: bot.id });
  checkSlots(device, { kind: 'device', device: running.device });
  const free: Row[] = [{ kind: 'slots', row: withoutThread(device, thread.id) }];
  if (!isMain(thread)) free.push({ kind: 'slots', row: withoutThread(workers, thread.id) });

  const asking: Asking = { bot, turn, owner, rules, reach };
  if (report.kind === 'ended') return conclude(asking, thread, root, run, report, free, [], now);

  const isStopped = running.cancelling || hasStoppedSince(bot, running.since);
  const back = isStopped ? null : takeBack(thread, report.sessionLost, now);
  if (back) {
    const settled = settleRun(root, run, null, now);
    const rows: readonly Row[] = [...back.rows, { kind: 'thread', row: back.thread }, { kind: 'root', row: settled }, ...free];
    return commit(rows, DONE, [...back.effects, ...retryBlocked(root, settled, now)]);
  }
  const left = report.sessionLost ? forgetSession(thread) : { thread, effects: [] };
  const outcome: Outcome = isStopped ? { kind: 'cancelled' } : { kind: 'failed', failure: { kind: 'declined' } };
  return conclude(asking, left.thread, root, run, { outcome, session: null, used: null, memoryChanged: [] }, free, left.effects, now);
}

/** Ends the turn. `free` and `before` are the rows and the effects that belong to the end of its run. */
function conclude(
  asking: Asking, thread: Thread, root: Root, run: RunId, { outcome, session, used, memoryChanged }: Ended, free: readonly Row[],
  before: readonly Effect[], now: number,
): Decision {
  const { bot, turn } = asking;
  const settled = settleRun(root, run, used, now);
  const stopped = whyStopped(asking, thread);
  // The owner sees the answer of a turn that he stopped, and wants nothing more to come of it.
  const isResult = isOpen(thread) && stopped === null && outcome.kind !== 'cancelled';
  const isNews = isResult || (memoryChanged.length > 0 && stopped !== 'bot_stopped');

  const { asks, deeds } = outcome.kind === 'succeeded' ? outcome : { asks: [], deeds: [] };
  const asked = openAsks(asking, thread, settled, asks, now);
  const done = carryOut(asking, asked.thread, settled, deeds, now);
  const refused = [...asked.refused, ...done.refused];
  const ended = endRunning(done.thread, { ending: endingOf(outcome), refused, session, memoryChanged }, now);

  let next = goesOnIn(ended.thread, continuationIn(thread, done.rows));
  let charged = done.root;
  if (charged.ofMain && !isMain(thread)) {
    const told = tellMain(isNews ? keepForMain(next, turn, now) : next, charged, bot, now);
    next = told.thread;
    charged = told.root ?? charged;
  }
  const rows: readonly Row[] = [
    ...ended.rows, ...asked.rows, ...done.rows, { kind: 'thread', row: next }, { kind: 'root', row: charged }, ...free,
  ];
  return commit(rows, DONE, [...before, ...retryBlocked(root, settled, now), ...ended.effects]);
}

function endingOf(outcome: Outcome): Ending {
  return outcome.kind === 'succeeded' ? { kind: 'succeeded', note: outcome.note } : outcome;
}

/** The turn with which the thread goes on by itself. */
function continuationIn(thread: Thread, made: readonly Row[]): TurnId | null {
  for (const row of made) if (row.kind === 'turn' && row.row.thread === thread.id) return row.row.id;
  return null;
}

/** A run that ended can count for less than the time that passed since its device took it. */
function retryBlocked(before: Root, after: Root, now: number): readonly Effect[] {
  return spentBy(after, now).ms < spentBy(before, now).ms ? [{ kind: 'retry_blocked', root: after.id }] : [];
}
