import { expect, test } from "nsh/test";
import type { ThreadSummary } from "../../../../src/host/threads/project.ts";
import { batchableAskEntries, INBOX_LIMIT, inboxEntries, STALL_MS, visibleAskEntries } from "./Inbox.tsx";
import { starterPage } from "../conversation/Starters.tsx";
import { inQuietHours, nextDigestAt, noticeOptions, type NotifyPrefs } from "../../notifyPrefs.ts";
import { askDeliveryId, doneDeliveryId } from "../../desktop.ts";
import { askNotices, threadMarks } from "./notices.ts";

const working = (id: string, at: number, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id, botId: "w", origin: "owner", title: id, state: "open", status: "working", approvals: [], at, ...extra,
});

test("a working thread quiet for 30 minutes may be stuck; one waiting on an approval is not, and a new row resets it (owner 2026-12-11)", () => {
  const now = 10 * STALL_MS;
  const entries = inboxEntries([
    working("quiet", now - STALL_MS),
    working("busy", now - STALL_MS + 1),
    working("approving", now - 2 * STALL_MS, { approvals: [{ taskId: "k", approvalId: "a", undoability: "unknown" }] }),
  ], now);
  expect(entries.map((entry) => [entry.kind, entry.key])).toEqual([["stalled", `squiet:${now - STALL_MS}`], ["approval", "ak:a"]]);
});

test("batchableAskEntries ignores reversible cards hidden below the visible row limit", () => {
  const approvals = Array.from({ length: INBOX_LIMIT }, (_, n): ThreadSummary => ({
    id: `t${n}`, botId: "w", origin: "owner", title: `Approval ${n}`, state: "open", status: "needs_you",
    approvals: [{ taskId: "k", approvalId: `a${n}`, undoability: "unknown" }], at: 100 - n,
  }));
  const ninthCard: ThreadSummary = {
    id: "t9", botId: "w", origin: "owner", title: "Confirm card", state: "open", status: "needs_you",
    reason: { kind: "card", cardId: "c9", summary: "Send the summary", undoability: "undoable" }, approvals: [], at: 1,
  };
  const entries = inboxEntries([...approvals, ninthCard], 200);
  expect(visibleAskEntries(entries)).toHaveLength(INBOX_LIMIT);
  expect(batchableAskEntries(entries)).toEqual([]);
  // Once the 9th entry moves into the visible window, it enters the batch list.
  expect(batchableAskEntries(entries.slice(1)).map((entry) => entry.key)).toEqual(["cc9"]);
});

test("starter tasks show three at a time and wrap round", () => {
  const tasks = ["a", "b", "c", "d", "e", "f", "g"];
  expect(starterPage(tasks, 0)).toEqual(["a", "b", "c"]);
  expect(starterPage(tasks, 2)).toEqual(["g", "a", "b"]);
  expect(starterPage(["a", "b"], 5)).toEqual(["a", "b"]);
});

test("quiet hours hold notifications, across midnight too (ADR-0069 D1)", () => {
  const at = (hour: number) => new Date(2026, 11, 11, hour, 30);
  const night = { enabled: true, done: false, sound: true, insist: false, quiet: { from: 22, to: 8 } };
  expect([21, 22, 3, 7, 8].map((hour) => inQuietHours(night, at(hour)))).toEqual([false, true, true, true, false]);
  const lunch = { enabled: true, done: false, sound: true, insist: false, quiet: { from: 12, to: 14 } };
  expect([11, 12, 13, 14].map((hour) => inQuietHours(lunch, at(hour)))).toEqual([false, true, true, false]);
  expect(inQuietHours({ quiet: null }, at(3))).toBe(false);
});

test("a notification names the Bot, the thread and the kind of ask, never what the Bot wrote (ADR-0069 D2)", () => {
  const asking: ThreadSummary = {
    id: "t1", botId: "w", origin: "owner", title: "Weekly report", state: "open", status: "needs_you", approvals: [], at: 1,
    reason: { kind: "question", questionId: "q9", question: "Use the secret Q3 numbers?" },
  };
  const [notice] = askNotices([asking], 2);
  expect(notice).toEqual({ key: "qq9", botId: "w", threadId: "t1", title: "w · Weekly report", body: "Has a question for you", urgent: false });
});

