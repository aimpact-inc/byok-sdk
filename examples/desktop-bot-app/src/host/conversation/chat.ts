/** Makes the rows of one chat from the turns of its thread. `view.ts` has the types that the window gets. */
import type { CardView as PackageCardView, QuestionView, TurnView } from '@byok-sdk/bot-collaboration';
import { type Queued, type Step, type Thread, asksOf, queueOf } from '@byok-sdk/bot-collaboration/rules';
import type { ReportViewItem, WidgetViewItem } from '../genui/wire.ts';
import { newestFirst } from '../threads/artifacts.ts';
import type { ThreadSummary, TurnConclusion } from '../threads/project.ts';
import { splitReply } from './next-prompt.ts';
import { present } from './presentation.ts';
import {
  type BotPreview, type CardItem, type ConversationItem, type Draft, type ForwardTarget, type PageItem, PREVIEW_MAX_CHARS, type PromptItem,
  type QuestionValue, type ThreadReportPart, type ThreadView, type TurnEnd, type WorkingTask,
} from './view.ts';

const MINUTE_MS = 60_000;
/** So the reason of a runtime begins that cannot work in the background. */
const PI_BACKGROUND_UNAVAILABLE = 'pi_background_unavailable';

/** A turn of any thread, with where it is. */
export interface TurnElsewhere {
  readonly view: TurnView;
  readonly from: ForwardTarget;
}

export interface ChatSources {
  readonly thread: ThreadSummary;
  readonly row: Thread;
  /** All of them, the oldest first. */
  readonly turns: readonly TurnView[];
  /** Turns of other threads, to which a turn here points. One that is missing is left out. */
  readonly elsewhere: ReadonlyMap<string, TurnElsewhere>;
  /** In the order of their numbers. */
  readonly widgets: readonly { readonly at: number; readonly turnId: string; readonly item: Omit<WidgetViewItem, 'folded'> }[];
  /** In the order of their numbers. `cites`: the widgets that stand in it. */
  readonly reports: readonly { readonly at: number; readonly turnId: string; readonly cites: readonly string[]; readonly item: Omit<ReportViewItem, 'folded'> }[];
  /** In the order of their numbers. */
  readonly pages: readonly { readonly at: number; readonly turnId: string; readonly item: Omit<PageItem, 'folded'> }[];
  /** The run of the turn that works. */
  readonly task: WorkingTask | null;
  /** What that turn has written so far. */
  readonly draft: Draft | null;
  readonly cardItem: (view: PackageCardView, step: Step | null) => Omit<CardItem, 'folded'>;
  /** Another thread, as the board shows it. */
  readonly summaryOf: (thread: string) => ThreadSummary | undefined;
  readonly isWatchHit: (turn: string) => boolean;
  readonly forwardTargets: readonly ForwardTarget[];
}

/**
 * The chat, the oldest row first. The rows of one turn stand together: what it answers, where it is, what it draws, its
 * question, its answer, and then what came of it. Everything from before the last clear is folded, but for turns that
 * waited then: the Bot answers them in the new context.
 */
