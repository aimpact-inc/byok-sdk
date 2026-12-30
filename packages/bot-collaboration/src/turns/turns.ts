/**
 * Runs the turns of Bots: from a message of the owner to the answer in its thread.
 *
 * Everything that waits to be done is a row with a time, so a new process goes on where another one died.
 */
import { Home, type Runs, type Waking } from '@byok-sdk/host';
import { Actions } from '@byok-sdk/host/extensions';
import type { TenantId } from '@byok-sdk/kernel';
import { type Clock, NEWEST_FIRST, RunNotFoundError, RunRefusedError, type WakingRow } from '@byok-sdk/store';
import { name } from '../content/index.js';
import { type BotId, type CardId, type PersonId, type ThreadId, type TurnId, threadId, turnId } from '../ids.js';
import {
  type Ask, type Coalesce, DEFAULT_LIMITS, DIRECT_OWNER, type Effect, IMAGES_PER_TURN, type Message, NOTHING_LIVE, RECEIPT_KEEP_MS, type Reply,
  type TurnCancelResult, UnfitError, asksOf, closesAt, nextTurn, stepEndsAt, toTitle,
} from '../rules/index.js';
import {
  type At, BotError, Bots, type Call, type CleanedReceipts, type Find, type FreedRoom, type Intent, PROFILES, type PassOn,
  type PendingEffect, type Profile, type Request, ownerOf,
} from '../store/index.js';
import { change, load, untilWritten } from '../store/table.js';
import { Acts, type Approved, Cards, turnAfter } from './acts.js';
import { Ear } from './ear.js';
import type { Product } from './product.js';
import { ANSWERS, type Answer, answersOf } from './rows.js';
import { Starts, introductionOf } from './starts.js';

const MINUTE_MS = 60 * 1000;
/** How long whoever takes an approved card has for the claim of its action. */
const TAKE_MS = MINUTE_MS;
/**
 * `Actions` look for the end of an action themselves when its time is over. That end is worth more than a card that says
 * that nobody knows.
 */
const GRACE_MS = MINUTE_MS;
/** How long something waits that cannot happen now for a reason that no row tells. */
const LATER_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A message of a person. */
export interface Said {
  readonly thread: ThreadId;
  /** The turn that answers it, unless it joins another one. */
  readonly new: TurnId;
  readonly message: Message;
  readonly request: Request;
  /** `null`: the message has a turn of its own. */
  readonly coalesce: Coalesce | null;
}

/** One thing that failed. It stays due. */
export interface Trouble {
  readonly tenant: TenantId;
  readonly what: string;
  readonly error: unknown;
}

/** What is left after {@link Turns.advance}. */
export interface Round {
  readonly failed: readonly Trouble[];
  /** Give each one to {@link Turns.act}, and do not wait for it. One that nobody takes comes again after a minute. */
  readonly approved: readonly Approved[];
}

export interface TurnsOptions {
  /** Its follower is the {@link Ear}. The HTTP side of the Host uses the same one. */
  readonly runs: Runs;
  readonly clock: Clock;
  /** How long a repeated request gets its first answer: at least seven days. */
  readonly keepMs: bigint;
  /** The Host stops: no action starts any more, and nobody waits for one. */
  readonly signal?: AbortSignal;
}

/**
 * The Bots of a Host. Every method that takes `now` takes milliseconds since 1970.
 *
 * The product calls {@link advance} at {@link nextWake}, or gives {@link waking} to its Host. {@link actions} have a time
 * of their own, because a look at another system can take half a minute.
 */
export class Turns {
  readonly runs: Runs;
  /** What is stored, and commands of the Host itself. Whoever speaks for a person uses {@link command}. */
  readonly bots: Bots;
  /** The actions of the cards. */
  readonly actions: Actions;
  readonly #product: Product;
  readonly #keepMs: bigint;
  readonly #signal: AbortSignal | undefined;
  readonly #acts: Acts;
  readonly #starts: Starts;
  /** When this process cleans up again. */
  #cleanAt = 0n;

