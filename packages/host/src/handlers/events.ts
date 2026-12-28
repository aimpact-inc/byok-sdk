import { MAX_AHEAD } from '@byok-sdk/wire';
/**
 * `GET /byok/events?cursor=N` — the long-poll receive half (§8).
 *
 * Four properties the daemon's transport depends on, reproduced against the
 * core mailbox rather than an in-process outbox:
 *
 * - **Reading is not acknowledging.** `readAfter` never moves the cursor. The
 *   ONLY ack is the cursor the daemon brings back on its NEXT poll, after it
 *   has durably processed what it was handed — which is why the ack below
 *   happens before the read, against the incoming `cursor`, and why a poll
 *   that hands back the same cursor replays the same page forever.
 * - **The ack is monotonic.** A cursor at or below what the device already
 *   acked carries no new information and is not an ack attempt; only a
 *   strictly higher one advances. The store stays the authority on both
 *   bounds: it rejects regression and refuses any cursor beyond the highest
 *   one this route recorded immediately before returning it.
 * - **The hold.** An empty poll is held open instead of answered immediately,
 *   so an idle daemon is not a busy-loop. An injected wake port hints when to
 *   re-read; it owns subscriptions, and losing its hints only delays delivery
 *   to its fallback interval. The mailbox stays the authority across instances.
 * - **A lost cursor fails closed.** A cursor below the mailbox's retained
 *   window is answered `409 { error: 'cursor_too_old', recoverableFrom }`, the
 *   same body the old reference server returned and the only one the
 *   daemon's transport can turn into a resync. Serving
 *   such a caller a 200 would hand it a partial tail it has no way to tell
 *   apart from a complete one.
 */
import type { Context } from 'hono';
import { isCoreConflictError } from '@byok-sdk/kernel';
import { type Envelope, type EventsPollResponse, decodeEnvelope } from '@byok-sdk/wire';
import { admitDeviceRequest, type DeviceRouteDeps } from './shared.js';

export interface EventsRouteDeps extends DeviceRouteDeps {
  readonly activityBounds: import('@byok-sdk/store').ActivityBounds;
  /** How long an empty poll is held open, ms. */
  readonly longPollHoldMs: number;
  /** Max rows per response. */
  readonly pageLimit: number;
}

export function eventsHandler(deps: EventsRouteDeps) {
  return async (c: Context): Promise<Response> => {
    const authenticated = await admitDeviceRequest(c, deps);
    if (authenticated instanceof Response) return authenticated;
    const { device, stores } = authenticated;

    const cursorRaw = c.req.query('cursor');
    let cursor = 0;
    if (cursorRaw !== undefined) {
      const parsedCursor = Number(cursorRaw);
      if (!Number.isSafeInteger(parsedCursor) || parsedCursor < 0) {
        return c.json({ error: 'invalid cursor' }, 400);
      }
      cursor = parsedCursor;
    }

    const afterRaw = c.req.query('afterSeq');
    const afterSeq = afterRaw === undefined ? cursor : Number(afterRaw);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < cursor || afterSeq - cursor > MAX_AHEAD) {
      return c.json({ error: 'invalid read-ahead offset' }, 400);
    }
    const acked = await stores.mailbox.readCursor(device.deviceId);
    if (afterRaw !== undefined && afterSeq > acked.deliveredSeq) return c.json({ error: 'read offset exceeds delivered watermark' }, 409);
    if (cursor > acked.ackedSeq) {
      try {
        await stores.mailbox.advanceCursor({ deviceId: device.deviceId, ackedSeq: cursor });
      } catch (caught) {
        if (isCoreConflictError(caught, 'mailbox_cursor_ahead_of_delivery')) {
          return c.json({ error: 'cursor exceeds delivered watermark' }, 409);
        }
        throw caught;
      }
    }

    const deadline = performance.now() + deps.longPollHoldMs;
    const requestSignal = c.req.raw.signal;
    const subscription = stores.mailbox.watch(device.deviceId, requestSignal);
    try {
      while (!requestSignal.aborted) {
        let scanCursor = afterSeq;
        while (!requestSignal.aborted) {
          const page = await stores.mailbox.readAfter({
            deviceId: device.deviceId,
            afterSeq: scanCursor,
            limit: deps.pageLimit,
          });
          // The replay floor, against the cursor the CALLER brought — never
          // `scanCursor`, which this request moves on its own. Same rule as the
          // old reference server's `assertReplayAvailable`: a caller at
          // `recoverableFrom - 1` can still be handed the first retained row,
          // anything lower has lost rows and must resync rather than silently
          // resume from a partial tail.
          // Evaluated on every read, so a sweep that lands mid-hold ends the hold
          // with the 409 the caller now deserves instead of an empty 200.
          if (cursor < page.recoverableFrom - 1) {
            return c.json({ error: 'cursor_too_old', recoverableFrom: page.recoverableFrom }, 409);
          }
          if (page.messages.length === 0) break;
          const decoded: Envelope[] = page.messages.map((message) => decodeEnvelope(message.body));
          // The protocol's own classifier, not a list restated here: a
          // hand-maintained copy silently stops filtering the day a new
          // task-opening type is registered, and the symptom is a CANCELLED offer
          // still being delivered.
          const offeredTaskIds = decoded.flatMap((event) =>
            event.type === 'task.offer' && event.task_id !== undefined ? [event.task_id] : [],
          );
          const attemptsByTaskId = Object.fromEntries(
            (await stores.tasks.getMany(offeredTaskIds)).map((attempt) => [attempt.taskId, attempt]),
          );
          const events = decoded.filter((event) => {
            if (event.type !== 'task.offer') return true;
            return event.task_id === undefined || attemptsByTaskId[event.task_id]?.cancellation === undefined;
          });
          if (events.length === 0 && page.hasMore) {
            // A cancelled offer can occupy an entire small mailbox page. The
            // daemon advances from delivered envelope seqs, not response.cursor,
            // so returning that empty filtered page would replay it forever and
            // strand the following durable task.cancel. Scan to the next page in
            // this same request without acknowledging anything server-side.
            scanCursor = page.nextSeq;
            continue;
          }
          if (events.length === 0) break;
          const response: EventsPollResponse = {
            events,
            cursor: page.nextSeq,
            ingress: { activityMaxEvents: deps.activityBounds.maxEvents, activityMaxBytes: deps.activityBounds.maxBytes },
          };
          await stores.mailbox.recordDelivery({
            deviceId: device.deviceId,
            deliveredSeq: response.cursor,
          });
          return c.json(response, 200);
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0 || requestSignal.aborted) break;
        await subscription.next(remaining);
      }
    } finally {
      subscription.close();
    }

    const response: EventsPollResponse = {
      events: [],
      cursor: afterSeq,
      ingress: { activityMaxEvents: deps.activityBounds.maxEvents, activityMaxBytes: deps.activityBounds.maxBytes },
    };
    return c.json(response, 200);
  };
}
