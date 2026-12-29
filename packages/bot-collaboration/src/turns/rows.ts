/** What `Turns` keeps beside the rows of the rules. */
import { type ExtensionRowStore, NEWEST_FIRST } from '@byok-sdk/store';
import type { TenantId } from '@byok-sdk/kernel';
import type { BotId, ThreadId, TurnId } from '../ids.js';
import type { NewsItem } from '../store/index.js';
import { type Table, newest } from '../store/table.js';

/** What a turn answered. A turn that failed can have one too, when its agent said something. A dream has none. */
export interface Answer {
  readonly turn: TurnId;
  readonly thread: ThreadId;
  readonly bot: BotId;
  /** See `Turn.ordinal`. */
  readonly ordinal: number;
  /** When the turn ended, in milliseconds since 1970. */
  readonly at: number;
  /** What the agent was asked, as it read it. */
  readonly request: string;
  readonly text: string;
  /** The other threads that got work from it, for a line about each under the text. */
  readonly threads: readonly ThreadId[];
  /** Proposals that never became a card, for the next message of the thread. `TurnEnd.refused` has what the rules refused. */
  readonly unfit: readonly string[];
}

/** The index `thread` has the answers of a thread, the newest first. The index `bot` has those of a Bot by their time, the oldest first. */
export const ANSWERS: Table<Answer> = {
  area: 'bot.answer',
  key: answer => answer.turn,
  places: answer => [
    { index: 'thread', group: answer.thread, at: NEWEST_FIRST - BigInt(answer.ordinal) },
    { index: 'bot', group: answer.bot, at: BigInt(answer.at) },
  ],
};

/** The newest answers of a thread, the newest first. */
export function answersOf(store: ExtensionRowStore, tenant: TenantId, thread: ThreadId, limit: number): Promise<readonly Answer[]> {
  return newest(store, tenant, ANSWERS, 'thread', thread, limit);
}

/** What a thread was told with the message of its newest turn. A dream is told nothing of this. */
export interface Told {
  readonly thread: ThreadId;
  readonly turn: TurnId;
  /** Digest of the `State`. */
  readonly state: string | null;
  readonly news: readonly NewsItem[];
}

export const TOLD: Table<Told> = { area: 'bot.told', key: told => told.thread };
