import type { RendererReadEnvelope } from '@aimpact-inc/gen-ui-host';
import type { CollaborationState, Turn } from '@byok-sdk/bot-collaboration/host-kit';
import { reactionMessageKey, type QuestionAnsweredBy } from '@byok-sdk/bot-collaboration/rules';
import type { PageItemId, PageVersionSummary } from '../../pages/types.ts';
import type { BotPluginToolset } from '../plugins/types.ts';
import type { WidgetItemId } from '../../widgets/spec.ts';
import type { ReportViewItem, WidgetViewItem } from '../genui/wire.ts';
import type { BotRow, ReportItemId, TranscriptEntry, TurnRecord, WidgetRecord } from '../store/types.ts';
import type { InlineApproval } from '../task-links.ts';
import { ARTIFACT_SLOT, newestFirst, type ArtifactKey } from '../threads/artifacts.ts';
import type { ThreadReportPart } from '../threads/report.ts';
import type { BotActivity, ThreadCardRef, ThreadSummary } from '../threads/project.ts';
import type { CardItem } from './card-types.ts';
import { splitReply } from './next-prompt.ts';
import { present, type BriefKey, type UpdateKey, type WidgetShown } from './presentation.ts';

export type { InlineApproval };
export type { BriefKey, UpdateKey, WidgetShown } from './presentation.ts';
export type {
  BotSubject, CardItem, CardLabelledId, CardPhase, CardSubject, ExtensionCardField, ExtensionCardReportRef,
  ExtensionCardRisk, ExtensionCardSubject, PreviewReadSubject, RemoteSetupSubject, RuleProposalSubject, UnknownCardSubject,
  WatchSubject,
} from './card-types.ts';

/**
 * The conversation view model the Host projects for the renderer (#1499 s1.8). The store and K8 state are its only
 * sources; it adds no state of its own besides display-only drafts and the failure text read back from the server.
 */

/** A rail state, in priority order: the first that applies wins. */
export type BotState = 'archived' | 'runtime_unavailable' | 'profile_updating' | 'waiting' | 'working' | 'idle';

/**
 * The rail's preview of a Bot's conversation (#2698 D1): its latest visible transcript row, the same row the
 * conversation shows last among inputs, replies, clears and ended Turns. `at` is epoch ms; the renderer formats it.
 * `text` is whitespace-collapsed and cut to {@link PREVIEW_MAX_CHARS} code points, ending in `…` when cut.
 * `conclusion` is a {@link TurnEnd} conclusion.
 */
export type BotPreview =
  | { readonly kind: 'input' | 'reply'; readonly text: string; readonly at: number }
  | { readonly kind: 'clear'; readonly at: number }
  | { readonly kind: 'ended'; readonly conclusion: string; readonly at: number };

export interface BotView extends BotRow {
  readonly state: BotState;
  /** Why the Bot cannot run: a blocked or held Turn's code, or the failed persona delivery. */
  readonly reason?: string;
  /** #2698 D1. Absent while the Bot has no visible row. */
  readonly last?: BotPreview;
  /**
   * #2698 D2: the Bot's pending approvals, the sum of `summary.pendingApprovals` over the `activity.cards` whose `botId`
   * is this Bot. The rail badge and the tray read this one number.
   */
  readonly pendingApprovals: number;
  /** The Bot's `main` thread, which choosing the Bot opens (#2711). */
  readonly mainThreadId: string;
  /** The header pill (DESIGN.md §23); absent while every thread is idle or resolved. */
  readonly activity?: BotActivity;
  /**
   * The plugin toolsets this Bot's Turns get because the person chose it on the plugin's card, beside its own `toolsets`
   * (#3400). Absent while it has none.
   */
  readonly pluginToolsets?: readonly BotPluginToolset[];
}

/** How many code points of a message the rail preview keeps. */
export const PREVIEW_MAX_CHARS = 120;

/**
 * The open Turn's execution, for a `working` item (#2697 D3, D4).
 *
 * `turnId` and `taskId` are different ids. `turnId` is K8's Turn, stable for the Turn's life, and is what `thread.cancel`
 * takes. `taskId` is the server task of the Turn's current execution generation (K8 derives it from the Turn id and the
 * generation), and is what `activity.card`, `activity.approve` and `activity.reject` take. K8 starts a new generation,
 * with a new task id, when it runs the Turn again, so the renderer reads `taskId` from the latest view and never derives
 * or keeps it.
 */
