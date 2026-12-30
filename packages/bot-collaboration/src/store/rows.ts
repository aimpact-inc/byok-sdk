/** Which row of the store holds what, and what one command reads and writes. */
import { type AgentId, type InstallationId, type RunId, type TenantId, contentHash } from '@byok-sdk/kernel';
import { type ExtensionRowStore, type HeldObject, NEWEST_FIRST, type Place, type RowChange, type RowCheck } from '@byok-sdk/store';
import type { BotId, PersonId, ThreadId, TurnId } from '../ids.js';
import {
  ACTIVE_THREADS_MAX, type About, type Bot, type Card, type CardEnd, type Command, type Decision, type Effect, type Full, type Lane, type OpenRoutines,
  type Question, type QuestionEnd, type Reactions, type Receipt, type Root, type Routine, type Row, type RowTypes, type Rule, type Scope, type Slots, type SlotsOf,
  type Thread, type Turn, type TurnEnd, NOTHING_LIVE, asksOf, cardDueAt, connectionOf, isActive, isAllowed, isMain, isOpen, mayCloseAt, movedAt, newSlots,
  nextTurn, queueOf, questionDueAt, reviewOf, threadStatus, turnImages,
} from '../rules/index.js';
import { slotsKey } from '../rules/slots.js';
import { BotError } from './error.js';
import { type Table, change, load } from './table.js';

/**
 * Which threads to look for. Each is an index, so finding one thread costs the same however many there are.
 * - `ready_main`: the main thread of a Bot, when its next turn can start.
 * - `ready`: other threads of a Bot whose next turn is in this lane and can start. The one that waits longest is
 *   first.
 * - `blocked`: threads of a Bot whose next turn is blocked, for example after its settings changed.
 * - `blocked_by`: the same for the turns that one root pays for.
 * - `with_work`: threads of a Bot with a turn that waits or runs.
 * - `active`: threads of a Bot that count for {@link ACTIVE_THREADS_MAX}.
 * - `open`: open threads of a Bot beside the main one. The one that changed last is first.
 * - `all`: threads of a Bot beside the main one, also closed ones. The one that moved last is first.
 * - `needs_you`: threads of a Bot that need the owner, in the same order.
 * - `unseen`: threads of a Bot with a result that the owner has not seen, in the same order. The main thread is
 *   never here.
 * - `review`: results that the owner is asked about, by the time from which he is asked.
 * - `approved`: threads with an approved action that has not started, by the time of the approval.
 * - `acting`: threads with an action that somebody carries out, by its deadline.
 */
export type Find =
  | { readonly kind: 'ready_main' | 'blocked' | 'with_work' | 'active' | 'open' | 'all' | 'needs_you' | 'unseen'; readonly bot: BotId }
  | { readonly kind: 'ready'; readonly bot: BotId; readonly lane: Lane }
  | { readonly kind: 'blocked_by'; readonly root: TurnId }
  | { readonly kind: 'review' | 'approved' | 'acting' };

export interface Index {
  readonly index: string;
  readonly group: string;
}

export function indexOf(what: Find): Index {
  switch (what.kind) {
    case 'ready_main': return { index: 'ready.main', group: what.bot };
    case 'ready': return { index: `ready.${what.lane}`, group: what.bot };
    case 'blocked_by': return { index: what.kind, group: what.root };
    case 'blocked':
    case 'with_work':
    case 'active':
    case 'open':
    case 'all':
    case 'needs_you':
    case 'unseen': return { index: what.kind, group: what.bot };
    case 'review':
    case 'approved':
    case 'acting': return { index: what.kind, group: '' };
  }
}

/** The place that puts the newest first. */
const newestFirst = (at: number): bigint => NEWEST_FIRST - BigInt(at);

export const BOTS: Table<Bot> = { area: 'bot', key: bot => bot.id };

export const THREADS: Table<Thread> = {
  area: 'bot.thread',
  key: thread => thread.id,
  places: placesOf,
  wake: thread => earliest([...deadlines(thread), ...readySince(thread)]),
};

/** The index `thread` has the turns of a thread by their ordinal. */
export const TURNS: Table<Turn> = {
  area: 'bot.turn',
  key: turn => turn.id,
  places: turn => [{ index: 'thread', group: turn.thread, at: BigInt(turn.ordinal) }],
  holds: heldBy,
};

