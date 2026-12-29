/**
 * What an interface shows of the Bots of one person.
 *
 * Every view is made from the stored rows at the time of the read, and `threadStatus` decides what a thread shows. To
 * everybody but the owner of a Bot, nothing of it exists. A read finds each entry by an index, so it costs the same
 * however long the history is, and it never counts: {@link Page.next} only says that there is more.
 *
 * A view needs several reads, and a row can change between two of them. So call `RunStore.listenTenant` first, then
 * read, and read again when the news came in between. Also read again after some time without news, as it says there.
 *
 * No row holds what only a Host knows at the moment: whether a running agent asks for permission to use a tool, what is
 * left of a quota, and what a turn that waits for a slot waits for.
 */
import type { AttemptId, Run, TenantId } from '@byok-sdk/kernel';
import { runAttemptId, runAttemptIds } from '@byok-sdk/kernel/run';
import { NEWEST_FIRST, type RunStore } from '@byok-sdk/store';
import type { BotId, PersonId, ThreadId, TurnId } from './ids.js';
import { DELIVERIES, UNDELIVERED } from './messaging/rows.js';
import {
  type Bot, type Card, type CardEnd, type Delivery, type Question, type QuestionEnd, type Reactions, type Routine, type Rule, type Status, type Thread,
  type Turn, type TurnEnd, threadStatus,
} from './rules/index.js';
import { BotError, PROFILES, type Profile, ownerOf } from './store/index.js';
import {
  BOTS, CARDS, CARD_ENDS, type Find, type Index, QUESTIONS, QUESTION_ENDS, REACTIONS, ROUTINES, RULES, THREADS, TURNS, TURN_ENDS, TURN_RUNS, indexOf,
} from './store/rows.js';
import { type Table, load } from './store/table.js';
import { ANSWERS, type Answer } from './turns/rows.js';

/** The most entries of a page, whatever the caller asks for. */
export const PAGE_MAX = 50;
/** How long an action whose end nobody knows stays in {@link Views.unclear}. */
export const UNCLEAR_MS = 30 * 24 * 60 * 60 * 1000;
/** The characters (code points) of {@link ThreadView.words}. */
export const WORDS_MAX = 200;

export interface Page<T, C = Cursor> {
  readonly items: readonly T[];
  /** Where the next page begins. `null` when nothing is left in this direction. */
  readonly next: C | null;
}

/** The place of an entry in a list. It holds for the list that gave it. */
export interface Cursor {
  readonly at: bigint;
  readonly key: string;
}

/** Which part of a list to read: the entries after `after`, or the first ones. */
export interface PageOf {
  /** {@link Page.next} of the page before. */
  readonly after?: Cursor;
  /** 1 to {@link PAGE_MAX}, which is also what a caller gets who does not say. */
  readonly limit?: number;
}

export interface BotView {
  readonly profile: Profile;
  readonly bot: Bot;
  readonly main: ThreadView;
  /** The newest turn of the main thread. */
  readonly latest: TurnView | null;
  /** A turn waits or runs in one of its threads. */
  readonly hasWork: boolean;
  /** Something is in {@link Views.threads} for `needs_you`, in {@link Views.unclear} or in {@link Views.undelivered}. */
  readonly needsYou: boolean;
  /** Something is in {@link Views.threads} for `unseen`. */
  readonly hasResults: boolean;
}

export interface ThreadView {
  readonly thread: Thread;
  readonly status: Status;
  /** The beginning of the last answer. */
  readonly words: string | null;
  /** When its routine starts next, in milliseconds since 1970. */
  readonly nextRunAt: number | null;
}

/**
 * Threads of a Bot that go together.
 * - `all`: all beside the main one, open and closed.
 * - `needs_you`: those that show `needs_you`, also the main one: with a question, a card, a turn that failed, or one
 *   that cannot start.
 * - `unseen`: those that show `ready_for_review`.
 */
export type Listed = 'all' | 'needs_you' | 'unseen';

/**
 * One turn as it is stored. What it waits for, which run it has and where its open cards and questions stand is in its
 * thread: see `queueOf`, `Thread.running` and `asksOf`.
 */
export interface TurnView {
  readonly turn: Turn;
  readonly end: TurnEnd | null;
  readonly answer: Answer | null;
  /** To the messages of the turn. */
  readonly reactions: Reactions | null;
  /** What it asked the owner. */
  readonly cards: readonly CardView[];
  readonly questions: readonly QuestionView[];
}

export interface CardView {
  readonly card: Card;
  readonly end: CardEnd | null;
}

export interface QuestionView {
  readonly question: Question;
  readonly end: QuestionEnd | null;
}

