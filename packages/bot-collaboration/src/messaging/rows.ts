/** What the store keeps of the talks over a chat platform. */
import { NEWEST_FIRST } from '@byok-sdk/store';
import type { BotId, PersonId } from '../ids.js';
import {
  type Delivery, type Received, type Strangers, type Way, canBeReplacedFrom, forgetStrangersAt, isOnRoute, routeKey, waitsUntil,
} from '../rules/messaging.js';
import type { Table } from '../store/table.js';

/** With what a message can be answered. */
export interface ReplyToken {
  /**
   * A secret of the platform. It stands in the row of its message and nowhere else, until the work for that message has
   * ended and its answers are out. It stays until it expires when that work was cancelled before it ran.
   */
  readonly token: string;
  /** The message can be answered until then, in whole milliseconds since 1970. */
  readonly expiresAt: number;
}

/** A message of the owner. */
export interface Kept {
  readonly received: Received;
  /** `null`: the platform gave nothing to answer it with. The token is `null` when nothing needs it any more. */
  readonly reply: { readonly token: string | null; readonly expiresAt: number } | null;
  /** When to see whether anything still needs the token. `null`: when something changes. */
  readonly checkAt: number | null;
}

/** The index `thread` has the messages of a thread, the newest first. */
export const RECEIVED: Table<Kept> = {
  area: 'bot.received',
  key: ({ received }) => received.key,
  places: ({ received }) => [{ index: 'thread', group: received.thread, at: NEWEST_FIRST - BigInt(received.at) }],
  wake: ({ reply, checkAt }) => reply === null || reply.token === null ? null : Math.min(checkAt ?? reply.expiresAt, reply.expiresAt),
};

/** With what the message can be answered at this time. */
export function openReply({ reply }: Kept, now: number): ReplyToken | null {
  return reply !== null && reply.token !== null && reply.expiresAt > now ? { token: reply.token, expiresAt: reply.expiresAt } : null;
}

export const STRANGERS: Table<Strangers> = { area: 'bot.strangers', key: strangers => strangers.thread, wake: forgetStrangersAt };

/** Where a Bot may write to its owner without a message that it answers. */
export interface Allowed {
  /** A new permission has a new id, so what waited for an old one does not go out with it. */
  readonly id: string;
  readonly platform: string;
  /** The address on the platform. */
  readonly target: string;
  readonly by: PersonId;
  readonly at: number;
}

export interface Push {
  readonly bot: BotId;
  /** `null` unless the owner allows it now. */
  readonly allowed: Allowed | null;
}

export const PUSHES: Table<Push> = { area: 'bot.push', key: push => push.bot };

export const wayOfPush = ({ id, platform }: Allowed): Way => ({ route: { kind: 'push', id }, platform });

/** The index of what the owner can send again, by the time from which he can, the newest first. */
export const UNDELIVERED = 'undelivered';
/** The index of what can still use its route, by `routeKey`. */
export const OPEN = 'open';

/** The index `bot` has the messages of a Bot, the newest first. See {@link UNDELIVERED} and {@link OPEN} for the others. */
export const DELIVERIES: Table<Delivery> = {
  area: 'bot.delivery',
  key: delivery => delivery.id,
  places: delivery => {
    const { bot, createdAt, route } = delivery;
    const from = canBeReplacedFrom(delivery);
    return [
      { index: 'bot', group: bot, at: NEWEST_FIRST - BigInt(createdAt) },
      ...(isOnRoute(delivery) ? [{ index: OPEN, group: routeKey(route), at: BigInt(createdAt) }] : []),
      ...(from === null ? [] : [{ index: UNDELIVERED, group: bot, at: NEWEST_FIRST - BigInt(from) }]),
    ];
  },
  wake: waitsUntil,
};
