/** The places where a night of a Bot differs from its other turns. */
import type { TenantId } from '@byok-sdk/kernel';
import type { RowChange, RunStore } from '@byok-sdk/store';
import { type FinishedTurn, withNightWork } from '../content/index.js';
import { HISTORY_BYTES } from '../content/message.js';
import { byteLength } from '../content/text.js';
import { type BotId, type ThreadId, turnId } from '../ids.js';
import { type DreamOffered, dreamCursor } from '../rules/dream.js';
import { type DreamSkip, type Thread, type Turn, remembers } from '../rules/index.js';
import { DREAM_OCCURRENCES } from '../store/dream.js';
import type { Ended } from '../store/index.js';
import { THREADS, TURN_ENDS } from '../store/rows.js';
import { PAGE, change, load, newest } from '../store/table.js';
import type { DreamPlacement, Placed, Product } from './product.js';
import { ANSWERS, type Answer } from './rows.js';

const DREAM_MS = 15 * 60 * 1000;

/** What the start of a night needs beside what every start needs. */
export interface Night {
  readonly placed: Placed;
  /** The request of the turn with the work of the night. */
  readonly request: string;
  readonly maxDurationMs: number;
  /** Rows for the commit that starts the run. */
  readonly started: readonly RowChange[];
  /** Rows for the commit that ends the turn, because the night cannot start. */
  readonly skipped: readonly RowChange[];
}

/**
 * Prepares a night whose turn is next in its thread. It works with what the Bot did until now, not until its planned
 * time.
 *
 * A dream that the Host asked for by itself is no night of a schedule: it has no history and leaves no record.
 */
export async function nightOf(
  of: {
    readonly product: Product; readonly store: RunStore; readonly tenant: TenantId; readonly thread: Thread; readonly turn: Turn;
    /** As `requestOf` says it. */
    readonly request: string;
  },
  now: number,
): Promise<Night> {
  const { product, store, tenant, thread, turn, request } = of;
  const night = await load(store, tenant, DREAM_OCCURRENCES, turn.id);
  if (!night) {
    const { placed, maxDurationMs } = await placeOf(product, tenant, thread, null);
    const { text } = withNightWork(request, { turns: [], fromMs: now, toMs: now, maxDurationMs });
    return { placed, request: text, maxDurationMs, started: [], skipped: [] };
  }
  const skippedAs = (skipped: DreamSkip) => [change(DREAM_OCCURRENCES, { ...night.value, skipped }, night.revision)];
  const covered = await coveredUntil(store, tenant, thread.bot);
  const { turns, left } = await workSince(store, tenant, thread.bot, covered);
  const last = turns.at(-1);
  if (!last) {
    // The night before was still at work when this one came due, and it has read everything.
    const placed: Placed = { kind: 'nowhere', reason: 'no turn of the Bot ended since its last night', basis: [] };
    return { placed, request, maxDurationMs: DREAM_MS, started: [], skipped: skippedAs('no_new_turns') };
  }
  const after = covered?.turn ?? null;
  const { placed, fallback, maxDurationMs } = await placeOf(product, tenant, thread, after);
  // What nobody read here ended after the window, so that the text counts right what it leaves out of it.
  const window = { fromMs: covered?.at ?? thread.createdAt, toMs: left > 0 ? last.endedAt : now };
  const { text, through, deferred } = withNightWork(request, { turns, ...window, maxDurationMs });
  const offeredBy = (template: string): DreamOffered => ({ template, fallback, deferred: deferred + left, after, through });
  return {
    placed,
    request: text,
    maxDurationMs,
    started: placed.kind === 'at'
      ? [change(DREAM_OCCURRENCES, { ...night.value, offered: offeredBy(placed.place.provider) }, night.revision)] : [],
    skipped: skippedAs('no_place'),
  };
}

/** Rows for the commit in which a night succeeded. `report` is what the Bot replied. */
export async function nightEnded({ turn, step: { store, tenant } }: Ended, report: string): Promise<readonly RowChange[]> {
  const night = await load(store, tenant, DREAM_OCCURRENCES, turn.id);
  return night ? [change(DREAM_OCCURRENCES, { ...night.value, report }, night.revision)] : [];
}

/** Whether a night would have something to read. */
export async function hasNewWork(store: RunStore, tenant: TenantId, bot: BotId): Promise<boolean> {
  const { done } = await finishedAfter(store, tenant, bot, await coveredUntil(store, tenant, bot)).next();
  return done !== true;
}

async function placeOf(product: Product, tenant: TenantId, thread: Thread, after: Turn['id'] | null): Promise<DreamPlacement> {
  return await product.dreamPlacement?.(tenant, thread, after)
    ?? { placed: await product.place(tenant, thread), fallback: null, maxDurationMs: DREAM_MS };
}

/** The last turn that the nights of a Bot have covered. `null` before the first good night. */
async function coveredUntil(store: RunStore, tenant: TenantId, bot: BotId): Promise<Answer | null> {
  const [night] = await newest(store, tenant, DREAM_OCCURRENCES, 'history', bot, 1);
  if (!night) return null;
  const end = await load(store, tenant, TURN_ENDS, night.turn);
  const turn = dreamCursor(night, end?.value ?? null);
  return turn === null ? null : (await load(store, tenant, ANSWERS, turn))?.value ?? null;
}

/**
 * The oldest turns that a night has to read, as many as can fit into its text and one more. `left` counts those behind
 * them, also when no night will read one of them because it failed or the owner cleared the context.
 */
async function workSince(
  store: RunStore, tenant: TenantId, bot: BotId, covered: Answer | null,
): Promise<{ readonly turns: readonly FinishedTurn[]; readonly left: number }> {
  const turns: FinishedTurn[] = [];
  let bytes = 0;
  for await (const turn of finishedAfter(store, tenant, bot, covered)) {
    turns.push(turn);
    bytes += byteLength(turn.request) + byteLength(turn.reply);
    if (bytes <= HISTORY_BYTES) continue;
    const all = await store.countPlaces(tenant, ANSWERS.area, 'bot', bot);
    const before = await store.countPlaces(tenant, ANSWERS.area, 'bot', bot, { upTo: { at: BigInt(turn.endedAt), key: turn.turn } });
    return { turns, left: all - before - 1 };
  }
  return { turns, left: 0 };
}

/**
 * The turns of all threads of a Bot that succeeded after this one, in the order in which they ended. A dream has no
 * answer, so it is not among them, and neither is what the owner took from the Bot when he cleared a context.
 */
async function* finishedAfter(store: RunStore, tenant: TenantId, bot: BotId, covered: Answer | null): AsyncGenerator<FinishedTurn> {
  const threads = new Map<ThreadId, Thread | null>();
  let after = covered && { at: BigInt(covered.at), key: String(covered.turn) };
  for (;;) {
    const page = await store.places(tenant, ANSWERS.area, 'bot', bot, { limit: PAGE, ...(after ? { after } : {}) });
    for (const { key } of page) {
      const answer = (await load(store, tenant, ANSWERS, key))?.value;
      const end = await load(store, tenant, TURN_ENDS, key);
      if (!answer || end?.value.ending.kind !== 'succeeded') continue;
      const { thread: id, ordinal, request, text, at } = answer;
      if (!threads.has(id)) threads.set(id, (await load(store, tenant, THREADS, id))?.value ?? null);
      const thread = threads.get(id);
      if (thread && remembers(thread, answer.turn, ordinal)) yield { turn: turnId(key), request, reply: text, endedAt: at };
    }
    const last = page.at(-1);
    if (!last) return;
    after = last;
  }
}