/** Those of a Bot that only observes and wanted to do something are in the index `observed` of the Bot, the newest first. */
export const TURN_ENDS: Table<TurnEnd> = { area: 'bot.turn_end', key: end => end.turn };
export const REACTIONS: Table<Reactions> = { area: 'bot.reactions', key: reactions => reactions.turn };
export const ROOTS: Table<Root> = { area: 'bot.root', key: root => root.id, wake: root => root.reports?.dueAt ?? null };
/** The index `turn` has those of a turn. */
export const QUESTIONS: Table<Question> = { area: 'bot.question', key: question => question.id, places: ({ about }) => [ofTurn(about)] };
export const QUESTION_ENDS: Table<QuestionEnd> = { area: 'bot.question_end', key: end => end.question };
/** The index `turn` has those of a turn. */
export const CARDS: Table<Card> = { area: 'bot.card', key: card => card.id, places: ({ about }) => [ofTurn(about)] };
/** Those with an action of which nobody knows how it ended are in the index `unclear` of the Bot, the newest first. */
export const CARD_ENDS: Table<CardEnd> = { area: 'bot.card_end', key: end => end.card };

/** The index `owner` has what a person allows now, the newest first. */
export const RULES: Table<Rule> = {
  area: 'bot.rule',
  key: rule => ruleKey(rule.owner, rule.scope, rule.action, connectionOf(rule.target)),
  places: rule => isAllowed(rule) ? [{ index: 'owner', group: rule.owner, at: newestFirst(rule.changedAt) }] : [],
};

export const SLOTS: Table<Slots> = { area: 'bot.slots', key: slots => slotsKey(slots.of) };
export const RECEIPTS: Table<Receipt> = { area: 'bot.receipt', key: receipt => receipt.key, wake: receipt => receipt.answer?.lookAt ?? null };

/** The index `bot` has the routines of a Bot, the newest first. */
export const ROUTINES: Table<Routine> = {
  area: 'bot.routine',
  key: routine => routine.id,
  places: routine => [{ index: 'bot', group: routine.bot, at: newestFirst(routine.createdAt) }],
  wake: routine => routine.next,
};

export const OPEN_ROUTINES: Table<OpenRoutines> = { area: 'bot.routines', key: open => open.bot };

const TABLES: { readonly [Kind in keyof RowTypes]: Table<RowTypes[Kind]> } = {
  bot: BOTS,
  thread: THREADS,
  turn: TURNS,
  turn_end: TURN_ENDS,
  reactions: REACTIONS,
  routine: ROUTINES,
  open_routines: OPEN_ROUTINES,
  root: ROOTS,
  slots: SLOTS,
  question: QUESTIONS,
  question_end: QUESTION_ENDS,
  card: CARDS,
  card_end: CARD_ENDS,
  rule: RULES,
  receipt: RECEIPTS,
};

/** The turn that a run works for. It is written with the run and never changes. */
export interface TurnRun {
  readonly run: RunId;
  readonly thread: ThreadId;
  readonly turn: TurnId;
  /** Who has to answer what the Bot asks with the result. */
  readonly owner: PersonId;
}

/** The index `turn` has those of a turn. */
export const TURN_RUNS: Table<TurnRun> = {
  area: 'bot.run',
  key: work => work.run,
  places: work => [{ index: 'turn', group: work.turn, at: 0n }],
};

/** An effect until somebody carried it out. The row stays after that, and only its name counts then. */
export interface Outgoing {
  readonly key: string;
  readonly waiting: { readonly effect: Effect; readonly since: number } | null;
}

export const EFFECTS: Table<Outgoing> = { area: 'bot.effect', key: outgoing => outgoing.key, wake: outgoing => outgoing.waiting?.since ?? null };

/** Something came free that threads can wait for. */
export interface Freeing {
  /** The room, see {@link roomOfHome}. */
  readonly key: string;
  readonly freedAt: number | null;
  /** The blocked turns of this Bot can start now too. */
  readonly unblocks: BotId | null;
}

export const FREED: Table<Freeing> = { area: 'bot.freed', key: freeing => freeing.key, wake: freeing => freeing.freedAt };

/**
 * Threads that wait for a slot, by the room that they wait for. The place stands beside those of {@link THREADS}
 * until the thread changes.
 */
export const WAITS = 'waits';
/** The main threads among those that wait for a device. They can use its last slot. */
export const WAITS_MAIN = 'waits.main';
const PAUSE_MS = 60_000;