  constructor({ runs, clock, keepMs, signal }: TurnsOptions) {
    const { follower, store } = runs;
    if (!(follower instanceof Ear)) throw new TypeError('The follower of the runs has to be an Ear.');
    if (keepMs < BigInt(RECEIPT_KEEP_MS)) throw new RangeError(`keepMs (${keepMs}) must be at least ${RECEIPT_KEEP_MS} (7 days)`);
    const { product, registry } = follower;
    this.runs = runs;
    this.bots = new Bots(runs);
    this.actions = new Actions({ registry, store, clock, asker: new Cards(store, clock), ...(signal ? { signal } : {}) });
    this.#product = product;
    this.#keepMs = keepMs;
    this.#signal = signal;
    this.#acts = new Acts({ bots: this.bots, actions: this.actions, registry, clock, signal });
    this.#starts = new Starts({ runs, bots: this.bots, product, registry });
  }

  /**
   * Makes a Bot with its main thread. Repeating the call changes nothing.
   *
   * @throws {BotError} `id_taken` when there is another Bot with this id.
   * @throws {UnfitError} for a title that is none, and for instructions that no device takes.
   */
  async create(tenant: TenantId, profile: Profile, main: ThreadId, title: string, now: bigint): Promise<void> {
    checkFits(profile);
    const { bot } = profile;
    const intent: Intent = { kind: 'create_bot', bot, main, title: toTitle(title) };
    const { store } = this.runs;
    // A crash after this leaves a profile that nothing uses, and a repetition goes on.
    await untilWritten(async () => {
      const found = await load(store, tenant, PROFILES, bot);
      if (!found) await store.writeRows(tenant, { rows: [change(PROFILES, profile, null)] });
      else if (!isSame(found.value, profile)) throw new BotError('id_taken');
    });
    const key = `host/create/${bot}`;
    await this.bots.execute(tenant, { request: { key, digest: key }, intent }, now);
  }

  /**
   * Gives a Bot another name or other instructions. The next turn of each thread waits until the device has them, and
   * starts a new session. Only its owner can do it, and he stays the owner. Call {@link retry} afterwards for the turns
   * that the old ones blocked.
   *
   * @throws {BotError} `not_found`, also for a Bot of somebody else, and `refused`.
   * @throws {UnfitError} for instructions that no device takes.
   */
  async describe(tenant: TenantId, by: PersonId, profile: Profile): Promise<void> {
    const { store } = this.runs;
    await untilWritten(async () => {
      const found = await load(store, tenant, PROFILES, profile.bot);
      if (found?.value.owner !== by) throw new BotError('not_found');
      if (profile.owner !== by) throw new BotError({ refusal: 'not_the_owner' });
      checkFits(profile);
      await store.writeRows(tenant, { rows: [change(PROFILES, profile, found.revision)] });
    });
  }

  async profile(tenant: TenantId, bot: BotId): Promise<Profile | null> {
    return (await load(this.runs.store, tenant, PROFILES, bot))?.value ?? null;
  }

  /** Takes a message of `by`, whom the Host has verified. It gives the turn that answers it. */
  async say(tenant: TenantId, by: PersonId, { thread, new: id, message, request, coalesce }: Said, now: bigint): Promise<TurnId> {
    const intent: Intent = { kind: 'send', thread, new: id, sender: by, audience: DIRECT_OWNER, message, coalesce };
    const reply = await this.command(tenant, by, { request, intent }, now);
    if (reply.kind !== 'turn') throw new Error(`A message was answered with ${reply.kind}`);
    return reply.turn;
  }

  /**
   * Stops the turn that {@link say} gave. Messages that joined one turn stop together. A later call tells what became of
   * it since then, and does not stop anything twice.
   */
  async cancelTurn(tenant: TenantId, by: PersonId, turn: TurnId, now: bigint): Promise<TurnCancelResult> {
    const known = await this.bots.turn(tenant, turn);
    if (!known) throw new BotError('not_found');
    const reply = await this.command(tenant, by, { intent: { kind: 'cancel_turn', thread: known.thread, turn } }, now);
    if (reply.kind !== 'cancel') throw new Error(`A stop was answered with ${reply.kind}`);
    return reply.result;
  }

