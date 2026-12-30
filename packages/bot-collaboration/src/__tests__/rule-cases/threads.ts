/** What a thread shows, and what closes, opens, renames and ends it. */
import { isDeepStrictEqual } from 'node:util';
import { turnId } from '../../ids.js';
import {
  type Last, type Live, NOTHING_LIVE, type Need, type Replaced, Refused, type Status, type Thread, UnfitError, closesAt, isOpen, isUnread,
  queueOf, threadStatus, toTitle,
} from '../../rules/index.js';
import { ask, endOfRun, endedWith, mustAsk, refusalWords, releasedBy, success, theOne, written } from '../support/asked.js';
import {
  type Compare, type Comparison, type Recorded, type State, type Table, type ThreadRow, type TurnRow, rowOf, rowsOf, words,
} from '../support/recorded.js';
import { type Facts, activeRoutine, cardAsk, questionAsk, threadOf, withAsks } from '../support/rows.js';
import { cardWords, endingWords } from './cards.js';

interface StatusArgs {
  readonly thread: ThreadRow;
  readonly facts: {
    readonly turns: readonly TurnRow[];
    readonly running?: string;
    readonly batch?: { readonly id: string; readonly sealAt: number };
    readonly questions: readonly string[];
    readonly cards: readonly string[];
    readonly actions: readonly string[];
    readonly lastViewedSeq?: number;
    readonly nextRunAt?: number;
    readonly concurrencyFull?: { readonly scope: 'bot' | 'device' };
    readonly providerExhausted?: { readonly resetsAt?: string; readonly scope?: string };
  };
}

interface StatusResult {
  readonly status: Status['kind'];
  readonly reason?: {
    readonly kind: string;
    readonly turnId?: string;
    readonly batchId?: string;
    readonly questionId?: string;
    readonly cardId?: string;
    readonly closedAt?: number;
    readonly nextRunAt?: number;
    readonly reason?: string;
    readonly failureClass?: string;
    readonly resetsAt?: string;
    readonly scope?: string;
  };
  readonly note?: string;
  readonly unread?: boolean;
  readonly memoryWarning?: { readonly paths: readonly string[] };
  readonly sessionReset?: { readonly reason: string };
  readonly providerFallback?: Replaced;
}

function status({ args: { thread: row, facts }, result }: Recorded<StatusArgs, StatusResult>): Comparison {
  const running = facts.running === undefined ? [] : [{ id: facts.running }];
  const turns = [...facts.turns, ...running].map((turn, ordinal) => (
    { ...turn, threadId: row.id, source: 'user', root: turn.id, ordinal, botId: row.botId, authority: 'owner' } as const
  ));
  const { batch } = facts;
  const state: State = {
    threads: { [row.id]: row },
    turns: Object.fromEntries(turns.map(turn => [turn.id, turn])),
    inputBatches: batch ? { b: { ...batch, threadId: row.id, inputIds: [], state: 'open', openedAt: 0 } } : {},
    threadViews: facts.lastViewedSeq === undefined ? {} : { [row.id]: { owner: facts.lastViewedSeq } },
  };
  const thread = withAsks(threadOf(state, row.id, { submitted: Object.fromEntries(running.map(({ id }) => [id, true])) }), [
    ...facts.actions.map(id => cardAsk(id, { kind: 'approved', approval: { by: { kind: 'owner' }, at: 0 } })),
    ...facts.cards.map(id => cardAsk(id, { kind: 'pending', expiresAt: 0 })),
    ...facts.questions.map(id => questionAsk(id, null)),
  ]);
  const { providerExhausted: quota, concurrencyFull: full } = facts;
  const live: Live = {
    approval: null,
    quota: quota ? { kind: 'exhausted', quota: { resetsAt: quota.resetsAt ?? null, scope: quota.scope ?? null } } : { kind: 'unread' },
    full: full?.scope ?? null,
    nextRunAt: facts.nextRunAt ?? null,
  };
  return {
    recorded: () => {
      const more = [result.unread === true, result.memoryWarning?.paths ?? [], result.sessionReset?.reason ?? null];
      return words(result.status, reasonWords(result), ...(isOpen(thread) ? more : []), result.providerFallback ?? null);
    },
    here: () => {
      const now = threadStatus(thread, live);
      const more = [isUnread(thread), thread.last?.memoryChanged ?? [], thread.last?.reset ?? null];
      return words(now.kind, statusWords(now), ...(isOpen(thread) ? more : []), thread.replaces);
    },
  };
}