export interface WorkingTask {
  readonly taskId: string;
  /** The device the task runs on (`settings.device` names this one). */
  readonly deviceId: string;
  /** When the server created the task, epoch ms. Absent until the task is offered. */
  readonly startedAt?: number;
  /** The task's pending approvals one can decide inline; the same items its activity card counts as pending. */
  readonly approvals: readonly InlineApproval[];
}

export type Question = CollaborationState['questions'][string];

/** A live reply suffix from `tasks.messageDraft`. Display only; it is never written to the transcript. */
/** One live revision of a running Turn's draft, as a remote client receives it. */
export interface DraftUpdate {
  readonly botId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly draft: Draft;
}

export interface Draft {
  readonly text: string;
  readonly state: 'open' | 'overflow' | 'gap' | 'failed';
  readonly error?: string;
}

/** A Turn that ended without a visible reply, with the reason when an authority gave one. */
export interface TurnEnd {
  readonly turnId: string;
  /** `failed`, `cancelled`, `expired` and other K4 conclusions, or `no_reply` for a succeeded Turn that sent no reply. */
  readonly conclusion: string;
  readonly reason?: string;
  /** #1499 R2: the packaged Host refused a background Pi subagent or workflow. */
  readonly backgroundUnavailable?: true;
}

/**
 * The request of a Turn that no owner input of this thread wrote (ADR-057): a thread's opening request from the Bot
 * (`thread_open`), a forwarded message (`forward`, D4b), a routine run or a watch hit.
 */
export interface PromptItem {
  readonly kind: 'prompt';
  readonly key: string;
  readonly origin: 'thread_open' | 'thread_message' | 'thread_report' | 'forward' | 'routine' | 'watch';
  /** The request; for a forward, the quoted message. */
  readonly text: string;
  /** A forward: who wrote the quoted message, the thread it was in, and the forwarder's note. */
  readonly forward?: { readonly author: 'owner' | 'bot'; readonly from?: { readonly botId: string; readonly threadId: string; readonly title: string | null }; readonly note?: string };
  /** A `thread_report`: each thread's report in plain parts; `text` is then the summaries alone, never K8's framed request. */
  readonly reports?: readonly ThreadReportPart[];
  readonly folded: boolean;
}

export type ConversationItem =
  /**
   * `forwardable`: K8 still holds the message's Turn, so `thread.forward` can quote it; a Turn that K8 retained out of
   * its live state, or an input it never took, cannot be quoted (D4b). `reactions`: the Bot's emoji on this input
   * message, in K8's order (#2751, ADR-057 §7). `refused`: K8's code for an input it never took.
   */
  | { readonly kind: 'input'; readonly key: string; readonly text: string; readonly at: number; readonly folded: boolean; readonly forwardable: boolean; readonly reactions: readonly string[]; readonly refused?: string }
  /** `suggestion`: the owner's likely next message the reply ended with; the composer offers the last item's. */
  | { readonly kind: 'reply'; readonly key: string; readonly text: string; readonly at: number; readonly folded: boolean; readonly forwardable: boolean; readonly suggestion?: string }
  | PromptItem
  | { readonly kind: 'clear'; readonly key: string; readonly at: number }
  /** `gathered`: the data blocks the Turn has drawn so far, which show once it ended (ADR-0090); absent while none. */
  | ({ readonly kind: 'working'; readonly key: string; readonly turnId: string; readonly draft?: Draft; readonly blocked?: string; readonly gathered?: number }
    /** Present once K8 holds an execution for the Turn; see {@link WorkingTask}. */
    & Partial<WorkingTask>)
  | { readonly kind: 'ended'; readonly key: string; readonly folded: boolean; readonly end: TurnEnd }
  /** `closed`: its thread closed before an answer, so K8 takes none (ADR-057 D4a). */
  | {
    readonly kind: 'question';
    readonly key: string;
    readonly id: string;
    readonly question: Question['value'];
    /** Epoch ms when an unanswered expiring `single_choice` question auto-answers with `question.expires.default`. */
    readonly expiresAt?: number;
    readonly answer?: string;
    /** Who answered the question: the owner directly, or K8's expiry timer. */
    readonly answeredBy?: QuestionAnsweredBy;
    /** Epoch ms when the question was answered (owner or expiry; ADR-0082). */
    readonly answeredAt?: number;
    readonly closed?: true;
  }
  /**
   * The key is the widget's id. It stays the same when a `replaces` writes a new rev. `shown` says where it shows
   * (ADR-0090): only an action card or an inline block is a row of its own.
   */
  | (WidgetViewItem & { readonly shown: WidgetShown })
  /**
   * The threads one Turn started (threads the Bot opened from it, key `n<id>`), as one dispatch
   * receipt under that Turn's reply; a thread whose starting Turn is unknown is a receipt of its own after the last row.
   */
  | { readonly kind: 'threads'; readonly key: string; readonly folded: boolean; readonly threads: readonly ThreadSummary[] }
  /** `gathering`: its Turn still runs, so it shows once the Turn ended (ADR-0090); the progress line stands for it. */
  | (ReportViewItem & { readonly gathering?: true })
  | BriefItem
  | UpdateItem
  | PageItem
  /** A confirmation card the thread proposed (ADR-058, DESIGN.md §26): after the reply of its Turn. */
  | CardItem
  | ToolviewItem;

