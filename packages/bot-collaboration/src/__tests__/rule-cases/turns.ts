/** The place of a new turn, which turn goes first, and how a turn that runs ends. */
import { isDeepStrictEqual } from 'node:util';
import { runId } from '@byok-sdk/kernel';
import { cardId, claimId, questionId, turnId } from '../../ids.js';
import {
  type CommandOf, DEFAULT_LIMITS, DIRECT_OWNER, type Decision, type Deed, type Outcome, REPORT_MS, Refused, type Thread, type Turn, fullFor,
  queueOf, turnImages,
} from '../../rules/index.js';
import { NOTHING_IN_REACH, ask, endOfRun, endedWith, mustAsk, refusalWords, success, theOne, written } from '../support/asked.js';
import {
  type Compare, type Comparison, type FailureRow, type NotPorted, type Recorded, type State, type Table, type TurnRow, rowOf, words,
} from '../support/recorded.js';
import {
  OWNER, SETUP, askingTurn, cardAsk, deviceSlots, endingOf, messageOf, newBot, plainThread, questionAsk, rootOf, runningTurn, threadOf, withAsks,
  workerSlots,
} from '../support/rows.js';
import { aboutOf } from './cards.js';

/** Work that somebody outside of the Bot gives: a message, or a schedule. */
function fromOutside(thread: Thread, id: string, { text, isBackground, images = [] }: {
  readonly text: string; readonly isBackground: boolean; readonly images?: TurnRow['images'];
}): CommandOf<'send' | 'trigger'> {
  const to = { bot: newBot(), thread, new: turnId(id), audience: DIRECT_OWNER };
  return isBackground
    ? { kind: 'trigger', ...to, request: text, authority: 'owner' }
    : { kind: 'send', ...to, joinable: null, sender: OWNER, message: messageOf({ key: id, request: text, images }, 0), coalesce: null };
}

/** The recording adds every turn by hand. Here a command makes it, another one for each source. */
function addTurn({ args: turn, before, after, error }: Recorded<TurnRow>): Comparison | NotPorted {
  if (before.turns?.[turn.id] !== undefined) return { notPorted: 'a turn id that exists' };
  if (error?.startsWith('[')) return { notPorted: 'too many images in one message' };
  if (['user', 'routine'].includes(turn.source) && turn.root !== turn.id) return { notPorted: 'a turn charged to another root' };
  const thread = threadOf(before, turn.threadId);
  const place = ({ ordinal, root, images = [] }: Pick<TurnRow, 'ordinal' | 'root' | 'images'>) => (
    words(ordinal, root, 'images', images.map(({ blob }) => blob.blobId))
  );
  return {
    recorded: () => error ?? place(rowOf(after.turns, turn.id)),
    here: () => {
      const answer = adding(turn, thread);
      if (answer instanceof Refused) return refusalWords(answer.refusal);
      const made = theOne(answer, 'turn');
      const waits = written(answer, 'thread').some(row => queueOf(row).some(queued => queued.turn === made.id));
      if (!waits) throw new Error('the turn does not wait');
      return place({ ordinal: made.ordinal, root: made.root, images: turnImages(made) });
    },
  };
}

function adding(turn: TurnRow, thread: Thread): Decision | Refused {
  const text = turn.request ?? '';
  switch (turn.source) {
    case 'user':
    case 'routine':
      return ask(fromOutside(thread, turn.id, { text, isBackground: turn.source === 'routine', images: turn.images }), 0);
    case 'answer': return ask(answering(turn, thread), 0);
    case 'action_result': return ask(actionEnd(turn, thread), 0);
    case 'continuation':
    case 'thread_open':
    case 'thread_message':
    case 'forward': return handOn(turn, thread);
    case 'thread_report': return ask({
      kind: 'report',
      bot: newBot(),
      main: thread,
      root: {
        ...rootOf(turn.root),
        reports: { bot: newBot().id, turns: [turnId('ended')], authority: 'owner', since: 0, dueAt: REPORT_MS },
      },
      waiting: null,
      new: turnId(turn.id),
      limits: DEFAULT_LIMITS,
    }, REPORT_MS);
    default: throw new Error(`no command for ${turn.source}`);
  }
}

