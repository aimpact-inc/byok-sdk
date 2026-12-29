/** From the end of a turn to the answer of the platform. */
import { type Action, type ActionDefinition, type Call, Credential, type Ending, type Outcome, type Request } from '@byok-sdk/host/extensions';
import type { TenantId } from '@byok-sdk/kernel';
import type { ExtensionRowStore, RowChange, RowCheck, Versioned } from '@byok-sdk/store';
import { name } from '../content/index.js';
import type { BotId } from '../ids.js';
import type { Block, Row, Thread, Turn } from '../rules/index.js';
import {
  type Content, type Delivery, type NoRoute, type Way, type SendFailure, arrivedAs, contentsOf, deliverInstead, isSettled, newDelivery, routeClosed,
  routeKey, sendEnded, wayOut,
} from '../rules/messaging.js';
import { nextTurn, queueOf } from '../rules/thread.js';
import type { Ended } from '../store/index.js';
import { TURNS } from '../store/rows.js';
import { change, check, load } from '../store/table.js';
import { type Platform, type To, wholeMs } from './platform.js';
import { type Allowed, DELIVERIES, type Kept, PUSHES, RECEIVED, openReply, wayOfPush } from './rows.js';

/** The action that sends a message on a chat platform. No Bot can propose it, and what it sends has no card. */
export const SEND = 'channel/send';
/** How long the platform has to take a message. */
export const SEND_MS = 15_000;

/** One attempt to send, as the input of its action. */
interface Attempt {
  readonly delivery: string;
  readonly attempt: number;
}

/** The action of the last attempt of this delivery. */
export function requestOf({ id, attempts }: Delivery, contract: string): Request {
  const input: Attempt = { delivery: id, attempt: attempts };
  return { key: `send/${id}/${attempts}`, action: SEND, contract, input: JSON.stringify(input), connection: null };
}

// What a turn has for the owner

/**
 * The messages that a turn that ends has for the owner, for the commit that ends it. `text` is its answer, and `made` are
 * the rows of the decision that ends it. The owner sees all of it in the app too.
 */
export async function messagesOf(
  { turn, thread, step: { store, tenant, now } }: Ended, text: string | null, made: readonly Row[],
): Promise<readonly RowChange[]> {
  const at = Number(now);
  const contents = contentsOf(thread, turn, text, made);
  const received = await answeredBy(store, tenant, turn);
  const out = contents.length === 0 ? null : await wayFor(store, tenant, thread.bot, received, at);
  const rows = out === null ? [] : contents.map(({ name: what, content }) => change(DELIVERIES, messageOn(out, turn, thread.bot, what, content, at), null));
  // This can have been the last turn that needed the tokens.
  return [...rows, ...received.flatMap(kept => lookedAt(kept, at))];
}

/**
 * The message that says that the next turn of a thread is blocked, for the commit that blocks it. `thread` is as it was
 * before. The owner hears of one kind of block only once for a turn, and once for all work of one root in the thread.
 */
export async function blockedMessage(
  store: ExtensionRowStore, tenant: TenantId, thread: Thread, turn: Turn, why: Block['kind'], now: number,
): Promise<readonly RowChange[]> {
  if (queueOf(thread).some(({ root, block }) => root === turn.root && block?.kind === why)) return [];
  const received = await answeredBy(store, tenant, turn);
  const out = await wayFor(store, tenant, thread.bot, received, now);
  if (out === null) return [];
  const message = messageOn(out, turn, thread.bot, why, { kind: 'needs_you', thread: thread.id, title: thread.title, why }, now);
  return await load(store, tenant, DELIVERIES, message.id) ? [] : [change(DELIVERIES, message, null)];
}

type Out = NonNullable<ReturnType<typeof wayOut>>;

function messageOn({ way, closed }: Out, turn: Turn, bot: BotId, what: string, content: Content, now: number): Delivery {
  const delivery = newDelivery({ id: name(turn.id, `${what}/${routeKey(way.route)}`, 0), bot, turn: turn.id, content, way }, now);
  return closed === null ? delivery : routeClosed(delivery, closed);
}

