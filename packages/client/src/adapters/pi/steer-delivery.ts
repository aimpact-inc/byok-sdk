import { SteerNotDeliveredError } from '../../steer-not-delivered.js';
import type { PiRpcClient, PiRpcMessage } from './rpc-client.js';

/**
 * Follows Pi's steering queue, because a `steer` response says only that the
 * text was queued. No Pi event names the steer it belongs to, so this reads the
 * pinned Pi's `AgentSession` order, which `pi-rpc-bootstrap.test.ts` verifies:
 * - `_queueSteer` adds the text, writes a `queue_update` with the whole queue,
 *   and the RPC host then writes the response. The text can differ from the one
 *   sent: Pi expands skills and templates, and extensions can rewrite input.
 * - at delivery Pi removes the first entry with the message's text, writes
 *   `queue_update`, then that message's `message_start` and `message_end`. The
 *   message is in the agent's context when its `message_end` is written.
 * - Pi keeps undelivered entries after `agent_settled`, so the copy keeps them
 *   too. Only `clear_queue` drops entries otherwise, and this client never sends it.
 */
export interface QueuedPiSteer {
  readonly text: string;
  readonly delivery: PromiseWithResolvers<void>;
}

interface PiSteerQueue {
  readonly queued: QueuedPiSteer[];
  newest?: QueuedPiSteer;
  /** Removed from the queue; its `message_end` is still to come. */
  arriving?: QueuedPiSteer;
  /** Position in `events` of the last `agent_settled`. */
  settledFrame: number;
}

const queues = new WeakMap<PiRpcClient, PiSteerQueue>();

function queueOf(client: PiRpcClient): PiSteerQueue {
  let queue = queues.get(client);
  if (queue === undefined) queues.set(client, queue = { queued: [], settledFrame: -1 });
  return queue;
}

function rejectWaiting(queue: PiSteerQueue, error: SteerNotDeliveredError): void {
  for (const steer of queue.queued) steer.delivery.reject(error);
  queue.arriving?.delivery.reject(error);
}

/** Runs as each frame is decoded, before a command response behind it resolves. */
export function observePiSteers(client: PiRpcClient, frame: PiRpcMessage, index: number): void {
  const queue = queueOf(client);
  if (frame.type === 'queue_update' && Array.isArray(frame.steering)) {
    const texts = frame.steering as string[];
    for (const text of texts.slice(queue.queued.length)) {
      const delivery = Promise.withResolvers<void>();
      // Extensions queue steers too, and nobody waits for those.
      void delivery.promise.catch(() => undefined);
      queue.queued.push(queue.newest = { text, delivery });
    }
    if (texts.length < queue.queued.length) {
      const removed = queue.queued.find((steer, at) => steer.text !== texts[at])!.text;
      [queue.arriving] = queue.queued.splice(queue.queued.findIndex(steer => steer.text === removed), 1);
    }
  } else if (frame.type === 'message_end' && (frame.message as { role?: unknown } | undefined)?.role === 'user') {
    queue.arriving?.delivery.resolve();
    queue.arriving = undefined;
  } else if (frame.type === 'agent_settled') {
    queue.settledFrame = index;
    rejectWaiting(queue, new SteerNotDeliveredError());
  }
}

export function closePiSteers(client: PiRpcClient, cause: Error): void {
  rejectWaiting(queueOf(client), new SteerNotDeliveredError({ cause }));
}

/** Read inside a steer's response callback, this is that steer: Pi writes the response right after queueing it. */
export function newestPiSteer(client: PiRpcClient): QueuedPiSteer | undefined {
  return queueOf(client).newest;
}

/** Has a run settled at or after the frame at `firstFrame`? */
export function piSettledSince(client: PiRpcClient, firstFrame: number): boolean {
  return queueOf(client).settledFrame >= firstFrame;
}
