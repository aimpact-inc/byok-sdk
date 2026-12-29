/** The Bots of all tenants, as they are stored. */
import { type InstallationId, type RunId, type Submission, type TenantId, runQueueKey } from '@byok-sdk/kernel';
import { DEFAULT_RUN_RETRY } from '@byok-sdk/kernel/run';
import type { Added, GivenHome, Join, Runs, Work } from '@byok-sdk/host';
import {
  JoinRefusedError, NEWEST_FIRST, type RowChange, type RowCheck, RunIdReusedError, type RunStore, StoreConflictError, type Versioned,
  type WakingRow,
} from '@byok-sdk/store';
import { type BotId, type CardId, type PersonId, type QuestionId, type ThreadId, type TurnId, threadId } from '../ids.js';
import {
  type Bot, type Card, type CardEnd, type CommandOf, type Decision, type Effect, type Full, type Limits, type Plan, type Question,
  type QuestionEnd, type Reactions, Refused, type Replaced, type Reply, type Root, type Rule, type Scope, type Setup, type Slots, type Thread,
  type Turn, type TurnEnd, decide, decideOnce, isMain, nextTurn,
} from '../rules/index.js';
import { slotsKey, writesHome } from '../rules/slots.js';
import { unblockNext } from '../rules/thread.js';
import { BotError, toBotError } from './error.js';
import { type ActionToClaim, type Intent, claimOf, commandOf } from './intent.js';
import { untoldNews } from './news.js';
import { type CleanedReceipts, cleanReceipts } from './retention.js';
import {
  BOTS, CARDS, CARD_ENDS, EFFECTS, FREED, type Find, type Index, QUESTIONS, QUESTION_ENDS, REACTIONS, RECEIPTS, ROOTS, RULES, Rows, SLOTS, THREADS, TURNS,
  TURN_ENDS, TURN_RUNS, type TurnRun, WAITS, WAITS_MAIN, deadlines, earliest, fullIn, indexOf, readySince, roomOfHome, roomOfIntroduction, ruleKey,
} from './rows.js';
import { PAGE, type Table, change, isUnchanged, load, untilWritten, write } from './table.js';

/** The identity that a caller gives to a command, so that sending it again changes nothing. */
export interface Request {
  /** Unique in the tenant. */
  readonly key: string;
  /** Digest of all that decides what the command does, without the ids that the Host makes for it: a repetition has others. */
  readonly digest: string;
}

/** One command that changes no run. */
export interface Call {
  /** Without it, a repetition is a second command. */
  readonly request?: Request;
  /**
   * Rows of the caller that made it send this command, such as the settings that offer no model. When one of them has
   * changed, the call fails with `outdated`.
   */
  readonly basis?: readonly RowCheck[];
  /** Rows of the caller that are written with those of the command. A repetition and a refusal do not write them. */
  readonly beside?: readonly RowChange[];
  readonly intent: Intent;
}

/** The rows that say that an action has started, for the commit that starts it. */
export interface Claim {
  readonly rows: readonly RowChange[];
  readonly checks: readonly RowCheck[];
}

/** Asks for a run of the next turn of a thread. */
export interface RunStart {
  readonly thread: ThreadId;
  readonly turn: TurnId;
  /**
   * Of the row of the turn from which the caller makes the offer. A message can still join the turn, and the agent
   * would never read it.
   */
  readonly turnRevision: number;
  /** A repetition names the same run. */
  readonly run: RunId;
  /** Who has to answer what the Bot asks with the result. */
  readonly owner: PersonId;
  readonly setup: Setup;
  /** For a thread that gets its model with this run. */
  readonly replaces: Replaced | null;
  readonly device: InstallationId;
  readonly deviceLimit: number;
  /** They hold where the owner set nothing for the root. */
  readonly limits: Limits;
  /** How long the run may take until a device has finished it, in ms. */
  readonly wait: bigint;
  /** See {@link Call.basis}. */
  readonly basis: readonly RowCheck[];
  /** Rows of the caller that are written when the run starts. */
  readonly beside: readonly RowChange[];
  /**
   * More rows for the commit that blocks the turn because its budget is used up. `thread` is as it was before. After a
   * lost race it is asked again, so it reads its rows inside of the call.
   */
  readonly exhausted: (thread: Thread) => Promise<readonly RowChange[]>;
}