/**
 * One plugin tool result (`chat.toolview`, #3406): under its Turn's status row, before the Turn's widgets and reply. The
 * Host keeps the result by the stable slot ID it opened (`<plugin.id>/<slot.id>`), never by a renderer, and draws the
 * card from the binding active when the view is read: once a publish drops the binding, the same result shows as text.
 */
export interface ToolviewItem {
  readonly kind: 'toolview';
  readonly key: ToolviewKey;
  readonly slotBindingId: string;
  /** The plugin's name when the result came in, for the line above the text. */
  readonly source: string;
  /** The result as words: its text content, else its structured content as JSON; cut when long. */
  readonly text: string;
  /**
   * While the slot is active: the plugin's card, one leaf in a `Card`; `null` when the Host's leaf check or gen-ui
   * refused the result for it, so it shows its notice and the text. Absent when no active binding has this slot ID.
   */
  readonly card?: { readonly component: string; readonly surface: RendererReadEnvelope } | null;
  readonly folded: boolean;
}

/** `v` and the Host's count of kept plugin tool results, in decimal. */
export type ToolviewKey = `v${number}`;

/**
 * A Turn's brief (ADR-0090): the data blocks of an ended Turn whose model composed no report, two or more, as one page
 * that one chip in the conversation opens. Nothing is stored: the Host derives it from the Turn's widgets each time.
 */
export interface BriefItem {
  readonly kind: 'brief';
  readonly key: BriefKey;
  readonly turnId: string;
  /** Its blocks' keys in numeric order; each is a widget row of this view, `absorbed` into this brief. */
  readonly widgets: readonly WidgetItemId[];
  readonly folded: boolean;
}

/**
 * A Turn that updated reports of earlier Turns (ADR-0090 D6): a board's refresh. The reports change where they stand;
 * the Turn shows only this line, which names each and opens it. Nothing is stored: the Host derives it from the reports'
 * sources each time.
 */
export interface UpdateItem {
  readonly kind: 'update';
  readonly key: UpdateKey;
  readonly turnId: string;
  /** The reports it updated, in numeric order, with their current titles. */
  readonly reports: readonly { readonly key: ReportItemId; readonly title: string }[];
  readonly folded: boolean;
}

/**
 * One web page artifact (ADR-0070 D4): metadata only (`g<pageId>` key; `p` is taken by `PromptItem`).
 * Opening or saving any version goes through `shell.openPage` / `shell.savePage` -> `bot.pageFile`.
 */
export interface PageItem {
  readonly kind: 'page';
  readonly key: PageItemId;
  readonly pageId: number;
  readonly title: string;
  readonly version: number;
  readonly versions: readonly PageVersionSummary[];
  readonly folded: boolean;
}

