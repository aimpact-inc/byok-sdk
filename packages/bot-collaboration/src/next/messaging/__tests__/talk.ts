/** The Host of `Stage` with a chat platform in the same process. The platform is outside of the Host, so it stays when the Host ends. */
import { Runs } from '@byok-sdk/host';
import { Registry } from '@byok-sdk/host/extensions';
import type { TenantId } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import { expect } from 'vitest';
import {
  type Allowed, Ear, type Found, type HeardMessage, type Incoming, Messaging, type Outgoing, type PersonId, type Platform, type ReplyToken, type Sent,
  type TurnId, Turns,
} from '../../index.js';
import { type Delivery, arrivedAs, deliveryShown } from '../../rules/index.js';
import { BOT, DAY_MS, MAIN, OWNER, Stage, TENANT } from '../../turns/__tests__/stage.js';

export const HOUR_MS = 60 * 60 * 1000;
export const COALESCE = { windowMs: 10_000, maxMessages: 8, maxBytes: 1024 };

export const taken = (message: string): Sent => ({ kind: 'taken', message });
export const refused = (code: string, again: number | null, words = 'Try again later.'): Sent => ({ kind: 'refused', code, words, again });
export const lost: Sent = { kind: 'unknown', why: 'the connection broke after the write' };

type Then = Sent | ((message: Outgoing) => Promise<Sent>);

export class FakePlatform implements Platform {
  readonly calls: Outgoing[] = [];
  /** What it says to somebody who looks for a message. */
  finds: Found = 'unknown';
  looks = 0;
  readonly #then: Then[];

  /** What it does with the next messages. The last one repeats. */
  constructor(...then: Then[]) {
    this.#then = then;
  }

  async send(message: Outgoing): Promise<Sent> {
    this.calls.push(message);
    const then = this.#then.length > 1 ? this.#then.shift() : this.#then[0];
    if (!then) throw new Error('Nothing is planned');
    return typeof then === 'function' ? then(message) : then;
  }

  async find(): Promise<Found> {
    this.looks += 1;
    return this.finds;
  }

  /** Where the messages went, with the token. */
  get to(): readonly string[] {
    return this.calls.map(({ to }) => to.kind === 'reply' ? `${to.message} ${to.token}` : to.target);
  }

  get texts(): readonly string[] {
    return this.calls.map(({ content }) => {
      switch (content.kind) {
        case 'answer':
        case 'question': return content.text;
        case 'card': return content.summary;
        case 'needs_you': return `${content.title}: ${content.why}`;
      }
    });
  }
}

/** A store that lets a test do something around each call. */
export const around = (
  act: (name: string | symbol, call: () => Promise<unknown>, args: readonly unknown[]) => Promise<unknown>,
) => (store: RunStore): RunStore =>
  new Proxy(store, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => act(name, async () => await (Reflect.apply(value, target, args) as unknown), args);
    },
  });

export const isWrite = (name: string | symbol): boolean => name === 'commit' || name === 'writeRows';