/** The content of a run. */
export type RunContent = Pick<Work, 'offer' | 'messageContext'>;

export type StartOutcome =
  /** The run of this call exists. */
  | { readonly kind: 'run' }
  /** The thread waits, and is not due any more. `Bots.rooms` tells when something may be free again. */
  | { readonly kind: 'waits'; readonly full: Full }
  /** The thread changed instead: its turn is blocked, or its Bot stopped. */
  | { readonly kind: 'nothing' };

/** A thread in an index. */
export interface At {
  /** The place, see {@link Find}. The newest first is `NEWEST_FIRST` minus the time. */
  readonly at: bigint;
  readonly thread: ThreadId;
}

/** An effect that nobody has carried out yet. An error is about this row alone. */
export type PendingEffect = {
  /** Its place in the order of `Bots.effects`. */
  readonly row: WakingRow;
} & (
  | { readonly kind: 'effect'; readonly effect: Effect; readonly revision: number }
  | { readonly kind: 'unreadable'; readonly error: unknown }
);

/** There may be something free for threads that wait for it. */
export interface FreedRoom {
  readonly row: WakingRow;
  readonly revision: number;
  /** What whoever waits here found full. `null`: they wait for the introduction of their Bot. */
  readonly full: Full | null;
  /** The blocked turns of this Bot can start now too. */
  readonly unblocks: BotId | null;
}

/** What a tenant has stored about its Bots. */
export class Reader {
  constructor(readonly store: RunStore) {}

  bot(tenant: TenantId, id: BotId): Promise<Bot | null> {
    return this.#get(tenant, BOTS, id);
  }

  thread(tenant: TenantId, id: ThreadId): Promise<Thread | null> {
    return this.#get(tenant, THREADS, id);
  }

  turn(tenant: TenantId, id: TurnId): Promise<Turn | null> {
    return this.#get(tenant, TURNS, id);
  }

  /** `null` while the turn waits or runs. */
  turnEnd(tenant: TenantId, id: TurnId): Promise<TurnEnd | null> {
    return this.#get(tenant, TURN_ENDS, id);
  }

  /** How the Bot reacted to the messages of this turn. */
  reactions(tenant: TenantId, id: TurnId): Promise<Reactions | null> {
    return this.#get(tenant, REACTIONS, id);
  }

  root(tenant: TenantId, id: TurnId): Promise<Root | null> {
    return this.#get(tenant, ROOTS, id);
  }

  card(tenant: TenantId, id: CardId): Promise<Card | null> {
    return this.#get(tenant, CARDS, id);
  }

  /** `null` while the thread of the card lists it. */
  cardEnd(tenant: TenantId, id: CardId): Promise<CardEnd | null> {
    return this.#get(tenant, CARD_ENDS, id);
  }

  question(tenant: TenantId, id: QuestionId): Promise<Question | null> {
    return this.#get(tenant, QUESTIONS, id);
  }

  /** `null` while the thread of the question lists it. */
  questionEnd(tenant: TenantId, id: QuestionId): Promise<QuestionEnd | null> {
    return this.#get(tenant, QUESTION_ENDS, id);
  }

  rule(tenant: TenantId, owner: PersonId, scope: Scope, action: string, connection: string | null): Promise<Rule | null> {
    return this.#get(tenant, RULES, ruleKey(owner, scope, action, connection));
  }

  /**
   * Threads in the order of their index, after the last one of an earlier page. A thread that changed in between can be
   * missing or come again.
   */
  find(tenant: TenantId, what: Find, after: At | null = null, limit = PAGE): Promise<readonly At[]> {
    return threadsIn(this.store, tenant, indexOf(what), after, limit);
  }

  async #get<T>(tenant: TenantId, table: Table<T>, key: string): Promise<T | null> {
    return (await load(this.store, tenant, table, key))?.value ?? null;
  }
}

