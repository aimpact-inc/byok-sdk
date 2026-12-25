import { expect, test } from "nsh/test";
import { refusalText, statusLine, threadErrorText, threadFacts } from "./copy.ts";

test("a thread command's refusal reads K8's leading code; any other failure reads its bridge code (#2712)", () => {
  expect(threadErrorText({ code: "invalid_params", message: "bot_active_thread_limit: A Bot has at most 16 active threads" }))
    .toBe("This Bot is already doing as many things as it can. Wait for one to finish, or close one.");
  expect(threadErrorText({ code: "invalid_params", message: "provider_unavailable: The selected provider is not available" }))
    .toBe("That AI can't take work right now. Pick another one, or try again later.");
  expect(threadErrorText({ code: "invalid_params", message: "thread_closed: the thread is closed" }))
    .toBe("This task is closed. Reopen it first.");
  const waits = "This AI can’t ask before it acts. To use it, let Bots work without asking.";
  expect(threadErrorText({ code: "invalid_params", message: "tool_authorization_unsupported: The user on this device does not let agents run without asking" }))
    .toBe(waits);
  expect(statusLine({ status: "needs_you", approvals: [], reason: { kind: "blocked", code: "tool_authorization_unsupported" } })).toBe(`Needs you · Can't run: ${waits}`);
  // A refusal K8 did not word, or another bridge failure, keeps the bridge's own copy.
  expect(threadErrorText({ code: "invalid_params", message: "thread.open needs a title" })).toBe("The request wasn't accepted.");
  expect(threadErrorText({ code: "host_exited", message: "thread_closed: stale" })).toBe("The app has stopped running.");
  expect(refusalText("thread_closed")).toBe("This task is closed. Reopen it first.");
  expect(refusalText("unheard_of")).toBe("The operation failed.");
});

test("the status line adds the reason, else the note, and pending approvals as a fact", () => {
  const base = { status: "working", approvals: [] } as const;
  expect(statusLine(base)).toBe("Working");
  expect(statusLine({ ...base, note: "Drafting section 2" })).toBe("Working · Drafting section 2");
  expect(statusLine({ ...base, approvals: [{ taskId: "k", approvalId: "a0", undoability: "unknown" }] })).toBe("Working · 1 approval pending");
  expect(statusLine({
    status: "waiting", approvals: [{ taskId: "k", approvalId: "a0", undoability: "unknown" }, { taskId: "k", approvalId: "a1", undoability: "unknown" }], note: "ignored",
    reason: { kind: "queued", after: { kind: "dream" }, ahead: 1 },
  })).toBe("Waiting · After memory tidying, 1 ahead · 2 approvals pending");
});

test("a watch thread reads K8's health first, then its next check (ADR-059 D7)", () => {
  const idle = { status: "idle", approvals: [] } as const;
  expect(statusLine({ ...idle, reason: { kind: "watch", state: "paused" } })).toBe("Idle · Watch paused");
  expect(statusLine({ ...idle, reason: { kind: "watch", state: "active", health: "source_error", nextCheckAt: 0 } }))
    .toBe("Idle · Source error");
  expect(statusLine({ ...idle, reason: { kind: "watch", state: "active" } })).toBe("Idle · Watching");
});

test("a failed, approval-waiting, out-of-quota or queued-for-capacity thread says why in plain words (#2856)", () => {
  const base = { status: "needs_you", approvals: [] } as const;
  expect(statusLine({ ...base, reason: { kind: "failed", turnId: "t1", conclusion: "failed" } })).toBe("Needs you · This didn't finish");
  expect(statusLine({ ...base, reason: { kind: "tool_approval", taskId: "k", approvalId: "a" } }))
    .toBe("Needs you · Waiting for you to allow a tool");
  expect(statusLine({ ...base, reason: { kind: "provider_exhausted", provider: "gone" } }))
    .toBe("Needs you · an AI has used up its quota for now");
  const waiting = { status: "waiting", approvals: [] } as const;
  expect(statusLine({ ...waiting, reason: { kind: "concurrency_full", turnId: "t1", scope: "bot" } }))
    .toBe("Waiting · Waiting: this Bot is already doing as many things as it can");
  expect(statusLine({ ...waiting, reason: { kind: "concurrency_full", turnId: "t1", scope: "device" } }))
    .toBe("Waiting · Waiting: this computer is busy with other work");
});

test("the facts beside a status name the AI, a fresh start and a memory change, never an id (#2856)", () => {
  expect(threadFacts({})).toEqual([]);
  expect(threadFacts({ provider: "unknown-key", sessionReset: { reason: "retarget" }, memoryWarning: { turnId: "t", paths: ["MEMORY.md"] } }))
    .toEqual(["an AI works on it", "Started over with another AI", "It changed the Bot's memory"]);
});

test("a task that could not run on the picked model says why, beside the AI that runs it (#3464)", () => {
  expect(threadFacts({ provider: "p", providerFallback: { picked: "q", reason: "provider_exhausted" } }))
    .toEqual(["an AI was out of usage, so an AI works on it"]);
  expect(threadFacts({ provider: "p", providerFallback: { picked: "q", reason: "reauth_required" } }))
    .toEqual(["an AI needed you to sign in again, so an AI works on it"]);
  expect(threadFacts({ provider: "p", providerFallback: { picked: "q", reason: "unavailable" } }))
    .toEqual(["an AI wasn’t available, so an AI works on it"]);
});
