/** `GET /byok/events`: the messages to a device, held open while there is none. */
import type { ActivityBounds, News } from '@byok-sdk/store';
import { type EventsPollResponse, MAX_AHEAD } from '@byok-sdk/wire';
import type { Context } from 'hono';
import type { CloudRouteHandler } from '../router/registry.js';
import type { Runs } from '../runs/runs.js';
import { type AdmissionDeps, type ContactDeps, authenticate, spend, unauthorized } from './admission.js';
import { render } from './render.js';

export interface EventsDeps extends AdmissionDeps, ContactDeps {
  readonly runs: Runs;
  readonly activityBounds: ActivityBounds;
  readonly longPollHoldMs: number;
  /** A held poll reads again at least this often, because the news of another process does not reach it. */
  readonly rereadMs: number;
  readonly pageLimit: number;
  /** Ends every held poll. */
  readonly signal?: AbortSignal;
}

export function eventsHandler(deps: EventsDeps): CloudRouteHandler {
  return async (c) => {
    const caller = await authenticate(c, deps);
    if (caller === undefined) return unauthorized(c);
    const limited = await spend(c, deps, caller, 'request', 1);
    if (limited !== undefined) return limited;
    await deps.onContact?.(caller.tenant, caller.installation);

    const position = readPosition(c);
    if ('error' in position) return c.json(position, 400);
    const { cursor, afterSeq } = position;
    const { tenant, installation } = caller;
    const { store } = deps.runs;
    // From such a position the device would miss messages without a sign, because it never got the ones below it.
    const delivered = await store.delivered(tenant, installation);
    if (cursor > delivered) return c.json({ error: 'cursor exceeds delivered watermark' }, 409);
    if (afterSeq > delivered) return c.json({ error: 'read offset exceeds delivered watermark' }, 409);
    // `afterSeq` only reads ahead. `cursor` says what the device keeps.
    if (cursor > 0) await store.dropAcknowledged(tenant, installation, cursor);

    const answer = (events: EventsPollResponse['events'], position: number): Response => c.json({
      events,
      cursor: position,
      ingress: { activityMaxEvents: deps.activityBounds.maxEvents, activityMaxBytes: deps.activityBounds.maxBytes },
    } satisfies EventsPollResponse, 200);
    const until = performance.now() + deps.longPollHoldMs;
    const signal = deps.signal === undefined ? c.req.raw.signal : AbortSignal.any([c.req.raw.signal, deps.signal]);
    for (let isFirst = true; ; isFirst = false) {
      // News between any of the reads and the wait ends the wait.
      const news = await store.listen(tenant, installation);
      try {
        if (!isFirst && await authenticate(c, deps) === undefined) return unauthorized(c);
        // A page can render to nothing, and the next one may not.
        for (let after = afterSeq; !signal.aborted;) {
          const page = await store.deliveries(tenant, installation, after, deps.pageLimit);
          if (page.length === 0) break;
          after = page.at(-1)!.seq;
          const events = (await Promise.all(page.map((delivery) => render(deps.runs, caller, delivery)))).filter((event) => event !== null);
          if (events.length === 0) continue;
          // Before the answer, because the next poll can name this position, also at another process.
          if (after > delivered) await store.markDelivered(tenant, installation, after);
          return answer(events, after);
        }
        const remaining = until - performance.now();
        if (remaining <= 0 || signal.aborted) return answer([], afterSeq);
        await wait(news, Math.min(remaining, deps.rereadMs), signal);
        // The stores of a Host that stops can be closed now.
        if (signal.aborted) return answer([], afterSeq);
      } finally {
        news.close();
      }
    }
  };
}

function readPosition(c: Context): { readonly cursor: number; readonly afterSeq: number } | { readonly error: string } {
  const cursor = Number(c.req.query('cursor') ?? 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0) return { error: 'invalid cursor' };
  const afterSeq = Number(c.req.query('afterSeq') ?? cursor);
  if (!Number.isSafeInteger(afterSeq) || afterSeq < cursor || afterSeq - cursor > MAX_AHEAD) return { error: 'invalid read-ahead offset' };
  return { cursor, afterSeq };
}

async function wait(news: News, ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    await Promise.race([
      news.arrived,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
      new Promise<void>((resolve) => {
        stop = resolve;
        signal.addEventListener('abort', resolve as () => void, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (stop !== undefined) signal.removeEventListener('abort', stop);
  }
}
