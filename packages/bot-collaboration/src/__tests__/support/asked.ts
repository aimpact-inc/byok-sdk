/** Asks the rules, and reads what they answer. */
import {
  type Command, type CommandOf, DEFAULT_LIMITS, type Decision, type Deed, type Effect, type NewAsk, type Outcome, type Reach, type Refusal,
  Refused, type RowTypes, type RunReport, type Thread, decide,
} from '../../rules/index.js';
import type { State } from './recorded.js';
import { OWNER, askingTurn, deviceSlots, newBot, rootOf, runningTurn, threadOf, workerSlots } from './rows.js';

/** A decision, or the refusal. */
export function ask(command: Command, now: number): Decision | Refused {
  return orRefused(() => decide(command, now));
}

/** Every other error is a mistake of a rule or of the comparison, so it stays one. So does `wrong_row`: a case has rows that fit. */
export function orRefused<Answer>(answer: () => Answer): Answer | Refused {
  try {
    return answer();
  } catch (error) {
    if (error instanceof Refused && error.refusal !== 'wrong_row') return error;
    throw error;
  }
}

/** For a command that no rule may refuse. */
export function mustAsk(command: Command, now: number): Decision {
  return accepted(ask(command, now));
}

export function accepted(answer: Decision | Refused): Decision {
  if (answer instanceof Refused) throw new Error(`refused: ${refusalWords(answer.refusal)}`);
  return answer;
}

/** A refusal in the words of the recording, as far as it has some. */
export function refusalWords(refusal: Refusal): string {
  switch (refusal) {
    case 'routine_active': return 'routine_open';
    case 'request_reused': return 'Input identity conflict';
    default: return typeof refusal === 'string' ? refusal : JSON.stringify(refusal);
  }
}

/** The rows of one kind that a decision writes. */
export function written<Kind extends keyof RowTypes>(decision: Decision, kind: Kind): readonly RowTypes[Kind][] {
  if (decision.kind === 'unchanged') return [];
  return decision.rows.flatMap(each => each.kind === kind ? [each.row as RowTypes[Kind]] : []);
}

/** The one row of this kind that a decision has to write. */
export function theOne<Kind extends keyof RowTypes>(decision: Decision, kind: Kind): RowTypes[Kind] {
  const [row, ...others] = written(decision, kind);
  if (row === undefined) throw new Error(`no row ${kind}`);
  if (others.length > 0) throw new Error(`more than one row ${kind}`);
  return row;
}

function effectsOf(decision: Decision): readonly Effect[] {
  return decision.kind === 'commit' ? decision.effects : [];
}

/** The sessions that a device can remove now. */
export function releasedBy(decision: Decision): readonly string[] {
  return effectsOf(decision).flatMap(effect => effect.kind === 'release' ? [effect.session] : []);
}

/** For the turns that touch no other thread. */
export const NOTHING_IN_REACH: Reach = {
  threads: [], reacted: [], routines: [], openRoutines: null, active: 0, providers: [], replaces: null, limits: DEFAULT_LIMITS,
};

export function endedWith(outcome: Outcome, more: Partial<Extract<RunReport, { readonly kind: 'ended' }>> = {}): RunReport {
  return { kind: 'ended', outcome, session: null, used: null, memoryChanged: [], ...more };
}

export function success({ asks = [], deeds = [] }: { readonly asks?: readonly NewAsk[]; readonly deeds?: readonly Deed[] } = {}): Outcome {
  return { kind: 'succeeded', note: null, asks, deeds };
}

/** The end of the run of this thread. What a case does not name is empty. */
export function endOfRun(
  thread: Thread, report: RunReport, more: Partial<Pick<CommandOf<'end'>, 'bot' | 'root' | 'turn' | 'rules' | 'reach'>> = {},
): CommandOf<'end'> {
  const { running } = thread;
  if (!running) throw new Error('nothing runs in the thread');
  return {
    kind: 'end',
    bot: newBot(),
    thread,
    root: rootOf(running.root),
    workers: workerSlots(),
    device: deviceSlots(['t']),
    run: running.run,
    turn: askingTurn(running.turn, running.root),
    owner: OWNER,
    rules: [],
    reach: NOTHING_IN_REACH,
    report,
    ...more,
  };
}

/**
 * A thread in which only the messages wait that others can still join. The recording says that its Bot is busy
 * or not. Here a turn runs in it, or has run: only a real end does all that an end does.
 */
export function threadWhile(isBusy: boolean, state: State, id: string): Thread {
  const thread = threadOf(state, id);
  if (thread.state.kind === 'closed') throw new Error('the thread is closed');
  const queue = thread.state.queue.filter(queued => queued.joinsUntil !== null);
  const busy: Thread = { ...thread, state: { ...thread.state, queue }, running: runningTurn('busy', 'busy') };
  return isBusy ? busy : theOne(mustAsk(endOfRun(busy, endedWith({ kind: 'cancelled' })), 0), 'thread');
}
