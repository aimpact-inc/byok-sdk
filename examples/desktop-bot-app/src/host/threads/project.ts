/**
 * The threads as the window shows them. The status comes from `threadStatus` of the package; the board
 * (`bots/board.ts`) turns it into the types of this file, which are also the types of the bridge.
 */
import type { TodoProgress } from '../activity/cards.ts';
import type { CardActivity, ToolApprovalView, Undoability } from '../conversation/card-types.ts';

export type { TodoProgress };

/**
 * Where a thread comes from. `owner`: the owner opened it, or a channel topic or a check did for him. `bot`: a Bot
 * opened it from another thread.
 */
export type ThreadOrigin = 'main' | 'owner' | 'bot' | 'routine';

/** In the order of the groups (DESIGN.md §23). `working` also stands for an approved action that runs. */
export const THREAD_STATUSES = ['needs_you', 'working', 'ready_for_review', 'waiting', 'idle', 'resolved'] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

/**
 * How a turn ended that has no answer.
 * - `no_reply`: it worked and said nothing.
 * - `failed`: the run failed.
 * - `declined`: this computer did not take the task, also not the second time.
 * - `expired`: no device took it in time.
 * - `no_result`: the result is lost.
 * - `quota`: the model has used up its quota.
 * - `cancelled`: the owner stopped it.
 * - `superseded`: a newer event took its place before it started.
 */
export type TurnConclusion = 'no_reply' | 'failed' | 'declined' | 'expired' | 'no_result' | 'quota' | 'cancelled' | 'superseded';

/** Why a thread has its status. Absent when the status says it all. */
export type ThreadReason =
  /** The first open question of the thread. `thread.act` answers it with the item key `q<question id>`. */
  | { readonly kind: 'question'; readonly questionId: string; readonly question: string; readonly choice?: QuestionChoice }
  /** The first card that waits for the owner. `thread.decideCard` decides it. */
  | { readonly kind: 'card'; readonly cardId: string; readonly summary: string; readonly undoability: Undoability }
  /** An approved card runs: what it does and where. */
  | ({ readonly kind: 'action' } & CardActivity)
  /** The next turn cannot start until somebody acts: the budget is used up, or no model can take it. */
  | { readonly kind: 'blocked'; readonly code: string }
  /** The last turn failed. Only `failed` has the class and the words of the runtime. */
  | {
    readonly kind: 'failed';
    readonly turnId: string;
    readonly conclusion: Extract<TurnConclusion, 'failed' | 'declined' | 'expired' | 'no_result'>;
    readonly failureClass?: string;
    readonly reason?: string;
  }
  /** The running agent asks whether it may use a tool. `taskId` is for `activity.approve`. */
  | { readonly kind: 'tool_approval'; readonly taskId: string; readonly approvalId: string }
  /** The model has used up its quota. `resetsAt` is ISO 8601, and absent when the vendor did not say it. */
  | {
    readonly kind: 'provider_exhausted';
    readonly turnId?: string;
    readonly provider?: string;
    readonly resetsAt?: string;
    readonly scope?: 'account' | 'model' | 'unknown';
  }
  /** All places are taken: those of the Bot, or those of this computer. A Bot whose memory is in use counts as `bot`. */
  | { readonly kind: 'concurrency_full'; readonly turnId: string; readonly scope: 'bot' | 'device' }
  /** The next turn waits for its time. */
  | { readonly kind: 'queued' }
  /** When the routine of the thread runs next, epoch ms. */
  | { readonly kind: 'scheduled'; readonly nextRunAt: number };

/** The options of a question with one choice. */
export interface QuestionChoice {
  readonly options: readonly { readonly id: string; readonly label: string; readonly consequence?: string }[];
  readonly recommended: string;
  /** Whether the owner can take the choice back later. */
  readonly undoable: boolean;
  /** When the question answers itself with `default`, epoch ms. */
  readonly expiresAt?: number;
  readonly default?: string;
}

/** A tool approval with the task that `activity.approve` and `activity.reject` take: the attempt of the running turn. */
export interface ThreadApproval extends ToolApprovalView {
  readonly taskId: string;
}

/** The model that the owner picked for the thread could not take work, so it got another one. */
export interface ThreadProviderFallback {
  readonly picked: string;
  readonly reason: 'reauth_required' | 'unavailable' | 'provider_exhausted';
}

