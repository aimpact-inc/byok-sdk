import type { BotId, ThreadId } from '../ids.js';
import { Refused } from './decision.js';

export interface Bot {
  readonly id: BotId;
  /** The thread that coordinates the others. */
  readonly main: ThreadId;
  readonly standing: Standing;
  readonly mode: Mode;
  /** The last time when the owner stopped it. */
  readonly stoppedAt: number | null;
}

/**
 * What a Bot starts by itself, when neither a message nor an answer of the owner asks for it.
 * `observe`: it opens no threads. The end of its turn says what it would have opened.
 */
export type Mode = 'auto' | 'observe';

/**
 * Whether a Bot takes new work. When it stops, its work ends: see the command `withdraw`.
 * - `suspended`: the owner paused the Bot. It keeps its threads.
 * - `archived`: final. A Bot that comes back is a new Bot.
 */
export type Standing = 'active' | 'suspended' | 'archived';

/**
 * Whether the owner stopped the Bot at this time or after it. What waited or ran then does not go on by
 * itself, also when the Bot works again.
 */
export function hasStoppedSince(bot: Bot, time: number): boolean {
  return bot.standing !== 'active' || (bot.stoppedAt !== null && time <= bot.stoppedAt);
}

/**
 * The time of what happens now. The clock of this Host can be behind the one that stopped the Bot, and what
 * comes after the stop must not look older.
 */
export function botClock(bot: Bot, now: number): number {
  return bot.stoppedAt === null ? now : Math.max(now, bot.stoppedAt + 1);
}

/** @throws {Refused} when the Bot takes no work. */
export function checkTakesWork(bot: Bot): void {
  switch (bot.standing) {
    case 'active': return;
    case 'suspended': throw new Refused('bot_suspended');
    case 'archived': throw new Refused('bot_archived');
  }
}
