import type { Card, Question } from './turn.js';
import { utf8ByteLength } from './utf8.js';

export const HISTORY_MAX_BYTES = 32 * 1024;
export const HISTORY_MAX_ITEMS = 100;
export interface HistoryWindow {
  turnLimit: number; maxBytes: number;
  omittedCards: number; omittedQuestions: number; omittedPendingCards: number; omittedPendingQuestions: number;
  omittedRejections: number; currentRequestBytes: number; metadataOverBudget: boolean; notice: string | null;
  /** Omitted thread background and trimmed overview summaries. */
  omittedBackground?: number;
}
export function historyWindow(turnLimit = HISTORY_MAX_ITEMS, maxBytes = HISTORY_MAX_BYTES): HistoryWindow {
  return { turnLimit, maxBytes, omittedCards: 0, omittedQuestions: 0,
    omittedPendingCards: 0, omittedPendingQuestions: 0,
    omittedRejections: 0, currentRequestBytes: 0, metadataOverBudget: false, notice: null };
}
export class CurrentRequestTooLargeError extends Error {}
export const HISTORY_OMITTED_NOTICE = 'Earlier history was omitted.';
/**
 * Reserve the frozen Request bytes and `reserved` more, then trim copied history arrays only.
 * `trimFirst` callbacks mutate optional summaries in-place (e.g. `main` thread-overview summaries, ADR-057 D7) before any array
 * element is removed, returning true when a summary was stripped.
 * `leading` arrays (copies) are trimmed oldest first from index 0 before anything else: a new thread's background (ADR-057 D4).
 * `background` arrays (copies) are trimmed oldest first after history. Both count in `omittedBackground`.
 */
export function fitHistory<T extends { historyWindow: HistoryWindow; rejectedActions: unknown[]; cards?: Card[]; questions?: Question[] }>(
  context: T, request: string, background: unknown[][] = [], reserved = 0, leading: unknown[][] = [],
  trimFirst: readonly (() => boolean)[] = [],
): T {
  const window = context.historyWindow;
  const requestBytes = utf8ByteLength(request);
  if (requestBytes > window.maxBytes) {
    throw new CurrentRequestTooLargeError(`Current Request is ${requestBytes} UTF-8 bytes; budget is ${window.maxBytes} bytes. Shorten the request and send it again.`);
  }
  window.currentRequestBytes = requestBytes;
  const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value) ?? 'null');
  type Counter = 'omittedRejections' | 'omittedCards' | 'omittedQuestions' | 'omittedBackground';
  const pool = (values: unknown[], counter: Counter, pending = (_value: unknown) => false,
    pendingCounter?: 'omittedPendingCards' | 'omittedPendingQuestions') => {
    const sizes = values.map(bytes);
    return { values, counter, pending, pendingCounter, sizes, extra: sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, values.length - 1) };
  };
  const refusals = pool(context.rejectedActions, 'omittedRejections');
  const cards = pool(context.cards ?? [], 'omittedCards', row => (row as Card).state === 'pending', 'omittedPendingCards');
  const questions = pool(context.questions ?? [], 'omittedQuestions', row => (row as Question).answer === undefined && !(row as Question).closed, 'omittedPendingQuestions');
  const extras = background.map(values => pool(values, 'omittedBackground'));
  const first = leading.map(values => pool(values, 'omittedBackground'));
  if (background.length || leading.length) window.omittedBackground = 0;
  const pools = [...first, refusals, cards, questions, ...extras];
  // Measure required metadata once (recomputed only when a `trimFirst` summary is stripped). Each optional row is encoded once.
  const computeBase = () => requestBytes + reserved + utf8ByteLength(JSON.stringify(context, (_key, value) =>
    pools.some(row => value === row.values) ? [] : value === window ? {} : value));
  let base = computeBase();
  const notice = () => {
    window.notice = window.omittedRejections + window.omittedCards + window.omittedQuestions
      + (window.omittedBackground ?? 0) > 0
      ? HISTORY_OMITTED_NOTICE : null;
  };
  const overBudget = () => base + pools.reduce((sum, row) => sum + row.extra, 0) + bytes(window) - 2 > window.maxBytes;
  const remove = (row: ReturnType<typeof pool>) => {
    const value = row.values.shift();
    row.extra -= row.sizes.shift()! + (row.values.length ? 1 : 0);
    window[row.counter] = (window[row.counter] ?? 0) + 1;
    if (row.pendingCounter && row.pending(value)) window[row.pendingCounter]++;
    notice();
  };
  notice();
  for (const trim of trimFirst) {
    if (!overBudget()) break;
    if (trim()) {
      base = computeBase();
      window.omittedBackground = (window.omittedBackground ?? 0) + 1;
      notice();
    }
  }
  for (const row of first) while (row.values.length && overBudget()) remove(row);
  // Keep pending work after settled items have been removed.
  for (const row of [refusals, cards, questions]) {
    while (row.values.length && !row.pending(row.values[0]) && overBudget()) remove(row);
  }
  for (const row of extras) while (row.values.length && overBudget()) remove(row);
  for (const row of [cards, questions]) while (row.values.length && overBudget()) remove(row);
  if (overBudget()) {
    window.metadataOverBudget = true;
    window.notice = [window.notice, 'Required non-history context exceeds the remaining Request budget; no authority data was removed.'].filter(Boolean).join(' ');
  }
  return context;
}