/** An artifact as the Library lists it (#2733, ADR-0070 D4): a widget, report, or web page without transcript fold state. */
export type ArtifactItem = Omit<WidgetViewItem, 'folded'> | Omit<ReportViewItem, 'folded'> | Omit<PageItem, 'folded'>;

/** One thread of a Bot's Library: its K8 id and title (null for `main`, which the renderer names), its artifacts newest first. */
export interface LibraryThread {
  readonly threadId: string;
  readonly title: string | null;
  readonly artifacts: readonly ArtifactItem[];
}

/** A Bot's Library (`bot.library`, #2733): every thread that has an artifact, the thread with the newest one first. */
export interface BotLibrary {
  readonly botId: string;
  readonly threads: readonly LibraryThread[];
}

/** A stored widget as the view places it: its anchor base, its Turn, and the item without its fold state. */
export interface WidgetPlacement {
  readonly anchor: number;
  readonly turnId: string;
  readonly item: Omit<WidgetViewItem, 'folded'>;
}

/**
 * A stored report as the view places it: its anchor base, its Turn, the widget ids its sources cite, and the item
 * without its fold state.
 */
export interface ReportPlacement {
  readonly anchor: number;
  readonly turnId: string;
  readonly cites: readonly string[];
  readonly item: Omit<ReportViewItem, 'folded'>;
}

/** A stored web page artifact as the view places it: its anchor base and the item without its fold state. */
export interface PagePlacement {
  readonly anchor: number;
  readonly item: Omit<PageItem, 'folded'>;
}

/** A thread `thread.forward` can send a message of this thread to: an open thread of this Bot, or another Bot's `main`. */
export interface ForwardTarget {
  readonly botId: string;
  readonly threadId: string;
  readonly title: string | null;
}

/** One thread's conversation (`board.view`'s `thread`). */
export interface ThreadView {
  readonly botId: string;
  readonly threadId: string;
  readonly thread: ThreadSummary;
  readonly items: readonly ConversationItem[];
  /**
   * The thread's artifacts, newest first (#2733, DESIGN.md §29): the keys of its widget and report items in `items`,
   * folded ones too. The right panel's carousel reads them; the items stay in `items`.
   */
  readonly artifacts: readonly ArtifactKey[];
  /** The thread's Turns the composer may cancel: queued, processing or blocked, oldest first. */
  readonly cancellable: readonly string[];
  readonly forwardTargets: readonly ForwardTarget[];
}

const PI_BACKGROUND_UNAVAILABLE = 'pi_background_unavailable';

/** Past a reply: after the tasks its Turn handed out (0.2), before its confirmation cards (0.3). */
const ANSWER_SLOT = 0.25;

type Bots = CollaborationState['team']['bots'];

/** The open Turns of one Bot, oldest first: no conclusion yet. */
export function openTurns(turns: Record<string, Turn>, botId: string): Turn[] {
  return Object.values(turns).filter(turn => turn.botId === botId && turn.conclusion === undefined);
}

/** What the rail shows besides K8's state, by Bot id. */
export interface RailFacts {
  readonly previews: ReadonlyMap<string, BotPreview>;
  readonly pendingApprovals: ReadonlyMap<string, number>;
  readonly mainThreadIds: ReadonlyMap<string, string>;
  readonly activities: ReadonlyMap<string, BotActivity>;
}

/** The rail: every store Bot with the state K8 holds for it, its preview and its pending approval count. */
export function botViews(rows: readonly BotRow[], state: Pick<CollaborationState, 'turns' | 'questions'> & { team: { bots: Bots } }, facts: RailFacts): BotView[] {
  return rows.map(row => {
    const last = facts.previews.get(row.id);
    const activity = facts.activities.get(row.id);
    return {
      ...botState(row, state), ...(last === undefined ? {} : { last }), pendingApprovals: facts.pendingApprovals.get(row.id) ?? 0,
      mainThreadId: facts.mainThreadIds.get(row.id)!, ...(activity === undefined ? {} : { activity }),
    };
  });
}