/** The home that a run writes in. The rooms of slots have the name of their row. */
export function roomOfHome(installation: InstallationId, agent: AgentId): string {
  return `home/${installation}/${agent}`;
}

/** Where a thread of this Bot waits when this is full on that device. */
export function roomOf(full: Full, bot: BotId, device: InstallationId): string {
  switch (full) {
    case 'bot': return slotsKey({ kind: 'bot', bot });
    case 'device': return slotsKey({ kind: 'device', device });
    case 'home': return roomOfHome(device, bot);
  }
}

/** Until the device has the introduction of the Bot. */
export function roomOfIntroduction(installation: InstallationId, agent: AgentId): string {
  return `introduction/${installation}/${agent}`;
}

/** What whoever waits in this room found full, or `null` for the room of an introduction. */
export function fullIn(room: string): Full | null {
  const [kind] = room.split('/', 1);
  return kind === 'device' || kind === 'bot' || kind === 'home' ? kind : null;
}

/** The parts can hold any character, so each is quoted. */
export function ruleKey(owner: PersonId, scope: Scope, action: string, connection: string | null): string {
  const of = scope.kind === 'bot' ? JSON.stringify(scope.bot) : '*';
  return [JSON.stringify(owner), of, JSON.stringify(action), connection === null ? '-' : JSON.stringify(connection)].join('/');
}

/** When something may have to happen to a thread although nobody asks for it, without the start of its next turn. */
export function deadlines(thread: Thread): readonly number[] {
  const approved = asksOf(thread).flatMap(ask => ask.kind === 'card' && ask.step.kind === 'approved' ? [ask.step.approval.at] : []);
  return [mayCloseAt(thread), cardDueAt(thread), questionDueAt(thread), ...approved].filter(at => at !== null);
}

/** Since when the next turn can start. It has at most one time. */
export function readySince(thread: Thread): readonly number[] {
  const next = nextTurn(thread);
  return next && next.block === null ? [next.since] : [];
}

export function earliest(times: readonly number[]): number | null {
  return times.length === 0 ? null : Math.min(...times);
}

function placesOf(thread: Thread): readonly Place[] {
  const { bot } = thread;
  const places: Place[] = [];
  const add = (what: Find, at: bigint) => places.push({ ...indexOf(what), at });
  const isOther = !isMain(thread);
  if (thread.running || queueOf(thread).length > 0) add({ kind: 'with_work', bot }, BigInt(thread.createdAt));
  const next = nextTurn(thread);
  if (next?.block) {
    add({ kind: 'blocked', bot }, BigInt(next.since));
    add({ kind: 'blocked_by', root: next.root }, BigInt(next.since));
  } else if (next) {
    add(isOther ? { kind: 'ready', bot, lane: next.lane } : { kind: 'ready_main', bot }, BigInt(next.since));
  }
  if (isOther && isOpen(thread)) add({ kind: 'open', bot }, newestFirst(thread.last?.at ?? thread.createdAt));
  if (isActive(thread)) add({ kind: 'active', bot }, BigInt(thread.createdAt));
  const moved = newestFirst(movedAt(thread));
  if (isOther) add({ kind: 'all', bot }, moved);
  const status = threadStatus(thread).kind;
  if (status === 'needs_you') add({ kind: 'needs_you', bot }, moved);
  if (status === 'ready_for_review') add({ kind: 'unseen', bot }, moved);
  const due = reviewOf(thread, NOTHING_LIVE)?.due ?? null;
  if (due !== null) add({ kind: 'review' }, BigInt(due));
  const steps = asksOf(thread).flatMap(ask => ask.kind === 'card' ? [ask.step] : []);
  const approved = earliest(steps.flatMap(step => step.kind === 'approved' ? [step.approval.at] : []));
  if (approved !== null) add({ kind: 'approved' }, BigInt(approved));
  const acting = earliest(steps.flatMap(step => step.kind === 'acting' ? [step.until] : []));
  if (acting !== null) add({ kind: 'acting' }, BigInt(acting));
  return places;
}

function ofTurn(about: About): Place {
  return { index: 'turn', group: about.turn, at: 0n };
}

function heldBy(turn: Turn): readonly HeldObject[] {
  return turnImages(turn).map(({ blob }) => ({ hash: contentHash(blob.contentHash), byteSize: BigInt(blob.size), contentType: blob.contentType }));
}