/** The last run did not go on in the session of the runs before it, so the agent does not remember them by itself. */
export interface ThreadSessionReset {
  readonly turnId?: string;
  readonly reason:
    | 'cleared' | 'retarget' | 'device_changed' | 'reopen' | 'resume_failed' | 'runtime_changed' | 'account_changed' | 'opening_changed';
}

/** Files in the memory of the Bot that a turn changed although it may only read them. */
export interface ThreadMemoryWarning {
  readonly turnId: string;
  readonly paths: readonly string[];
}

/** One thread as the board, the Threads tab, the header of a thread and a thread card show it. */
export interface ThreadSummary {
  /** The window gives it back as it is and never reads it. */
  readonly id: string;
  readonly botId: string;
  readonly origin: ThreadOrigin;
  /** Null for the main thread, which the window names. */
  readonly title: string | null;
  readonly state: 'open' | 'closed';
  readonly status: ThreadStatus;
  readonly reason?: ThreadReason;
  /** What the Bot says about where its work stands. Only when there is no reason. */
  readonly note?: string;
  /** The model of the thread. Absent for a main thread. */
  readonly provider?: string;
  /** Why the Bot took this model, in its words. */
  readonly providerReason?: string;
  readonly providerFallback?: ThreadProviderFallback;
  /** The main thread has an answer that the owner has not seen. */
  readonly unread?: true;
  readonly memoryWarning?: ThreadMemoryWarning;
  readonly sessionReset?: ThreadSessionReset;
  /** The thread waits until another Bot has finished with the desktop or the browser. */
  readonly desktopQueueReason?: string;
  /** The thread in which the Bot opened this one. */
  readonly parent?: { readonly threadId: string; readonly title: string | null };
  /** The tools that the running agent asks about now. They stand beside the status. */
  readonly approvals: readonly ThreadApproval[];
  /** The to-do list of the running turn, or else of the last one. A turn that has written none shows none. */
  readonly progress?: TodoProgress;
  /** Only with `ready_for_review`: when the turn with the result ended, epoch ms. Another result has a greater number. */
  readonly reviewSeq?: number;
  /** When something was last said or done in the thread, epoch ms. */
  readonly at: number;
}

/** The threads of one status, only when there are some. `total` also counts those after the first {@link GROUP_LIMIT}. */
export interface ThreadGroup {
  readonly status: ThreadStatus;
  readonly threads: readonly ThreadSummary[];
  readonly total: number;
}

/** What a Bot does now, for the header of its chat: a thread that works, else one that needs the owner, else one that waits. */
export interface BotActivity {
  readonly status: 'working' | 'needs_you' | 'waiting';
  readonly threadId: string;
  readonly title: string | null;
  readonly progress?: TodoProgress;
}

/** A group lists at most this many threads. */
export const GROUP_LIMIT = 50;

const recent = (a: ThreadSummary, b: ThreadSummary): number =>
  b.at - a.at || (a.origin === b.origin ? a.id.localeCompare(b.id) : a.origin === 'main' ? -1 : b.origin === 'main' ? 1 : a.id.localeCompare(b.id));

/** The groups in the order of {@link THREAD_STATUSES}, each with the newest thread first. `omitIdle` leaves the idle threads out. */
export function groupThreads(threads: readonly ThreadSummary[], options: { readonly omitIdle?: boolean } = {}): ThreadGroup[] {
  return THREAD_STATUSES.flatMap(status => {
    if (options.omitIdle && status === 'idle') return [];
    const members = threads.filter(thread => thread.status === status).sort(recent);
    return members.length === 0 ? [] : [{ status, threads: members.slice(0, GROUP_LIMIT), total: members.length }];
  });
}

/** What a Bot does now, of its threads. */
export function activityOf(threads: readonly ThreadSummary[]): BotActivity | undefined {
  for (const status of ['working', 'needs_you', 'waiting'] as const) {
    const thread = threads.filter(candidate => candidate.status === status).sort(recent)[0];
    if (thread) return { status, threadId: thread.id, title: thread.title, ...(thread.progress === undefined ? {} : { progress: thread.progress }) };
  }
  return undefined;
}