/** Only the default answer stays in the root of the question. */
function answering(turn: TurnRow, thread: Thread): CommandOf<'question'> {
  const isDefault = turn.root !== turn.id;
  return {
    kind: 'question',
    bot: newBot(),
    thread: withAsks(thread, [questionAsk('q', isDefault ? 0 : 1)]),
    question: {
      id: questionId('q'),
      about: aboutOf({ ...turn, id: 'asked' }),
      text: '',
      answers: {
        kind: 'choice',
        options: [{ id: 'yes', label: 'Yes', consequence: null }, { id: 'no', label: 'No', consequence: null }],
        recommended: 'yes',
        undoable: true,
        default: { option: 'yes', afterMs: 600_000 },
      },
    },
    new: turnId(turn.id),
    step: isDefault ? { kind: 'expire' } : { kind: 'answer', by: OWNER, answer: 'yes', end: null },
  };
}

function actionEnd(turn: TurnRow, thread: Thread): CommandOf<'card'> {
  const approval = { by: { kind: 'owner' }, at: 0 } as const;
  return {
    kind: 'card',
    bot: newBot(),
    thread: withAsks(thread, [cardAsk('c', { kind: 'acting', approval, claim: claimId('claim'), until: 1 })]),
    card: {
      id: cardId('c'),
      about: aboutOf({ ...turn, id: 'asked' }),
      digest: '',
      proposal: {
        kind: 'action', action: { name: 'a', contract: '1', repeatable: false }, target: { kind: 'no_account' }, summary: '', draft: '{}',
      },
    },
    new: turnId(turn.id),
    step: { kind: 'end', report: { kind: 'done', result: null }, end: null },
  };
}

/** A turn that another turn puts into a thread: its own one, or one that the main thread directs. */
function handOn(turn: TurnRow, thread: Thread): Decision {
  const to: Thread = { ...thread, origin: { kind: 'owner' } };
  const request = turn.request ?? '';
  const isOwn = turn.source === 'continuation';
  const own = isOwn ? to : plainThread('main', 'main');
  const by: Turn = {
    ...askingTurn('by', turn.root),
    ...turn.source === 'forward'
      ? { source: { kind: 'owner', sender: OWNER, messages: [messageOf({ key: 'by', request }, 0)] } } as const
      : {},
  };
  const next = { thread: to.id, turn: turnId(turn.id) };
  const deed: Deed = isOwn
    ? { kind: 'continue', turn: next.turn, request }
    : turn.source === 'forward'
      ? { kind: 'forward', ...next, message: 'by', note: null }
      : { kind: 'message', ...next, text: request };
  const decision = mustAsk(endOfRun({ ...own, running: runningTurn('by', turn.root) }, endedWith(success({ deeds: [deed] })), {
    turn: by,
    reach: { ...NOTHING_IN_REACH, threads: [to] },
  }), 0);
  const { refused } = theOne(decision, 'turn_end');
  if (refused.length > 0) throw new Error(`not done: ${JSON.stringify(refused)}`);
  return decision;
}

interface SyncArgs {
  readonly turn: string;
  readonly active: boolean;
  readonly now: number;
  readonly facts: {
    readonly intent: Table<{ readonly conclusion?: 'expired' | 'failed' }>;
    readonly retired: Table<string>;
    readonly failure?: Table<FailureRow>;
  };
}