export function chatOf(sources: ChatSources): ThreadView {
  const { thread, row, widgets, reports, pages, forwardTargets } = sources;
  // The nightly care for the memory is on the page of the memory.
  const turns = sources.turns.filter(({ turn }) => turn.source.kind !== 'dream');
  const open = new Set(turns.filter(({ end }) => end === null).map(({ turn }) => String(turn.id)));
  const presentation = present(
    widgets.map(({ turnId, item }) => ({
      key: item.key, turnId, asksOwner: Object.keys(item.actions).length > 0, figure: item.figure !== undefined,
    })),
    reports.map(({ turnId, cites, item }) => ({ key: item.key, turnId, cites })),
    open,
  );
  const steps = new Map(asksOf(row).flatMap(ask => ask.kind === 'card' ? [[ask.card, ask.step] as const] : []));
  const queued = new Map(queueOf(row).map(waiting => [waiting.turn, waiting]));
  const { cleared } = row;
  const isOld = ({ turn }: TurnView) => cleared !== null && turn.ordinal <= cleared.after && !cleared.waiting.includes(turn.id);
  const isOldAt = (at: number) => cleared !== null && at < cleared.at;

  const rowsOf = (view: TurnView): readonly ConversationItem[] => {
    const { turn, end, answer, cards, questions } = view;
    const id = String(turn.id);
    const folded = isOld(view);
    const isMine = ({ turnId }: { readonly turnId: string }) => turnId === id;
    const reply = answer === null || answer.text.trim() === '' ? null : splitReply(answer.text);

    const drawn = widgets.filter(isMine).map(({ at, item }) => ({ ...item, shown: shownOf(presentation, item.key), folded: isOldAt(at) }));
    const isAnswer = ({ shown }: typeof drawn[number]) => shown.as === 'inline' || shown.as === 'figure';
    const composed = reports.filter(isMine).map(({ at, item }) => ({
      ...item, ...(presentation.gatheringReports.has(item.key) ? { gathering: true as const } : {}), folded: isOldAt(at),
    }));
    const oldBlocks = isOldAt(widgets.find(isMine)?.at ?? 0);
    const objects: readonly ConversationItem[] = [
      ...drawn.filter(isAnswer),
      ...composed,
      ...presentation.briefs.filter(isMine).map(brief => ({ kind: 'brief' as const, ...brief, folded: oldBlocks })),
      ...presentation.updates.filter(isMine).map(({ key, turnId, reports: updated }) => ({
        kind: 'update' as const, key, turnId, folded: oldBlocks,
        reports: updated.flatMap(report => {
          const title = reports.find(({ item }) => item.key === report)?.item.title;
          return title === undefined ? [] : [{ key: report, title }];
        }),
      })),
    ];
    const started = (answer?.threads ?? []).flatMap(other => sources.summaryOf(other) ?? []);
    const receipt: readonly ConversationItem[] = started.length === 0 ? [] : [{ kind: 'threads', key: `s${id}`, folded, threads: started }];

    return [
      ...askedRows(view, sources, folded),
      ...statusRows(view, sources, queued.get(turn.id), presentation.gathered.get(id), folded),
      ...drawn.filter(item => !isAnswer(item)),
      ...(reply === null ? objects : []),
      ...pages.filter(isMine).map(({ at, item }) => ({ ...item, folded: isOldAt(at) })),
      ...(reply === null ? receipt : []),
      ...questions.map(question => questionRow(question, end?.at ?? 0)),
      ...(reply === null || answer === null ? [] : [{ kind: 'reply' as const, key: `a${id}`, at: answer.at, folded, forwardable: end?.ending.kind === 'succeeded', ...reply }]),
      ...(reply === null ? [] : [...receipt, ...objects]),
      ...cards.map(card => ({ ...sources.cardItem(card, steps.get(card.card.id) ?? null), folded })),
    ];
  };

  return {
    botId: thread.botId,
    threadId: thread.id,
    thread,
    items: [
      ...turns.filter(isOld).flatMap(rowsOf),
      ...(cleared === null ? [] : [{ kind: 'clear' as const, key: 'c', at: cleared.at }]),
      ...turns.filter(view => !isOld(view)).flatMap(rowsOf),
    ],
    artifacts: newestFirst([...widgets, ...reports, ...pages].map(({ at, item }) => ({ at, key: item.key }))).map(({ key }) => key),
    cancellable: [...open],
    forwardTargets,
  };
}

/** Turns of other threads that {@link chatOf} needs for this one. */
export function elsewhereOf({ turn: { source } }: TurnView): readonly string[] {
  switch (source.kind) {
    case 'reports': return source.of;
    case 'forward': return [source.quote.turn];
    default: return [];
  }
}

/** The last thing in the main chat of a Bot, for the rail. `undefined` while the chat is empty. */
export function previewOf({ cleared }: Pick<Thread, 'cleared'>, latest: TurnView | null): BotPreview | undefined {
  const isOver = cleared !== null && (latest === null || (latest.turn.ordinal <= cleared.after && !cleared.waiting.includes(latest.turn.id)));
  if (isOver) return { kind: 'clear', at: cleared.at };
  if (latest === null) return undefined;
  const { turn: { source }, end, answer, questions } = latest;
  if (answer !== null && answer.text.trim() !== '') return { kind: 'reply', text: clip(splitReply(answer.text).text), at: answer.at };
  if (end !== null && !(end.ending.kind === 'succeeded' && questions.length > 0)) return { kind: 'ended', conclusion: endOf(latest).conclusion, at: end.at };
  const message = source.kind === 'owner' ? source.messages.at(-1) : undefined;
  return message && { kind: 'input', text: clip(message.text), at: message.receivedAt };
}

function shownOf({ widgets }: ReturnType<typeof present>, key: WidgetViewItem['key']) {
  const shown = widgets.get(key);
  if (shown === undefined) throw new Error(`Nothing says how to show ${key}`);
  return shown;
}

/** What the turn answers: the messages of the owner, or the words of whoever else asked. */
function askedRows(view: TurnView, sources: ChatSources, folded: boolean): readonly ConversationItem[] {
  const { turn, reactions } = view;
  if (turn.source.kind === 'owner') {
    return turn.source.messages.map(({ id, text, receivedAt }, index) => ({
      kind: 'input', key: `i${turn.id}/${index}`, text, at: receivedAt, folded, forwardable: true,
      reactions: reactions?.to.find(({ message }) => message === id)?.emojis ?? [],
    }));
  }
  const prompt = promptOf(view, sources);
  return prompt === null ? [] : [{ kind: 'prompt', key: `p${turn.id}`, folded, ...prompt }];
}