  /**
   * Carries out a command of `by`, whom the Host has verified. Only the owner of a Bot has a say in it, and what belongs
   * to the Host is refused for everybody. The key of a request is his: the same key of another person is another request.
   *
   * @throws {BotError} `not_found` also for what belongs to somebody else, because nobody learns that it exists.
   * @throws {UnfitError} for a message with more than 16 images.
   */
  async command(tenant: TenantId, by: PersonId, { request, basis = [], ...call }: Call, now: bigint): Promise<Reply> {
    // The owner of a Bot never changes, and neither does the Bot of a thread, so nothing has to be checked at the commit.
    const owner = await this.#ownerFor(tenant, call.intent, by);
    if (owner === null) throw new BotError({ refusal: 'not_the_owner' });
    if (owner !== by) throw new BotError('not_found');
    const { intent, read } = await this.#completed(tenant, by, call.intent);
    return this.bots.execute(tenant, {
      ...call,
      ...(request ? { request: { ...request, key: `person/${JSON.stringify(by)}/${request.key}` } } : {}),
      basis: [...basis, ...read],
      intent,
    }, now);
  }

  /** What was answered in a thread, the newest first, for `by`, whom the Host has verified. */
  async answers(tenant: TenantId, by: PersonId, thread: ThreadId, limit: number): Promise<readonly Answer[]> {
    if (await this.#ownerOfThread(tenant, thread) !== by) throw new BotError('not_found');
    return answersOf(this.runs.store, tenant, thread, limit);
  }

  /**
   * Tries the turns of a Bot again that are blocked or wait, after something changed for them that no row here tells: its
   * owner allowed something, or the product has another place or more room for them.
   */
  retry(tenant: TenantId, bot: BotId, now: bigint): Promise<void> {
    return this.#startAll(tenant, { kind: 'with_work', bot }, now);
  }

  /** The first time at which {@link advance} has something to do. It can lie in the past. */
  async nextWake(): Promise<bigint | null> {
    const [due] = await this.bots.due(NEWEST_FIRST, null, 1);
    const [effect] = await this.bots.effects(null, 1);
    const [room] = await this.bots.rooms(null, 1);
    const [report] = await this.bots.reportsDue(NEWEST_FIRST, null, 1);
    return [due, effect?.row, room?.row, report].reduce((first, row) => row && row.at < first ? row.at : first, this.#cleanAt);
  }

  /** Does what waits to be done, in all tenants. One thing that fails stops no other one. */
  async advance(now: bigint): Promise<Round> {
    const failed: Trouble[] = [];
    const approved: Approved[] = [];
    await this.#deliver(now, failed);
    await this.#report(now, failed);
    await this.#fillRooms(now, failed);
    await this.#wakeThreads(now, failed, approved);
    await this.#clean(now, failed);
    return { failed, approved };
  }

  /**
   * Carries out the action of an approved card, and returns when it has ended or its time is over. That can take 15
   * minutes. Repeating the call is safe at any time, and so is the end of the process in between.
   *
   * An action that cannot start, for example without its account, is tried again until its approval is too old.
   */
  act(approved: Approved): Promise<void> {
    return this.#acts.act(approved);
  }

  /** For the timer of a Host. It starts an {@link act} for each approved card, and nobody waits for that. */
  waking(onError: (error: unknown) => void): Waking {
    return {
      nextWake: () => this.nextWake(),
      advance: async now => {
        const { failed, approved } = await this.advance(now);
        if (!this.#signal?.aborted) for (const card of approved) void this.act(card).catch(onError);
        return failed;
      },
    };
  }

  /** Whose word counts for this command. `null`: it belongs to the Host, or names somebody else than `by`. */
  async #ownerFor(tenant: TenantId, intent: Intent, by: PersonId): Promise<PersonId | null> {
    switch (intent.kind) {
      case 'send': return intent.sender === by ? this.#ownerOfThread(tenant, intent.thread) : null;
      case 'forward':
      case 'cancel_turn':
      case 'clear_context':
      case 'close_thread':
      case 'reopen_thread':
      case 'rename_thread':
      case 'view_thread':
      case 'review_thread': return this.#ownerOfThread(tenant, intent.thread);
      case 'set_standing':
      case 'set_mode':
      case 'open_thread': return this.#ownerOfBot(tenant, intent.bot);
      case 'set_limits': return this.#ownerOfThread(tenant, (await this.bots.turn(tenant, intent.root))?.thread);
      case 'decide_card':
      case 'cancel_action':
        return intent.by === by ? this.#ownerOfThread(tenant, (await this.bots.card(tenant, intent.card))?.about.thread) : null;
      case 'answer':
        return intent.by === by ? this.#ownerOfThread(tenant, (await this.bots.question(tenant, intent.question))?.about.thread) : null;
      case 'allow':
      case 'revoke':
        if (intent.by !== by) return null;
        return intent.scope.kind === 'all' ? by : this.#ownerOfBot(tenant, intent.scope.bot);
      case 'create_bot':
      case 'trigger':
      case 'dream':
      case 'report':
      case 'withdraw':
      case 'block':
      case 'close_idle_thread':
      case 'end_action':
      case 'lose_action':
      case 'expire_card':
      case 'expire_question': return null;
    }
  }

  async #ownerOfThread(tenant: TenantId, id: ThreadId | undefined): Promise<PersonId> {
    const thread = id === undefined ? null : await this.bots.thread(tenant, id);
    if (!thread) throw new BotError('not_found');
    return this.#ownerOfBot(tenant, thread.bot);
  }

  async #ownerOfBot(tenant: TenantId, bot: BotId): Promise<PersonId> {
    const owner = await ownerOf(this.runs.store, tenant, bot);
    if (owner === null) throw new BotError('not_found');
    return owner;
  }

