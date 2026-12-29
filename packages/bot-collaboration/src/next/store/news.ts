/** What a thread has to hear and no turn starts for. */
import type { TenantId } from '@byok-sdk/kernel';
import type { ExtensionRowStore, RowChange } from '@byok-sdk/store';
import type { CardId, ThreadId, TurnId } from '../ids.js';
import type { Command, Row } from '../rules/index.js';
import { type Table, change, load } from './table.js';

/** Old news is worth less than a short message. */
const NEWS_MAX = 16;

/** Each message of the thread tells it until a turn ended well, because only such a turn has certainly read it. */
export interface News {
  readonly thread: ThreadId;
  /** The oldest first. */
  readonly items: readonly NewsItem[];
}

export type NewsItem =
  /**
   * It ended and no turn told the Bot, for example because the Bot was stopped, or because the end of its action came
   * after the Bot had heard that it is unknown.
   */
  | { readonly kind: 'card'; readonly card: CardId }
  /** The turn asked for something that the Host did not do. */
  | { readonly kind: 'refused'; readonly turn: TurnId };

export const NEWS: Table<News> = { area: 'bot.news', key: news => news.thread };

/** The row without what a turn has `read`, and with what is new. `null` when nothing changes. */
export async function newsAfter(
  store: ExtensionRowStore, tenant: TenantId, thread: ThreadId, read: readonly NewsItem[], added: readonly NewsItem[],
): Promise<RowChange | null> {
  if (read.length === 0 && added.length === 0) return null;
  const stored = await load(store, tenant, NEWS, thread);
  const before = stored?.value.items ?? [];
  const isRead = new Set(read.map(nameOf));
  const items = new Map([...before.filter(item => !isRead.has(nameOf(item))), ...added].map(item => [nameOf(item), item]));
  const after = [...items.values()].slice(-NEWS_MAX);
  if (after.map(nameOf).join() === before.map(nameOf).join()) return null;
  return change(NEWS, { thread, items: after }, stored?.revision ?? null);
}

/** Keeps what a decision ends without a word to the Bot for the next message of the thread. `made` are its rows. */
export async function untoldNews(store: ExtensionRowStore, tenant: TenantId, command: Command, made: readonly Row[]): Promise<readonly RowChange[]> {
  const news = 'thread' in command ? await newsAfter(store, tenant, command.thread.id, [], untoldCards(made)) : null;
  return news ? [news] : [];
}

/** The cards that a decision ends without a turn that tells the Bot. */
export function untoldCards(made: readonly Row[]): readonly NewsItem[] {
  const told = new Set(made.flatMap(row => row.kind === 'turn' && row.row.source.kind === 'action' ? [row.row.source.card] : []));
  return made.flatMap(row => row.kind === 'card_end' && !told.has(row.row.card) ? [{ kind: 'card', card: row.row.card } as const] : []);
}

function nameOf(item: NewsItem): string {
  return JSON.stringify([item.kind, item.kind === 'card' ? item.card : item.turn]);
}