/** The platform keeps the message until the test lets it answer. */
export function held(sent: Sent) {
  let begin = (): void => {};
  let release = (): void => {};
  const begun = new Promise<void>(resolve => { begin = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const then = async (): Promise<Sent> => {
    begin();
    await released;
    return sent;
  };
  return { then, begun, release: () => release() };
}

export class Talk {
  /** The process that is under test now. */
  messaging: Messaging;

  private constructor(readonly stage: Stage, readonly platform: Platform) {
    this.messaging = new Messaging({ turns: stage.turns, platform, clock: stage.clock });
  }

  static async open(platform: Platform): Promise<Talk> {
    return new Talk(await Stage.open(), platform);
  }

  /** See `Stage.restart`. */
  async restart(wrap?: (store: RunStore) => RunStore): Promise<void> {
    await this.stage.restart(wrap);
    const { turns, clock } = this.stage;
    this.messaging = new Messaging({ turns, platform: this.platform, clock });
  }

  /** Another process of the Host over the same store. */
  another(): { readonly turns: Turns; readonly messaging: Messaging } {
    const { host: { runs, stores }, clock } = this.stage;
    const { product } = runs.follower as Ear;
    const own = new Runs(runs.store, {
      devices: stores.cloud.devices, drafts: stores.cloud.agentMessageDraft, board: stores.core.board, follower: new Ear({ product, registry: new Registry() }),
    });
    const turns = new Turns({ runs: own, clock, keepMs: BigInt(7 * DAY_MS) });
    return { turns, messaging: new Messaging({ turns, platform: this.platform, clock }) };
  }

  get now(): number {
    return Number(this.stage.now);
  }

  token(message: string, ms = HOUR_MS): ReplyToken {
    return { token: `secret-${message}`, expiresAt: this.now + ms };
  }

  /** A message of the owner. It can be answered for an hour. */
  incoming(message: string, more: Partial<Incoming> = {}): Incoming {
    return {
      platform: 'chat', message, thread: MAIN, group: null, sender: { kind: 'person', person: OWNER }, text: `text of ${message}`, quoted: [], images: [],
      reply: this.token(message), ...more,
    };
  }

  receives(message: string, more: Partial<Incoming> = {}, tenant: TenantId = TENANT): Promise<HeardMessage> {
    return this.messaging.receive(tenant, this.incoming(message, more), COALESCE);
  }

  /** The turn that answers a message. */
  async hears(message: string, more: Partial<Incoming> = {}): Promise<TurnId> {
    const heard = await this.receives(message, more);
    if (heard.kind !== 'turn') throw new Error(`The message is ${heard.kind}`);
    return heard.turn;
  }

  /** The owner writes and the Bot answers. Nothing is sent yet. */
  async answered(message = 'in1', more: Partial<Incoming> = {}): Promise<void> {
    await this.hears(message, more);
    await this.stage.completes(await this.stage.offer(), 'Final answer');
  }

  async sends(message = 'in1', more: Partial<Incoming> = {}): Promise<void> {
    await this.answered(message, more);
    await this.run();
  }

  /** Lets a process send, look and clean until nothing is due. The time stands still. */
  async run(process: { readonly turns: Turns; readonly messaging: Messaging } = { turns: this.stage.turns, messaging: this.messaging }): Promise<void> {
    const { turns: { actions }, messaging } = process;
    for (let times = 0; times < 9; times += 1) {
      expect(await actions.advance()).toEqual([]);
      expect(await messaging.advance()).toEqual([]);
      await Promise.all((await messaging.due()).map(due => messaging.send(due)));
      const next = await messaging.nextWake();
      if (next === null || next > this.stage.now) return;
    }
    throw new Error('The platform never comes to rest');
  }

  async pass(ms: number): Promise<void> {
    this.stage.clock.advance(ms);
    await this.run();
  }

  /** The oldest first. */
  async deliveries(): Promise<readonly Delivery[]> {
    return [...await this.messaging.deliveries(TENANT, OWNER, BOT, 99)].reverse();
  }

  async only(): Promise<Delivery> {
    const [delivery, ...others] = await this.deliveries();
    if (!delivery || others.length > 0) throw new Error(delivery ? 'There are several deliveries' : 'There is no delivery');
    return delivery;
  }

  /** What the owner sees of all deliveries. */
  async shown(): Promise<readonly string[]> {
    return (await this.deliveries()).map(delivery => {
      const shown = deliveryShown(delivery, this.now);
      if (shown.kind === 'arrived') return `arrived ${arrivedAs(delivery) ?? '?'}`;
      if (shown.kind !== 'refused') return shown.kind;
      return shown.why.kind === 'platform' ? `refused ${shown.why.code}` : shown.why.kind;
    });
  }

  allows(target = 'direct', by: PersonId = OWNER): Promise<void> {
    return this.messaging.allow(TENANT, by, BOT, { platform: 'chat', target });
  }

  allowed(): Promise<Allowed | null> {
    return this.messaging.allowed(TENANT, OWNER, BOT);
  }

  again(delivery: string, by: PersonId = OWNER): Promise<string> {
    return this.messaging.again(TENANT, by, delivery);
  }

  /** The platform shows what this Host sent. */
  async echoes(delivery: string, message: string): Promise<boolean> {
    const heard = await this.receives(message, { sender: { kind: 'ourselves', delivery } });
    if (heard.kind !== 'echo') throw new Error(`The echo is ${heard.kind}`);
    return heard.isKnown;
  }

  /** What became of the messages of the main thread, the newest first. */
  received() {
    return this.messaging.received(TENANT, OWNER, MAIN, 99);
  }

  /** Whether the row of a message of the owner still has a token. */
  async hasToken(): Promise<boolean> {
    for (const { key } of await this.received()) {
      if ((await this.stage.host.runs.store.loadRow(TENANT, 'bot.received', key))?.value.includes('secret-')) return true;
    }
    return false;
  }
}