  /** The command with what the Host knows better than the person, and the rows that this comes from. */
  async #completed(tenant: TenantId, by: PersonId, intent: Intent): Promise<{ readonly intent: Intent; readonly read: NonNullable<Call['basis']> }> {
    switch (intent.kind) {
      case 'send': return { intent: { ...intent, message: storable(intent.message) }, read: [] };
      case 'forward': return { intent: { ...intent, what: await this.#passedOn(tenant, by, intent.what) }, read: [] };
      case 'open_thread': {
        const { bot, provider, forRoutine } = intent;
        if (provider === null || forRoutine) return { intent, read: [] };
        const { models, withheld, basis } = await this.#product.choice(tenant, bot);
        const availability = models.some(model => model.id === provider) ? 'available'
          : withheld.includes(provider) ? 'tool_authorization_unsupported' : 'unavailable';
        return { intent: { ...intent, availability }, read: basis };
      }
      default: return { intent, read: [] };
    }
  }

  /** What `by` passes on, from a Bot that is his too, in the words that the Host has stored. */
  async #passedOn(tenant: TenantId, by: PersonId, what: PassOn): Promise<PassOn> {
    const said = await this.bots.turn(tenant, what.turn);
    if (await this.#ownerOfThread(tenant, said?.thread) !== by) throw new BotError('not_found');
    if (what.kind !== 'reply') return what;
    const answer = await load(this.runs.store, tenant, ANSWERS, what.turn);
    if (!answer) throw new BotError('not_found');
    return { ...what, text: answer.value.text };
  }

  #tell(tenant: TenantId, intent: Intent, now: bigint): Promise<Reply> {
    return this.bots.execute(tenant, { intent }, now);
  }