/** The run of a start may not wait for another one, and its rows fit only once. */
const OUTRUN = 'outrun';

/**
 * Changes the Bots. Nobody asks here whose command it is: that is the business of `Turns.command`. The follower of the
 * runs has to call `follow`. Every method that takes `now` takes milliseconds since 1970.
 */
export class Bots extends Reader {
  readonly #runs: Runs;

  constructor(runs: Runs) {
    super(runs.store);
    this.#runs = runs;
  }

  /** @throws {BotError} and what the store throws, such as `ObjectNotHereError` for an image that is not stored. */
  execute(tenant: TenantId, { request, basis = [], beside = [], intent }: Call, now: bigint): Promise<Reply> {
    const at = Number(now);
    return untilWritten(async () => {
      const rows = new Rows(this.store, tenant);
      const command = await commandOf(rows, intent, at);
      // This is the last read. Whoever answered the same request wrote its receipt together with the rows above, so what
      // it changed there never looks like somebody else's work.
      const receipt = request ? await rows.read(RECEIPTS, request.key) : null;
      if (!receipt && !await isUnchanged(this.store, tenant, basis)) throw new BotError('outdated');
      const decision = ruled(() => request ? decideOnce({ ...request, receipt }, command, at) : decide(command, at));
      if (decision.kind === 'commit') {
        rows.decided(decision, command, at);
        rows.add(await untoldNews(this.store, tenant, command, decision.rows));
        rows.add(beside);
        await this.store.writeRows(tenant, rows.finish(basis));
      }
      return decision.reply;
    });
  }

  /**
   * Prepares the claim of an action. Whoever writes its rows carries the action out, and nobody else ever does. `null`
   * when the action cannot start: its card has ended here.
   *
   * After an error of the commit the claim may have been written: read the thread, and when its step `acting` has this
   * claim, the action is this caller's.
   */
  claim(tenant: TenantId, act: ActionToClaim, now: bigint): Promise<Claim | null> {
    const at = Number(now);
    return untilWritten(async () => {
      const rows = new Rows(this.store, tenant);
      const command = await claimOf(rows, act);
      const decision = ruled(() => decide(command, at));
      if (decision.kind === 'unchanged') return null;
      rows.decided(decision, command, at);
      rows.add(await untoldNews(this.store, tenant, command, decision.rows));
      const claim = rows.finish();
      if (decision.reply.kind === 'act') return claim;
      await this.store.writeRows(tenant, claim);
      return null;
    });
  }

