/** How the main thread hears of other threads, and what the owner passes on. */
import { threadId, turnId } from '../../ids.js';
import {
  DEFAULT_LIMITS, DIRECT_OWNER, type Forwarded, REPORT_MS, Refused, type Root, type Source, type Turn, type TurnEnd,
} from '../../rules/index.js';
import { ask, endOfRun, endedWith, mustAsk, refusalWords, success, theOne, written } from '../support/asked.js';
import {
  type Compare, type Comparison, type NotPorted, type Recorded, type ReportRow, type SaidRow, type State, type Table, type TurnRow, rowsOf, words,
} from '../support/recorded.js';
import { askingTurn, newBot, plainThread, rootOf, runningTurn, threadOf } from '../support/rows.js';
import { framedWords, quoteWords, sourceOf } from './deeds.js';

/** What the tables of a case say about one root: its news, and the turn that told the main thread before. */
function newsOf(state: State, id: string): { readonly root: Root; readonly told: Turn | null } {
  const reports = (state.reports ?? []).filter(row => row.root === id);
  const waiting = reports.filter(row => row.consumedBy === undefined);
  const [first] = waiting;
  const [toldIn, turn] = Object.entries(state.turns ?? {}).find(([, { root }]) => root === id) ?? [];
  const turnsOf = (rows: readonly ReportRow[]) => rows.map(row => turnId(row.turnId));
  return {
    root: {
      ...rootOf(id),
      reports: first
        ? {
          bot: newBot().id,
          turns: turnsOf(waiting),
          authority: waiting.some(({ authority }) => authority === 'bot') ? 'bot' : 'owner',
          since: first.createdAt,
          dueAt: first.createdAt + REPORT_MS,
        }
        : null,
      toldIn: toldIn === undefined ? null : turnId(toldIn),
    },
    told: toldIn !== undefined && turn
      ? {
        ...askingTurn(toldIn, turn.root),
        authority: turn.authority,
        source: { kind: 'reports', of: turnsOf(reports.filter(({ consumedBy }) => consumedBy === toldIn)) },
      }
      : null,
  };
}

function newsWords(root: Root, told: Turn | null): string {
  const heard = told && told.source.kind === 'reports' ? [`told of ${told.source.of.join(' ')} (${told.authority})`] : [];
  const waits = root.reports ? [`waits: ${root.reports.turns.join(' ')}`] : [];
  return `${root.id}: ${[...heard, ...waits].join(', ')}`;
}

interface NoteArgs {
  readonly turn: Pick<TurnRow, 'id' | 'root' | 'authority'> & { readonly conclusion: 'failed' | 'succeeded' };
  readonly status: string;
  readonly memory?: readonly string[];
  readonly now: number;
}

/** A turn of another thread ends. */
function note({ args: { turn, status, memory = [], now }, before, after }: Recorded<NoteArgs>): Comparison | NotPorted {
  if (status === 'idle' && memory.length === 0) return { notPorted: 'a result that the owner saw before it ended' };
  return {
    recorded: () => {
      const { root, told } = newsOf(after, turn.root);
      return newsWords(root, told);
    },
    here: () => {
      const { root, told } = newsOf(before, turn.root);
      const thread = { ...plainThread('worker', 'owner'), running: runningTurn(turn.id, turn.root) };
      const outcome = turn.conclusion === 'succeeded' ? success() : { kind: 'failed', failure: { kind: 'declined' } } as const;
      const decision = mustAsk(endOfRun(thread, endedWith(outcome, { memoryChanged: memory }), {
        root, turn: { ...askingTurn(turn.id, turn.root), authority: turn.authority },
      }), now);
      return newsWords(theOne(decision, 'root'), told);
    },
  };
}

/** Asks about every root with news. */
function tell({ args: { now }, before, after }: Recorded<{ readonly now: number }>): Comparison {
  const roots = [...new Set((before.reports ?? []).map(({ root }) => root))].sort();
  return {
    recorded: () => roots.map(id => {
      const { root, told } = newsOf(after, id);
      return newsWords(root, told);
    }).join('; '),
    here: () => roots.map(id => {
      const { root, told } = newsOf(before, id);
      const answer = ask({
        kind: 'report', bot: newBot(), main: plainThread('main', 'main'), root, waiting: null, new: turnId('new'), limits: DEFAULT_LIMITS,
      }, now);
      if (!(answer instanceof Refused)) return newsWords(theOne(answer, 'root'), written(answer, 'turn')[0] ?? told);
      if (answer.refusal !== 'not_due') throw new Error(`refused: ${refusalWords(answer.refusal)}`);
      return newsWords(root, told);
    }).join('; '),
  };
}

interface ForwardArgs {
  readonly quoted: readonly [SaidRow];
  readonly ref: { readonly turnId: string; readonly inputId?: string };
  readonly target: { readonly threadId: string; readonly note?: string; readonly body?: { readonly text: string } };
}

/** The owner passes on a message, or the reply of a Bot. */
function ownerForward({ args: { quoted, ref, target }, before, after, error }: Recorded<ForwardArgs>): Comparison | NotPorted {
  if (error === 'content_mismatch') return { notPorted: 'a reply that does not match its digest' };
  const [named] = quoted;
  const [added] = rowsOf(after.turns);
  const turn: Turn = { ...askingTurn(named.id), thread: threadId(named.threadId), source: sourceOf(named) };
  const end: TurnEnd = { turn: turn.id, at: 0, ending: { kind: 'succeeded', note: null }, claimed: true, refused: [], memoryChanged: [] };
  const what: Forwarded = ref.inputId === undefined
    ? { kind: 'reply', thread: plainThread(named.threadId, 'main'), turn, end, text: target.body?.text ?? '' }
    : { kind: 'message', turn, id: ref.inputId };
  const forwarded = () => theOne(mustAsk({
    kind: 'forward', bot: newBot(), thread: threadOf(before, target.threadId), new: turnId('new'), audience: DIRECT_OWNER, what,
    note: target.note ?? null,
  }, 0), 'turn');
  if (!added) return { recorded: () => 'no second turn', here: () => { forwarded(); return 'a second turn'; } };
  return {
    recorded: () => words(added.ordinal, added.root === added.id, added.authority, forwardedWords(added, quoted, target)),
    here: () => {
      const made = forwarded();
      return words(made.ordinal, made.root === made.id, made.authority, quotedBy(made.source));
    },
  };
}

function quotedBy(source: Source): string {
  if (source.kind !== 'forward') throw new Error(`a forward made a turn of ${source.kind}`);
  return quoteWords(source.quote, source.note);
}

function forwardedWords(turn: TurnRow, quoted: readonly SaidRow[], target: ForwardArgs['target']): string {
  if (!target.body) return framedWords(turn, quoted, [target]);
  const { text } = target.body;
  if (!turn.request?.includes(text)) throw new Error('the turn does not hold the reply');
  return words('its reply of', turn.forwardedFrom?.turnId, [text], [target.note ?? null]);
}

export const REPORTS: Table<Compare> = {
  recordThreadTurnReport: note,
  flushThreadReports: tell,
  consumeRootReports: () => ({ notPorted: 'news for a message of the owner' }),
  ownerForward,
};