  /** Whether it happened. A refusal says that it cannot happen now, for example because the Bot is stopped. */
  async #tryTell(tenant: TenantId, intent: Intent, now: bigint): Promise<boolean> {
    try {
      await this.#tell(tenant, intent, now);
      return true;
    } catch (error) {
      if (error instanceof BotError && error.code === 'refused') return false;
      throw error;
    }
  }

  async #clean(now: bigint, failed: Trouble[]): Promise<void> {
    if (now < this.#cleanAt) return;
    let after: WakingRow | null = null;
    do {
      const page: CleanedReceipts = await this.bots.clean(this.#keepMs, now, after);
      for (const { row, error } of page.failed) failed.push({ tenant: row.tenantId, what: 'an old answer to a request', error });
      after = page.next;
    } while (after !== null);
    this.#cleanAt = now + BigInt(DAY_MS);
  }

  /** Gives the main threads their turns about what other threads did. */
  async #report(now: bigint, failed: Trouble[]): Promise<void> {
    for await (const row of paged<WakingRow, WakingRow>(after => this.bots.reportsDue(now, after), row => row)) {
      await attempt(failed, row.tenantId, `news of the root ${row.key}`, () => this.#reportRoot(row, now));
    }
  }

  async #reportRoot({ tenantId: tenant, key, at }: WakingRow, now: bigint): Promise<void> {
    const root = turnId(key);
    const bot = (await this.bots.root(tenant, root))?.reports?.bot;
    if (bot === undefined) return;
    const { limits } = await this.#product.choice(tenant, bot);
    const intent: Intent = { kind: 'report', root, new: turnId(name(root, `report at ${at}`, 0)), limits: limits ?? DEFAULT_LIMITS };
    // Another Host was faster, or it is not possible now.
    if (!await this.#tryTell(tenant, intent, now)) await this.bots.postponeReports(tenant, root, now + BigInt(LATER_MS));
  }

  /** One effect can bring others, and all of them happen in this call: the runs of a Bot that was stopped end at once. */
  async #deliver(now: bigint, failed: Trouble[]): Promise<void> {
    const broken = new Set<string>();
    for (let isQuiet = false; !isQuiet;) {
      isQuiet = true;
      for await (const pending of paged<PendingEffect, WakingRow>(after => this.bots.effects(after), ({ row }) => row)) {
        const { tenantId, key } = pending.row;
        const id = JSON.stringify([tenantId, key]);
        if (broken.has(id)) continue;
        if (await attempt(failed, tenantId, `effect ${key}`, () => this.#deliverOne(pending, now))) isQuiet = false;
        else broken.add(id);
      }
    }
  }

  async #deliverOne(pending: PendingEffect, now: bigint): Promise<void> {
    if (pending.kind === 'unreadable') throw pending.error;
    await this.#carryOut(pending.row.tenantId, pending.effect, now);
    await this.bots.done(pending);
  }

  /** Repeating it changes nothing. */
  async #carryOut(tenant: TenantId, effect: Effect, now: bigint): Promise<void> {
    switch (effect.kind) {
      case 'cancel_run':
        try {
          await this.runs.cancel(tenant, effect.run, 'cancelled by the owner', now);
        } catch (error) {
          // It has ended already, or it never was.
          if (!(error instanceof RunNotFoundError || error instanceof RunRefusedError)) throw error;
        }
        return;
      case 'withdraw_work':
        // A thread without work any more refuses it.
        return this.#each(tenant, { kind: 'with_work', bot: effect.bot }, thread => this.#tryTell(tenant, { kind: 'withdraw', thread }, now));
      case 'retry_blocked': return this.#startAll(tenant, { kind: 'blocked_by', root: effect.root }, now);
      case 'stop_action': return this.#acts.stop(tenant, effect.card);
      // The wire has no message for it, and a device removes old sessions by itself.
      case 'release':
      // It is a part of the commit and never comes here.
      case 'start_run':
    }
  }

  /** One thread that fails does not keep the others back. The first error comes at the end. */
  async #each(tenant: TenantId, what: Find, act: (thread: ThreadId) => Promise<unknown>): Promise<void> {
    const threads: ThreadId[] = [];
    // All of them before the first act, because an act takes its thread out of the index.
    for await (const { thread } of paged<At, At>(after => this.bots.find(tenant, what, after), at => at)) threads.push(thread);
    const errors: unknown[] = [];
    for (const thread of threads) await act(thread).catch((error: unknown) => errors.push(error));
    if (errors.length > 0) throw errors[0];
  }

  #startAll(tenant: TenantId, what: Find, now: bigint): Promise<void> {
    return this.#each(tenant, what, thread => this.#starts.start(tenant, thread, now));
  }

  async #fillRooms(now: bigint, failed: Trouble[]): Promise<void> {
    for await (const room of paged<FreedRoom, WakingRow>(after => this.bots.rooms(after), ({ row }) => row)) {
      const { tenantId: tenant } = room.row;
      const before = failed.length;
      // Main threads first, because the last slot of a device is only for them. In both, who waits longest is first.
      const isTaken = room.full === 'device' && await this.#fill(room, 'main', now, failed);
      if (!isTaken) await this.#fill(room, 'all', now, failed);
      const { unblocks } = room;
      if (unblocks) await attempt(failed, tenant, `blocked turns of ${unblocks}`, () => this.#startAll(tenant, { kind: 'blocked', bot: unblocks }, now));
      // A thread that waits has nothing else that wakes it, so the room stays after an error.
      if (failed.length === before) await this.bots.used(room);
    }
  }

  /** Whether one of the threads still waits for this room, so that there is nothing left for the others. */
  async #fill(room: FreedRoom, who: 'main' | 'all', now: bigint, failed: Trouble[]): Promise<boolean> {
    const { tenantId: tenant } = room.row;
    for await (const { thread } of paged<At, At>(after => this.bots.waiting(room, who, after), at => at)) {
      try {
        // Who waits somewhere else, for example on another device, says nothing about the others here.
        if (await this.#starts.start(tenant, thread, now) === room.row.key) return true;
      } catch (error) {
        failed.push({ tenant, what: `thread ${thread}`, error });
      }
    }
    return false;
  }

  async #wakeThreads(now: bigint, failed: Trouble[], approved: Approved[]): Promise<void> {
    for await (const { tenantId, key } of paged<WakingRow, WakingRow>(after => this.bots.due(now, after), row => row)) {
      await attempt(failed, tenantId, `thread ${key}`, () => this.#wake(tenantId, threadId(key), now, approved));
    }
  }

  async #wake(tenant: TenantId, id: ThreadId, now: bigint, approved: Approved[]): Promise<void> {
    const thread = await this.bots.thread(tenant, id);
    if (!thread) return;
    const at = Number(now);
    const again: number[] = [];
    for (const ask of asksOf(thread)) {
      const plan = planFor(ask, at);
      if (plan.kind === 'look_again') again.push(plan.at);
      if (plan.kind === 'act') {
        approved.push({ tenant, card: plan.card });
        again.push(at + TAKE_MS);
      }
      if (plan.kind === 'expire' && !await this.#tryTell(tenant, plan.intent, now)) again.push(at + LATER_MS);
    }
    const live = { ...NOTHING_LIVE, quota: { kind: 'available' } } as const;
    const close = closesAt(thread, live);
    if (close !== null && close <= at && !await this.#tryTell(tenant, { kind: 'close_idle_thread', thread: id, live }, now)) again.push(at + LATER_MS);
    if (nextTurn(thread)?.block === null) await this.#starts.start(tenant, id, now);
    if (again.length > 0) await this.bots.postpone(tenant, id, now, BigInt(Math.min(...again)));
  }
}

