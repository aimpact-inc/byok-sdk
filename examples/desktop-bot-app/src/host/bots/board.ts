/**
 * The picture of all Bots and their threads: see `Board`.
 *
 * It reads everything again after each change, because the store does not say what changed, and because all of it takes a
 * few milliseconds. The words of a question, of a card and the position of a turn never change, so it reads them once.
 */
import {
  BotError, type BotId, type BotView, type PageOf, type ThreadId, type ThreadView, type TurnId, botId, cardId, questionId,
} from '@byok-sdk/bot-collaboration/next';
import {
  type Ask, type Card, type Failure, type Full, type Live, type Need, type Question, type Quota, type QuotaNow, type Status, type Thread, WORKERS_PER_BOT, SLOTS_FOR_MAIN,
  asksOf, isMain, isUnread, movedAt, queueOf, reviewOf, threadStatus,
} from '@byok-sdk/bot-collaboration/next/rules';
import type { AttemptId } from '@byok-sdk/kernel';
import type { CardActivity, Undoability } from '../conversation/card-types.ts';
import type { ProviderExhaustionView } from '../settings/types.ts';
import type { HostStore } from '../store/store.ts';
import type { QuestionChoice, ThreadReason, ThreadSessionReset, ThreadSummary, TodoProgress } from '../threads/project.ts';
import { type Board, type BoardPicture, type BotsHost, type LiveTurns, OWNER, type Roster, type RunningTurn, purposeOf } from './contract.ts';
import type { Providers } from './providers.ts';
import type { EndedTurns } from './turn-log.ts';

/** So many threads of a Bot are in the picture, the newest ones, and all that need the owner or have a new result. */
const THREADS_MAX = 200;
/** The board looks again after this time, also when nothing told it to. */
const LOOK_AGAIN_MS = 30_000;
/** The shortest time between two pictures. A picture that takes long makes it longer. */
const PAUSE_MS = 100;
/** So many old threads stay in the picture after the owner opened them. */
const OPENED_MAX = 8;

export interface BoardOptions {
  readonly host: Pick<BotsHost, 'tenant' | 'runs' | 'app' | 'views' | 'turns' | 'now'>;
  readonly store: Pick<HostStore, 'bots' | 'loggedTurn'>;
  readonly live: Pick<LiveTurns, 'of' | 'follow'>;
  readonly turnLog: Pick<EndedTurns, 'read'>;
  readonly providers: Pick<Providers, 'quotaNow' | 'nextReset' | 'availability'>;
  readonly roster: Pick<Roster, 'changed'>;
  /** What the owner sees of an open card, in a few words. */
  readonly cardWords: (card: Card, bot: BotId) => { readonly undoability: Undoability; readonly activity: CardActivity };
  /** Why a thread waits for the desktop or the browser. */
  readonly desktopQueueReason: (thread: ThreadId) => string | undefined;
  /** How many runs the computer takes at once. */
  readonly deviceLimit: number;
  /** Hears of a picture that could not be made. The next one is tried soon. */
  readonly onError: (error: unknown) => void;
}

/** One thread with what decided its status. */
export interface SeenThread {
  readonly view: ThreadView;
  readonly live: Live;
  readonly status: Status;
}

export interface FullPicture extends BoardPicture {
  /** Also the threads that the window does not show. */
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly running: ReadonlyMap<AttemptId, RunningTurn>;
}

/** A picture with what only the board needs of it. */
interface Look extends FullPicture {
  /** Everything of it that can change, to find out whether it did. */
  readonly print: string;
}

export class ThreadBoard implements Board {
  readonly #listeners: ((picture: FullPicture) => void)[] = [];
  readonly #questions = new Map<string, Question>();
  readonly #cards = new Map<string, Card>();
  readonly #ordinals = new Map<TurnId, number>();
  /** Old threads that the owner opened, the last one last. */
  readonly #opened = new Set<ThreadId>();
  /** The to-do list of the last turn of a thread. */
  readonly #lastTodo = new Map<ThreadId, { readonly turn: TurnId; readonly todo: TodoProgress | null }>();
  readonly #stop = new AbortController();
  #wake: () => void = () => {};
  #isNudged = false;
  /** The look that nobody has begun yet. Everybody who asks until then gets it. */
  #next: Promise<Look> | null = null;
  #looking: Promise<unknown> = Promise.resolve();
  /** When a routine starts or a result comes back to the owner, of the last look. */
  #nextOfThreads: number | null = null;
  #print = '';
  /** Which models take work and have quota. No row of a thread tells when it changes. */
  #models: string | null = null;
  #loop: Promise<void> = Promise.resolve();

