/** Reads the chat that the owner has open: its turns, its widgets, reports and pages, and what the Bot writes now. */
import { type BotId, type ThreadId, type TurnView, type Views, turnId } from '@byok-sdk/bot-collaboration/next';
import { isMain } from '@byok-sdk/bot-collaboration/next/rules';
import type { AttemptId } from '@byok-sdk/kernel';
import type { FullPicture, SeenThread } from '../bots/board.ts';
import { type ActionGroup, type BotsHost, OWNER } from '../bots/contract.ts';
import type { GenUiRuntime } from '../genui/config.ts';
import { reportView, widgetView } from '../genui/project.ts';
import { widgetIdOf } from '../reports/defaults.ts';
import type { HostStore } from '../store/store.ts';
import type { PageRecord, ReportRecord, WidgetRecord } from '../store/types.ts';
import type { ThreadSummary } from '../threads/project.ts';
import { cardItem } from './cards.ts';
import { type TurnElsewhere, chatOf, elsewhereOf } from './chat.ts';
import { type DraftNews, watchDraft } from './drafts.ts';
import type { DraftUpdate, ForwardTarget, PageItem, ThreadView, WorkingTask } from './view.ts';

/** The turns of so many chats stay in memory. */
const CHATS_MAX = 8;
/** A chat can go to so many threads of its own Bot. */
const SAME_BOT_TARGETS_MAX = 8;

export interface ChatReaderOptions {
  readonly host: Pick<BotsHost, 'tenant' | 'app' | 'turns' | 'views'>;
  readonly store: Pick<HostStore, 'widgets' | 'reports' | 'pages'>;
  readonly groups: readonly ActionGroup[];
  readonly genui: GenUiRuntime;
  /** A watch started this turn. */
  readonly isWatchHit: (turn: string) => boolean;
  readonly onDraft: (draft: DraftUpdate) => void;
  /** A chat shows something else now. */
  readonly changed: () => void;
}

interface FoundTurn {
  readonly bot: BotId;
  readonly thread: ThreadId;
  readonly view: TurnView;
}

interface Followed {
  readonly attempt: AttemptId;
  readonly stop: () => void;
  news: DraftNews | null;
}

export class ChatReader {
  /** The chat that was read last comes last. */
  readonly #chats = new Map<ThreadId, { readonly row: string; readonly turns: readonly TurnView[] }>();
  /** Turns that ended, to which other threads point. */
  readonly #elsewhere = new Map<string, FoundTurn>();
  readonly #drafts = new Map<ThreadId, Followed>();

  constructor(private readonly options: ChatReaderOptions) {}

  async read(picture: FullPicture, summary: ThreadSummary, seen: SeenThread): Promise<ThreadView> {
    const { store, groups, isWatchHit } = this.options;
    const { thread } = seen.view;
    const { id, bot } = thread;
    const isHere = ({ threadId }: { readonly threadId: string }) => threadId === id;
    const turns = await this.#turnsOf(seen);
    const task = await this.#taskOf(summary, seen);
    return chatOf({
      thread: summary, row: thread, turns, task,
      elsewhere: await this.#elsewhereOf(picture, turns),
      widgets: store.widgets(bot).filter(isHere).map(widget => ({ at: widget.at, turnId: widget.turnId, item: this.widgetItem(bot, widget) })),
      reports: store.reports(bot).filter(isHere).map(report => ({
        at: report.at, turnId: report.turnId, item: this.reportItem(report), cites: report.spec.sources.flatMap(source => widgetIdOf(source.binding) ?? []),
      })),
      pages: store.pages(bot).filter(isHere).map(page => ({ at: page.at, turnId: page.turnId, item: pageItem(page) })),
      draft: this.#drafts.get(id)?.news?.draft ?? null,
      cardItem: (view, step) => cardItem(view, step, groups, bot),
      summaryOf: other => picture.threads.get(other),
      isWatchHit,
      forwardTargets: forwardTargets(picture, summary),
    });
  }

  /** @throws {BotError} for a turn that is not one of the owner's Bots. */
  async turn(id: string): Promise<FoundTurn> {
    const known = this.#elsewhere.get(id);
    if (known !== undefined) return known;
    const { host: { tenant, views, turns } } = this.options;
    const { bot, thread, turn } = await views.locate(tenant, OWNER, { turn: turnId(id) });
    const ordinal = (await turns.bots.turn(tenant, turn))?.ordinal ?? 0;
    const { items: [view] } = await views.turns(tenant, OWNER, thread, { after: ordinal - 1 }, 1);
    if (view === undefined) throw new Error(`The turn ${id} is gone`);
    const found = { bot, thread, view };
    if (view.end !== null) this.#elsewhere.set(id, found);
    return found;
  }

  /** The title of a thread, `null` for a main one. */
  async titleOf(picture: FullPicture, id: ThreadId): Promise<string | null> {
    const { host: { tenant, turns } } = this.options;
    const thread = picture.seen.get(id)?.view.thread ?? await turns.bots.thread(tenant, id);
    if (thread === null) throw new Error(`The thread ${id} is gone`);
    return isMain(thread) ? null : thread.title;
  }

  /** A record that cannot be shown is a fault of the Host. The rest of the chat is still there. */
  widgetItem(bot: string, widget: WidgetRecord) {
    return widgetView(widget, code => console.error(`The widget ${widget.id} of the Bot ${bot} cannot be shown (${code})`), this.options.genui);
  }