  /**
   * Starts the next turn of a thread in the commit that submits its run. A refusal writes nothing, and a turn without
   * room takes no slot and stays in {@link find}. `offer` makes the content of the run, once it is certain which session
   * the run gets.
   */
  async start(tenant: TenantId, start: RunStart, offer: (plan: Plan) => RunContent, now: bigint): Promise<StartOutcome> {
    try {
      return await untilWritten(() => this.#tryStart(tenant, start, offer, now));
    } catch (error) {
      // The caller can have lost the answer, or another Host makes the same start.
      const isMade = error instanceof BotError && (error.code === 'id_taken' || error.refusal === 'thread_busy');
      const work = isMade ? await load(this.store, tenant, TURN_RUNS, start.run) : null;
      if (work && isOf(start, work.value)) return { kind: 'run' };
      throw error;
    }
  }

  async #tryStart(tenant: TenantId, start: RunStart, offer: (plan: Plan) => RunContent, now: bigint): Promise<StartOutcome> {
    const at = Number(now);
    const rows = new Rows(this.store, tenant);
    const thread = await rows.need(THREADS, start.thread);
    // The run is read after its thread: see the receipt in `execute`.
    if (await rows.read(TURN_RUNS, start.run)) throw new BotError('id_taken');
    const basis = [...start.basis, { area: TURNS.area, key: start.turn, revision: start.turnRevision }];
    const asked = await load(this.store, tenant, TURNS, start.turn);
    if (asked?.revision !== start.turnRevision || !await isUnchanged(this.store, tenant, start.basis)) throw new BotError('outdated');
    const next = nextTurn(thread);
    if (!next) throw new BotError({ refusal: thread.running ? 'thread_busy' : 'nothing_to_start' });
    const bot = await rows.need(BOTS, thread.bot);
    const root = await rows.need(ROOTS, next.root);
    const workers = await rows.workers(thread);
    const device = await rows.slots({ kind: 'device', device: start.device });
    const writes = writesHome(thread, asked.value);
    const submission = submissionOf(thread, start, writes);
    const isTaken = ((await this.store.loadQueue(tenant, runQueueKey(submission)))?.value.holder ?? null) !== null;
    // Somebody else submitted a run for this thread.
    if (isTaken && !writes) throw new BotError({ refusal: 'thread_busy' });

    const { turn, run, setup, replaces, deviceLimit, limits } = start;
    const command: CommandOf<'start'> = {
      kind: 'start', bot, thread, root, turn, run, setup, replaces, room: { workers, device, deviceLimit, homeTaken: isTaken }, limits,
    };
    let decision: Decision;
    try {
      decision = decide(command, at);
    } catch (error) {
      const full = error instanceof Refused && typeof error.refusal === 'object' ? error.refusal.full : null;
      if (full === null) throw toBotError(error);
      // Whoever frees a slot or a home writes one of these rows, so he sees this thread, or this commit fails.
      rows.replace(SLOTS, device);
      if (full === 'bot') rows.replace(SLOTS, workers);
      rows.wait(thread, roomOf(full, workers, device, submission), next.since, null, at);
      await this.store.writeRows(tenant, rows.finish(basis));
      return { kind: 'waits', full };
    }
    if (decision.kind === 'unchanged') return { kind: 'nothing' };
    const starts = rows.decided(decision, command, at);
    if (!starts) {
      if (isExhaustedIn(decision, turn)) rows.add(await start.exhausted(thread));
      await this.store.writeRows(tenant, rows.finish(basis));
      return { kind: 'nothing' };
    }
    rows.put(TURN_RUNS, { run, thread: thread.id, turn, owner: start.owner });
    rows.add(start.beside);
    const { id, installation, home, wait, retry } = submission;
    const work: Work = { run: id, installation, ...offer(starts.session), home, wait, retry };
    try {
      const applied = await this.#runs.apply(tenant, { kind: 'submit', work }, now, onlyOnce(rows.finish(basis)));
      if (applied === 'committed') return { kind: 'run' };
    } catch (error) {
      if (error instanceof JoinRefusedError && error.refusal === OUTRUN) throw new StoreConflictError('Another run was faster');
      if (!(error instanceof RunIdReusedError)) throw error;
    }
    // The run exists without a turn, so it is not one of a thread.
    throw new BotError('id_taken');
  }

  /**
   * Threads of all tenants with something whose time has come, by that time. The key of a row is the id of the thread.
   * It is one of five things: its next turn can start, an approved action can, a card or a question is over, or the
   * thread closes by itself. A thread stays here until it is done or {@link postpone} is called. The first row for all
   * times says when to look again.
   */
  due(until: bigint, after: WakingRow | null = null, limit = PAGE): Promise<readonly WakingRow[]> {
    return this.#waking(THREADS, until, after, limit);
  }

  /**
   * Looks at a thread again at `until`, because what is due cannot happen now: its Bot is stopped and takes no answer,
   * or the facts of this moment keep it open. Times after `now` stay as they are. The next change of the thread makes
   * all of them count again.
   *
   * Nothing changes while a turn can start or waits for room. The thread is due for that by itself, and here it would lose
   * its place among those that wait.
   *
   * @throws {BotError} `not_found`.
   */
  async postpone(tenant: TenantId, id: ThreadId, now: bigint, until: bigint): Promise<void> {
    const thread = await load(this.store, tenant, THREADS, id);
    if (!thread) throw new BotError('not_found');
    if (readySince(thread.value).length > 0) return;
    await this.#wakeAt(tenant, THREADS, thread, earliest(deadlines(thread.value).map(at => at <= Number(now) ? Number(until) : at)));
  }

