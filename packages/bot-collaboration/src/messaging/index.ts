/**
 * Talks with the owner of a Bot over a chat platform.
 *
 * What goes out is a `Delivery`: it is written in the commit that ends its turn, and each attempt to send it is one action
 * of `Turns.actions`. So an attempt is never repeated, and one without an answer is looked up. Only when it certainly did
 * not arrive there is another attempt, as an action of its own.
 *
 * What comes in starts a turn only when the owner sent it, and the adapter of the platform has to verify who sent it.
 */
import type { Waking } from '@byok-sdk/host';
import type { TenantId } from '@byok-sdk/kernel';
import { type Clock, NEWEST_FIRST, RUN_STORE_MAX_CONFLICTS, type RunStore, StoreConflictError, type WakingRow } from '@byok-sdk/store';
import type { InputImageBlobRef } from '@byok-sdk/wire';
import { data, name } from '../content/text.js';
import { type BotId, type PersonId, type ThreadId, type TurnId, turnId } from '../ids.js';
import {
  type BecameOfMessage, type Delivery, type Received, type Route, type Sender, type Unheard, arrivedAs, canBeReplaced, deliverAgain, echoed, isDue,
  noStrangers, recentStrangers, routeClosed, routeKey, sendUnclear, sendingUntil, unheardBecause, waitsUntil, withStranger,
} from '../rules/messaging.js';
import { isMain, queueOf } from '../rules/index.js';
import { type At, BotError, ownerOf } from '../store/index.js';
import { ROOTS } from '../store/rows.js';
import { PAGE, allDue, change, check, load, newest, untilWritten, write } from '../store/table.js';
import type { Ear, Said, Turns } from '../turns/index.js';
import { SEND, SEND_MS, SendAction, allowedTo, changed, requestOf, wayNow } from './out.js';
import { type Platform, wholeMs } from './platform.js';
import { type Allowed, DELIVERIES, type Kept, OPEN, PUSHES, RECEIVED, type ReplyToken, STRANGERS, openReply, wayOfPush } from './rows.js';

export type { Found, Outgoing, Platform, Sent, To } from './platform.js';
export type { Allowed, ReplyToken } from './rows.js';

/** A message that came in from a chat platform. */
export interface Incoming {
  readonly platform: string;
  /** The id of the message on the platform. It can be unique only within its conversation. */
  readonly message: string;
  /** The main thread of the Bot in whose conversation it stands. */
  readonly thread: ThreadId;
  /** The id of the group in which it stands, or `null` when the two are alone. */
  readonly group: string | null;
  readonly sender: Sender;
  /** The words of the sender himself, and nothing that he forwarded or quoted. */
  readonly text: string;
  /**
   * Texts of others that came with it: a message that he forwarded, or one that he replied to. An adapter must never put
   * them into `text`, because that is what the owner asks for. A message with only these starts a turn that can answer and
   * ask, and nothing more. For an image that he forwarded, there has to be a text here too, for example its file name.
   */
  readonly quoted: readonly string[];
  /** Images that the Host has stored already: at most 16. */
  readonly images: readonly InputImageBlobRef[];
  /** With what it can be answered. */
  readonly reply: ReplyToken | null;
}

/** What became of a message that came in. */
export type HeardMessage =
  | { readonly kind: 'turn'; readonly turn: TurnId }
  | { readonly kind: 'unheard'; readonly why: Unheard }
  /** The platform showed a message of this Host. `isKnown` is false when it is about none that can have arrived this way. */
  | { readonly kind: 'echo'; readonly isKnown: boolean };

const MESSAGES = {
  not_again: 'only a message that did not arrive, or perhaps not, can be sent again',
  no_route: 'the owner has to allow messages first',
} as const;

/** Why `Messaging.again` sends nothing. */
export class MessagingError extends Error {
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
    this.name = 'MessagingError';
  }
}

/** A delivery whose time has come. */
export interface DueDelivery {
  readonly tenant: TenantId;
  readonly delivery: string;
}

export interface MessagingOptions {
  /** They get the action that sends, so there is one `Messaging` for each of them. */
  readonly turns: Turns;
  readonly platform: Platform;
  readonly clock: Clock;
}

