/**
 * The watches of a user of 0.57, whose Host kept them in its ledger. Delete it together with `../upgrade`.
 *
 * The Worker and `watch-binding.json` stay as they are, so the new Host goes on where the old one stopped.
 */
import type { WatchConfig, WatchInboxHit } from '@byok-sdk/watch-worker/contract';
import { WatchPluginStore } from '@byok-sdk/watch-worker/host';
import { z } from 'zod';
import { WATCH_CATALOG } from '../../watch/sources.ts';

const Integer = z.number().int();
const State = z.object({
  turns: z.record(z.string(), z.object({ conclusion: z.string().optional() })),
  watches: z.object({
    rows: z.record(z.string(), z.object({
      id: z.string(), botId: z.string(), version: Integer, state: z.enum(['active', 'paused', 'removed']), createdAt: Integer,
      config: z.custom<WatchConfig>(value => typeof value === 'object' && value !== null),
    })),
    /** What the Worker has already forgotten, because 0.57 had it. */
    hits: z.record(z.string(), z.object({
      bindingId: z.string(), generation: Integer, seq: Integer, watchId: z.string(), version: Integer, checkedAt: Integer, asOf: Integer,
      value: z.number(), previous: z.number().optional(), turnId: z.string().optional(),
    })),
    /** The last hit that 0.57 had, by `<binding>:<generation>`. */
    cursors: z.record(z.string().regex(/^.+:\d+$/u), Integer),
  }),
});

/**
 * Makes the store of the watches in `file`. A watch of a Bot that is archived comes along too, because the Worker still
 * runs it and only the list lets the owner end it.
 *
 * A hit that no turn of 0.57 has finished is told again: its chat does not come along, and twice is better than never.
 */
export function from057(state: unknown, file: string): void {
  const { turns, watches: { rows, hits, cursors } } = State.parse(state);
  const waiting = Object.values(hits).filter(({ turnId }) => turnId === undefined || turns[turnId]?.conclusion === undefined);
  const store = new WatchPluginStore(file);
  try {
    for (const { id, botId, createdAt, ...watch } of Object.values(rows)) store.applyWatchWrite(botId, { watchId: id, ...watch }, createdAt);
    for (const [key, seq] of Object.entries(cursors)) {
      const [, bindingId = '', digits = ''] = /^(.+):(\d+)$/u.exec(key) ?? [];
      const generation = Number(digits);
      const page = waiting.filter(hit => hit.bindingId === bindingId).map(({ previous = null, ...hit }): WatchInboxHit => ({ ...hit, previous }));
      // The store tells the Worker how far it has read from the hits that it has, so the last one has to be there.
      if (!page.some(hit => hit.generation === generation && hit.seq === seq)) {
        page.push({ generation, seq, watchId: 'read-by-0.57', version: 1, checkedAt: 0, asOf: 0, value: 0, previous: null });
      }
      // Whether the Bot can hear it is asked again before the turn starts.
      store.recordInboxPage(bindingId, page, { catalog: WATCH_CATALOG, isBotActive: () => true, now: Date.now() });
    }
  } finally {
    store.close();
  }
}