/** The messages of the owner that caused the turn and came over a platform, the newest first. */
async function answeredBy(store: ExtensionRowStore, tenant: TenantId, turn: Turn): Promise<readonly Versioned<Kept>[]> {
  const root = turn.root === turn.id ? turn : (await load(store, tenant, TURNS, turn.root))?.value;
  if (root?.source.kind !== 'owner') return [];
  const found = await Promise.all(root.source.messages.map(({ id }) => load(store, tenant, RECEIVED, id)));
  return found.filter(kept => kept !== null).reverse();
}

/** The owner can have written several messages, and one answer to the newest is for all of them. */
async function wayFor(
  store: ExtensionRowStore, tenant: TenantId, bot: BotId, [newest]: readonly Versioned<Kept>[], now: number,
): Promise<Out | null> {
  const kept = newest?.value;
  const push = await allowedTo(store, tenant, bot);
  const answer = kept?.reply
    ? { way: { route: { kind: 'reply', key: kept.received.key }, platform: kept.received.platform }, isOpen: openReply(kept, now) !== null } as const
    : null;
  return wayOut(answer, push && wayOfPush(push.allowed));
}

/** Where a Bot may write by itself, and the row that says so. */
export async function allowedTo(
  store: ExtensionRowStore, tenant: TenantId, bot: BotId,
): Promise<{ readonly allowed: Allowed; readonly check: RowCheck } | null> {
  const push = await load(store, tenant, PUSHES, bot);
  return push?.value.allowed ? { allowed: push.value.allowed, check: check(PUSHES, push.value, push.revision) } : null;
}

/** Lets `Messaging.advance` see whether the token is still needed. */
function lookedAt({ value: kept, revision }: Versioned<Kept>, now: number): readonly RowChange[] {
  const isPlanned = kept.checkAt !== null && kept.checkAt <= now;
  return kept.reply === null || kept.reply.token === null || isPlanned ? [] : [change(RECEIVED, { ...kept, checkAt: now }, revision)];
}

// One attempt

/** Where a delivery goes now, and the row that has to stay as it is until it has started. */
export interface OpenWay {
  readonly to: To;
  readonly check: RowCheck;
}

/** The way of a delivery at this time, or why it is closed. */
export async function wayNow(store: ExtensionRowStore, tenant: TenantId, { route, bot }: Delivery, now: number): Promise<OpenWay | NoRoute> {
  switch (route.kind) {
    case 'reply': {
      const kept = await load(store, tenant, RECEIVED, route.key);
      const reply = kept && openReply(kept.value, now);
      if (!reply) return 'too_late';
      return { to: { kind: 'reply', message: kept.value.received.message, token: reply.token }, check: check(RECEIVED, kept.value, kept.revision) };
    }
    case 'push': {
      const push = await allowedTo(store, tenant, bot);
      return push?.allowed.id === route.id ? { to: { kind: 'push', target: push.allowed.target }, check: push.check } : 'switched_off';
    }
  }
}

/** The rows for the end of an action {@link SEND}, for the commit of its receipt. */
export async function endedSend(
  store: ExtensionRowStore, tenant: TenantId, { input }: Request, ending: Ending, now: bigint,
): Promise<readonly RowChange[]> {
  // It stays one that perhaps did not arrive.
  if (ending.kind === 'unknown') return [];
  const { delivery: id, attempt } = JSON.parse(input) as Attempt;
  const found = await load(store, tenant, DELIVERIES, id);
  if (!found) return [];
  const next = sendEnded(found.value, attempt, ending.kind === 'done'
    ? { kind: 'arrived', message: ending.receipt === '' ? null : ending.receipt }
    : { kind: 'failed', why: JSON.parse(ending.why) as SendFailure }, Number(now));
  return next ? changed(store, tenant, next, found.revision, Number(now)) : [];
}