function sync({ args: { turn: id, active, now, facts }, before, after }: Recorded<SyncArgs>): Comparison | NotPorted {
  const turn = rowOf(before.turns, id);
  const ended = after.turns?.[id];
  if (turn.conclusion !== undefined) return { notPorted: 'a turn that ended before' };
  if (turn.sealedRoutine !== undefined && active) return { notPorted: 'a sealed routine, whose offer the Host makes' };
  if (ended?.conclusion === undefined) return { notPorted: 'an offer that cannot be written' };
  const root = rootOf(turn.root, before.budgets?.[turn.root]);
  return {
    recorded: () => words(endingOf(ended), ended.endedAt),
    here: () => {
      const conclusion = facts.intent[id]?.conclusion;
      const isOver = conclusion !== undefined || facts.retired[id] !== undefined;
      const decision = isOver
        ? mustAsk(endOfRun(
          threadOf(before, turn.threadId, { submitted: { [id]: true } }),
          endedWith(failed({ ...turn, conclusion: conclusion ?? 'failed', ...(facts.failure?.[id] ? { failure: facts.failure[id] } : {}) })),
          { root },
        ), now)
        : mustAsk(startOf(threadOf(before, turn.threadId), id, active, root), now);
      const end = written(decision, 'turn_end').find(each => each.turn === id);
      if (!end) return 'the turn goes on';
      // The status of the thread comes from this one, so it has to say the same.
      if (isOver && !isDeepStrictEqual(theOne(decision, 'thread').last?.ending, end.ending)) throw new Error('the thread has another ending');
      return words(end.ending, end.at);
    },
  };
}

function failed(turn: TurnRow): Outcome {
  const ending = endingOf(turn);
  if (ending.kind !== 'failed') throw new Error(`the run is ${ending.kind}`);
  return ending;
}

/** The recording ends a turn before its start only when its Bot is stopped. */
function startOf(thread: Thread, turn: string, isActive: boolean, root: CommandOf<'start'>['root']): CommandOf<'start'> {
  if (isActive) throw new Error('the turn would start');
  return {
    kind: 'start',
    bot: newBot('suspended'),
    thread,
    root,
    turn: turnId(turn),
    run: runId('run'),
    setup: SETUP,
    replaces: null,
    room: { workers: workerSlots(), device: deviceSlots([]), deviceLimit: 16, homeTaken: false },
    limits: DEFAULT_LIMITS,
  };
}

/** A run that the recording keeps in the queue of a device. */
interface IntentRow {
  readonly id: string;
  readonly agent: string;
  readonly phase: 'inflight' | 'queued';
  readonly attempts: number;
  readonly sequence: number;
}

interface Assigned { readonly assignments: readonly { readonly id: string; readonly sequence: number }[] }

/** The order in which the turns of one thread wait, after the last of them came. */
function userFirst({ args: [intents, newest, background], result }: Recorded<
  readonly [readonly IntentRow[], string, readonly string[]], Assigned | null
>): Comparison | NotPorted {
  const intent = intents.find(({ id }) => id === newest);
  if (intent?.phase !== 'queued' || intent.attempts > 0) return { notPorted: 'a turn that does not wait' };
  const waiting = intents.filter(({ phase, agent }) => phase === 'queued' && agent === intent.agent);
  return {
    recorded: () => {
      const place = ({ id, sequence }: IntentRow) => result?.assignments.find(assigned => assigned.id === id)?.sequence ?? sequence;
      return words([...waiting].sort((one, other) => place(one) - place(other)).map(({ id }) => id));
    },
    here: () => {
      const empty = threadOf({ threads: { t: { ...EMPTY, id: 't' } } } satisfies State, 't');
      const thread = waiting.reduce((row, { id }) => (
        theOne(mustAsk(fromOutside(row, id, { text: '', isBackground: background.includes(id) }), 0), 'thread')
      ), empty);
      return words(queueOf(thread).map(({ turn }) => turn));
    },
  };
}

const EMPTY = { botId: 'main', title: 'T', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 0 } as const;

interface SlotRow { readonly id: string; readonly deviceId: string; readonly main: boolean; readonly occupies: boolean }

function slot({ args: [intent, others, limit], result, error }: Recorded<
  readonly [SlotRow, readonly SlotRow[], number], boolean
>): Comparison | NotPorted {
  if (intent.occupies) return { notPorted: 'a run that holds its slot' };
  const holders = others.filter(({ occupies, deviceId }) => occupies && deviceId === intent.deviceId).map(({ id }) => id);
  return {
    recorded: () => error ?? words(result),
    here: () => {
      const room = { workers: workerSlots(), device: deviceSlots(holders), deviceLimit: limit, homeTaken: false };
      return words(fullFor(room, intent.main) === null);
    },
  };
}

export const TURNS: Table<Compare> = {
  addTurn,
  syncTurn: sync,
  userFirst,
  admitDeviceSlot: slot,
};