/** The end of a turn or of a card does not name its Bot, so only the command that writes it can put it in an index of the Bot. */
function placeForBot(row: Row, bot: BotId): Place | null {
  switch (row.kind) {
    case 'turn_end': {
      const hasObserved = row.row.refused.some(({ why }) => why === 'only_observes');
      return hasObserved ? { index: 'observed', group: bot, at: newestFirst(row.row.at) } : null;
    }
    case 'card_end': {
      const { ending } = row.row;
      if (ending.kind !== 'approved' || ending.outcome.kind !== 'unknown') return null;
      const { later } = ending.outcome;
      // That nobody can find it out any more makes nothing clear.
      return later.kind === 'open' || later.report.kind === 'not_found_out' ? { index: 'unclear', group: bot, at: newestFirst(row.row.at) } : null;
    }
    default: return null;
  }
}

type Commit = Pick<Extract<Decision, { readonly kind: 'commit' }>, 'rows' | 'effects'>;
type StartRun = Extract<Effect, { readonly kind: 'start_run' }>;

const nameOf = ({ area, key }: { readonly area: string; readonly key: string }): string => JSON.stringify([area, key]);
const alsoAt = (row: RowChange, places: readonly Place[]): RowChange => ({ ...row, places: [...row.places ?? [], ...places] });

/**
 * The rows of one command, from the first read to the commit. Every row that it read must still be the same then,
 * written or not, so a command acts as if nothing else ran at the same time.
 *
 * A row that was missing is not checked. The command creates it, or it takes effect before whoever creates it at the
 * same time: a turn that found no rule asks the owner, and one that found no {@link Slots} starts nothing.
 */
export class Rows {
  readonly #store: ExtensionRowStore;
  readonly #tenant: TenantId;
  readonly #seen = new Map<string, { readonly area: string; readonly key: string; readonly revision: number | null }>();
  /** Names of new rows that exist already. */
  readonly #taken = new Set<string>();
  readonly #written = new Map<string, RowChange>();
  readonly #basis: RowCheck[] = [];
  readonly #beside: RowChange[] = [];

  constructor(store: ExtensionRowStore, tenant: TenantId) {
    this.#store = store;
    this.#tenant = tenant;
  }

  /** Rows of a caller that must be unchanged too. */
  dependOn(basis: readonly RowCheck[]): void {
    this.#basis.push(...basis);
  }

  /** Rows that no rule decides. */
  add(rows: readonly RowChange[]): void {
    this.#beside.push(...rows);
  }