/** The rows for the next state of a delivery, with what follows from it. */
export async function changed(
  store: ExtensionRowStore, tenant: TenantId, next: Delivery, revision: number, now: number,
): Promise<readonly RowChange[]> {
  const push = await allowedTo(store, tenant, next.bot);
  const way = push && wayOfPush(push.allowed);
  const instead = way && deliverInstead(next, name(next.id, routeKey(way.route), 0), way, now);
  const rows = instead ? [change(DELIVERIES, instead.old, revision), change(DELIVERIES, instead.new, null)] : [change(DELIVERIES, next, revision)];
  if (next.route.kind === 'reply' && isSettled(next)) {
    const received = await load(store, tenant, RECEIVED, next.route.key);
    if (received) rows.push(...lookedAt(received, now));
  }
  return rows;
}

/** Sends one attempt. */
export class SendAction implements Action {
  readonly definition: ActionDefinition = {
    about: { name: SEND, description: 'Sends one message to the owner of a Bot.', inputSchema: '{"type":"object"}' },
    connector: null,
    repeatable: false,
    limitMs: SEND_MS,
  };
  /** Attempts that this process carries out. */
  readonly #begun = new Set<string>();

  constructor(private readonly store: ExtensionRowStore, private readonly platform: Platform) {}

  /** Only the Host makes its input. */
  check(): null {
    return null;
  }

  /** Whether this process, and no other one, carried the attempt out. It forgets that. */
  wasOurs(tenant: TenantId, { input }: Request): boolean {
    return this.#begun.delete(keyOf(tenant, input));
  }

  async run({ tenant, input, signal }: Call): Promise<Outcome> {
    this.#begun.add(keyOf(tenant, input));
    const delivery = await this.#delivery(tenant, input);
    // Whether there is still time was checked when the attempt began.
    const way = await wayNow(this.store, tenant, delivery, 0);
    if (typeof way === 'string') return notSent({ kind: 'no_route', why: way });
    // Somebody can have looked for the message while the rows were read, and there can be another attempt already.
    if (signal.aborted) return { kind: 'unknown', why: 'its time was over before it was sent' };
    const { to } = way;
    // An adapter can quote its request, and all of this is stored.
    const secret = new Credential(to.kind === 'reply' ? { token: to.token } : {});
    try {
      const sent = await this.platform.send({ tenant, delivery: delivery.id, platform: delivery.platform, to, content: delivery.content, signal });
      switch (sent.kind) {
        case 'taken': return { kind: 'done', receipt: secret.hide(sent.message ?? '') };
        case 'refused': {
          const again = sent.again === null ? null : wholeMs(sent.again, Math.ceil);
          return notSent({ kind: 'platform', code: secret.hide(sent.code), words: secret.hide(sent.words), again });
        }
        case 'unknown': return { kind: 'unknown', why: secret.hide(sent.why) };
      }
    } catch (error) {
      return { kind: 'unknown', why: secret.hide(String(error)) };
    }
  }

  async find({ tenant, input }: Call): Promise<Outcome> {
    const delivery = await this.#delivery(tenant, input);
    // The platform showed the message in the meantime.
    if (delivery.state.kind === 'arrived') return { kind: 'done', receipt: arrivedAs(delivery) ?? '' };
    if (delivery.isReplaced) return { kind: 'unknown', why: 'the owner sent it again' };
    switch (await this.platform.find(tenant, delivery.platform, delivery.id)) {
      case 'there': return { kind: 'done', receipt: '' };
      case 'not_there': return notSent({ kind: 'not_there' });
      case 'unknown': return { kind: 'unknown', why: 'the platform does not tell' };
    }
  }

  async #delivery(tenant: TenantId, input: string): Promise<Delivery> {
    const { delivery: id } = JSON.parse(input) as Attempt;
    const found = await load(this.store, tenant, DELIVERIES, id);
    if (!found) throw new Error(`There is no delivery ${id}`);
    return found.value;
  }
}

/** {@link endedSend} reads it again. */
function notSent(why: SendFailure): Outcome {
  return { kind: 'not_done', why: JSON.stringify(why) };
}

function keyOf(tenant: TenantId, input: string): string {
  return JSON.stringify([tenant, input]);
}