export interface RoutineView {
  readonly routine: Routine;
  readonly thread: ThreadView;
}

/** Which turns of a thread to read, by `Turn.ordinal`. */
export type Which = 'newest' | { readonly before: number } | { readonly after: number };

/** What somebody knows of a turn. `attempt` is an attempt of its run, which a device names as its task. */
export type Known = { readonly turn: TurnId } | { readonly attempt: AttemptId };

export interface Located {
  readonly bot: BotId;
  readonly thread: ThreadId;
  readonly turn: TurnId;
}

/**
 * Reads what one person can see. `person` is whom the Host has verified, and `now` is in milliseconds since 1970. What
 * belongs to somebody else, or to nobody, fails with the code `not_found` of {@link BotError}.
 */
export class Views {
  readonly #store: RunStore;

  constructor(store: RunStore) {
    this.#store = store;
  }

  /** All Bots of a person, also those that he stopped, in the order of their ids. */
  async bots(tenant: TenantId, person: PersonId, now: bigint, page?: PageOf): Promise<Page<BotView>> {
    const { keys, next } = await this.#page(tenant, PROFILES, { index: 'owner', group: person }, page);
    const items: BotView[] = [];
    for (const key of keys) {
      const profile = await this.#need(tenant, PROFILES, key);
      const bot = await this.#get(tenant, BOTS, key);
      // A crash can leave a profile without its Bot. See `Turns.create`.
      if (!bot) continue;
      const main = await this.#need(tenant, THREADS, bot.main);
      const { items: [latest = null] } = await this.#turnsOf(tenant, main, 'newest', 1);
      items.push({
        profile,
        bot,
        main: await this.#view(tenant, main),
        latest,
        hasWork: await this.#hasAny(tenant, { kind: 'with_work', bot: bot.id }),
        needsYou: await this.#needsYou(tenant, bot.id, now),
        hasResults: await this.#hasAny(tenant, { kind: 'unseen', bot: bot.id }),
      });
    }
    return { items, next };
  }