/** A rail state, in priority order: the first that applies wins. */
function botState(row: BotRow, state: Pick<CollaborationState, 'turns' | 'questions'> & { team: { bots: Bots } }): Omit<BotView, 'last' | 'pendingApprovals' | 'mainThreadId' | 'activity'> {
  if (row.archived) return { ...row, state: 'archived' };
  const open = openTurns(state.turns, row.id);
  const stuck = open.find(turn => turn.status === 'blocked' || turn.held !== undefined || turn.profileFailure !== undefined);
  if (stuck) return { ...row, state: 'runtime_unavailable', reason: stuck.profileFailure?.reason ?? stuck.blockedReason ?? stuck.held! };
  const bot = state.team.bots[row.id];
  if (!bot || bot.readyRevision !== bot.revision) return { ...row, state: 'profile_updating' };
  const waiting = Object.values(state.questions).some(question => question.answer === undefined && state.turns[question.turnId]?.botId === row.id);
  if (waiting) return { ...row, state: 'waiting' };
  return { ...row, state: open.length > 0 ? 'working' : 'idle' };
}

/** Whether an ended Turn shows a status row: a succeeded Turn shows its reply or its question instead. */
export function showsEnd(record: TurnRecord, asked: ReadonlySet<string>): boolean {
  return !(record.projection.conclusion === 'succeeded' && (record.reply !== undefined || asked.has(record.turnId)));
}

const clip = (text: string): string => {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length <= PREVIEW_MAX_CHARS ? chars.join('') : `${chars.slice(0, PREVIEW_MAX_CHARS - 1).join('').trimEnd()}…`;
};

/**
 * A Bot's rail preview: its latest transcript entry, unless a Turn placed after it ended with a status row whose end
 * time is known (`ended`, the last such Turn in conversation order).
 */
export function botPreview(entry: TranscriptEntry | undefined, ended: { readonly conclusion: string; readonly at: number } | undefined): BotPreview | undefined {
  if (ended) return { kind: 'ended', conclusion: ended.conclusion, at: ended.at };
  if (!entry) return undefined;
  if (entry.kind === 'clear') return { kind: 'clear', at: entry.at };
  const text = entry.kind === 'reply' ? splitReply(entry.text).text : entry.text;
  return { kind: entry.kind, text: clip(text), at: entry.at };
}

/** How an ended Turn shows. `taskReason` is the server's display reason of the Turn's task terminal, when it has one. */
export function turnEnd(record: TurnRecord, taskReason: string | undefined): TurnEnd {
  const { projection } = record;
  const reason = projection.reason ?? projection.profileFailure?.reason ?? projection.blockedReason ?? taskReason;
  const conclusion = projection.conclusion === 'succeeded' ? 'no_reply' : projection.conclusion!;
  return {
    turnId: record.turnId, conclusion, ...(reason === undefined ? {} : { reason }),
    ...(reason?.startsWith(PI_BACKGROUND_UNAVAILABLE) ? { backgroundUnavailable: true as const } : {}),
  };
}

