/**
 * What the window shows of a Bot, a chat and the Library: the types of `board.view` and `bot.library`. The Host makes
 * them from the rows of the package and from its own store at each read.
 */
import type { PageItemId, PageVersionSummary } from '../../pages/types.ts';
import type { WidgetItemId } from '../../widgets/spec.ts';
import type { ReportViewItem, WidgetViewItem } from '../genui/wire.ts';
import type { BotRow, ReportItemId } from '../store/types.ts';
import type { ArtifactKey } from '../threads/artifacts.ts';
import type { BotActivity, ThreadStatus, ThreadSummary, TurnConclusion } from '../threads/project.ts';
import type { CardItem, ToolApprovalView } from './card-types.ts';
import type { BriefKey, UpdateKey, WidgetShown } from './presentation.ts';

export type { ToolApprovalView };
export type { BriefKey, UpdateKey, WidgetShown } from './presentation.ts';
export type {
  BotSubject, CardFailureCode, CardItem, CardLabelledId, CardPhase, CardSubject, ExtensionCardField, ExtensionCardReportRef,
  ExtensionCardRisk, ExtensionCardSubject, PluginInstallSubject, RemoteSetupSubject, RuleProposalSubject, UnknownCardSubject, WatchSubject,
} from './card-types.ts';

/**
 * The first that holds in this order wins. `runtime_unavailable`: the next turn of the Bot cannot start until somebody
 * acts. `profile_updating`: the Bot is in the store and not in the Host yet. `waiting`: it has asked the owner something.
 */
export type BotState = 'archived' | 'runtime_unavailable' | 'profile_updating' | 'waiting' | 'working' | 'idle';

/**
 * The last thing in the main chat of a Bot, for the rail. `text` has single spaces, is at most {@link PREVIEW_MAX_CHARS}
 * characters (code points) long and ends in `…` when it was cut. `at` is epoch ms.
 */
export type BotPreview =
  | { readonly kind: 'input' | 'reply'; readonly text: string; readonly at: number }
  | { readonly kind: 'clear'; readonly at: number }
  | { readonly kind: 'ended'; readonly conclusion: TurnConclusion; readonly at: number };

export interface BotView extends BotRow {
  readonly state: BotState;
  /** Only with `runtime_unavailable`: the code of the block. */
  readonly reason?: string;
  /** Absent while the chat is empty. */
  readonly last?: BotPreview;
  /** How many tools the running agents of the Bot ask about now. The badge of the rail and the tray show it. */
  readonly pendingApprovals: number;
  /** The thread that opens when the owner chooses the Bot. */
  readonly mainThreadId: string;
  /** Absent while no thread works, waits or needs the owner. */
  readonly activity?: BotActivity;
}

export const PREVIEW_MAX_CHARS = 120;

/** The run of a turn that works now. */
export interface WorkingTask {
  /**
   * The attempt of the run, which the `activity.*` methods take. A turn can get another one, so read it from the newest
   * view. `thread.cancel` takes the id of the turn.
   */
  readonly taskId: string;
  readonly deviceId: string;
  /** When the device took the run, epoch ms. Absent until then. */
  readonly startedAt?: number;
  /** What the agent asks about now. The activity card shows the same ones. */
  readonly approvals: readonly ToolApprovalView[];
}

/** What a Bot asked the owner. */
export type QuestionValue =
  | { readonly question: string; readonly answerKind: 'text' }
  | {
    readonly question: string;
    readonly answerKind: 'single_choice';
    readonly options: readonly { readonly id: string; readonly label: string; readonly consequence?: string }[];
    /** The id of the option that the Bot would take. */
    readonly recommended: string;
    readonly undoable: boolean;
    /** After `minutes` without an answer the option with the id `default` holds. */
    readonly expires?: { readonly minutes: number; readonly default: string };
  };

/** The answer that a running turn writes now, for a window or a phone that shows it before the turn ends. */
export interface DraftUpdate {
  readonly botId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly draft: Draft;
}

/** `overflow`: the text is too long to show it live. `gap`: a part of it is missing. The answer itself is complete in both cases. */
export interface Draft {
  readonly text: string;
  readonly state: 'open' | 'overflow' | 'gap' | 'failed';
  readonly error?: string;
}

/** A turn that ended without an answer. */
export interface TurnEnd {
  readonly turnId: string;
  /** `no_reply`: it worked and said nothing. */
  readonly conclusion: TurnConclusion;
  /** What the runtime says about a run that failed, or the code with which the computer declined it. */
  readonly reason?: string;
  /** The runtime could not work in the background. */
  readonly backgroundUnavailable?: true;
}

/** What one thread told the main thread: which one, where it stands and what it answered. */
export interface ThreadReportPart {
  readonly threadId: string;
  readonly title: string;
  readonly status: ThreadStatus;
  readonly summary: string;
}

/**
 * What a turn answers when it is not a message that the owner wrote in this thread: a task from another thread, what
 * other threads report, a message that the owner sent along, a routine or a watch.
 */