  /**
   * The thread in which something happened last is first. One that changes between two pages can come twice or not at
   * all.
   */
  async threads(tenant: TenantId, person: PersonId, bot: BotId, listed: Listed, page?: PageOf): Promise<Page<ThreadView>> {
    await this.#checkOwner(tenant, bot, person);
    const keys = await this.#page(tenant, THREADS, indexOf({ kind: listed, bot }), page);
    return itemsOf(keys, async key => this.#view(tenant, await this.#need(tenant, THREADS, key)));
  }

  /**
   * Actions of the last {@link UNCLEAR_MS} of which nobody knows whether they happened, the newest first. An older one
   * still says so in its thread.
   */
  async unclear(tenant: TenantId, person: PersonId, bot: BotId, now: bigint, page?: PageOf): Promise<Page<CardView>> {
    await this.#checkOwner(tenant, bot, person);
    return itemsOf(await this.#unclear(tenant, bot, now, page), key => this.#card(tenant, key));
  }

  /**
   * Messages of a Bot that did not arrive, or perhaps not, and that the owner can send again with `Messaging.again`. The
   * newest first.
   */
  async undelivered(tenant: TenantId, person: PersonId, bot: BotId, now: bigint, page?: PageOf): Promise<Page<Delivery>> {
    await this.#checkOwner(tenant, bot, person);
    const keys = await this.#page(tenant, DELIVERIES, { index: UNDELIVERED, group: bot }, { ...page, after: page?.after ?? since(now) });
    return itemsOf(keys, key => this.#need(tenant, DELIVERIES, key));
  }

  /** What a person allows for good now, the newest first. */
  async rules(tenant: TenantId, person: PersonId, page?: PageOf): Promise<Page<Rule>> {
    return itemsOf(await this.#page(tenant, RULES, { index: 'owner', group: person }, page), key => this.#need(tenant, RULES, key));
  }

  /** The routines of a Bot, also those that ended, the newest first. */
  async routines(tenant: TenantId, person: PersonId, bot: BotId, page?: PageOf): Promise<Page<RoutineView>> {
    await this.#checkOwner(tenant, bot, person);
    return itemsOf(await this.#page(tenant, ROUTINES, { index: 'bot', group: bot }, page), async key => ({
      routine: await this.#need(tenant, ROUTINES, key),
      // The thread of a routine has the same id.
      thread: await this.#view(tenant, await this.#need(tenant, THREADS, key)),
    }));
  }

  /**
   * Turns of a Bot that wanted to do something while it only observes, the newest first. The end of each says what it
   * was.
   */
  async observed(tenant: TenantId, person: PersonId, bot: BotId, page?: PageOf): Promise<Page<TurnView>> {
    await this.#checkOwner(tenant, bot, person);
    return itemsOf(await this.#page(tenant, TURN_ENDS, { index: 'observed', group: bot }, page), key => this.#turn(tenant, key));
  }

  async thread(tenant: TenantId, person: PersonId, thread: ThreadId): Promise<ThreadView> {
    return this.#view(tenant, await this.#owned(tenant, person, thread));
  }

  /** Turns of a thread, always the oldest first. Their order never changes. */
  async turns(tenant: TenantId, person: PersonId, thread: ThreadId, which: Which, limit = PAGE_MAX): Promise<Page<TurnView, Which>> {
    return this.#turnsOf(tenant, await this.#owned(tenant, person, thread), which, limit);
  }

  /** The attempt that the running turn of a thread waits for. `null` when nothing runs, and between two attempts. */
  async attempt(tenant: TenantId, person: PersonId, thread: ThreadId): Promise<AttemptId | null> {
    const { running } = await this.#owned(tenant, person, thread);
    const run = running && await this.#store.loadRun(tenant, running.run);
    return run && runAttemptId(run);
  }

  /**
   * All attempts of a turn, the oldest first, also after its end. A turn whose run did not start can have another run,
   * and each run can have several attempts.
   */
  async attempts(tenant: TenantId, person: PersonId, turn: TurnId): Promise<readonly AttemptId[]> {
    await this.#owned(tenant, person, (await this.#threadOf(tenant, turn)).thread);
    const runs: Run[] = [];
    for (const { key } of await this.#keys(tenant, TURN_RUNS, { index: 'turn', group: turn }, undefined, PAGE_MAX)) {
      const { run: id } = await this.#need(tenant, TURN_RUNS, key);
      const run = await this.#store.loadRun(tenant, id);
      if (run) runs.push(run);
    }
    return runs.sort((one, other) => Number(one.submitted - other.submitted)).flatMap(runAttemptIds);
  }

  async locate(tenant: TenantId, person: PersonId, known: Known): Promise<Located> {
    const { thread, turn } = 'turn' in known ? await this.#threadOf(tenant, known.turn) : await this.#turnOf(tenant, known.attempt);
    const { bot } = await this.#owned(tenant, person, thread);
    return { bot, thread, turn };
  }

  async #threadOf(tenant: TenantId, id: TurnId): Promise<Omit<Located, 'bot'>> {
    const { thread } = await this.#need(tenant, TURNS, id);
    return { thread, turn: id };
  }

  async #turnOf(tenant: TenantId, id: AttemptId): Promise<Omit<Located, 'bot'>> {
    const run = (await this.#store.loadAttempt(tenant, id))?.value.run;
    if (run === undefined) throw new BotError('not_found');
    return this.#need(tenant, TURN_RUNS, run);
  }

  async #view(tenant: TenantId, thread: Thread): Promise<ThreadView> {
    const routine = thread.origin.kind === 'routine' ? await this.#get(tenant, ROUTINES, thread.id) : null;
    const nextRunAt = routine?.next ?? null;
    const answer = thread.last && await this.#get(tenant, ANSWERS, thread.last.turn);
    return { thread, status: threadStatus(thread, { nextRunAt }), words: answer && beginningOf(answer.text), nextRunAt };
  }

  async #turnsOf(tenant: TenantId, thread: Thread, which: Which, limit: number): Promise<Page<TurnView, Which>> {
    const { first, until, next } = rangeOf(which, sizeOf(limit), thread.turns);
    if (first >= until) return { items: [], next };
    const start = { at: BigInt(first), key: '' };
    const keys = await this.#keys(tenant, TURNS, { index: 'thread', group: thread.id }, start, until - first);
    return itemsOf({ keys: keys.map(({ key }) => key), next }, key => this.#turn(tenant, key));
  }

  async #turn(tenant: TenantId, key: string): Promise<TurnView> {
    const of = { index: 'turn', group: key };
    const cards: CardView[] = [];
    for (const { key: card } of await this.#keys(tenant, CARDS, of, undefined, PAGE_MAX)) cards.push(await this.#card(tenant, card));
    const questions: QuestionView[] = [];
    for (const { key: id } of await this.#keys(tenant, QUESTIONS, of, undefined, PAGE_MAX)) {
      questions.push({ question: await this.#need(tenant, QUESTIONS, id), end: await this.#get(tenant, QUESTION_ENDS, id) });
    }
    return {
      turn: await this.#need(tenant, TURNS, key),
      end: await this.#get(tenant, TURN_ENDS, key),
      answer: await this.#get(tenant, ANSWERS, key),
      reactions: await this.#get(tenant, REACTIONS, key),
      cards,
      questions,
    };
  }

  async #card(tenant: TenantId, key: string): Promise<CardView> {
    return { card: await this.#need(tenant, CARDS, key), end: await this.#get(tenant, CARD_ENDS, key) };
  }

  async #needsYou(tenant: TenantId, bot: BotId, now: bigint): Promise<boolean> {
    if (await this.#hasAny(tenant, { kind: 'needs_you', bot })) return true;
    if ((await this.#unclear(tenant, bot, now, { limit: 1 })).keys.length > 0) return true;
    return (await this.#keys(tenant, DELIVERIES, { index: UNDELIVERED, group: bot }, since(now), 1)).length > 0;
  }

  #unclear(tenant: TenantId, bot: BotId, now: bigint, page: PageOf | undefined): Promise<Keys> {
    const oldest = now - BigInt(UNCLEAR_MS);
    return this.#page(tenant, CARD_ENDS, { index: 'unclear', group: bot }, page, ({ at }) => NEWEST_FIRST - at >= oldest);
  }

  /** Nobody else learns that the Bot exists. */
  async #checkOwner(tenant: TenantId, bot: BotId, person: PersonId): Promise<void> {
    if (await ownerOf(this.#store, tenant, bot) !== person) throw new BotError('not_found');
  }

  async #owned(tenant: TenantId, person: PersonId, id: ThreadId): Promise<Thread> {
    const thread = await this.#need(tenant, THREADS, id);
    await this.#checkOwner(tenant, thread.bot, person);
    return thread;
  }

  async #get<T>(tenant: TenantId, table: Table<T>, key: string): Promise<T | null> {
    return (await load(this.#store, tenant, table, key))?.value ?? null;
  }

  async #need<T>(tenant: TenantId, table: Table<T>, key: string): Promise<T> {
    const row = await this.#get(tenant, table, key);
    if (row === null) throw new BotError('not_found');
    return row;
  }

  async #hasAny(tenant: TenantId, what: Find): Promise<boolean> {
    return (await this.#keys(tenant, THREADS, indexOf(what), undefined, 1)).length > 0;
  }

  /** A page of keys. It reads one more to know whether there is another page. The first one that is not `listed` ends the list. */
  async #page<T>(
    tenant: TenantId, table: Table<T>, of: Index, { after, limit = PAGE_MAX }: PageOf = {}, listed: (place: Cursor) => boolean = () => true,
  ): Promise<Keys> {
    const count = sizeOf(limit);
    const found = await this.#keys(tenant, table, of, after, count + 1);
    const end = found.findIndex(place => !listed(place));
    const places = end < 0 ? found : found.slice(0, end);
    const page = places.slice(0, count);
    return { keys: page.map(({ key }) => key), next: places.length > count ? page.at(-1) ?? null : null };
  }

  #keys<T>(tenant: TenantId, { area }: Table<T>, { index, group }: Index, after: Cursor | undefined, limit: number): Promise<readonly Cursor[]> {
    return this.#store.places(tenant, area, index, group, { limit, ...(after ? { after } : {}) });
  }
}

/** A page before its rows are read. */
interface Keys<C = Cursor> {
  readonly keys: readonly string[];
  readonly next: C | null;
}

async function itemsOf<T, C>({ keys, next }: Keys<C>, read: (key: string) => Promise<T>): Promise<Page<T, C>> {
  const items: T[] = [];
  for (const key of keys) items.push(await read(key));
  return { items, next };
}

/** Before everything that is not newer than this, in a list with the newest first. */
function since(time: bigint): Cursor {
  return { at: NEWEST_FIRST - time, key: '' };
}

function sizeOf(limit: number): number {
  return Math.min(Math.max(limit, 1), PAGE_MAX);
}

/** The positions from `first` to the one before `until`. A thread has them from 1 without a gap, so one index serves both directions. */
function rangeOf(which: Which, count: number, turns: number): { readonly first: number; readonly until: number; readonly next: Which | null } {
  const end = turns + 1;
  if (which !== 'newest' && 'after' in which) {
    const first = Math.min(Math.max(which.after, 0), turns) + 1;
    const until = Math.min(first + count, end);
    return { first, until, next: until < end ? { after: until - 1 } : null };
  }
  const until = which === 'newest' ? end : Math.min(Math.max(which.before, 1), end);
  const first = Math.max(until - count, 1);
  return { first, until, next: first > 1 ? { before: first } : null };
}

function beginningOf(text: string): string {
  // A character takes at most two places in a string, so this never spreads a long answer.
  return [...text.slice(0, 2 * WORDS_MAX)].slice(0, WORDS_MAX).join('');
}