  /**
   * Roots of all tenants with news for a main thread whose time has come, by that time, for the intent `report`. The key
   * of a row is the id of the root. It stays here until the main thread is told or {@link postponeReports} is called.
   */
  reportsDue(until: bigint, after: WakingRow | null = null, limit = PAGE): Promise<readonly WakingRow[]> {
    return this.#waking(ROOTS, until, after, limit);
  }

  /**
   * Looks at a root again at `until`, because its budget is used up or the queue of the main thread is full. The next
   * change of the root, for example new limits, makes it due again.
   *
   * @throws {BotError} `not_found`.
   */
  async postponeReports(tenant: TenantId, id: TurnId, until: bigint): Promise<void> {
    const root = await load(this.store, tenant, ROOTS, id);
    if (!root) throw new BotError('not_found');
    await this.#wakeAt(tenant, ROOTS, root, root.value.reports ? Number(until) : null);
  }

  /**
   * Effects of all tenants that wait to be carried out, the oldest first. `start_run` is never here: its run is a part
   * of the commit.
   */
  async effects(after: WakingRow | null = null, limit = PAGE): Promise<readonly PendingEffect[]> {
    const pending: PendingEffect[] = [];
    for (const row of await this.#waking(EFFECTS, FOR_EVER, after, limit)) {
      try {
        const found = await load(this.store, row.tenantId, EFFECTS, row.key);
        // Without it, somebody carried it out after the search.
        if (found?.value.waiting) pending.push({ kind: 'effect', row, effect: found.value.waiting.effect, revision: found.revision });
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        pending.push({ kind: 'unreadable', row, error });
      }
    }
    return pending;
  }

  /**
   * Notes that an effect was carried out. Until then {@link effects} lists it, also one that cannot be read, for which
   * this does nothing.
   */
  async done(pending: PendingEffect): Promise<void> {
    if (pending.kind === 'unreadable') return;
    const { tenantId, key } = pending.row;
    // Nothing else changes this row, so whoever is faster has noted the same.
    await write(this.store, tenantId, { rows: [change(EFFECTS, { key, waiting: null }, pending.revision)] });
  }

  /** What came free in all tenants while threads could wait for it. */
  async rooms(after: WakingRow | null = null, limit = PAGE): Promise<readonly FreedRoom[]> {
    const rooms: FreedRoom[] = [];
    for (const row of await this.#waking(FREED, FOR_EVER, after, limit)) {
      const found = await load(this.store, row.tenantId, FREED, row.key);
      if (found) rooms.push({ row, revision: found.revision, full: fullIn(row.key), unblocks: found.value.unblocks });
    }
    return rooms;
  }

  /**
   * Threads that wait for this. The one that waits longest is first. `main`: only main threads, which can use the last
   * slot of a device.
   */
  waiting({ row }: FreedRoom, who: 'main' | 'all', after: At | null = null, limit = PAGE): Promise<readonly At[]> {
    return threadsIn(this.store, row.tenantId, { index: who === 'main' ? WAITS_MAIN : WAITS, group: row.key }, after, limit);
  }

  /**
   * Notes that a {@link start} of the waiting threads was tried, up to one that still waits for this. What came free
   * since then is not forgotten. Never call it after a start that threw: nothing else wakes that thread.
   */
  async used({ row, revision }: FreedRoom): Promise<void> {
    await write(this.store, row.tenantId, { rows: [change(FREED, { key: row.key, freedAt: null, unblocks: null }, revision)] });
  }

