import { formatDate, formatNumber, t, tCount } from "../../i18n.ts";
import type { ThreadRefusalCode } from "../../../../src/bridge/domains/thread.ts";
import type { ThreadReason, ThreadStatus, ThreadSummary } from "../../../../src/host/threads/project.ts";
import { errorText, failureText } from "../../statusCopy.ts";
import { botName, providerLabel } from "../../store.ts";
import { actionReasonText } from "../effects/copy.ts";
import type { IconName } from "../../ui/index.ts";

/**
 * Each thread status's icon and its status token (DESIGN.md §23, `src/ui/README.md` § Thread status): done is green,
 * needs you amber, working a turning spinner, waiting and idle muted. The icon is never read alone: every row's
 * accessible label says the status in words.
 */
export const STATUS_ICONS: Readonly<Record<ThreadStatus, { readonly icon: IconName; readonly tone: string }>> = {
  needs_you: { icon: "circle-alert", tone: "text-status-attention" },
  working: { icon: "loader-circle", tone: "text-status-working" },
  ready_for_review: { icon: "circle-dot", tone: "text-status-review" },
  waiting: { icon: "circle-pause", tone: "text-status-idle" },
  idle: { icon: "circle-dashed", tone: "text-status-idle" },
  resolved: { icon: "circle-check", tone: "text-status-review" },
};

export const statusText = (status: ThreadStatus): string => t(`threads.status.${status}`);

/** A thread's name: its title, or "Main" for the Bot's `main`. */
export const threadName = (thread: Pick<ThreadSummary, "title">): string => thread.title ?? t("threads.main");

/** A Bot's name for a reason or a card; a Bot the rail no longer lists reads as its id. */
const nameOf = (botId: string): string => botName(botId) ?? botId;

/** What a queued thread waits behind: another thread of the Bot, the Bot's dream, or nothing K8 names. */
function queueText(reason: Extract<ThreadReason, { kind: "queued" }>): string {
  const ahead = formatNumber(reason.ahead);
  if (reason.after === null) return t("threads.reason.queued", { ahead });
  if (reason.after.kind === "dream") return t("threads.reason.queuedDream", { ahead });
  return t("threads.reason.queuedAfter", { title: threadName(reason.after), ahead });
}

/** An AI that hit its usage limit: which one, and when it comes back when the AI said so. */
function providerExhaustedText(reason: Extract<ThreadReason, { kind: "provider_exhausted" }>): string {
  const ai = reason.provider === undefined ? t("threads.ai.unknown") : providerLabel(reason.provider);
  const at = reason.resetsAt === undefined ? Number.NaN : Date.parse(reason.resetsAt);
  return Number.isNaN(at)
    ? t("threads.reason.provider_exhausted", { ai })
    : t("threads.reason.provider_exhaustedUntil", { ai, at: formatDate(at) });
}

/** The words of a status reason (the Host's structured reason, from K8; the UI never derives one). */
export function reasonText(reason: ThreadReason): string {
  switch (reason.kind) {
    case "question":
      return t("threads.reason.question", { question: reason.question });
    case "card":
      return t("threads.reason.card");
    case "action":
      return actionReasonText(reason);
    case "blocked":
      return t("threads.reason.blocked", { code: failureText(reason.code) ?? reason.code });
    case "queued":
      return queueText(reason);
    case "batch":
      return t("threads.reason.batch");
    case "scheduled":
      return t("threads.reason.scheduled", { at: formatDate(reason.nextRunAt) });
    case "failed":
      return t("threads.reason.failed");
    case "tool_approval":
      return t("threads.reason.tool_approval");
    case "provider_exhausted":
      return providerExhaustedText(reason);
    case "concurrency_full":
      return t(reason.scope === "device" ? "threads.reason.concurrency_full.device" : "threads.reason.concurrency_full.bot");
    case "watch":
      if (reason.state === "paused") return t("threads.reason.watchPaused");
      if (reason.health !== undefined && reason.health !== "ok") return t(`watch.health.${reason.health}`);
      if (reason.nextCheckAt !== undefined) return t("threads.reason.nextCheck", { at: formatDate(reason.nextCheckAt) });
      return reason.lastCheckedAt === undefined
        ? t("threads.reason.watching")
        : t("threads.reason.checked", { at: formatDate(reason.lastCheckedAt) });
  }
}

/** The reason's words, else the model's status note: K8 gives a note only when no structural reason applies. */
export function detailText(thread: Pick<ThreadSummary, "reason" | "note">): string | undefined {
  return thread.reason === undefined ? thread.note : reasonText(thread.reason);
}

/**
 * The status, its reason or note, and pending tool approvals, such as "Working · 2 approvals pending". Approvals are a
 * fact of the thread's running work beside its status, never a status of their own.
 */