test("an ask is urgent when it holds up two threads or expires; the rest wait for the digest (ADR-0069 D6)", () => {
  const ask = (id: string, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({
    id, botId: "w", origin: "owner", title: id, state: "open", status: "needs_you",
    reason: { kind: "question", questionId: `q-${id}`, question: "Which?", choice: { options: [{ id: "a", label: "A" }], recommended: "a", undoable: true } },
    approvals: [], at: 1, ...extra,
  });
  const waitingChild = working("child", 1, { status: "waiting", parent: { threadId: "blocking", title: "blocking" } });
  const notices = askNotices([
    ask("alone"),
    ask("blocking"),
    waitingChild,
    ask("expiring", { reason: { kind: "question", questionId: "q-expiring", question: "Which?", choice: { options: [{ id: "a", label: "A" }], recommended: "a", undoable: true, expiresAt: 5_000, default: "a" } } }),
  ], 2);
  expect(notices.map((notice) => [notice.threadId, notice.urgent])).toEqual([["alone", false], ["blocking", true], ["expiring", true]]);
});

test("the digest goes out at 9:00 and 18:00 local time, the next one after now", () => {
  const at = (hours: number, minutes = 0) => new Date(2026, 11, 12, hours, minutes);
  expect(nextDigestAt(at(8, 59)).getTime()).toBe(at(9).getTime());
  expect(nextDigestAt(at(9)).getTime()).toBe(at(18).getTime());
  expect(nextDigestAt(at(18, 30)).getTime()).toBe(new Date(2026, 11, 13, 9).getTime());
});

test("a question that cannot be undone is marked and stays out of the batch, like a card that cannot", () => {
  const final: ThreadSummary = {
    id: "f", botId: "w", origin: "owner", title: "Send it", state: "open", status: "needs_you",
    reason: { kind: "question", questionId: "qf", question: "Send now?", choice: { options: [{ id: "y", label: "Yes" }], recommended: "y", undoable: false } },
    approvals: [], at: 1,
  };
  expect(batchableAskEntries(inboxEntries([final], 2))).toEqual([]);
});

test("a notification plays the system's sound unless the owner turned it off, and still carries no Bot text", () => {
  const prefs: NotifyPrefs = { enabled: true, done: false, sound: true, insist: false, quiet: null, phone: { on: false, channel: null, done: false } };
  const notice = { key: "q:1", botId: "b", threadId: "t", title: "Writer · Launch post", body: "Has a question for you" };
  expect(noticeOptions(notice, prefs)).toEqual({ id: "q:1", title: "Writer · Launch post", body: "Has a question for you", silent: false });
  expect(noticeOptions(notice, { ...prefs, sound: false }).silent).toBe(true);
});

test("a thread counts as finished for phone push when it is ready for review or resolved (#3062)", () => {
  const thread = (id: string, status: ThreadSummary["status"]) =>
    ({ id, botId: "w", origin: "owner", title: id, state: "open", status, approvals: [], at: 1 }) as unknown as ThreadSummary;
  expect(threadMarks([thread("a", "working"), thread("b", "ready_for_review"), thread("c", "resolved"), thread("d", "needs_you")])
    .map((mark) => [mark.id, mark.finished])).toEqual([["a", false], ["b", true], ["c", true], ["d", false]]);
});

test("repeat completions and repeat other asks on the same thread produce distinct deliveryIds (#3223)", () => {
  const completion1 = {
    id: "t1", botId: "w", origin: "owner", title: "Weekly", state: "open", status: "ready_for_review",
    approvals: [], reviewSeq: 10, at: 1000,
  } as unknown as ThreadSummary;
  const completion2 = { ...completion1, reviewSeq: 20, at: 2000 } as unknown as ThreadSummary;
  const resolved = {
    id: "t1", botId: "w", origin: "owner", title: "Weekly", state: "closed", status: "resolved",
    approvals: [], at: 5000,
  } as unknown as ThreadSummary;

  const [m1] = threadMarks([completion1]);
  const [m2] = threadMarks([completion2]);
  const [m3] = threadMarks([resolved]);
  expect([doneDeliveryId(m1!), doneDeliveryId(m2!), doneDeliveryId(m3!)]).toEqual([
    "done:t1:10",
    "done:t1:20",
    "done:t1:5000",
  ]);

  const other1: ThreadSummary = {
    id: "t1", botId: "w", origin: "owner", title: "Weekly", state: "open", status: "needs_you", approvals: [], at: 100,
  };
  const other2: ThreadSummary = { ...other1, at: 200 };
  const [a1] = askNotices([other1], 101);
  const [a2] = askNotices([other2], 201);
  expect([askDeliveryId(a1!), askDeliveryId(a2!)]).toEqual(["ask:tt1:100", "ask:tt1:200"]);
});