/** What to do about something that is open in a thread. */
type AskPlan =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'look_again'; readonly at: number }
  | { readonly kind: 'act'; readonly card: CardId }
  | { readonly kind: 'expire'; readonly intent: Intent };

function planFor(ask: Ask, now: number): AskPlan {
  if (ask.kind === 'question') {
    const { question, expiresAt } = ask;
    if (expiresAt === null || now < expiresAt) return { kind: 'nothing' };
    return { kind: 'expire', intent: { kind: 'expire_question', question, new: turnAfter(question) } };
  }
  const { card, step } = ask;
  const end = stepEndsAt(step);
  if (now < end) return step.kind === 'approved' ? { kind: 'act', card } : { kind: 'nothing' };
  if (step.kind === 'acting' && now < end + GRACE_MS) return { kind: 'look_again', at: end + GRACE_MS };
  return { kind: 'expire', intent: { kind: 'expire_card', card, new: turnAfter(card) } };
}

/** All pages of a list. The cursor of the last one says where the next page begins. */
async function* paged<T, Cursor>(list: (after: Cursor | null) => Promise<readonly T[]>, cursorOf: (last: T) => Cursor): AsyncGenerator<T> {
  for (let after: Cursor | null = null; ;) {
    const page: readonly T[] = await list(after);
    const last = page.at(-1);
    if (last === undefined) return;
    yield* page;
    after = cursorOf(last);
  }
}

/** Whether it worked. What failed goes to the list. */
async function attempt(failed: Trouble[], tenant: TenantId, what: string, act: () => Promise<unknown>): Promise<boolean> {
  try {
    await act();
    return true;
  } catch (error) {
    failed.push({ tenant, what, error });
    return false;
  }
}

function checkFits(profile: Profile): void {
  if (!Home.fits(introductionOf(profile))) throw new UnfitError('no device takes instructions that are so long');
}

function isSame(one: Profile, other: Profile): boolean {
  return one.owner === other.owner && one.name === other.name && one.instructions === other.instructions;
}

/** The message as the Host keeps it. The link of an image opens it for a short time and for everybody who has it. */
function storable(message: Message): Message {
  if (message.images.length > IMAGES_PER_TURN) throw new UnfitError(`a message has at most ${IMAGES_PER_TURN} images`);
  return { ...message, images: message.images.map(({ blob: { url: _url, ...blob }, mediaType }) => ({ blob, mediaType })) };
}
