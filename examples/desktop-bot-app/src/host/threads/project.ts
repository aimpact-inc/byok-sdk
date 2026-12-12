/**
 * The Host's thread projection (#2712, ADR-057). K8 holds every thread as a `Thread` record and is the one authority of
 * its status: each status here is K8's `threadStatus` over `threadFacts` of one ledger snapshot (D6, D11). This file
 * only maps K8's structural reason to the words the renderer needs (a question's text, a thread's title) and adds facts
 * that are not a status: the thread's time, the delegating Bot, the thread it was opened from, and the pending tool
 * approvals of its running work.
 */
import { botRoutines, threadFacts, turnIntentKey, type CollaborationState, type Thread, type Turn, type WatchFacts } from '@byok-sdk/bot-collaboration/host-kit';
import {
  delegationThreadId, threadStatus, type ThreadFacts, type ThreadMemoryWarning, type ThreadSessionReset,
  type ThreadStatus as K8ThreadStatus, type ThreadStatusReason,
} from '@byok-sdk/bot-collaboration/rules';
import type { LedgerState } from '@byok-sdk/server/execution-core';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import type { TodoProgress } from '@byok-sdk/server';
import type { BotRow, TurnRecord } from '../store/types.ts';
import type { CardActivity } from '../conversation/card-types.ts';
import type { InlineApproval, Undoability } from '../task-links.ts';

export type { TodoProgress };

export type ThreadOrigin = Thread['origin'];

/** K8's statuses, in the order the groups show (DESIGN.md §23). K8's own order is its priority order. */
export const THREAD_STATUSES = ['needs_you', 'working', 'ready_for_review', 'waiting', 'idle', 'resolved'] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

/** What a queued thread waits behind in the Bot's one writer queue: another thread's work, a dream, or nothing named. */
export type QueueLead = { readonly kind: 'thread'; readonly threadId: string; readonly title: string | null } | { readonly kind: 'dream' };

/**
 * K8's structural reason, with the words it names. `running`, `reply` and `closed` need none: the status says it all.
 */
export type ThreadReason =
  /**
   * An unanswered `ask_user` of the thread: the first one, which the owner can answer where it shows with `thread.act`
   * (item key `q<questionId>`). A single choice names its options and the one the Bot recommends.
   */
  | { readonly kind: 'question'; readonly questionId: string; readonly question: string; readonly choice?: QuestionChoice }
  /** A pending confirmation card of the thread: the first one, which `thread.decideCard` confirms or rejects. */
  | { readonly kind: 'card'; readonly cardId: string; readonly summary: string; readonly undoability: Undoability }
  /** A confirmed card of the thread runs (ADR-058 D2): what it does and where. */
  | ({ readonly kind: 'action' } & CardActivity)
  /** A Turn that could not run, with K8's blocked code or admission reason. */
  | { readonly kind: 'blocked'; readonly code: string }
  /** A failed Turn or pending tool approval or exhausted provider or device/bot concurrency cap (ADR-057 D9 / ADR-064). */
  | Extract<ThreadStatusReason, { kind: 'failed' | 'tool_approval' | 'provider_exhausted' | 'concurrency_full' }>
  /** Its next Turn waits in the Bot's writer queue: what runs first, and how many items are ahead (ADR-057 D2, D4a). */
  | { readonly kind: 'queued'; readonly after: QueueLead | null; readonly ahead: number }
  /** Its inputs wait for their batch to seal. */
  | { readonly kind: 'batch' }
  /** It waits on cross-Bot delegations it sent: the first one's target thread, and how many are open. */
  | { readonly kind: 'delegation'; readonly botId: string; readonly threadId: string; readonly count: number }
  /** A routine thread's next run, epoch ms. */
  | { readonly kind: 'scheduled'; readonly nextRunAt: number }
  /** A watch thread with nothing else to show (ADR-059 D7): K8's state, health and check times. */
  | Extract<ThreadStatusReason, { kind: 'watch' }>;

/** A single-choice question's options, recommendation, undoability and optional expiry (K8's `ask_user`, ADR-0082). */
export interface QuestionChoice {
  readonly options: readonly { readonly id: string; readonly label: string; readonly consequence?: string }[];
  readonly recommended: string;
  /** Whether the owner can reverse the choice after it takes effect. */
  readonly undoable: boolean;
  /** Epoch ms when an unanswered choice auto-answers with `default`. */
  readonly expiresAt?: number;
  /** Option id chosen automatically when `expiresAt` passes with no owner answer. */
  readonly default?: string;
}

