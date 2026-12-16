/**
 * Test helpers for `board.view` answers (#2711): a Bot's `main` thread as the Host returns it. Only tests import this.
 */
import type { ConversationItem, ThreadView } from "../../../../src/host/conversation/view.ts";
import type { ArtifactKey } from "../../../../src/host/threads/artifacts.ts";
import type { ThreadSummary } from "../../../../src/host/threads/project.ts";

export const mainId = (botId: string): string => `main:${botId}`;

/** A thread's artifacts as the Host lists them (#2733): its widget, report and page items in reverse transcript order. */
export const artifactsOf = (items: readonly ConversationItem[]): ArtifactKey[] =>
  items.flatMap((item) => (item.kind === "widget" || item.kind === "report" || item.kind === "page" ? [item.key] : [])).reverse();

export function mainSummary(botId: string, overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return { id: mainId(botId), botId, origin: "main", title: null, state: "open", status: "idle", approvals: [], at: 0, ...overrides };
}

/** The `bot` and `thread` fields of a `board.view` answer for a Bot's `main`. */
export function mainThread(
  botId: string,
  items: readonly ConversationItem[] = [],
  cancellable: readonly string[] = [],
): { bot: { botId: string; groups: []; threadProviders: [] }; thread: ThreadView } {
  return {
    bot: { botId, groups: [], threadProviders: [] },
    thread: { botId, threadId: mainId(botId), thread: mainSummary(botId), items, artifacts: artifactsOf(items), cancellable, forwardTargets: [] },
  };
}