function reasonWords({ reason, note }: StatusResult): string {
  switch (reason?.kind) {
    case undefined: return words('note', note);
    case 'closed': return words('at', reason.closedAt);
    case 'question': return words('question', reason.questionId);
    case 'card': return words('card', reason.cardId);
    case 'action': return words('action', reason.cardId);
    case 'scheduled': return words('scheduled', reason.nextRunAt);
    case 'reply': return words('reply', reason.turnId);
    case 'running': return words('running', reason.turnId);
    case 'batch': return words('turn', reason.batchId, null);
    case 'queued': return words('turn', reason.turnId, null);
    case 'concurrency_full': return words('turn', reason.turnId, reason.scope);
    case 'blocked': return words('blocked', reason.reason);
    case 'provider_exhausted': return words('quota', reason.resetsAt, reason.scope);
    case 'failed': return words('failed', reason.turnId, reason.failureClass, reason.reason);
    default: throw new Error(`no words for ${reason?.kind}`);
  }
}

function statusWords(now: Status): string {
  switch (now.kind) {
    case 'resolved': return words('at', now.closedAt);
    case 'needs_you': return needWords(now.need);
    case 'working': return words('running', now.turn);
    case 'acting': return words('action', now.card);
    case 'waiting': return words('turn', now.turn, now.full);
    case 'ready_for_review': return words('reply', now.turn);
    case 'idle':
      switch (now.idle.kind) {
        case 'scheduled': return words('scheduled', now.idle.nextRunAt);
        case 'note': return words('note', now.idle.note);
        case 'quiet': return words('note', null);
      }
  }
}

function needWords(need: Need): string {
  switch (need.kind) {
    case 'question': return words('question', need.question);
    case 'card': return words('card', need.card);
    case 'approval': return words('approval', need.approval);
    case 'blocked': return words('blocked', need.block.kind === 'no_offer' ? need.block.reason : need.block.kind);
    case 'quota': return words('quota', need.quota.resetsAt, need.quota.scope);
    case 'failed':
      return words('failed', need.turn, ...(need.failure.kind === 'run' ? [need.failure.class, need.failure.reason] : [null, null]));
  }
}

export function lastWords(last: Last | null, cancelled: readonly string[]): string {
  return last && cancelled.includes(last.turn) ? 'is the last result' : 'leaves the last result';
}

const closedAt = (thread: Thread) => thread.state.kind === 'closed' ? thread.state.at : null;

interface CloseArgs { readonly thread: string; readonly now: number; readonly routineOpen: boolean; readonly facts: Facts }

function close({ args, before, after, result, error }: Recorded<CloseArgs, { readonly cancel: readonly string[] }>): Comparison {
  const thread = threadOf(before, args.thread, args.facts);
  return {
    recorded: () => {
      if (error !== undefined) return error;
      const isHere = (row: { readonly turnId: string }) => after.turns?.[row.turnId]?.threadId === args.thread;
      const turns = new Set([
        ...rowsOf(after.turns)
          .filter(({ id, conclusion }) => conclusion === 'cancelled' && before.turns?.[id]?.conclusion === undefined).map(({ id }) => id),
        // An offer that is not on its way yet ends in a later step of the Host.
        ...result.cancel,
        // An open batch has no turn yet and never gets one.
        ...rowsOf(after.inputBatches).filter(batch => before.inputBatches?.[batch.id]?.state !== batch.state).map(batch => batch.id),
      ]);
      const sessions = rowsOf(after.threadCleanups)
        .filter(row => before.threadCleanups?.[row.id] === undefined && row.status === 'ready')
        .flatMap(row => row.session ? [row.session.sessionRef] : []);
      const cards = rowsOf(after.cards).filter(isHere).filter(card => !isDeepStrictEqual(before.cards?.[card.id], card))
        .map(card => words(card.id, cardWords(card)));
      const questions = rowsOf(after.questions).filter(isHere)
        .filter(question => question.closed === true && before.questions?.[question.id]?.closed === undefined).map(question => question.id);
      const closed = threadOf(after, args.thread, args.facts);
      return closeWords(closed, [...turns], sessions, cards, questions);
    },
    here: () => {
      const answer = ask({
        kind: 'close_thread', thread, roots: [], routine: args.routineOpen ? activeRoutine(thread.id) : null,
      }, args.now);
      if (answer instanceof Refused) return refusalWords(answer.refusal);
      return closeWords(
        written(answer, 'thread')[0] ?? thread,
        written(answer, 'turn_end').map(end => end.turn),
        releasedBy(answer),
        written(answer, 'card_end').map(end => words(end.card, endingWords(end.ending))),
        written(answer, 'question_end').map(end => end.question),
      );
    },
  };
}

function closeWords(
  thread: Thread, turns: readonly string[], sessions: readonly string[], cards: readonly string[], questions: readonly string[],
): string {
  const lists = [turns, sessions, cards, questions].map(list => [...list].sort());
  return words(closedAt(thread), ...lists, lastWords(thread.last, turns));
}

