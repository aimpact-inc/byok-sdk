import { signal, Storage } from "nsh";

/**
 * What a chat bubble's menu does besides copying (owner 2026-12-08): Reply quotes the message in the composer of its
 * thread, and Delete takes the message out of this app's view of the conversation. The Bot keeps what it already read:
 * a Host ledger and a runtime session keep every Turn, so the app hides a message and never claims the Bot forgot it.
 */

/** The message a reply quotes, for the composer of `botId`'s `threadId`. */
export interface ReplyDraft {
  readonly botId: string;
  readonly threadId: string;
  readonly itemKey: string;
  readonly text: string;
}

const replyDraftSignal = signal<ReplyDraft | null>(null);
/** Counts Reply presses, so the composer takes the focus again even when the same message is quoted twice. */
const replyRequestSignal = signal(0);

/** The quoted message of `botId`'s `threadId`, or null. */
export function replyDraft(botId: string, threadId: string): ReplyDraft | null {
  const draft = replyDraftSignal();
  return draft !== null && draft.botId === botId && draft.threadId === threadId ? draft : null;
}

export const replyRequests = () => replyRequestSignal();

/** Reply: quotes `draft` above its thread's composer and asks the composer for the focus. */
export function replyTo(draft: ReplyDraft): void {
  replyDraftSignal.set(draft);
  replyRequestSignal.update((n) => n + 1);
}

/** Takes the quote away: its ✕, or a send that carried it. Only `draft` itself, so a newer quote stays. */
export function clearReply(draft: ReplyDraft): void {
  if (replyDraftSignal() === draft) replyDraftSignal.set(null);
}

/**
 * Text for one thread's composer, taken once with the focus: a starter task the owner picked (DESIGN.md §31) replaces
 * the draft; a message a product got ready (`thread.prepared`, #3291) goes below what the owner had typed.
 */
export interface ComposerFill {
  readonly botId: string;
  readonly threadId: string;
  readonly text: string;
  /** Keep the owner's draft and add `text` below it. */
  readonly keep?: boolean;
}

const composerFillSignal = signal<ComposerFill | null>(null);

/** The text waiting for `botId`'s `threadId` composer, or null. */
export function composerFill(botId: string, threadId: string): ComposerFill | null {
  const fill = composerFillSignal();
  return fill !== null && fill.botId === botId && fill.threadId === threadId ? fill : null;
}

/** Puts `text` in the composer of `botId`'s `threadId`, replacing what it held unless `keep`; nothing is sent. */
export function fillComposer(fill: ComposerFill): void {
  composerFillSignal.set(fill);
}

/** The composer took `fill`; only that one, so a newer pick stays. */
export function clearComposerFill(fill: ComposerFill): void {
  if (composerFillSignal() === fill) composerFillSignal.set(null);
}

/** The longest quote a reply carries; a longer message is cut with an ellipsis. */
export const REPLY_QUOTE_MAX_CHARS = 400;

/** The message a reply sends: the quoted text as Markdown quote lines, a blank line, then what the owner typed. */
export function withQuote(draft: ReplyDraft, text: string): string {
  const quoted = draft.text.trim();
  const cut = quoted.length > REPLY_QUOTE_MAX_CHARS ? `${quoted.slice(0, REPLY_QUOTE_MAX_CHARS).trimEnd()}…` : quoted;
  return `${cut.split(/\r?\n/u).map((line) => (line === "" ? ">" : `> ${line}`)).join("\n")}\n\n${text}`;
}

/** One line of the quoted message, for the chip above the composer. */
export function quoteSnippet(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * Markdown as plain text, for Copy message: headings, quote marks, emphasis, code marks and link targets go, list
 * bullets and the words stay. Code (fenced blocks and inline spans) keeps its text exactly as written, only without
 * its fences and backticks. Copy as Markdown copies the text as written.
 */
export function plainText(markdown: string): string {
  const code: string[] = [];
  const keep = (text: string) => `\u0000${code.push(text) - 1}\u0000`;
  return markdown
    .replace(/^```[^\n]*\n([\s\S]*?)^```[^\n]*$/gmu, (_, body: string) => keep(body.replace(/\n$/u, "")))
    .replace(/`([^`\n]+)`/gu, (_, span: string) => keep(span))
    .replace(/^```[^\n]*\n?/gmu, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gmu, "")
    .replace(/^\s{0,3}>\s?/gmu, "")
    .replace(/^(\s*)[*+-]\s+/gmu, "$1• ")
    .replace(/(\*\*|__)(.+?)\1/gu, "$2")
    .replace(/(^|[^\w*])[*_](\S(?:.*?\S)?)[*_](?=[^\w*]|$)/gu, "$1$2")
    .replace(/\n{3,}/gu, "\n\n")
    .replace(/\u0000(\d+)\u0000/gu, (_, index: string) => code[Number(index)]!)
    .trim();
}

const HIDDEN_KEY = "hiddenMessages";
/** The most hidden messages kept per thread; the oldest go first. */
const HIDDEN_PER_THREAD_MAX = 500;

/** Hidden item keys by `<botId>/<threadId>`, as saved in the app's storage. */
const hiddenSignal = signal<ReadonlyMap<string, readonly string[]>>(new Map());
let loaded: Promise<void> | undefined;

const threadKey = (botId: string, threadId: string) => `${botId}/${threadId}`;

/** Reads the hidden messages once; an unreadable or malformed value hides nothing. */
export function loadHiddenMessages(): Promise<void> {
  loaded ??= (async () => {
    try {
      const raw = await Storage.getItem(HIDDEN_KEY);
      if (raw === null) return;
      const parsed: unknown = JSON.parse(raw);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const entries = Object.entries(parsed as Record<string, unknown>)
        .filter((entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].every((key) => typeof key === "string"));
      hiddenSignal.set(new Map(entries));
    } catch {
      // Nothing hidden: the conversation shows every message.
    }
  })();
  return loaded;
}

/** Whether Delete took `itemKey` out of `botId`'s `threadId`. */
export function isHidden(botId: string, threadId: string, itemKey: string): boolean {
  return hiddenSignal().get(threadKey(botId, threadId))?.includes(itemKey) ?? false;
}

/**
 * Delete: hides the message from now on and saves that, after the saved list has been read so none is lost. The
 * message leaves the conversation only once the save succeeded, so a failed save leaves it shown and Delete retryable.
 */
export async function hideMessage(botId: string, threadId: string, itemKey: string): Promise<void> {
  await loadHiddenMessages();
  const key = threadKey(botId, threadId);
  const current = hiddenSignal().get(key) ?? [];
  if (current.includes(itemKey)) return;
  const next = new Map(hiddenSignal()).set(key, [...current, itemKey].slice(-HIDDEN_PER_THREAD_MAX));
  await Storage.setItem(HIDDEN_KEY, JSON.stringify(Object.fromEntries(next)));
  hiddenSignal.set(next);
}
