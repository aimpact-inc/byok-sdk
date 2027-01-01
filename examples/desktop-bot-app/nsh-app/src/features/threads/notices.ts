import { t } from "../../i18n.ts";
import type { ThreadSummary } from "../../../../src/host/threads/project.ts";
import type { AskNotice, ThreadMark } from "../../desktop.ts";
import { threadBotName, threadName } from "./copy.ts";
import { inboxEntries } from "./Inbox.tsx";
import { snoozedUntil } from "./snooze.ts";

/** How many threads wait on `thread`: itself and each of its threads that waits behind it. */
export function blockedBy(thread: ThreadSummary, threads: readonly ThreadSummary[]): number {
  return 1 + threads.filter((other) => other.parent?.threadId === thread.id && other.status === "waiting").length;
}

/**
 * What the inbox asks of the owner, as system notifications may say it (ADR-0069 D2, DESIGN.md §32): the Bot and the
 * thread as the title, the kind of ask as the body; never the question, the card or the approval text. A snoozed ask
 * stays quiet. An ask is urgent when it holds up two threads or more, or when it expires (ADR-0069 D6); the rest wait
 * for the twice-daily digest.
 */
export function askNotices(threads: readonly ThreadSummary[], now: number = Date.now()): AskNotice[] {
  return inboxEntries(threads, now)
    .filter((entry) => snoozedUntil(entry.key) === undefined)
    .map((entry) => ({
      key: entry.key,
      botId: entry.thread.botId,
      threadId: entry.thread.id,
      title: `${threadBotName(entry.thread.botId)} · ${threadName(entry.thread)}`,
      body: t(`notify.body.${entry.kind}`),
      urgent: (entry.kind === "question" && entry.expiresAt !== undefined) || blockedBy(entry.thread, threads) >= 2,
    }));
}

/** Each thread as a notification or a phone line names it when it finishes (#3062): Bot · thread, and whether it is ready for review or resolved. */
export function threadMarks(threads: readonly ThreadSummary[]): ThreadMark[] {
  return threads.map((thread) => ({
    id: thread.id,
    botId: thread.botId,
    title: `${threadBotName(thread.botId)} · ${threadName(thread)}`,
    finished: thread.status === "ready_for_review" || thread.status === "resolved",
    seq: thread.reviewSeq ?? thread.at,
  }));
}