/** One thread's rows. Each list holds only the thread's own: the caller filters by the Turn's K8 thread. */
export interface ConversationSources {
  readonly entries: readonly TranscriptEntry[];
  /** The store's Turn records of the Bot (ended Turns: K8 publishes a `bot-turn:` projection at the end). */
  readonly ended: readonly TurnRecord[];
  /** K8's open Turns of the Bot. */
  readonly open: readonly Turn[];
  /** K8's questions whose Turn belongs to the Bot. */
  readonly questions: readonly Question[];
  /** The store's widgets of the Bot, in the order of their numeric ids. */
  readonly widgets: readonly WidgetPlacement[];
  /** The store's reports of the Bot, in the order of their numeric ids. */
  readonly reports: readonly ReportPlacement[];
  /** The store's web page artifacts of this thread, in the order of their numeric ids. */
  readonly pages?: readonly PagePlacement[];
  readonly drafts: ReadonlyMap<string, Draft>;
  /** Server display reasons of ended Turns' tasks, by Turn id. */
  readonly taskReasons: ReadonlyMap<string, string>;
  /** The executions of open Turns, by Turn id. */
  readonly tasks: ReadonlyMap<string, WorkingTask>;
  /** The threads this thread started. */
  readonly cards: readonly ThreadCardRef[];
  /** The thread's confirmation cards, each with the Turn that proposed it. */
  readonly confirmations: readonly { readonly turnId: string; readonly item: Omit<CardItem, 'folded'> }[];
  /** The requests of the thread's Turns that no owner input of the thread wrote, by Turn id. */
  readonly prompts: ReadonlyMap<string, Omit<PromptItem, 'key' | 'folded'>>;
  readonly forwardTargets: readonly ForwardTarget[];
  /** The Turns K8's live state holds: only their messages can be forwarded or still hold K8 Bot reactions. */
  readonly liveTurns: ReadonlySet<string>;
  /** K8's Bot reactions on live human input messages, keyed by `reactionMessageKey(ref)` (#2751). */
  readonly reactions?: ReadonlyMap<string, readonly string[]>;
  /** Hidden background root input action ids whose input rows are omitted from the conversation view. */
  readonly hiddenActionIds?: ReadonlySet<string>;
  /** Hidden background root Turn ids whose input, reply, working, ended and prompt rows are omitted (`ask_user` questions stay visible). */
  readonly hiddenTurnIds?: ReadonlySet<string>;
  /** The plugin tool results of the thread's Turns, each Turn's in the order they came in. */
  readonly toolviews?: readonly { readonly turnId: string; readonly item: Omit<ToolviewItem, 'folded'> }[];
}

/** Past a Turn's status row and before its widgets: the results of the tools it called come first. */
const TOOLVIEW_SLOT = ARTIFACT_SLOT.widget / 2;

/**
 * One thread's transcript in commit order with each Turn's status at its place: after the input it answers, else at
 * the store position of its record, else at the end. A widget follows the status row at its stored anchor, a report
 * follows the widgets at its anchor, before a question or a reply; the threads a Turn started follow its reply, and a
 * confirmation card follows them. Rows above
 * the latest clear are folded, never dropped: a widget or report folds by its anchor, so one that an earlier input's
 * Turn adds after the clear starts folded.
 */