  constructor(private readonly options: BoardOptions) {}

  onChanged(listener: (picture: FullPicture) => void): void {
    this.#listeners.push(listener);
  }

  nudge(): void {
    this.#isNudged = true;
    this.#wake();
  }

  current(): Promise<FullPicture> {
    return this.#look();
  }

  /** {@link current} with this thread, also when it is so old that the picture had left it out. */
  async currentWith(thread: ThreadId): Promise<FullPicture> {
    const picture = await this.current();
    if (picture.seen.has(thread)) return picture;
    this.#opened.add(thread);
    for (const oldest of this.#opened) {
      if (this.#opened.size <= OPENED_MAX) break;
      this.#opened.delete(oldest);
    }
    return this.current();
  }

  /** Makes the first picture, tells the turns that ended while the app was closed, and goes on until {@link close}. */
  async start(): Promise<void> {
    const { host, onError } = this.options;
    const first = await host.runs.store.listenTenant(host.tenant);
    const pause = await this.#pass();
    this.#loop = this.#go(first, pause).catch(onError);
  }

  async close(): Promise<void> {
    this.#stop.abort();
    this.#wake();
    await this.#loop;
  }

  async #go(news: { readonly arrived: Promise<void>; close(): void }, pause: number): Promise<void> {
    const { host, onError } = this.options;
    const { signal } = this.#stop;
    for (;;) {
      await this.#waits(news.arrived, await this.#nextAt().catch(() => LOOK_AGAIN_MS));
      news.close();
      if (!signal.aborted) await sleep(pause, signal);
      if (signal.aborted) return;
      // First listen and then look, so that nothing falls between the two.
      news = await host.runs.store.listenTenant(host.tenant);
      pause = await this.#pass().catch((error: unknown) => {
        onError(error);
        return 1_000;
      });
    }
  }

  /** Until something happened or `ms` are over. */
  async #waits(arrived: Promise<void>, ms: number): Promise<void> {
    if (this.#isNudged || this.#stop.signal.aborted) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      arrived,
      new Promise<void>(resolve => {
        this.#wake = resolve;
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
    this.#wake = () => {};
  }

  /** One picture, and everything that follows from it. It gives the time to wait before the next one. */
  async #pass(): Promise<number> {
    const { turnLog, live } = this.options;
    this.#isNudged = false;
    await this.#checkModels();
    const begin = performance.now();
    let look = await this.#look();
    const took = performance.now() - begin;
    const threads = () => [...look.seen.values()].map(({ view }) => view.thread);
    // The turn log keeps the to-do list of a turn, and the listeners change what the picture shows.
    const hasTold = await turnLog.read(threads(), live);
    if (hasTold) look = await this.#look();
    live.follow(look.running);
    if (hasTold || look.print !== this.#print) {
      this.#print = look.print;
      for (const listener of this.#listeners) listener(look);
    }
    return Math.max(PAUSE_MS, 4 * took);
  }

  /**
   * Lets the blocked turns try again when a model has quota again, or takes work again. The Host hears from the computer a
   * moment later than `providers` that a model takes work, and it refuses the turn until then.
   */
  async #checkModels(): Promise<void> {
    const { host, providers, roster } = this.options;
    const { exhausted } = await providers.quotaNow();
    const told = (await host.app.listMachines(host.tenant)).map(({ harnesses, capabilities }) => [harnesses, capabilities]);
    const models = JSON.stringify([providers.availability(), exhausted.map(({ provider }) => provider), told]);
    const isNews = this.#models !== null && this.#models !== models;
    this.#models = models;
    if (isNews) await roster.changed('all');
  }

  /** In how many ms something changes by itself. */
  async #nextAt(): Promise<number> {
    const { host, providers } = this.options;
    const now = Number(host.now());
    const times = [await providers.nextReset(), this.#nextOfThreads];
    return Math.max(0, Math.min(LOOK_AGAIN_MS, ...times.flatMap(time => time !== null && time > now ? [time - now] : [])));
  }

  #look(): Promise<Look> {
    if (this.#next !== null) return this.#next;
    const look = this.#looking.then(() => {
      this.#next = null;
      return this.#read();
    });
    this.#looking = look.catch(() => {});
    this.#next = look;
    return look;
  }

  async #read(): Promise<Look> {
    const { host: { tenant, views, now }, store, providers } = this.options;
    const { exhausted, leadOf } = await providers.quotaNow();
    const bots = await allPages<BotView>(page => views.bots(tenant, OWNER, now(), page));
    const rows = new Map(store.bots().map(bot => [bot.id, bot]));

    const byId = new Map<ThreadId, ThreadView>();
    for (const { bot, main } of bots) {
      byId.set(main.thread.id, main);
      const newest = await allPages(page => views.threads(tenant, OWNER, bot.id, 'all', page), THREADS_MAX);
      const more = [
        ...await allPages(page => views.threads(tenant, OWNER, bot.id, 'needs_you', page)),
        ...await allPages(page => views.threads(tenant, OWNER, bot.id, 'unseen', page)),
      ];
      for (const view of [...newest, ...more]) byId.set(view.thread.id, view);
    }
    for (const id of this.#opened) {
      const view = byId.has(id) ? null : await views.thread(tenant, OWNER, id).catch(nothingFound);
      if (view !== null) byId.set(id, view);
    }

    const full = fullness([...byId.values()].map(({ thread }) => thread), this.options.deviceLimit);
    const running = new Map<AttemptId, RunningTurn>();
    const seen = new Map<string, SeenThread>();
    const threads = new Map<string, ThreadSummary>();
    for (const view of byId.values()) {
      const { thread } = view;
      const attempt = thread.running === null ? null : await views.attempt(tenant, OWNER, thread.id);
      if (attempt !== null && thread.running !== null) running.set(attempt, await this.#runningTurn(thread, thread.running));
      const row = rows.get(thread.bot);
      const quota = quotaOf(thread, exhausted, row === undefined ? undefined : leadOf(row));
      const approvals = attempt === null ? [] : this.options.live.of(attempt).approvals.map(approval => ({ ...approval, taskId: String(attempt) }));
      const live: Live = { approval: approvals[0]?.approvalId ?? null, quota, full: full(thread), nextRunAt: view.nextRunAt };
      const status = threadStatus(thread, live);
      seen.set(thread.id, { view, live, status });
      // Nobody opened the thread that looks for conflicts, so it stands there only with something to do.
      if (purposeOf(thread.id).kind === 'check' && status.kind !== 'needs_you') continue;
      const provider = thread.provider ?? (row === undefined ? null : leadOf(row));
      threads.set(thread.id, await this.#summary({ thread, status, approvals, attempt, provider, exhausted, byId }));
    }
    this.#nextOfThreads = nextOf([...seen.values()], Number(now()));

    const picture = new Map(bots.flatMap(view => {
      const row = rows.get(view.bot.id);
      return row === undefined ? [] : [[row.id, { ...row, view }] as const];
    }));
    return {
      bots: picture, threads, seen, running,
      statusOf: thread => seen.get(thread)?.status,
      print: JSON.stringify([[...picture], [...threads], [...seen]]),
    };
  }

  async #runningTurn({ id, bot }: Thread, { turn, run }: NonNullable<Thread['running']>): Promise<RunningTurn> {
    const { host: { tenant, turns } } = this.options;
    let ordinal = this.#ordinals.get(turn);
    if (ordinal === undefined) {
      const asked = await turns.bots.turn(tenant, turn);
      if (asked === null) throw new Error(`The running turn ${turn} is gone`);
      ordinal = asked.ordinal;
      this.#ordinals.set(turn, ordinal);
    }
    return { bot, thread: id, turn, ordinal, run };
  }

  async #summary({ thread, status, approvals, attempt, provider, exhausted, byId }: {
    readonly thread: Thread;
    readonly status: Status;
    readonly approvals: ThreadSummary['approvals'];
    readonly attempt: AttemptId | null;
    /** The model of the thread, or the one that leads the Bot. */
    readonly provider: string | null;
    readonly exhausted: readonly ProviderExhaustionView[];
    readonly byId: ReadonlyMap<ThreadId, ThreadView>;
  }): Promise<ThreadSummary> {
    const { host: { tenant, turns }, live, desktopQueueReason } = this.options;
    const { id, bot, origin, last, replaces } = thread;
    const reason = await this.#reason(thread, status, attempt, provider, exhausted);
    const todo = attempt === null ? this.#todoOfLast(thread) : live.of(attempt).todo;
    const waitsFor = desktopQueueReason(id);
    const reset = resetOf(thread);
    const openedIn = origin.kind !== 'bot' ? null
      : byId.get(origin.openedIn)?.thread ?? await turns.bots.thread(tenant, origin.openedIn);
    return {
      id, botId: bot, origin: origin.kind, title: titleOf(thread), state: thread.state.kind, status: shownAs(status),
      ...(reason === undefined ? {} : { reason }),
      ...(status.kind === 'idle' && status.idle.kind === 'note' ? { note: status.idle.note } : {}),
      ...(thread.provider === null ? {} : { provider: thread.provider }),
      ...(thread.providerReason === null ? {} : { providerReason: thread.providerReason }),
      ...(replaces === null ? {} : { providerFallback: replaces }),
      ...(isUnread(thread) ? { unread: true as const } : {}),
      ...(last === null || last.memoryChanged.length === 0 ? {} : { memoryWarning: { turnId: last.turn, paths: last.memoryChanged } }),
      ...(reset === undefined ? {} : { sessionReset: reset }),
      ...(waitsFor === undefined ? {} : { desktopQueueReason: waitsFor }),
      ...(openedIn === null ? {} : { parent: { threadId: openedIn.id, title: titleOf(openedIn) } }),
      approvals,
      ...(todo === null ? {} : { progress: todo }),
      ...(status.kind === 'ready_for_review' && last !== null ? { reviewSeq: last.at } : {}),
      at: movedAt(thread),
    };
  }

  #todoOfLast({ id, last }: Thread): TodoProgress | null {
    if (last === null) return null;
    const known = this.#lastTodo.get(id);
    if (known?.turn === last.turn) return known.todo;
    const logged = this.options.store.loggedTurn(last.turn);
    if (logged === undefined) return null;
    this.#lastTodo.set(id, { turn: last.turn, todo: logged.todo });
    return logged.todo;
  }

  async #reason(
    thread: Thread, status: Status, attempt: AttemptId | null, provider: string | null, exhausted: readonly ProviderExhaustionView[],
  ): Promise<ThreadReason | undefined> {
    switch (status.kind) {
      case 'needs_you': return this.#needReason(thread, status.need, attempt, provider, exhausted);
      case 'acting': return { kind: 'action', ...this.options.cardWords(await this.#card(status.card), thread.bot).activity };
      case 'waiting': return status.full === null ? { kind: 'queued' }
        : { kind: 'concurrency_full', turnId: status.turn, scope: status.full === 'device' ? 'device' : 'bot' };
      case 'idle': return status.idle.kind === 'scheduled' ? { kind: 'scheduled', nextRunAt: status.idle.nextRunAt } : undefined;
      case 'resolved':
      case 'working':
      case 'ready_for_review': return undefined;
    }
  }

  async #needReason(
    thread: Thread, need: Need, attempt: AttemptId | null, provider: string | null, exhausted: readonly ProviderExhaustionView[],
  ): Promise<ThreadReason> {
    const mark = exhausted.find(found => found.provider === provider);
    const outOfQuota = (turn: string | undefined, quota: Quota | null): ThreadReason => {
      const resetsAt = quota?.resetsAt ?? (mark === undefined ? null : new Date(mark.until).toISOString());
      const scope = scopeOf(quota?.scope ?? mark?.scope);
      return {
        kind: 'provider_exhausted',
        ...(turn === undefined ? {} : { turnId: turn }),
        ...(provider === null ? {} : { provider }),
        ...(resetsAt === null ? {} : { resetsAt }),
        ...(scope === undefined ? {} : { scope }),
      };
    };
    switch (need.kind) {
      case 'question': return this.#questionReason(thread, need.question);
      case 'card': {
        const card = await this.#card(need.card);
        return { kind: 'card', cardId: card.id, summary: summaryOf(card), undoability: this.options.cardWords(card, thread.bot).undoability };
      }
      case 'approval': return { kind: 'tool_approval', taskId: String(attempt), approvalId: need.approval };
      case 'blocked': {
        const code = need.block.kind === 'no_offer' ? need.block.reason : need.block.kind;
        return code === 'quota' ? outOfQuota(need.turn, null) : { kind: 'blocked', code };
      }
      case 'quota': return outOfQuota(mark?.turnId ?? thread.last?.turn, need.quota);
      case 'failed': return failedReason(need.turn, need.failure);
    }
  }

  async #questionReason(thread: Thread, id: string): Promise<ThreadReason> {
    const question = this.#questions.get(id) ?? await this.options.host.turns.bots.question(this.options.host.tenant, questionId(id));
    if (question === null) throw new Error(`The open question ${id} is gone`);
    this.#questions.set(id, question);
    const ask = asksOf(thread).find((open): open is Extract<Ask, { kind: 'question' }> => open.kind === 'question' && open.question === id);
    const choice = choiceOf(question, ask?.expiresAt ?? null);
    return { kind: 'question', questionId: id, question: question.text, ...(choice === undefined ? {} : { choice }) };
  }

  async #card(id: string): Promise<Card> {
    const card = this.#cards.get(id) ?? await this.options.host.turns.bots.card(this.options.host.tenant, cardId(id));
    if (card === null) throw new Error(`The open card ${id} is gone`);
    this.#cards.set(id, card);
    return card;
  }
}