export function statusLine(thread: Pick<ThreadSummary, "status" | "reason" | "note" | "approvals">): string {
  const parts = [statusText(thread.status)];
  const detail = detailText(thread);
  if (detail !== undefined) parts.push(detail);
  if (thread.approvals.length > 0) parts.push(tCount("threads.approvals", thread.approvals.length));
  return parts.join(" · ");
}

/** The leading code of K8's thread refusal (`thread_closed: ...`), which the Host answers as `invalid_params`. */
const REFUSAL_KEYS: Readonly<Record<ThreadRefusalCode, string>> = {
  thread_not_found: "threads.refusal.thread_not_found",
  thread_closed: "threads.refusal.thread_closed",
  thread_open: "threads.refusal.thread_open",
  main_thread: "threads.refusal.main_thread",
  routine_open: "threads.refusal.routine_open",
  invalid_title: "threads.refusal.invalid_title",
  thread_bot_mismatch: "threads.refusal.thread_not_found",
  message_not_found: "threads.refusal.message_not_found",
  content_mismatch: "threads.refusal.message_not_found",
  not_forwardable: "threads.refusal.not_forwardable",
  thread_budget_exhausted: "threads.refusal.thread_budget_exhausted",
  bot_active_thread_limit: "threads.refusal.bot_active_thread_limit",
  thread_message_budget_exhausted: "threads.refusal.thread_message_budget_exhausted",
  forward_limit: "threads.refusal.forward_limit",
  provider_unavailable: "threads.refusal.provider_unavailable",
  tool_authorization_unsupported: "failure.tool_authorization_unsupported",
  not_main_thread: "threads.refusal.not_main_thread",
  not_own_thread: "threads.refusal.thread_not_found",
  invalid_reason: "threads.refusal.invalid_text",
  invalid_text: "threads.refusal.invalid_text",
  watch_open: "threads.refusal.watch_open",
  budget_exhausted: "threads.refusal.budget_exhausted",
};

/** K8's refusal of a thread command or input in words; a code this renderer does not know reads as a failed command. */
export function refusalText(code: string): string {
  return Object.hasOwn(REFUSAL_KEYS, code) ? t(REFUSAL_KEYS[code as ThreadRefusalCode]) : errorText("method_failed");
}

/** A thread command's failure in words: K8's refusal when the Host answered one, else the bridge error's text. */
export function threadErrorText(error: { readonly code: string; readonly message: string }): string {
  const code = error.code === "invalid_params" ? /^([a-z_]+): /.exec(error.message)?.[1] : undefined;
  return code !== undefined && Object.hasOwn(REFUSAL_KEYS, code) ? refusalText(code) : errorText(error.code);
}

/** Why a thread started over instead of continuing its earlier conversation with the AI (ADR-057 D4). */
export const sessionResetText = (reset: NonNullable<ThreadSummary["sessionReset"]>): string =>
  t(`threads.sessionReset.${reset.reason}`);

function providerFact(provider: string, fallback: ThreadSummary["providerFallback"]): string {
  const ai = providerLabel(provider);
  return fallback === undefined
    ? t("threads.fact.provider", { ai })
    : t(`threads.fact.picked.${fallback.reason}`, { picked: providerLabel(fallback.picked), ai });
}

/**
 * The facts beside a thread's status, in words: which AI works on it and why it is not the picked one, that it started
 * over, and that it changed the Bot's memory. Each is a fact, never a status.
 */
export function threadFacts(thread: Pick<ThreadSummary, "provider" | "providerFallback" | "sessionReset" | "memoryWarning">): string[] {
  return [
    ...(thread.provider === undefined ? [] : [providerFact(thread.provider, thread.providerFallback)]),
    ...(thread.sessionReset === undefined ? [] : [sessionResetText(thread.sessionReset)]),
    ...(thread.memoryWarning === undefined ? [] : [t("threads.fact.memoryWarning")]),
  ];
}

type Progress = NonNullable<ThreadSummary["progress"]>;

/** The Bot's todo progress as drawn: "done/total" (#2751). */
export const progressText = (progress: Progress): string => `${formatNumber(progress.done)}/${formatNumber(progress.total)}`;

/** The Bot's todo progress in words, for a screen reader: "3 of 6 steps done". */
export const progressLabel = (progress: Progress): string =>
  t("threads.progress", { done: formatNumber(progress.done), total: formatNumber(progress.total) });

/** A thread row's or card's accessible label: its name, its Bot when asked for, the status and reason, then its progress. */
export function threadLabel(thread: ThreadSummary, withBot: boolean): string {
  const name = threadName(thread);
  return [withBot ? `${nameOf(thread.botId)}: ${name}` : name, statusLine(thread),
    ...(thread.progress === undefined ? [] : [progressLabel(thread.progress)]), ...threadFacts(thread)].join(", ");
}

export { nameOf as threadBotName };