/** `null` when the chat shows it in another row, for example the answer of a question under the question. */
function promptOf({ turn }: TurnView, { row, elsewhere, isWatchHit }: ChatSources): Omit<PromptItem, 'kind' | 'key' | 'folded'> | null {
  const { source } = turn;
  switch (source.kind) {
    case 'bot': return { origin: row.origin.kind === 'bot' && turn.ordinal === 1 ? 'thread_open' : 'thread_message', text: source.request };
    case 'event':
      if (row.origin.kind === 'routine') return { origin: 'routine', text: source.request };
      return isWatchHit(turn.id) ? { origin: 'watch', text: source.request } : null;
    case 'forward': {
      const { quote: { said, turn: first }, note } = source;
      const from = elsewhere.get(first)?.from;
      return {
        origin: 'forward',
        text: said.kind === 'message' ? said.message.text : splitReply(said.text).text,
        forward: { author: said.kind === 'message' ? 'owner' : 'bot', ...(from === undefined ? {} : { from }), ...(note === null ? {} : { note }) },
      };
    }
    case 'reports': {
      const reports = source.of.flatMap(id => {
        const other = elsewhere.get(id);
        return other === undefined ? [] : [reportOf(other)];
      });
      return { origin: 'thread_report', text: reports.map(({ summary }) => summary).join('\n\n'), reports };
    }
    case 'owner':
    case 'dream':
    case 'answer':
    case 'action': return null;
  }
}

/** Where the thread stood when it told the main thread about this turn. */
function reportOf({ from, view: { end, answer, questions, cards } }: TurnElsewhere): ThreadReportPart {
  const { threadId, title } = from;
  const note = end?.ending.kind === 'succeeded' ? end.ending.note : null;
  const summary = answer === null ? note ?? '' : splitReply(answer.text).text;
  const needsOwner = questions.length > 0 || cards.length > 0 || end?.ending.kind === 'failed';
  const status = needsOwner ? 'needs_you' : end?.ending.kind === 'succeeded' ? 'ready_for_review' : 'idle';
  return { threadId, title: title ?? '', status, summary };
}

/** Where the turn is. A turn that ended with an answer or a question says it with that. */
function statusRows(
  view: TurnView, { row, task, draft }: ChatSources, waiting: Queued | undefined, gathered: number | undefined, folded: boolean,
): readonly ConversationItem[] {
  const { turn, end, answer, questions } = view;
  const key = `t${turn.id}`;
  if (end !== null) {
    const hasWords = (answer !== null && answer.text.trim() !== '') || questions.length > 0;
    return end.ending.kind === 'succeeded' && hasWords ? [] : [{ kind: 'ended', key, folded, end: endOf(view) }];
  }
  const runs = row.running?.turn === turn.id;
  const block = waiting?.block ?? null;
  return [{
    kind: 'working', key, turnId: turn.id,
    ...(runs && draft !== null ? { draft } : {}),
    ...(block === null ? {} : { blocked: block.kind === 'no_offer' ? block.reason : block.kind }),
    ...(gathered === undefined ? {} : { gathered }),
    ...(runs && task !== null ? task : {}),
  }];
}

function endOf({ turn, end }: TurnView): TurnEnd {
  if (end === null) throw new Error(`The turn ${turn.id} has not ended`);
  const { ending } = end;
  const ended = (conclusion: TurnConclusion): TurnEnd => ({ turnId: turn.id, conclusion });
  switch (ending.kind) {
    case 'succeeded': return ended('no_reply');
    case 'cancelled':
    case 'superseded': return ended(ending.kind);
    case 'failed': {
      const { failure } = ending;
      if (failure.kind === 'declined') return { ...ended('declined'), ...(failure.code === undefined ? {} : { reason: failure.code }) };
      if (failure.kind !== 'run') return ended(failure.kind);
      const { reason } = failure;
      return {
        ...ended('failed'), ...(reason === null ? {} : { reason }),
        ...(reason?.startsWith(PI_BACKGROUND_UNAVAILABLE) ? { backgroundUnavailable: true as const } : {}),
      };
    }
  }
}

function questionRow({ question, end }: QuestionView, askedAt: number): ConversationItem {
  const { id, text, answers } = question;
  const byItself = answers.kind === 'choice' ? answers.default : null;
  const value: QuestionValue = answers.kind === 'text' ? { question: text, answerKind: 'text' } : {
    question: text,
    answerKind: 'single_choice',
    options: answers.options.map(({ id: option, label, consequence }) => ({ id: option, label, ...(consequence === null ? {} : { consequence }) })),
    recommended: answers.recommended,
    undoable: answers.undoable,
    ...(byItself === null ? {} : { expires: { minutes: byItself.afterMs / MINUTE_MS, default: byItself.option } }),
  };
  return {
    kind: 'question', key: `q${id}`, id, question: value,
    ...(byItself === null ? {} : { expiresAt: askedAt + byItself.afterMs }),
    ...(end === null ? {} : end.ending.kind === 'closed' ? { closed: true as const } : {
      answer: end.ending.answer, answeredBy: end.ending.by === 'owner' ? 'owner' as const : 'expiry' as const, answeredAt: end.at,
    }),
  };
}

function clip(text: string): string {
  const chars = [...text.replace(/\s+/gu, ' ').trim()];
  return chars.length <= PREVIEW_MAX_CHARS ? chars.join('') : `${chars.slice(0, PREVIEW_MAX_CHARS - 1).join('').trimEnd()}…`;
}