/** One pending tool approval of a thread's running work, decided with `activity.approve` / `activity.reject` on its task. */
export interface ThreadApproval extends InlineApproval {
  readonly taskId: string;
}

/** One thread as the board, the Threads tab, a thread's header and a thread card show it. */
export interface ThreadSummary {
  /** K8's thread id. Opaque to the renderer: it passes the id back and never parses it. */
  readonly id: string;
  readonly botId: string;
  readonly origin: ThreadOrigin;
  /** Null for `main`, which the renderer names; K8's title for every other thread. */
  readonly title: string | null;
  readonly state: Thread['state'];
  readonly status: ThreadStatus;
  readonly reason?: ThreadReason;
  /** The model's `status_note`, which K8 gives only when no structural reason applies. */
  readonly note?: string;
  /** Bound provider template key for non-`main` threads (ADR-057 D1, ADR-064 D4). */
  readonly provider?: string;
  /** Coordinator's selection rationale for `provider` (ADR-057 D5, ADR-064 D4). */
  readonly providerReason?: string;
  /** `main` has an unviewed completed Turn (ADR-057 D9). */
  readonly unread?: true;
  /** Reader-attributed memory write detected on an executor Turn (ADR-057 D9). */
  readonly memoryWarning?: ThreadMemoryWarning;
  /** Thread started a fresh session instead of resuming (ADR-057 D4, D9). */
  readonly sessionReset?: ThreadSessionReset;
  /** Queue reason while waiting behind another Host-wide desktop operation (ADR-058 D4). */
  readonly desktopQueueReason?: string;
  /** A delegation thread: the Bot that delegated it, while K8 or the transcript still knows. */
  readonly from?: string;
  /** A thread a Bot opened (`open_thread`): the thread it was opened from. */
  readonly parent?: { readonly threadId: string; readonly title: string | null };
  /** Pending tool approvals of the thread's running work. A fact beside the status, never a status of its own. */
  readonly approvals: readonly ThreadApproval[];
  /**
   * The Bot's own todo list of the thread's newest Turn (running, else last ended; see `progressTurn`), while its
   * activity timeline is retained. A fact beside the status: never a status and never affects grouping.
   */
  readonly progress?: TodoProgress;
  /**
   * Ready for review: the end position (K8's `endSeq`) of the Turn that made it so. A later Turn end makes the thread
   * ready again with a greater value, even when that Turn wrote no transcript row.
   */
  readonly reviewSeq?: number;
  /** The thread's latest transcript row, else its creation, epoch ms. */
  readonly at: number;
}

/** One status group, only when it has threads. `total` counts the threads before {@link GROUP_LIMIT} cut them. */
export interface ThreadGroup {
  readonly status: ThreadStatus;
  readonly threads: readonly ThreadSummary[];
  readonly total: number;
}

/** What a Bot is doing now, for the conversation header's pill: its working thread, else one that needs the owner, else one that waits. */
export interface BotActivity {
  readonly status: 'working' | 'needs_you' | 'waiting';
  readonly threadId: string;
  readonly title: string | null;
  readonly progress?: TodoProgress;
}

/**
 * A thread that this thread started, shown as a card after `anchorTurnId`: the target of a cross-Bot delegation it sent
 * (key `d<delegation id>`), or a thread the Bot opened from it (key `n<thread id>`).
 */
export interface ThreadCardRef {
  readonly key: string;
  /** Absent when the starting Turn is unknown: the card then follows the thread's last row. */
  readonly anchorTurnId?: string;
  readonly thread: ThreadSummary;
}

/** A group lists at most this many threads (the most recent). */
export const GROUP_LIMIT = 50;