function reopen({ args, before, after }: Recorded<{ readonly thread: string; readonly rest: readonly [number] }>): Comparison {
  // What the close left behind still runs.
  const submitted = Object.fromEntries(rowsOf(before.turns).map(turn => [turn.id, true]));
  const thread = threadOf(before, args.thread, { submitted });
  const say = (isChanged: boolean, now: Thread) => words(isChanged, isOpen(now), closesAt(now, NOTHING_LIVE), threadStatus(now), isUnread(now));
  return {
    recorded: () => say(!isDeepStrictEqual(before, after), threadOf(after, args.thread, { submitted })),
    here: () => {
      const [now] = written(mustAsk({ kind: 'reopen_thread', thread }, args.rest[0]), 'thread');
      return say(now !== undefined, now ?? thread);
    },
  };
}

function rename({ args, before, after, error }: Recorded<{ readonly thread: string; readonly rest: readonly [string] }>): Comparison {
  return renameThread({ before, after, error }, args.thread, args.rest[0]);
}

export function renameThread({ before, after, error }: Pick<Recorded, 'before' | 'after' | 'error'>, id: string, title: string): Comparison {
  return {
    recorded: () => error ?? words('title', rowOf(after.threads, id).title),
    here: () => {
      if (before.threads?.[id] === undefined) return 'thread_not_found';
      try {
        const answer = ask({ kind: 'rename_thread', thread: threadOf(before, id), title: toTitle(title) }, 0);
        return answer instanceof Refused ? refusalWords(answer.refusal) : words('title', theOne(answer, 'thread').title);
      } catch (unfit) {
        if (unfit instanceof UnfitError) return 'invalid_title';
        throw unfit;
      }
    },
  };
}

function view({ args, before, after }: Recorded<{ readonly thread: string }>): Comparison {
  const thread = threadOf(before, args.thread);
  const say = (now: Thread) => words(threadStatus(now), isUnread(now));
  return {
    recorded: () => say(threadOf(after, args.thread)),
    here: () => {
      if (!thread.last) return say(thread);
      const [seen] = written(mustAsk({ kind: 'view_thread', thread, result: thread.last.turn }, 0), 'thread');
      return say(seen ?? thread);
    },
  };
}

function closeDue({ before, result }: Recorded<unknown, readonly number[]>): Comparison {
  const sorted = (times: readonly number[]) => words([...times].sort((one, other) => one - other));
  return {
    recorded: () => sorted(result),
    here: () => sorted(rowsOf(before.threads).flatMap(({ id }) => closesAt(threadOf(before, id), NOTHING_LIVE) ?? [])),
  };
}

function closeIdle(
  { args, before, result }: Recorded<{ readonly now: number; readonly facts: Facts }, { readonly closed: readonly string[] }>,
): Comparison {
  return {
    recorded: () => words([...result.closed].sort()),
    here: () => {
      const closes = (id: string) => (
        !(ask({ kind: 'close_idle_thread', thread: threadOf(before, id, args.facts), live: NOTHING_LIVE }, args.now) instanceof Refused)
      );
      return words(rowsOf(before.threads).map(({ id }) => id).filter(closes).sort());
    },
  };
}

function threadOfRun({ args, before }: Recorded<{ readonly turn: string }>): Thread {
  return threadOf(before, rowOf(before.turns, args.turn).threadId, { submitted: { [args.turn]: true } });
}

/** The run of a thread that closed in the meantime leaves a session. */
function lateSession(recorded: Recorded<{ readonly turn: string; readonly session: { readonly sessionRef: string } }>): Comparison {
  const thread = threadOfRun(recorded);
  return {
    recorded: () => words(rowsOf(recorded.after.threadCleanups).flatMap(row => row.session ? [row.session.sessionRef] : [])),
    here: () => words(releasedBy(mustAsk(endOfRun(thread, endedWith(success(), { session: recorded.args.session.sessionRef })), 20))),
  };
}

/** The device lost the session of a thread that was closed and opened again in the meantime. */
function lostSession(recorded: Recorded<{ readonly turn: string }, boolean>): Comparison {
  const { running, ...thread } = threadOfRun(recorded);
  if (!running) throw new Error('nothing runs');
  const resumed: Thread = { ...thread, running: { ...running, session: { kind: 'resume', session: 's' } } };
  return {
    recorded: () => words(recorded.result),
    here: () => {
      const waits = queueOf(theOne(mustAsk(endOfRun(resumed, { kind: 'not_started', sessionLost: true }), 20), 'thread'));
      return words(waits.some(({ turn }) => turn === turnId(recorded.args.turn)));
    },
  };
}

export const THREADS: Table<Compare> = {
  threadStatus: status,
  closeThread: close,
  reopenThread: reopen,
  renameThread: rename,
  markThreadViewed: view,
  autoCloseDue: closeDue,
  autoCloseIdleThreads: closeIdle,
  recordThreadSession: lateSession,
  retryDeclinedResume: lostSession,
};
