import type { ProductMethods } from "../../../src/bridge/domains/product.ts";
import type { ThreadMethods, ThreadPreparedEvent } from "../../../src/bridge/domains/thread.ts";
import { bridge } from "../bridge.ts";
import { fillComposer } from "../features/conversation/messageActions.ts";
import { openThread } from "./board.ts";
import { onHostEvent } from "./host.ts";

type Json = ProductMethods["product.call"]["result"];
type PrepareConversationInput = ThreadMethods["thread.prepare"]["params"];
type PrepareConversationResult = ThreadMethods["thread.prepare"]["result"];

/**
 * What a fork page calls (ADR-0091): its own Host methods, declared in `extensions/host.ts` `productMethods`, and
 * `thread.prepare`, which gets a message ready on a Bot's thread for the owner to send.
 */

/** Runs the product method `extensionId`.`method` on the Host and answers its JSON. */
export async function callProduct(extensionId: string, method: string, params?: Json): Promise<Json> {
  return await bridge.call("product.call", { extensionId, method, ...(params === undefined ? {} : { params }) });
}

/** Opens the Bot's thread with `text` in its composer, or sends it with `send: true` (ADR-0091 D1). */
export async function prepareConversation(input: PrepareConversationInput): Promise<PrepareConversationResult> {
  return await bridge.call("thread.prepare", input);
}

const preparedListeners = new Set<(event: ThreadPreparedEvent) => void>();

/** Runs after a prepared thread opened: the desktop shell brings the window forward, or notifies when it stays behind others. */
export function onThreadPrepared(listener: (event: ThreadPreparedEvent) => void): () => void {
  preparedListeners.add(listener);
  return () => {
    preparedListeners.delete(listener);
  };
}

/** Opens a prepared thread; a message not yet sent goes below the owner's draft. The desktop shell brings the window forward. */
export function showPrepared(event: ThreadPreparedEvent): void {
  openThread(event.botId, event.threadId);
  if (!event.sent) fillComposer({ botId: event.botId, threadId: event.threadId, text: event.text, keep: true });
}

onHostEvent((event) => {
  const push = event as Partial<ThreadPreparedEvent> | null;
  if (push?.event !== "thread.prepared" || typeof push.botId !== "string" || typeof push.threadId !== "string"
    || typeof push.text !== "string" || typeof push.sent !== "boolean") return;
  const prepared: ThreadPreparedEvent = { event: "thread.prepared", botId: push.botId, threadId: push.threadId, text: push.text, sent: push.sent };
  showPrepared(prepared);
  for (const listener of preparedListeners) listener(prepared);
});