/** The options of a question, as the window shows them. `undefined` for one that takes any text. */
export function choiceOf({ answers }: Question, expiresAt: number | null): QuestionChoice | undefined {
  if (answers.kind === 'text') return undefined;
  return {
    options: answers.options.map(({ id, label, consequence }) => ({ id, label, ...(consequence === null ? {} : { consequence }) })),
    recommended: answers.recommended,
    undoable: answers.undoable,
    ...(expiresAt === null ? {} : { expiresAt }),
    ...(answers.default === null ? {} : { default: answers.default.option }),
  };
}

/** What a card would do, in the words of the Bot. */
export function summaryOf({ proposal }: Card): string {
  return proposal.kind === 'action' ? proposal.summary : proposal.reason;
}

const titleOf = (thread: Thread): string | null => isMain(thread) ? null : thread.title;

function shownAs({ kind }: Status): ThreadSummary['status'] {
  return kind === 'acting' ? 'working' : kind;
}

function scopeOf(scope: string | undefined): 'account' | 'model' | 'unknown' | undefined {
  return scope === undefined || scope === 'account' || scope === 'model' ? scope : 'unknown';
}

function failedReason(turnId: TurnId, failure: Failure): ThreadReason {
  switch (failure.kind) {
    case 'run': return { kind: 'failed', turnId, conclusion: 'failed', failureClass: failure.class, ...(failure.reason === null ? {} : { reason: failure.reason }) };
    case 'declined':
    case 'expired':
    case 'no_result': return { kind: 'failed', turnId, conclusion: failure.kind };
    // `threadStatus` shows it as a need for quota.
    case 'quota': return { kind: 'provider_exhausted', turnId };
  }
}