  reportItem(report: ReportRecord) {
    return reportView(report, code => console.error(`The report ${report.id} of the Bot ${report.botId} cannot be shown (${code})`), this.options.genui);
  }

  close(): void {
    for (const { stop } of this.#drafts.values()) stop();
    this.#drafts.clear();
  }

  /**
   * All turns of a chat. Nothing changes any more in the beginning of it, up to the first turn that has not ended or has
   * something open. So only the rest is read again, when the row of the thread changed.
   */
  async #turnsOf({ view: { thread } }: SeenThread): Promise<readonly TurnView[]> {
    const row = JSON.stringify(thread);
    const known = this.#chats.get(thread.id);
    let turns = known?.turns ?? [];
    if (known?.row !== row || turns.some(hasLostAction)) {
      const open = turns.findIndex(view => !isSettled(view));
      const settled = open === -1 ? turns : turns.slice(0, open);
      turns = [...settled, ...await this.#turnsAfter(thread.id, settled.at(-1)?.turn.ordinal ?? 0)];
    }
    this.#chats.delete(thread.id);
    this.#chats.set(thread.id, { row, turns });
    for (const oldest of this.#chats.keys()) {
      if (this.#chats.size <= CHATS_MAX) break;
      this.#chats.delete(oldest);
    }
    return turns;
  }

  async #turnsAfter(thread: ThreadId, after: number): Promise<readonly TurnView[]> {
    const { host: { tenant, views } } = this.options;
    const turns: TurnView[] = [];
    for (let which: Parameters<Views['turns']>[3] | null = { after }; which !== null;) {
      const page: Awaited<ReturnType<Views['turns']>> = await views.turns(tenant, OWNER, thread, which);
      turns.push(...page.items);
      which = page.next;
    }
    return turns;
  }

  async #elsewhereOf(picture: FullPicture, turns: readonly TurnView[]): Promise<ReadonlyMap<string, TurnElsewhere>> {
    const found = new Map<string, TurnElsewhere>();
    for (const id of turns.flatMap(elsewhereOf)) {
      if (found.has(id)) continue;
      const { bot, thread, view } = await this.turn(id);
      found.set(id, { view, from: { botId: bot, threadId: thread, title: await this.titleOf(picture, thread) } });
    }
    return found;
  }

  /** The run of the turn that works. What it writes is followed from here on, until it ends. */
  async #taskOf({ approvals }: ThreadSummary, { view: { thread } }: SeenThread): Promise<WorkingTask | null> {
    const { host: { tenant, views } } = this.options;
    const { id, bot, running } = thread;
    const attempt = running === null ? null : await views.attempt(tenant, OWNER, id);
    if (running === null || attempt === null) {
      this.#follow(id, null);
      return null;
    }
    this.#follow(id, { attempt, of: { botId: bot, threadId: id, turnId: running.turn } });
    return {
      taskId: attempt, deviceId: running.device, approvals,
      ...(running.claimedAt === null ? {} : { startedAt: running.claimedAt }),
    };
  }

  #follow(thread: ThreadId, wanted: { readonly attempt: AttemptId; readonly of: Omit<DraftUpdate, 'revision' | 'draft'> } | null): void {
    const { host, onDraft, changed } = this.options;
    const known = this.#drafts.get(thread);
    if (known?.attempt === wanted?.attempt) return;
    known?.stop();
    this.#drafts.delete(thread);
    if (wanted === null) return;
    const stop = watchDraft(host, wanted.attempt, news => {
      followed.news = news;
      if (news !== null && news.revision !== null) onDraft({ ...wanted.of, revision: news.revision, draft: news.draft });
      changed();
    });
    const followed: Followed = { attempt: wanted.attempt, stop, news: null };
    this.#drafts.set(thread, followed);
  }
}

export function pageItem({ id, pageId, title, version, versions }: PageRecord): Omit<PageItem, 'folded'> {
  return { kind: 'page', key: id, pageId, title, version, versions };
}

/** Everything about the turn is written for good. */
function isSettled(view: TurnView): boolean {
  return view.end !== null && view.questions.every(({ end }) => end !== null) && view.cards.every(({ end }) => end !== null) && !hasLostAction(view);
}

/** The app lost sight of an action. It can still learn what came of it, and no row of the thread tells when. */
function hasLostAction({ cards }: TurnView): boolean {
  return cards.some(({ end }) => end?.ending.kind === 'approved' && end.ending.outcome.kind === 'unknown' && end.ending.outcome.later.kind === 'open');
}

/** The other open threads of the Bot, the newest first, and then the main threads of all other Bots. */
function forwardTargets({ bots, threads }: FullPicture, { id, botId }: ThreadSummary): readonly ForwardTarget[] {
  const all = [...threads.values()];
  const same = all.filter(thread => thread.botId === botId && thread.id !== id && thread.state === 'open').sort((a, b) => b.at - a.at);
  const mains = all.filter(thread => thread.botId !== botId && thread.origin === 'main' && bots.get(thread.botId)?.archived === false);
  return [...same.slice(0, SAME_BOT_TARGETS_MAX), ...mains].map(thread => ({ botId: thread.botId, threadId: thread.id, title: thread.title }));
}