export interface ThreadSources {
  /** Every roster Bot, archived ones too: a card can name an archived Bot's thread. */
  readonly bots: readonly BotRow[];
  /** One K4 ledger snapshot and K8's state in it: every status of one view comes from the same snapshot. */
  readonly ledger: LedgerState;
  readonly state: CollaborationState;
  /** The owner principal whose last viewed position decides `ready_for_review`. */
  readonly viewer: string;
  readonly watches?: WatchFacts;
  /** The store's Turn records of each Bot, in transcript order. */
  readonly records: ReadonlyMap<string, readonly TurnRecord[]>;
  /** The latest transcript time of each thread, epoch ms. */
  readonly times: ReadonlyMap<string, number>;
  /** Pending approvals by Turn id. */
  readonly approvals: ReadonlyMap<string, readonly ThreadApproval[]>;
  /** What a running card does and where, for its thread's status (ADR-058 D2); undefined for a card K8 no longer holds. */
  readonly cardActivity: (cardId: string) => CardActivity | undefined;
  /** A pending card's summary and whether its action can be undone, for its thread's reason; undefined for a card K8 no longer holds. */
  readonly cardAsk: (cardId: string) => { readonly summary: string; readonly undoability: Undoability } | undefined;
  /** Queue reason for a thread waiting behind another Host-wide desktop operation (ADR-058 D4). */
  readonly desktopQueueReason?: (threadId: string) => string | undefined;
  /** Todo progress by Turn id, folded from retained task activity timelines. */
  readonly progress: ReadonlyMap<string, TodoProgress>;
  /** K8's own `threadStatus` (including scheduler/runtime facts such as `provider_exhausted`, `concurrency_full` and `tool_approval`), captured on the same ledger snapshot. */
  readonly statusOf?: (threadId: string) => K8ThreadStatus | undefined;
}

/**
 * The Turn whose todo list is a thread's progress: its running Turn, else its most recently ended one (K8's `endSeq`).
 * Only that Turn's plan counts, so a new Turn shows none until it writes its own. Shared by `ThreadIndex` and the Host's
 * activity reader, so both read the same Turn.
 */
export function progressTurn(facts: Pick<ThreadFacts, 'running' | 'turns'>): string | undefined {
  if (facts.running !== undefined) return facts.running;
  let latest: { readonly id: string; readonly endSeq: number } | undefined;
  for (const turn of facts.turns) if (turn.endSeq !== undefined && (latest === undefined || turn.endSeq > latest.endSeq)) latest = { id: turn.id, endSeq: turn.endSeq };
  return latest?.id;
}

const display = (thread: Thread): string | null => thread.origin === 'main' ? null : thread.title;

/**
 * One projection of every thread of the roster's Bots, built once per `board.view`. The board, a Bot's Threads tab, a
 * thread's header, a thread card and the activity pill all read it, so they always agree.
 */
export class ThreadIndex {
  readonly #summaries = new Map<string, ThreadSummary>();
  /** Every Turn the Host knows by id: the store's records, then K8's live Turns over them. */
  readonly #turns = new Map<string, Pick<Turn, 'id' | 'botId' | 'threadId' | 'root' | 'source' | 'replies' | 'delegationId'>>();
  readonly #sources: ThreadSources;