  /**
   * Lets the next turn of a thread wait until a device has the introduction of its Bot, and at most until `until`. What
   * blocked the turn is over, because it is tried again.
   *
   * @throws {BotError} `outdated` when the device answered in the meantime.
   */
  waitFor(tenant: TenantId, id: ThreadId, { home, check }: GivenHome, until: bigint, now: bigint): Promise<void> {
    return untilWritten(async () => {
      const rows = new Rows(this.store, tenant);
      const thread = await rows.need(THREADS, id);
      const next = nextTurn(thread);
      if (!next) throw new BotError({ refusal: 'nothing_to_start' });
      if (!await isUnchanged(this.store, tenant, [check])) throw new BotError('outdated');
      rows.wait(unblockNext(thread), roomOfIntroduction(home.installation, home.agent), next.since, Number(until), Number(now));
      await this.store.writeRows(tenant, rows.finish([check]));
    });
  }

  /**
   * Forgets the answers to requests that nobody needs any more, in all tenants, `limit` at a time. `keepMs` is at least
   * seven days. Each row has a short commit of its own, so that others never wait for a page. After a crash, start again
   * from the beginning. Once a day is enough.
   */
  clean(keepMs: bigint, now: bigint, after: WakingRow | null = null, limit = PAGE): Promise<CleanedReceipts> {
    return cleanReceipts(this.store, keepMs, now, after, limit);
  }

  #waking<T>({ area }: Table<T>, until: bigint, after: WakingRow | null, limit: number): Promise<readonly WakingRow[]> {
    return this.store.wakingRows(area, until, { limit, ...(after ? { after } : {}) });
  }

  async #wakeAt<T>(tenant: TenantId, table: Table<T>, { value, revision }: Versioned<T>, at: number | null): Promise<void> {
    // After a lost race the row changed, which decides anew when it is due.
    await write(this.store, tenant, { rows: [{ ...change(table, value, revision), wake: at === null ? null : BigInt(at) }] });
  }
}

/** The last time that a store can keep. */
const FOR_EVER = NEWEST_FIRST;

async function threadsIn(store: RunStore, tenant: TenantId, { index, group }: Index, after: At | null, limit: number): Promise<readonly At[]> {
  const options = { limit, ...(after ? { after: { at: after.at, key: after.thread } } : {}) };
  return (await store.places(tenant, THREADS.area, index, group, options)).map(({ at, key }) => ({ at, thread: threadId(key) }));
}

/** @throws {BotError} `refused` for what the rules refuse. */
function ruled(decision: () => Decision): Decision {
  try {
    return decision();
  } catch (error) {
    throw toBotError(error);
  }
}

function isOf(start: RunStart, work: TurnRun): boolean {
  return work.thread === start.thread && work.turn === start.turn;
}

/** The decision about a start blocks this turn instead. It can also stop work, or put the turn back to wait for a slot. */
function isExhaustedIn({ rows }: Extract<Decision, { readonly kind: 'commit' }>, turn: TurnId): boolean {
  return rows.some(({ kind, row }) => {
    const next = kind === 'thread' ? nextTurn(row) : null;
    return next?.turn === turn && next.block?.kind === 'budget_exhausted';
  });
}

function roomOf(full: Full, workers: Slots, device: Slots, { installation, agent }: Submission): string {
  switch (full) {
    case 'bot': return slotsKey(workers.of);
    case 'device': return slotsKey(device.of);
    case 'home': return roomOfHome(installation, agent);
  }
}

/**
 * Whoever only reads the home of the Bot does so in a lane of the thread, and the queue does not repeat it: a device that
 * has no room for a reader means that the slots were counted wrong, and that does not pass by waiting.
 */
function submissionOf(thread: Thread, { run: id, device: installation, wait }: RunStart, writes: boolean): Submission {
  const access = writes
    ? { home: { access: 'writer' }, retry: DEFAULT_RUN_RETRY } as const
    : { home: { access: 'reader', lane: thread.id }, retry: { delays: [], failures: false } } as const;
  return { id, installation, agent: thread.bot, wait, ...access };
}

/**
 * The rows of a start, decided before its run was submitted. After a lost race, or when another run took the queue in the
 * meantime, the caller decides again.
 */
function onlyOnce(rows: Added): Join {
  let isUsed = false;
  return change => {
    if (isUsed || change.runs.some(run => run.phase.phase === 'queued')) throw new JoinRefusedError(OUTRUN);
    isUsed = true;
    return rows;
  };
}