export function conversationItems(thread: ThreadSummary, sources: ConversationSources): ThreadView {
  const inputSeq = new Map<string, number>();
  for (const entry of sources.entries) if (entry.kind === 'input' && entry.turnId !== undefined) inputSeq.set(entry.turnId, entry.seq);
  const epoch = sources.entries.reduce((last, entry) => entry.kind === 'clear' ? entry.seq : last, 0);
  const placed: Array<{ at: number; item: ConversationItem }> = [];
  const hiddenActions = sources.hiddenActionIds;
  const hiddenTurns = sources.hiddenTurnIds;
  for (const entry of sources.entries) {
    const folded = entry.seq < epoch;
    if (entry.kind === 'input') {
      if (hiddenActions?.has(entry.actionId) || (entry.turnId !== undefined && hiddenTurns?.has(entry.turnId))) continue;
      const live = entry.turnId !== undefined && sources.liveTurns.has(entry.turnId);
      placed.push({ at: entry.seq, item: {
        kind: 'input', key: `e${entry.seq}`, text: entry.text, at: entry.at, folded,
        forwardable: live,
        reactions: live ? (sources.reactions?.get(reactionMessageKey({ turnId: entry.turnId!, inputId: entry.turnId! })) ?? []) : [],
        ...(entry.refused === undefined ? {} : { refused: entry.refused }),
      } });
    } else if (entry.kind === 'reply') {
      if (hiddenTurns?.has(entry.turnId)) continue;
      const live = sources.liveTurns.has(entry.turnId);
      const { text, suggestion } = splitReply(entry.text);
      placed.push({ at: entry.seq, item: {
        kind: 'reply', key: `e${entry.seq}`, text, at: entry.at, folded,
        forwardable: live, ...(suggestion === undefined ? {} : { suggestion }),
      } });
    }
    else placed.push({ at: entry.seq, item: { kind: 'clear', key: `e${entry.seq}`, at: entry.at } });
  }
  // A status row sits just after its anchor entry, before the next one.
  const after = (seq: number) => seq + 0.5;
  const asked = new Set(sources.questions.map(question => question.turnId));
  for (const record of sources.ended) {
    if (hiddenTurns?.has(record.turnId) || !showsEnd(record, asked)) continue;
    const seq = inputSeq.get(record.turnId) ?? record.seq;
    placed.push({ at: after(seq), item: { kind: 'ended', key: `t${record.turnId}`, folded: seq < epoch, end: turnEnd(record, sources.taskReasons.get(record.turnId)) } });
  }
  const presentation = present(
    sources.widgets.map(({ turnId, item }) => ({
      key: item.key, turnId, asksOwner: Object.keys(item.actions).length > 0, figure: item.figure !== undefined,
    })),
    sources.reports.map(({ turnId, cites, item }) => ({ key: item.key, turnId, cites })),
    new Set(sources.open.map(turn => turn.id)),
  );
  const visibleOpen = hiddenTurns ? sources.open.filter(turn => !hiddenTurns.has(turn.id)) : sources.open;
  for (const turn of visibleOpen) {
    const draft = sources.drafts.get(turn.id);
    const blocked = turn.profileFailure?.reason ?? turn.blockedReason ?? turn.held;
    const task = sources.tasks.get(turn.id);
    const gathered = presentation.gathered.get(turn.id);
    placed.push({ at: after(inputSeq.get(turn.id) ?? Number.MAX_SAFE_INTEGER), item: {
      kind: 'working', key: `t${turn.id}`, turnId: turn.id, ...(draft ? { draft } : {}), ...(blocked === undefined ? {} : { blocked }),
      ...(gathered === undefined ? {} : { gathered }), ...task,
    } });
  }
  const turnSeq = new Map(sources.ended.map(record => [record.turnId, inputSeq.get(record.turnId) ?? record.seq]));
  // A prompt precedes its Turn's status row.
  for (const [turnId, prompt] of sources.prompts) {
    if (hiddenTurns?.has(turnId)) continue;
    const seq = turnSeq.get(turnId);
    placed.push({ at: after(seq ?? Number.MAX_SAFE_INTEGER) - 0.25, item: { ...prompt, key: `p${turnId}`, folded: seq !== undefined && seq < epoch } });
  }
  for (const question of sources.questions) {
    placed.push({ at: after(turnSeq.get(question.turnId) ?? Number.MAX_SAFE_INTEGER) + 0.25, item: {
      kind: 'question', key: `q${question.id}`, id: question.id, question: question.value,
      ...(question.expiresAt === undefined ? {} : { expiresAt: question.expiresAt }),
      ...(question.answer === undefined ? {} : { answer: question.answer }),
      ...(question.answeredBy === undefined ? {} : { answeredBy: question.answeredBy }),
      ...(question.answeredAt === undefined ? {} : { answeredAt: question.answeredAt }),
      ...(question.closed && question.answer === undefined ? { closed: true as const } : {}),
    } });
  }
  // The sort is stable, so one Turn's tool results keep the order they came in.
  for (const { turnId, item } of sources.toolviews ?? []) {
    if (hiddenTurns?.has(turnId)) continue;
    const seq = inputSeq.get(turnId) ?? turnSeq.get(turnId);
    placed.push({ at: after(seq ?? Number.MAX_SAFE_INTEGER) + TOOLVIEW_SLOT, item: { ...item, folded: seq !== undefined && seq < epoch } });
  }
  const replySeq = new Map<string, number>();
  for (const entry of sources.entries) if (entry.kind === 'reply') replySeq.set(entry.turnId, entry.seq);
  // An ended Turn's one object (an inline block, its report, its brief) follows its reply, after the tasks it handed out
  // and before its confirmation cards (ADR-0090); without a reply it stays at its anchor.
  const answer = (turnId: string, anchor: number, slot: number) => {
    const reply = replySeq.get(turnId);
    return reply === undefined ? after(anchor) + slot : after(reply) + ANSWER_SLOT;
  };
  // The sort is stable, so widgets at one anchor keep their numeric order.
  for (const { anchor, turnId, item } of sources.widgets) {
    const shown = presentation.widgets.get(item.key)!;
    const at = shown.as === 'inline' || shown.as === 'figure'
      ? answer(turnId, anchor, ARTIFACT_SLOT.widget)
      : after(anchor) + ARTIFACT_SLOT.widget;
    placed.push({ at, item: { ...item, shown, folded: anchor < epoch } });
  }
  // The tasks a Turn handed out hang under its reply (owner 2026-12-12), else under the Turn's other rows.
  const receipts = new Map<string, { seq: number | undefined; threads: ThreadSummary[] }>();
  for (const card of sources.cards) {
    const key = card.anchorTurnId === undefined ? card.key : `s${card.anchorTurnId}`;
    const seq = card.anchorTurnId === undefined
      ? undefined
      : replySeq.get(card.anchorTurnId) ?? turnSeq.get(card.anchorTurnId) ?? inputSeq.get(card.anchorTurnId);
    const receipt = receipts.get(key);
    if (receipt === undefined) receipts.set(key, { seq, threads: [card.thread] });
    else receipt.threads.push(card.thread);
  }
  for (const [key, { seq, threads }] of receipts) {
    placed.push({ at: after(seq ?? Number.MAX_SAFE_INTEGER) + 0.2, item: { kind: 'threads', key, folded: seq !== undefined && seq < epoch, threads } });
  }
  // A confirmation card follows the reply of the Turn that proposed it (and its tasks), else that Turn's other rows.
  for (const { turnId, item } of sources.confirmations) {
    const seq = replySeq.get(turnId) ?? turnSeq.get(turnId) ?? inputSeq.get(turnId);
    placed.push({ at: after(seq ?? Number.MAX_SAFE_INTEGER) + 0.3, item: { ...item, folded: seq !== undefined && seq < epoch } });
  }
  // A report follows every widget of its Turn (ADR-056 D5); once its Turn ended, it follows the Turn's reply (ADR-0090).
  for (const { anchor, turnId, item } of sources.reports) {
    const gathering = presentation.gatheringReports.has(item.key);
    placed.push({
      at: gathering ? after(anchor) + ARTIFACT_SLOT.report : answer(turnId, anchor, ARTIFACT_SLOT.report),
      item: { ...item, ...(gathering ? { gathering: true as const } : {}), folded: anchor < epoch },
    });
  }
  const anchorOf = new Map(sources.widgets.map(({ anchor, item }) => [item.key, anchor]));
  for (const brief of presentation.briefs) {
    const anchor = anchorOf.get(brief.widgets[0]!)!;
    placed.push({
      at: answer(brief.turnId, anchor, ARTIFACT_SLOT.report),
      item: { kind: 'brief', key: brief.key, turnId: brief.turnId, widgets: brief.widgets, folded: anchor < epoch },
    });
  }
  const titleOf = new Map(sources.reports.map(({ item }) => [item.key, item.title]));
  const firstAnchor = new Map<string, number>();
  for (const { anchor, turnId } of sources.widgets) if (!firstAnchor.has(turnId)) firstAnchor.set(turnId, anchor);
  for (const update of presentation.updates) {
    const anchor = firstAnchor.get(update.turnId)!;
    placed.push({
      at: answer(update.turnId, anchor, ARTIFACT_SLOT.report),
      item: {
        kind: 'update', key: update.key, turnId: update.turnId, folded: anchor < epoch,
        reports: update.reports.map(key => ({ key, title: titleOf.get(key)! })),
      },
    });
  }
  const pages = sources.pages ?? [];
  // A web page artifact follows widgets and reports of its Turn and precedes thread cards, question and reply (ADR-0070 D4).
  for (const { anchor, item } of pages) {
    placed.push({ at: after(anchor) + ARTIFACT_SLOT.page, item: { ...item, folded: anchor < epoch } });
  }
  return {
    botId: thread.botId,
    threadId: thread.id,
    thread,
    items: placed.sort((a, b) => a.at - b.at).map(row => row.item),
    artifacts: newestFirst([
      ...sources.widgets.map(({ anchor, item }) => ({ anchor, key: item.key })),
      ...sources.reports.map(({ anchor, item }) => ({ anchor, key: item.key })),
      ...pages.map(({ anchor, item }) => ({ anchor, key: item.key })),
    ]).map(artifact => artifact.key),
    cancellable: visibleOpen.map(turn => turn.id),
    forwardTargets: sources.forwardTargets,
  };
}