  constructor(sources: ThreadSources) {
    this.#sources = sources;
    const { state, ledger, bots, records } = sources;
    for (const list of records.values()) for (const record of list) this.#turns.set(record.turnId, record.projection);
    for (const turn of Object.values(state.turns)) this.#turns.set(turn.id, turn);

    // The delegating Bot of each delegation thread: K8's live delegation, else the reply entry that reported it.
    const from = new Map<string, string>();
    for (const turn of this.#turns.values()) {
      for (const entry of turn.replies ?? []) if (entry.from !== turn.botId) from.set(delegationThreadId(entry.delegationId), turn.botId);
    }
    for (const delegation of Object.values(state.delegations)) from.set(delegationThreadId(delegation.id), delegation.fromBotId);

    const listed = new Set(bots.map(bot => bot.id));
    const threads = Object.values(state.threads).filter(thread => listed.has(thread.botId));
    const routines = botRoutines(Object.values(ledger.routines));
    const approvals = new Map<string, ThreadApproval[]>();
    for (const turn of Object.values(state.turns)) {
      if (turn.conclusion !== undefined || turn.threadId === undefined) continue;
      const pending = sources.approvals.get(turn.id);
      if (pending !== undefined) approvals.set(turn.threadId, [...approvals.get(turn.threadId) ?? [], ...pending]);
    }
    const factsByThread = new Map(threads.map(thread => [thread.id, threadFacts(ledger, thread.id, sources.viewer, routines, sources.watches)] as const));
    const titleOf = (id: string | undefined): string | null => {
      const thread = id === undefined ? undefined : state.threads[id];
      return thread === undefined ? null : display(thread);
    };
    for (const thread of threads) {
      const facts = factsByThread.get(thread.id)!;
      const { status, reason, note, unread, memoryWarning, sessionReset } = sources.statusOf?.(thread.id) ?? threadStatus(thread, facts);
      const words = reason === undefined ? undefined : this.#reason(reason, titleOf);
      const parent = thread.parentThreadId;
      const delegator = thread.origin === 'delegation' ? from.get(thread.id) : undefined;
      const progressOf = progressTurn(facts);
      const progress = progressOf === undefined ? undefined : sources.progress.get(progressOf);
      const desktopQueueReason = sources.desktopQueueReason?.(thread.id);
      this.#summaries.set(thread.id, {
        id: thread.id, botId: thread.botId, origin: thread.origin, title: display(thread), state: thread.state, status,
        ...(words === undefined ? {} : { reason: words }), ...(note === undefined ? {} : { note }),
        ...(thread.provider === undefined ? {} : { provider: thread.provider }),
        ...(thread.reason === undefined ? {} : { providerReason: thread.reason }),
        ...(unread ? { unread } : {}),
        ...(memoryWarning === undefined ? {} : { memoryWarning }),
        ...(sessionReset === undefined ? {} : { sessionReset }),
        ...(desktopQueueReason === undefined ? {} : { desktopQueueReason }),
        ...(delegator === undefined ? {} : { from: delegator }),
        ...(parent === undefined ? {} : { parent: { threadId: parent, title: titleOf(parent) } }),
        approvals: approvals.get(thread.id) ?? [], ...(progress === undefined ? {} : { progress }),
        ...(reason?.kind === 'reply' ? { reviewSeq: reason.seq } : {}),
        at: sources.times.get(thread.id) ?? thread.createdAt,
      });
    }
  }

  /** K8's reason in the renderer's words. */
  #reason(reason: ThreadStatusReason, titleOf: (id: string | undefined) => string | null): ThreadReason | undefined {
    const { state, ledger } = this.#sources;
    switch (reason.kind) {
      case 'question': {
        const question = state.questions[reason.questionId];
        if (question === undefined) return undefined;
        const value = question.value;
        return {
          kind: 'question', questionId: reason.questionId, question: value.question,
          ...(value.answerKind === 'single_choice' ? { choice: {
            options: value.options,
            recommended: value.recommended,
            undoable: value.undoable,
            ...(question.expiresAt === undefined ? {} : { expiresAt: question.expiresAt }),
            ...(value.expires === undefined ? {} : { default: value.expires.default }),
          } } : {}),
        };
      }
      case 'card': {
        const ask = this.#sources.cardAsk(reason.cardId);
        return ask === undefined ? undefined : { kind: 'card', cardId: reason.cardId, ...ask };
      }
      case 'blocked': return { kind: 'blocked', code: reason.reason };
      case 'failed': {
        if (reason.conclusion !== 'declined') return reason;
        const turn = state.turns[reason.turnId];
        const intent = turn && ledger.intents[hash(turnIntentKey(turn))];
        const terminal = intent && ledger.executions[intent.taskId]?.terminal?.envelope;
        const detail = terminal?.type === 'task.decline' && terminal.payload.sealed === undefined ? terminal.payload.reason : undefined;
        return detail ? { kind: 'blocked', code: detail } : reason;
      }
      case 'tool_approval': case 'provider_exhausted': case 'concurrency_full': return reason;
      case 'queued': {
        const lead = reason.behind;
        const after: QueueLead | null = lead === null ? null : lead.kind === 'dream' ? { kind: 'dream' }
          : lead.threadId === undefined ? null : { kind: 'thread', threadId: lead.threadId, title: titleOf(lead.threadId) };
        return { kind: 'queued', after, ahead: reason.ahead };
      }
      case 'batch': return { kind: 'batch' };
      case 'delegation': {
        const first = state.delegations[reason.delegationIds[0]!];
        return first === undefined ? undefined
          : { kind: 'delegation', botId: first.toBotId, threadId: delegationThreadId(first.id), count: reason.delegationIds.length };
      }
      case 'scheduled': return { kind: 'scheduled', nextRunAt: reason.nextRunAt };
      case 'watch': return reason;
      case 'action': {
        const activity = this.#sources.cardActivity(reason.cardId);
        return activity === undefined ? undefined : { kind: 'action', ...activity };
      }
      case 'running': case 'reply': case 'closed': return undefined;
    }
  }

  /** The thread of one Turn the Host knows; undefined for an unknown Turn. */
  threadOf(turnId: string): string | undefined {
    return this.#turns.get(turnId)?.threadId;
  }

  thread(id: string): ThreadSummary | undefined {
    return this.#summaries.get(id);
  }

  /** The Bot's threads, `main` first, then in K8's creation order. */
  threads(botId: string): ThreadSummary[] {
    return [...this.#summaries.values()].filter(thread => thread.botId === botId);
  }

  /** Every listed Bot's threads, grouped; `omitIdle` leaves idle threads out (the board: a Bot's idle threads are in its Threads tab). */
  groups(botIds: readonly string[], options: { readonly omitIdle?: boolean } = {}): ThreadGroup[] {
    const listed = new Set(botIds);
    return groupThreads([...this.#summaries.values()].filter(thread => listed.has(thread.botId)), options);
  }

  /** The header pill: the Bot's working thread, else the first that needs the owner, else the first that waits. */
  activity(botId: string): BotActivity | undefined {
    const threads = this.threads(botId);
    for (const status of ['working', 'needs_you', 'waiting'] as const) {
      const thread = threads.find(candidate => candidate.status === status);
      if (thread) return { status, threadId: thread.id, title: thread.title, ...(thread.progress === undefined ? {} : { progress: thread.progress }) };
    }
    return undefined;
  }

  /**
   * The threads `threadId` started: each cross-Bot delegation it sent, after the Turn that sent it while K8 holds it, then
   * after the Bot reply that reported it (the store keeps that record); and each thread the Bot opened from it, after the
   * thread's last Turn of the opening root.
   */
  cards(threadId: string): ThreadCardRef[] {
    const { state, records } = this.#sources;
    const cards = new Map<string, ThreadCardRef>();
    const add = (key: string, target: string, anchorTurnId: string | undefined) => {
      const thread = this.#summaries.get(target);
      if (thread && !cards.has(key)) cards.set(key, { key, ...(anchorTurnId === undefined ? {} : { anchorTurnId }), thread });
    };
    for (const delegation of Object.values(state.delegations)) {
      if (delegation.toBotId === delegation.fromBotId || this.threadOf(delegation.fromTurnId) !== threadId) continue;
      add(`d${delegation.id}`, delegationThreadId(delegation.id), delegation.fromTurnId);
    }
    const mine = [...this.#turns.values()].filter(turn => turn.threadId === threadId);
    for (const turn of mine) {
      for (const entry of turn.replies ?? []) if (entry.from !== turn.botId) add(`d${entry.delegationId}`, delegationThreadId(entry.delegationId), turn.id);
    }
    const order = new Map<string, number>();
    for (const list of records.values()) for (const record of list) order.set(record.turnId, record.seq);
    for (const child of Object.values(state.threads)) {
      if (child.parentThreadId !== threadId) continue;
      const opening = [...this.#turns.values()].find(turn => turn.threadId === child.id && turn.source === 'thread_open');
      const opener = opening === undefined ? undefined : mine.filter(turn => turn.root === opening.root)
        .sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER)).at(-1);
      add(`n${child.id}`, child.id, opener?.id);
    }
    return [...cards.values()];
  }
}

const recent = (a: ThreadSummary, b: ThreadSummary): number =>
  b.at - a.at || (a.origin === b.origin ? a.id.localeCompare(b.id) : a.origin === 'main' ? -1 : b.origin === 'main' ? 1 : a.id.localeCompare(b.id));

/** Threads in status groups, in {@link THREAD_STATUSES} order, most recent first; empty groups are left out. */
export function groupThreads(threads: readonly ThreadSummary[], options: { readonly omitIdle?: boolean } = {}): ThreadGroup[] {
  return THREAD_STATUSES.flatMap(status => {
    if (options.omitIdle && status === 'idle') return [];
    const members = threads.filter(thread => thread.status === status).sort(recent);
    return members.length === 0 ? [] : [{ status, threads: members.slice(0, GROUP_LIMIT), total: members.length }];
  });
}