export interface PromptItem {
  readonly kind: 'prompt';
  readonly key: string;
  readonly origin: 'thread_open' | 'thread_message' | 'thread_report' | 'forward' | 'routine' | 'watch';
  /** For a forward, the words that were sent along. For reports, the summaries. */
  readonly text: string;
  /** Only for a forward: who said the words, where, and what the owner wrote with them. */
  readonly forward?: { readonly author: 'owner' | 'bot'; readonly from?: { readonly botId: string; readonly threadId: string; readonly title: string | null }; readonly note?: string };
  readonly reports?: readonly ThreadReportPart[];
  readonly folded: boolean;
}

/**
 * One row of a chat. `folded`: it stands above the last clear. The window gives a key back as it is and never reads it:
 *
 * - `i<turn>/<n>` a message of the owner, `a<turn>` an answer, `p<turn>` a prompt, `t<turn>` a turn that works or ended
 * - `q<question>`, `k<card>`, `s<turn>` or `n<thread>` started threads, `c` the clear
 * - `w<n>`, `r<n>`, `g<n>` a widget, a report and a page, `b<turn>` a brief, `u<turn>` an update
 */
export type ConversationItem =
  /**
   * A message of the owner. `forwardable`: `thread.forward` can send it along. `reactions`: the emoji of the Bot on it.
   * A message that the Host refused is not in the chat: `thread.send` fails with the reason.
   */
  | { readonly kind: 'input'; readonly key: string; readonly text: string; readonly at: number; readonly folded: boolean; readonly forwardable: boolean; readonly reactions: readonly string[] }
  /** `suggestions`: the owner's likely next messages the reply ended with; the composer offers the last reply's. */
  | { readonly kind: 'reply'; readonly key: string; readonly text: string; readonly at: number; readonly folded: boolean; readonly forwardable: boolean; readonly suggestions?: readonly string[] }
  | PromptItem
  /** Where the owner cleared the context. Only the last one is in the chat. */
  | { readonly kind: 'clear'; readonly key: string; readonly at: number }
  /**
   * A turn that waits or runs. `blocked`: the code of what keeps it from starting. `gathered`: how many data blocks it
   * has drawn so far; they show when it ended.
   */
  | ({ readonly kind: 'working'; readonly key: string; readonly turnId: string; readonly draft?: Draft; readonly blocked?: string; readonly gathered?: number }
    /** Present once the turn has a run. */
    & Partial<WorkingTask>)
  | { readonly kind: 'ended'; readonly key: string; readonly folded: boolean; readonly end: TurnEnd }
  /** `closed`: the thread closed first, and nobody can answer any more. */
  | {
    readonly kind: 'question';
    readonly key: string;
    readonly id: string;
    readonly question: QuestionValue;
    /** When the question answers itself with `question.expires.default`, epoch ms. */
    readonly expiresAt?: number;
    /** The text, or the id of the option. */
    readonly answer?: string;
    /** `expiry`: nobody answered in time, and the default holds. */
    readonly answeredBy?: 'owner' | 'expiry';
    /** Epoch ms. */
    readonly answeredAt?: number;
    readonly closed?: true;
  }
  /**
   * The key is the id of the widget. It stays the same when a turn replaces the widget. `shown` says where it shows:
   * only an action card or an inline block is a row of its own.
   */
  | (WidgetViewItem & { readonly shown: WidgetShown })
  /** The threads that a turn started, under its answer. When nobody knows the turn, a thread stands alone after the last row. */
  | { readonly kind: 'threads'; readonly key: string; readonly folded: boolean; readonly threads: readonly ThreadSummary[] }
  /** `gathering`: its turn still runs, so it shows when the turn ended. */
  | (ReportViewItem & { readonly gathering?: true })
  | BriefItem
  | UpdateItem
  | PageItem
  /** After the answer of the turn that asked. */
  | CardItem;

/**
 * A Turn's brief: the data blocks of an ended Turn whose model composed no report, two or more, as one page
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
 * A Turn that updated reports of earlier Turns: a board's refresh. The reports change where they stand;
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
 * One web page artifact: metadata only (`g<pageId>` key; `p` is taken by `PromptItem`).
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

/** An artifact as the Library lists it: a widget, report, or web page without transcript fold state. */
export type ArtifactItem = Omit<WidgetViewItem, 'folded'> | Omit<ReportViewItem, 'folded'> | Omit<PageItem, 'folded'>;

/** The artifacts of one thread, the newest first. `title` is null for the main thread, which the window names. */
export interface LibraryThread {
  readonly threadId: string;
  readonly title: string | null;
  readonly artifacts: readonly ArtifactItem[];
}

/** A Bot's Library (`bot.library`): every thread that has an artifact, the thread with the newest one first. */
export interface BotLibrary {
  readonly botId: string;
  readonly threads: readonly LibraryThread[];
}

/** Where `thread.forward` can send a message of this thread: an open thread of the Bot, or the main chat of another one. */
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
   * The keys of the widgets, reports and pages in `items`, the newest first, folded ones too. The right panel goes
   * through them in this order.
   */
  readonly artifacts: readonly ArtifactKey[];
  /** The turns that `thread.cancel` can stop, in the order in which they were asked. */
  readonly cancellable: readonly string[];
  readonly forwardTargets: readonly ForwardTarget[];
}