function resetOf({ running, last }: Thread): ThreadSessionReset | undefined {
  if (running?.session.kind === 'fresh' && running.session.reset !== null) return { turnId: running.turn, reason: running.session.reset };
  return last === null || last.reset === null ? undefined : { turnId: last.turn, reason: last.reset };
}

/**
 * What is left for a thread. The main thread works also without quota, and the vendor says what it thinks of it. So there
 * only the failed turn counts, until the model has quota again.
 */
function quotaOf(thread: Thread, exhausted: readonly ProviderExhaustionView[], lead: string | undefined): QuotaNow {
  if (isMain(thread)) return exhausted.some(({ provider }) => provider === lead) ? { kind: 'unread' } : { kind: 'available' };
  const mark = exhausted.find(({ provider }) => provider === thread.provider);
  if (mark === undefined) return { kind: 'available' };
  return { kind: 'exhausted', quota: { resetsAt: new Date(mark.until).toISOString(), scope: mark.scope ?? null } };
}

/** What each waiting thread waits for. No row says it, so this counts what runs, as the Host does before a start. */
function fullness(threads: readonly Thread[], deviceLimit: number): (thread: Thread) => Full | null {
  const running = threads.filter(thread => thread.running !== null);
  const workers = new Map<BotId, number>();
  for (const thread of running) if (!isMain(thread)) workers.set(thread.bot, (workers.get(thread.bot) ?? 0) + 1);
  const allWorkers = running.filter(thread => !isMain(thread)).length;
  return thread => {
    if (thread.running !== null || queueOf(thread).length === 0) return null;
    if (!isMain(thread) && (workers.get(thread.bot) ?? 0) >= WORKERS_PER_BOT) return 'bot';
    const hasRoom = running.length < deviceLimit && (isMain(thread) || allWorkers < deviceLimit - SLOTS_FOR_MAIN);
    return hasRoom ? null : 'device';
  };
}

function nextOf(seen: readonly SeenThread[], now: number): number | null {
  const times = seen.flatMap(({ view, live }) => [view.nextRunAt, reviewOf(view.thread, live)?.due ?? null]).filter(time => time !== null && time > now);
  return times.length === 0 ? null : Math.min(...times as number[]);
}

function nothingFound(error: unknown): null {
  if (error instanceof BotError && error.code === 'not_found') return null;
  throw error;
}

/** All entries of a list, or the first `max` of them. */
async function allPages<T>(
  read: (page?: PageOf) => Promise<{ readonly items: readonly T[]; readonly next: PageOf['after'] | null }>, max = Number.POSITIVE_INFINITY,
): Promise<readonly T[]> {
  const all: T[] = [];
  for (let after: PageOf['after'] | null | undefined; after !== null && all.length < max;) {
    const page = await read(after === undefined ? undefined : { after });
    all.push(...page.items);
    after = page.next;
  }
  return all;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}