  async read<T>(table: Table<T>, key: string): Promise<T | null> {
    const row = await load(this.#store, this.#tenant, table, key);
    const name = nameOf({ area: table.area, key });
    // When a row changed between two reads of it, the commit fails, as it must.
    if (!this.#seen.has(name)) this.#seen.set(name, { area: table.area, key, revision: row?.revision ?? null });
    return row?.value ?? null;
  }

  /** @throws {BotError} `not_found`. */
  async need<T>(table: Table<T>, key: string): Promise<T> {
    const row = await this.read(table, key);
    if (row === null) throw new BotError('not_found');
    return row;
  }

  /** The row as this command left it. */
  async slots(of: SlotsOf): Promise<Slots> {
    const key = slotsKey(of);
    const written = this.#written.get(nameOf({ area: SLOTS.area, key }));
    if (written) return JSON.parse(written.body) as Slots;
    return await this.read(SLOTS, key) ?? newSlots(of);
  }

  /** The slots of the workers of a Bot. The main thread is none of them, so its commands do not depend on that row. */
  async workers(thread: Thread): Promise<Slots> {
    const of: SlotsOf = { kind: 'bot', bot: thread.bot };
    return isMain(thread) ? newSlots(of) : this.slots(of);
  }

  /**
   * Threads of a Bot that are active, up to the most that a Bot can have. Nothing checks at the commit that no other
   * became active: only a turn of the main thread reads this, one at a time, and what the owner starts meanwhile
   * counts as started after it.
   */
  async countActive(bot: BotId): Promise<number> {
    const { index, group } = indexOf({ kind: 'active', bot });
    return (await this.#store.places(this.#tenant, THREADS.area, index, group, { limit: ACTIVE_THREADS_MAX })).length;
  }

  /** The command may create this row, so another one must not have the name. */
  async claimName<T>(table: Table<T>, key: string): Promise<void> {
    if (await this.read(table, key) !== null) this.#taken.add(nameOf({ area: table.area, key }));
  }

  /** @throws {BotError} `id_taken`. */
  put<T>(table: Table<T>, value: T): RowChange {
    const row = this.#changeOf(table, value);
    const name = nameOf(row);
    if (this.#taken.has(name) || this.#written.has(name)) throw new BotError('id_taken');
    this.#written.set(name, row);
    return row;
  }

  /** Like {@link put}, for a row that this command may have written before. */
  replace<T>(table: Table<T>, value: T): void {
    const row = this.#changeOf(table, value);
    this.#written.set(nameOf(row), row);
  }

  /**
   * Lets a thread wait in a room, without a time at which to try the start again. It is due again at `until` when
   * nothing comes free. What is due now cannot happen now, or it would have happened before a start, so it is tried
   * again after a pause.
   */
  wait(thread: Thread, room: string, since: number, until: number | null, now: number): void {
    const later = deadlines(thread).map(at => at <= now ? now + PAUSE_MS : at);
    const wake = earliest(until === null ? later : [...later, until]);
    const place = { index: WAITS, group: room, at: BigInt(since) };
    const isForMain = isMain(thread) && fullIn(room) === 'device';
    const row = alsoAt(this.#changeOf(THREADS, thread), isForMain ? [place, { ...place, index: WAITS_MAIN }] : [place]);
    this.#written.set(nameOf(row), { ...row, wake: wake === null ? null : BigInt(wake) });
  }

  /**
   * Notes for the threads that wait that there may be a slot now: in one of the rows of {@link Slots} that this
   * command wrote, or in one of these homes. The cost does not depend on how many threads wait.
   */
  async tellWaiting(homes: readonly string[], now: number): Promise<void> {
    const slots = [...this.#written.values()].filter(({ area }) => area === SLOTS.area).map(({ key }) => key);
    for (const key of [...slots, ...homes]) {
      const [first] = await this.#store.places(this.#tenant, THREADS.area, WAITS, key, { limit: 1 });
      if (!first) continue;
      await this.read(FREED, key);
      this.replace(FREED, { key, freedAt: now, unblocks: null });
    }
  }

  /**
   * Takes the decision about a command. The run that it starts is for the caller, and all other effects are rows.
   *
   * @throws {BotError} `id_taken`.
   */
  decided({ rows, effects }: Commit, command: Command, now: number): StartRun | null {
    // Whatever ends does so in the thread that the command names.
    const bot = 'thread' in command ? command.thread.bot : undefined;
    const written = rows.map(row => {
      const change = this.#putRow(row);
      const place = bot === undefined ? null : placeForBot(row, bot);
      if (place) this.#written.set(nameOf(change), alsoAt(change, [place]));
      return change;
    });
    const [cause] = written;
    let starts: StartRun | null = null;
    for (const [number, effect] of effects.entries()) {
      if (effect.kind === 'start_run') {
        starts = effect;
        continue;
      }
      if (!cause) throw new Error('an effect without a row');
      // No other decision writes this revision of the row, so the name is unique.
      const key = `${cause.area}/${(cause.expected ?? 0) + 1}/${number}/${cause.key}`;
      this.put(EFFECTS, { key, waiting: { effect, since: now } });
    }
    return starts;
  }

  /** What the commit writes, and what must be unchanged. `basis` holds rows of the caller. */
  finish(basis: readonly RowCheck[] = []): { readonly checks: readonly RowCheck[]; readonly rows: readonly RowChange[] } {
    const rows = [...this.#written.values(), ...this.#beside];
    const read = [...this.#seen.values()].flatMap(({ area, key, revision }) => revision === null ? [] : [{ area, key, revision }]);
    const written = new Set(rows.map(nameOf));
    return { checks: [...this.#basis, ...basis, ...read].filter(check => !written.has(nameOf(check))), rows };
  }

  #putRow<Kind extends keyof RowTypes>({ kind, row }: { readonly kind: Kind; readonly row: RowTypes[Kind] }): RowChange {
    return this.put(TABLES[kind], row);
  }

  #changeOf<T>(table: Table<T>, value: T): RowChange {
    return change(table, value, this.#seen.get(nameOf({ area: table.area, key: table.key(value) }))?.revision ?? null);
  }
}