/**
 * Make it before the Host wakes anything: `Turns.actions` finds out with its {@link Platform} what became of messages that
 * another process sent.
 *
 * Methods with `by`, a person whom the Host has verified, are for the owner of the Bot. Others get `not_found`, because
 * nobody else learns that it exists.
 */
export class Messaging {
  readonly #turns: Turns;
  readonly #store: RunStore;
  readonly #clock: Clock;
  readonly #action: SendAction;
  readonly #contract: string;
  /** What this process sends now. */
  readonly #sending = new Map<string, Promise<void>>();

  constructor({ turns, platform, clock }: MessagingOptions) {
    this.#turns = turns;
    this.#store = turns.runs.store;
    this.#clock = clock;
    this.#action = new SendAction(this.#store, platform);
    // `Turns` takes no other follower.
    const { registry } = turns.runs.follower as Ear;
    registry.addAction(this.#action);
    this.#contract = registry.action(SEND).contract;
  }

  /**
   * Takes a message that came in. One that the platform delivers again gets the same answer and starts nothing. After an
   * error the platform has to deliver it again, or the adapter tells its sender that the Bot did not get it.
   *
   * @throws {BotError} `not_found` when there is no such main thread, and `refused` when the Bot takes no work now.
   * @throws {UnfitError} for more than 16 images.
   */
  async receive(tenant: TenantId, incoming: Incoming, coalesce: Said['coalesce']): Promise<HeardMessage> {
    const { sender, group, platform, message, text, quoted, images, reply } = incoming;
    if (sender.kind === 'ourselves' && group === null) return { kind: 'echo', isKnown: await this.#echoed(tenant, incoming, sender.delivery) };
    const thread = await this.#turns.bots.thread(tenant, incoming.thread);
    const owner = thread && isMain(thread) ? await ownerOf(this.#store, tenant, thread.bot) : null;
    if (owner === null) throw new BotError('not_found');
    const why = unheardBecause(sender, group !== null, owner);
    if (why === 'in_group' || why === 'from_bot') return { kind: 'unheard', why };

    const now = this.#now();
    const key = name(incoming.thread, data([platform, group, message]), 0);
    const received = (became: BecameOfMessage): Received => ({ key, thread: incoming.thread, platform, message, at: now, became });
    if (why !== null) {
      await this.#keepStranger(tenant, received({ kind: 'unheard', why }), now);
      return { kind: 'unheard', why };
    }
    const known = await load(this.#store, tenant, RECEIVED, key);
    if (known?.value.received.became.kind === 'turn') return { kind: 'turn', turn: known.value.received.became.turn };
    if (!known) {
      const answer = reply && { token: reply.token, expiresAt: wholeMs(reply.expiresAt, Math.floor) };
      // Another copy of the message can be faster, and says the same.
      await write(this.#store, tenant, { rows: [change(RECEIVED, { received: received({ kind: 'nothing' }), reply: answer, checkAt: null }, null)] });
    }
    const turn = await this.#turns.say(tenant, owner, {
      thread: incoming.thread,
      new: turnId(name(key, 'turn', 0)),
      message: { id: key, text, quoted, images, receivedAt: now },
      request: { key: `channel/${key}`, digest: key },
      coalesce,
    }, BigInt(now));
    await untilWritten(async () => {
      const kept = await load(this.#store, tenant, RECEIVED, key);
      if (!kept || kept.value.received.became.kind === 'turn') return;
      const next: Kept = { ...kept.value, received: { ...kept.value.received, became: { kind: 'turn', turn } } };
      await this.#store.writeRows(tenant, { rows: [change(RECEIVED, next, kept.revision)] });
    });
    return { kind: 'turn', turn };
  }

  /**
   * Messages that came in for a thread, the newest first. Of those that started nothing only the latest are kept, see
   * `Strangers`.
   */
  async received(tenant: TenantId, by: PersonId, thread: ThreadId, limit: number): Promise<readonly Received[]> {
    const bot = (await this.#turns.bots.thread(tenant, thread))?.bot;
    if (bot === undefined) throw new BotError('not_found');
    await this.#checkOwner(tenant, bot, by);
    const kept = await newest(this.#store, tenant, RECEIVED, 'thread', thread, limit);
    const strangers = await load(this.#store, tenant, STRANGERS, thread);
    const unheard = strangers ? recentStrangers(strangers.value, this.#now()).messages : [];
    return [...kept.map(({ received }) => received), ...unheard].sort((one, other) => other.at - one.at).slice(0, limit);
  }

  /** Messages of a Bot that went out or will, the newest first. */
  async deliveries(tenant: TenantId, by: PersonId, bot: BotId, limit: number): Promise<readonly Delivery[]> {
    await this.#checkOwner(tenant, bot, by);
    return newest(this.#store, tenant, DELIVERIES, 'bot', bot, limit);
  }

  /** Where the Bot may write without a message that it answers. */
  async allowed(tenant: TenantId, by: PersonId, bot: BotId): Promise<Allowed | null> {
    await this.#checkOwner(tenant, bot, by);
    return (await allowedTo(this.#store, tenant, bot))?.allowed ?? null;
  }

  /** Lets a Bot write to this address by itself. It takes the place of the one before. */
  allow(tenant: TenantId, by: PersonId, bot: BotId, to: Pick<Allowed, 'platform' | 'target'>): Promise<void> {
    return this.#switch(tenant, by, bot, to);
  }

  /** Takes that back. Nothing more goes out that way, also not what waits. */
  disallow(tenant: TenantId, by: PersonId, bot: BotId): Promise<void> {
    return this.#switch(tenant, by, bot, null);
  }

  /**
   * Sends a message again that did not arrive, or perhaps not. It is a new one with a new id, so the owner can get both.
   * Repeating the call gives the same one. One that went another way by itself is `not_again`: the message in its place
   * stands in {@link deliveries} too, and can be sent again when that did not arrive.
   *
   * @throws {MessagingError} `not_again` and `no_route`.
   */
  again(tenant: TenantId, by: PersonId, delivery: string): Promise<string> {
    return untilWritten(async () => {
      const found = await load(this.#store, tenant, DELIVERIES, delivery);
      if (!found) throw new BotError('not_found');
      const { value: before, revision } = found;
      await this.#checkOwner(tenant, before.bot, by);
      const id = name(before.id, 'again', 0);
      if (before.isReplaced && await load(this.#store, tenant, DELIVERIES, id)) return id;
      const now = this.#now();
      if (!canBeReplaced(before, now)) throw new MessagingError('not_again');
      const old = await wayNow(this.#store, tenant, before, now);
      const push = typeof old === 'string' ? await allowedTo(this.#store, tenant, before.bot) : null;
      const open = typeof old === 'string' ? push && { way: wayOfPush(push.allowed), check: push.check } : { way: before, check: old.check };
      if (!open) throw new MessagingError('no_route');
      const again = deliverAgain(before, id, { route: open.way.route, platform: open.way.platform }, now);
      if (!again) throw new MessagingError('not_again');
      await this.#store.writeRows(tenant, { checks: [open.check], rows: [change(DELIVERIES, again.old, revision), change(DELIVERIES, again.new, null)] });
      return id;
    });
  }

  /** The first time at which there is something to send or to clean. */
  async nextWake(): Promise<bigint | null> {
    let first: bigint | null = null;
    for (const { area } of [DELIVERIES, RECEIVED, STRANGERS]) {
      const [row] = await this.#store.wakingRows(area, NEWEST_FIRST, { limit: 1 });
      if (row && (first === null || row.at < first)) first = row.at;
    }
    return first;
  }

  /** What has to be sent now, in all tenants. Each needs a call of {@link send}, side by side. */
  async due(): Promise<readonly DueDelivery[]> {
    const rows = await allDue(this.#store, DELIVERIES, BigInt(this.#now()));
    return rows.map(({ tenantId, key }) => ({ tenant: tenantId, delivery: key }));
  }

  /** Sends a message whose time has come, and waits for the platform. Repeating the call is safe at any time. */
  send(due: DueDelivery): Promise<void> {
    const key = data([due.tenant, due.delivery]);
    const before = this.#sending.get(key);
    if (before) return before;
    const sending = this.#send(due).finally(() => this.#sending.delete(key));
    this.#sending.set(key, sending);
    return sending;
  }

  /**
   * Removes the tokens that nothing needs any more and old messages of strangers, in all tenants. One that fails stops no
   * other one, and stays due.
   */
  async advance(): Promise<readonly { readonly due: WakingRow; readonly error: unknown }[]> {
    const failed: { readonly due: WakingRow; readonly error: unknown }[] = [];
    const clean = async (due: WakingRow, act: () => Promise<unknown>) => {
      await act().catch((error: unknown) => failed.push({ due, error }));
    };
    const now = BigInt(this.#now());
    for (const due of await allDue(this.#store, RECEIVED, now)) await clean(due, () => this.#clean(due.tenantId, due.key));
    for (const due of await allDue(this.#store, STRANGERS, now)) await clean(due, () => this.#cleanStrangers(due.tenantId, due.key));
    return failed;
  }

  /** For the timer of a Host. It starts a {@link send} for each message, and nobody waits for that. */
  waking(): Waking {
    const failed: { readonly error: unknown }[] = [];
    return {
      // What failed can still be due, so the timer has to hear of it before it asks again at once.
      nextWake: async () => failed.length > 0 ? 0n : this.nextWake(),
      advance: async () => {
        const before = failed.splice(0);
        for (const due of await this.due()) void this.send(due).catch((error: unknown) => failed.push({ error }));
        return [...before, ...await this.advance()];
      },
    };
  }

  #now(): number {
    return this.#clock.now().getTime();
  }

  async #checkOwner(tenant: TenantId, bot: BotId, by: PersonId): Promise<void> {
    if (await ownerOf(this.#store, tenant, bot) !== by) throw new BotError('not_found');
  }

  #keepStranger(tenant: TenantId, message: Received, now: number): Promise<void> {
    return untilWritten(async () => {
      const found = await load(this.#store, tenant, STRANGERS, message.thread);
      const before = found?.value ?? noStrangers(message.thread);
      const next = withStranger(before, message, now);
      // The same message again changes nothing.
      if (data(next) === data(before)) return;
      await this.#store.writeRows(tenant, { rows: [change(STRANGERS, next, found?.revision ?? null)] });
    });
  }

  #echoed(tenant: TenantId, { thread: id, platform, message }: Incoming, delivery: string): Promise<boolean> {
    return untilWritten(async () => {
      const thread = await this.#turns.bots.thread(tenant, id);
      const found = thread && await load(this.#store, tenant, DELIVERIES, delivery);
      if (!found || found.value.platform !== platform || found.value.bot !== thread.bot) return false;
      const next = echoed(found.value, message);
      if (!next) return arrivedAs(found.value) === message;
      await this.#store.writeRows(tenant, { rows: await changed(this.#store, tenant, next, found.revision, this.#now()) });
      return true;
    });
  }

  async #switch(tenant: TenantId, by: PersonId, bot: BotId, to: Pick<Allowed, 'platform' | 'target'> | null): Promise<void> {
    await this.#checkOwner(tenant, bot, by);
    const before = await untilWritten(async () => {
      const found = await load(this.#store, tenant, PUSHES, bot);
      const allowed = found?.value.allowed ?? null;
      if (allowed?.platform === to?.platform && allowed?.target === to?.target) return null;
      const id = name(bot, `push/${found?.revision ?? 0}`, 0);
      const next = to && { id, platform: to.platform, target: to.target, by, at: this.#now() };
      await this.#store.writeRows(tenant, { rows: [change(PUSHES, { bot, allowed: next }, found?.revision ?? null)] });
      return allowed;
    });
    if (before) await this.#withdraw(tenant, wayOfPush(before).route);
  }

  /** The owner sees at once that what waited does not go out. Without this, {@link send} refuses it when its time comes. */
  async #withdraw(tenant: TenantId, route: Route): Promise<void> {
    for (let last: { readonly at: bigint; readonly key: string } | null = null; ;) {
      const page: readonly { readonly at: bigint; readonly key: string }[] = await this.#store.places(
        tenant, DELIVERIES.area, OPEN, routeKey(route), { limit: PAGE, ...(last ? { after: last } : {}) },
      );
      last = page.at(-1) ?? null;
      if (last === null) return;
      for (const { key } of page) {
        const found = await load(this.#store, tenant, DELIVERIES, key);
        if (!found || waitsUntil(found.value) === null) continue;
        await write(this.#store, tenant, { rows: [change(DELIVERIES, routeClosed(found.value, 'switched_off'), found.revision)] });
      }
    }
  }

  async #send({ tenant, delivery: id }: DueDelivery): Promise<void> {
    for (let lost = 0; lost < RUN_STORE_MAX_CONFLICTS; lost += 1) {
      const now = this.#now();
      const found = await load(this.#store, tenant, DELIVERIES, id);
      if (!found || !isDue(found.value, now)) return;
      const { value: delivery, revision } = found;
      const way = await wayNow(this.#store, tenant, delivery, now);
      if (typeof way === 'string') {
        if (await write(this.#store, tenant, { rows: await changed(this.#store, tenant, routeClosed(delivery, way), revision, now) })) return;
        continue;
      }
      const next = sendingUntil(delivery, now + SEND_MS);
      const request = requestOf(next, this.#contract);
      let isOpen = false;
      try {
        isOpen = (await this.#turns.actions.start(tenant, request, { rows: [change(DELIVERIES, next, revision)], checks: [way.check] })).kind === 'open';
      } catch (error) {
        // Also when it started and the store said so too late. Then it is not due.
        if (!(error instanceof StoreConflictError)) throw error;
        continue;
      } finally {
        // When another Host was faster, it still sends.
        isOpen = this.#action.wasOurs(tenant, request) && isOpen;
      }
      if (isOpen) await this.#unclear(tenant, next);
      return;
    }
    throw new StoreConflictError();
  }

  /** The owner need not wait for the end of the time to see it. */
  async #unclear(tenant: TenantId, { id, attempts }: Delivery): Promise<void> {
    const found = await load(this.#store, tenant, DELIVERIES, id);
    const next = found && sendUnclear(found.value, attempts, this.#now());
    // Whoever was faster knows more.
    if (next) await write(this.#store, tenant, { rows: [change(DELIVERIES, next, found.revision)] });
  }

  async #cleanStrangers(tenant: TenantId, thread: string): Promise<void> {
    const found = await load(this.#store, tenant, STRANGERS, thread);
    // After a lost race it is still due, or somebody else did it.
    if (found) await write(this.#store, tenant, { rows: [change(STRANGERS, recentStrangers(found.value, this.#now()), found.revision)] });
  }

  async #clean(tenant: TenantId, key: string): Promise<void> {
    const found = await load(this.#store, tenant, RECEIVED, key);
    if (!found) return;
    const { value: kept, revision } = found;
    const { reply, received: { became } } = kept;
    if (reply === null || reply.token === null) return;
    // The work of other threads becomes news for the main thread, which changes the root.
    const root = became.kind === 'turn' ? await load(this.#store, tenant, ROOTS, became.turn) : null;
    const hasNews = root !== null && root.value.reports !== null;
    const isNeeded = openReply(kept, this.#now()) !== null && (hasNews || await this.#isNeeded(tenant, kept.received));
    const next: Kept = isNeeded ? { ...kept, checkAt: null } : { ...kept, reply: { ...reply, token: null } };
    // After a lost race it is still due, or somebody else did it.
    await write(this.#store, tenant, { checks: root ? [check(ROOTS, root.value, root.revision)] : [], rows: [change(RECEIVED, next, revision)] });
  }

  async #isNeeded(tenant: TenantId, { key, thread: id, became }: Received): Promise<boolean> {
    // What has not reached its thread comes again.
    if (became.kind !== 'turn') return true;
    const { bots } = this.#turns;
    const bot = (await bots.thread(tenant, id))?.bot;
    if (bot === undefined) return false;
    // The threads come first: a turn that ends in between has written its messages then.
    for (let last: At | null = null; ;) {
      const page: readonly At[] = await bots.find(tenant, { kind: 'with_work', bot }, last);
      for (const { thread: each } of page) {
        const thread = await bots.thread(tenant, each);
        if (thread && [thread.running, ...queueOf(thread)].some(work => work?.root === became.turn)) return true;
      }
      last = page.at(-1) ?? null;
      if (last === null) break;
    }
    const route = routeKey({ kind: 'reply', key });
    return (await this.#store.places(tenant, DELIVERIES.area, OPEN, route, { limit: 1 })).length > 0;
  }
}
