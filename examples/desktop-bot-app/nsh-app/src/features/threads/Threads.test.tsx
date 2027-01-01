import { describe, expect, open, test } from "nsh/test";
import type { BoardView } from "../../../../src/host/conversation/types.ts";
import type { BotView, ConversationItem } from "../../../../src/host/conversation/view.ts";
import type { ThreadGroup, ThreadStatus, ThreadSummary } from "../../../../src/host/threads/project.ts";
import { artifactsOf, mainId, mainSummary } from "./testkit.ts";

type Call = { method: string; params: any };

const MODELS = [{ id: "zai-chat", label: "ZAI Chat", brain: "pi", mcpToolsets: true, skills: true, keyProfile: false, resources: true }];

function bot(id: string, name: string, overrides: Partial<BotView> = {}): BotView {
  return {
    id, name, role: "Writes", persona: "Short.", model: "zai-chat", archived: false, state: "idle", pendingApprovals: 0,
    mainThreadId: mainId(id), ...overrides,
  };
}

// Researcher has two open work threads: one runs, one asks the owner a question; an older one is resolved.
const RUNNING: ThreadSummary = {
  id: "thread:d1", botId: "r", origin: "bot", title: "Find sources", state: "open", status: "working",
  approvals: [{ taskId: "k", approvalId: "a0", undoability: "unknown" }, { taskId: "k", approvalId: "a1", undoability: "unknown" }], progress: { done: 3, total: 6 }, at: 3,
};
const ASKING: ThreadSummary = {
  id: "thread:d2", botId: "r", origin: "bot", title: "Check the quote", state: "open",
  status: "needs_you", reason: { kind: "question", questionId: "q1", question: "Which year?", choice: { options: [{ id: "y25", label: "2025" }, { id: "y26", label: "2026" }], recommended: "y26", undoable: true } }, approvals: [], at: 4,
};
const DONE: ThreadSummary = {
  id: "thread:d0", botId: "r", origin: "bot", title: "Old task", state: "closed", status: "resolved",
  approvals: [], at: 1,
};
const WRITER_MAIN = mainSummary("w", {
  status: "waiting", reason: { kind: "queued" }, at: 5,
});
const RESEARCHER_MAIN = mainSummary("r");

const WRITER = bot("w", "Writer", { activity: { status: "waiting", threadId: WRITER_MAIN.id, title: null } });
const RESEARCHER = bot("r", "Researcher", {
  state: "working", activity: { status: "working", threadId: RUNNING.id, title: RUNNING.title, progress: { done: 3, total: 6 } },
});

const THREADS: Readonly<Record<string, readonly ThreadSummary[]>> = {
  w: [WRITER_MAIN],
  r: [ASKING, RUNNING, RESEARCHER_MAIN, DONE],
};

const ORDER: readonly ThreadStatus[] = ["needs_you", "working", "ready_for_review", "waiting", "idle", "resolved"];

function groups(threads: readonly ThreadSummary[]): ThreadGroup[] {
  return ORDER.flatMap((status) => {
    const members = threads.filter((thread) => thread.status === status);
    return members.length === 0 ? [] : [{ status, threads: members, total: members.length }];
  });
}

const input = (key: string, text: string): ConversationItem => ({ kind: "input", key, text, at: 1, folded: false, forwardable: false, reactions: [] });

/** Each thread's transcript: Researcher's `main` shows references to the tasks it handed out. */
function items(threadId: string): readonly ConversationItem[] {
  if (threadId === WRITER_MAIN.id) return [input("i1", "Research this for me")];
  if (threadId === RESEARCHER_MAIN.id) {
    return [
      input(`i-${threadId}`, "Work"),
      { kind: "threads", key: "sd", folded: false, threads: [RUNNING, ASKING] },
    ];
  }
  return [input(`i-${threadId}`, "Work")];
}

/** `board.view` as the Host answers it: All leaves out idle threads; a Bot's read adds its groups and the thread. */
function view(params: { botId: string | null; threadId: string | null }): BoardView {
  const base = {
    bots: [WRITER, RESEARCHER], roles: [], models: MODELS,
    groups: groups([...THREADS.w!, ...THREADS.r!].filter((thread) => thread.status !== "idle")),
    needsYou: 1, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
  };
  if (params.botId === null) return base;
  const threads = THREADS[params.botId] ?? [];
  const thread = threads.find((candidate) => candidate.id === (params.threadId ?? mainId(params.botId!)));
  return {
    ...base,
    bot: { botId: params.botId, groups: groups(threads), threadProviders: [] },
    ...(thread === undefined
      ? {}
      : { thread: { botId: params.botId, threadId: thread.id, thread, items: items(thread.id), artifacts: artifactsOf(items(thread.id)), cancellable: [], forwardTargets: [] } }),
  };
}

function shell(calls: Call[]) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return view(params);
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "activity.cards") return [];
        return null;
      },
    },
  };
}

async function openApp(calls: Call[], options: { reducedMotion?: boolean } = {}) {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: shell(calls), ...options });
  await app.waitFor("id:board-section");
  return app;
}

const lastView = (calls: Call[]) => calls.filter((call) => call.method === "board.view").at(-1)?.params;
/** The last read of the right panel's thread (a `board.view` for a thread other than the centre's `main`). */
const threadRead = (calls: Call[]) => calls.filter((call) => call.method === "board.view" && call.params?.threadId != null).at(-1)?.params;
/** The message field of the thread open in the right panel (the centre holds the Bot's `main` one). */
const TAB_INPUT = "id:inspector-thread >> id:conv-composer-input";

describe("Threads (#2711, DESIGN.md §23)", () => {
  for (const done of [true, false]) {
    test(`a thread that finishes while the app is behind ${done ? "sends one notification that names it" : "stays quiet unless the owner asked to hear it"}`, async () => {
      const modules = shell([]);
      const invoke = modules["byok-nsh-adapter"]["ByokShell.call"];
      const shown: { title?: string; body?: string }[] = [];
      let finished = false;
      let finishedReads = 0;
      const app = await open("../../../App.tsx", {
        platform: "macos", width: 1280, height: 900,
        storage: { "notify-prefs": JSON.stringify({ enabled: true, done, quiet: null }) },
        modules: {
          "byok-nsh-adapter": {
            ...modules["byok-nsh-adapter"],
            "ByokShell.call": (method: string, params: any) => {
              if (method !== "board.view") return invoke(method, params);
              const threads = THREADS.r!.map((thread) => (finished && thread.id === RUNNING.id ? { ...thread, status: "ready_for_review" as const, approvals: [] } : thread));
              if (finished) finishedReads += 1;
              return { ...view(params), groups: groups(threads), nextReviewAt: Date.now() + 50 };
            },
          },
          nsh: {
            "Notifications.requestPermission": async () => "granted",
            "Notifications.show": async (options: { title?: string; body?: string }) => void shown.push(options),
          },
        },
      });
      await app.waitFor("id:board-section");
      await app.window("main").pressClose();
      finished = true;
      await app.waitUntil(() => finishedReads > 2);
      // Later reads of the same finished thread, and the one that was resolved before, add nothing.
      expect(shown.map(({ title, body }) => ({ title, body }))).toEqual(done ? [{ title: "Researcher · Find sources", body: "Done" }] : []);
    });
  }

  test("a quiet overview wakes for the first reminder and again after Later without a state hint (#3144)", async () => {
    const start = Date.UTC(2026, 0, 1), day = 86_400_000;
    const calls: Call[] = [];
    const modules = shell(calls);
    const invoke = modules["byok-nsh-adapter"]["ByokShell.call"];
    const row = { threadId: "quiet", title: "Quiet result", botId: "w", endSeq: 23, parked: false };
    let nextReviewAt = start + 3 * day;
    let due = false;
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 900, clock: { time: start },
      modules: {
        "byok-nsh-adapter": {
          ...modules["byok-nsh-adapter"],
          "ByokShell.call": (method: string, params: any) => {
            if (method === "board.view") {
              return { ...view(params), busy: false, ...(due ? { reviews: [row] } : { nextReviewAt }) };
            }
            if (method === "thread.review") {
              calls.push({ method, params });
              due = false;
              nextReviewAt = start + 4 * day;
              return true;
            }
            return invoke(method, params);
          },
        },
      },
    });
    await app.waitFor("id:overview");
    const clock = app.clock;
    if (clock === null) throw new Error("The reminder test requires a manual clock");
    await clock.fastForward(3 * day - 60_000);
    expect(app.shows("id:inbox-review")).toBe(false);
    due = true;
    await clock.fastForward(60_000);
    await app.waitFor("id:review-later-quiet");
    await app.press("id:review-later-quiet");
    await app.waitFor("id:inbox-review", { state: "gone" });
    expect(commands(calls, "thread.review")).toEqual([{ threadId: "quiet", endSeq: 23, action: "later" }]);
    await clock.fastForward(day - 60_000);
    expect(app.shows("id:inbox-review")).toBe(false);
    due = true;
    await clock.fastForward(60_000);
    await app.waitFor("id:review-later-quiet");
  });

  test("one reminder reaches results beyond 16 and parks the selected result without hiding approvals (#3144)", async () => {
    const calls: Call[] = [];
    const modules = shell(calls);
    const invoke = modules["byok-nsh-adapter"]["ByokShell.call"];
    let reviews = Array.from({ length: 19 }, (_, i) => ({
      threadId: "result-" + i, botId: "w", title: "Report " + i, endSeq: i + 1, parked: false,
    }));
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 900,
      modules: {
        "byok-nsh-adapter": {
          ...modules["byok-nsh-adapter"],
          "ByokShell.call": (method: string, params: any) => {
            if (method === "board.view") return { ...view(params), reviews };
            if (method === "thread.review") {
              calls.push({ method, params });
              reviews = reviews.map((row) => row.threadId === params.threadId ? { ...row, parked: true } : row);
              return true;
            }
            return invoke(method, params);
          },
        },
      },
    });
    await app.waitFor("id:inbox-review");
    await app.press("id:review-more");
    await app.press("id:review-more");
    await app.press("id:review-park-result-18");
    await app.waitFor("id:review-toggle");
    await app.press("id:review-toggle");
    await app.waitFor("id:review-resume-result-18");
    expect(commands(calls, "thread.review")).toEqual([{ threadId: "result-18", endSeq: 19, action: "park" }]);
    expect(app.shows("id:inbox-item-ak:a0")).toBe(true);
  });

  test("the overview opens first: a greeting, where things stand, what needs the owner and each Bot's state", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    expect(lastView(calls)).toEqual({ botId: null, threadId: null });
    expect(app.accessibility("id:shell-all")?.selected).toBe(true);
    expect(app.accessibility("id:shell-all")?.label).toBe("Summaries, 1 needs you");
    expect(app.accessibility("id:conv-bot-w")?.selected).toBe(false);
    await app.waitFor("id:overview");
    expect(app.shows("text:2 Bots at work: 1 in progress, 1 needs you.")).toBe(true);

    // For you: the question with the Bot's recommended choice, and each pending approval of the running thread.
    expect(app.accessibility("id:overview-inbox")?.label).toBe("For you");
    expect(app.shows("id:inbox-tab-asks >> text:To handle · 3")).toBe(true);
    expect(app.shows("id:inbox-item-qq1 >> text:Researcher · Check the quote")).toBe(true);
    expect(app.shows("id:inbox-item-qq1 >> text:Which year?")).toBe(true);
    expect(app.shows("id:inbox-item-qq1-y26 >> text:2026 (recommended)")).toBe(true);
    expect(app.shows("id:inbox-item-ak:a0")).toBe(true);
    expect(app.shows("id:inbox-item-ak:a1")).toBe(true);

    // Each Bot: what it does now and how many of its threads run or need the owner.
    expect(app.accessibility("id:overview-bot-r")?.label).toBe("Researcher, Working on Find sources · 3/6, 1 in progress, 1 needs you");
    expect(app.accessibility("id:overview-bot-w")?.label).toBe("Writer, Waiting: Main");
    // Every Bot's threads are the right panel's, never "Select a Bot".
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("id:inspector-overview");
    expect(app.shows("text:Select a Bot to see its details")).toBe(false);
    expect(app.accessibility("id:inspector-threads-needs_you")?.label).toBe("Needs you · 1");
    expect(app.accessibility(`id:thread-row-${ASKING.id}`)?.label).toBe("Researcher: Check the quote, Needs you · Asks: Which year?");
    expect(app.accessibility(`id:thread-row-${WRITER_MAIN.id}`)?.label).toBe("Writer: Main, Waiting · Waiting for its turn");
    // Idle threads stay off the overview; Resolved starts closed.
    expect(app.shows(`id:thread-row-${RESEARCHER_MAIN.id}`)).toBe(false);
    expect(app.accessibility("id:inspector-threads-resolved")?.expanded).toBe(false);
    await app.press("id:inspector-threads-resolved");
    await app.waitFor(`id:thread-row-${DONE.id}`);
    expect(app.accessibility(`id:thread-row-${DONE.id}`)?.label).toBe("Researcher: Old task, Resolved");

    // A Bot chip shows only that Bot's threads.
    await app.press("id:inspector-bot-filter-w");
    await app.waitUntil(() => !app.shows(`id:thread-row-${ASKING.id}`));
    expect(app.shows(`id:thread-row-${WRITER_MAIN.id}`)).toBe(true);
    await app.press("id:inspector-bot-filter-all");
    await app.waitFor(`id:thread-row-${ASKING.id}`);

    // Pressing a Bot opens it.
    await app.press("id:overview-bot-r");
    await app.waitFor("id:conversation-thread");
    expect(app.accessibility("id:conv-bot-r")?.selected).toBe(true);
  });

  test("the inbox's count and remaining line come from the Host total, not the capped sample (#3031, §30)", async () => {
    const asking = (n: number): ThreadSummary => ({
      ...ASKING, id: `thread:q${n}`, title: `Question ${n}`, at: 100 - n,
      reason: { kind: "question", questionId: `q${n}`, question: `Question ${n}?` },
    });
    const withAsks = (total: number, sample: number) => {
      const calls: Call[] = [];
      const modules = shell(calls);
      const answer = modules["byok-nsh-adapter"]["ByokShell.call"];
      modules["byok-nsh-adapter"]["ByokShell.call"] = (method: string, params: any) => {
        if (method !== "board.view" || params?.botId != null) return answer(method, params);
        const base = view(params);
        const threads = Array.from({ length: sample }, (_, n) => asking(n));
        return { ...base, groups: [{ status: "needs_you", threads, total }, ...base.groups.filter((group) => group.status !== "needs_you")] };
      };
      return modules;
    };

    // The Host caps a group at 50 threads but reports all 51: eight asks drawn, then 42 loaded and 1 unsent more.
    const capped = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: withAsks(51, 50) });
    await capped.waitFor("id:overview-inbox");
    expect(capped.shows("id:inbox-tab-asks >> text:To handle · 53")).toBe(true);
    expect(capped.shows("id:inbox-item-qq7")).toBe(true);
    expect(capped.shows("id:inbox-item-qq8")).toBe(false);
    expect(capped.shows("id:inbox-more")).toBe(true);
    expect(capped.texts()).toContain("and 45 more");

    // Exactly what fits, all sent: no remaining line.
    const five = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: withAsks(5, 5) });
    await five.waitFor("id:inbox-item-qq4");
    expect(five.shows("id:inbox-more")).toBe(false);
  });

  test("over the overview a thread opens in the right panel and the centre stays; Back lists every Bot's threads again", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.waitFor("id:inbox-item-qq1-thread");
    await app.press("id:inbox-item-qq1-thread");
    await app.waitFor("id:conv-thread-row >> text:Check the quote");
    expect(threadRead(calls)).toEqual({ botId: "r", threadId: ASKING.id });
    expect(app.shows("id:board-section")).toBe(true);
    expect(app.shows("id:conversation-thread")).toBe(false);
    expect(app.accessibility("id:shell-all")?.selected).toBe(true);
    expect(app.accessibility("id:conv-bot-r")?.selected).toBe(false);
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);

    await app.press("id:inspector-thread-back");
    await app.waitFor("id:inspector-overview");
    expect(app.shows(`id:inspector-threads >> id:thread-row-${WRITER_MAIN.id}`)).toBe(true);

    // A row of another Bot opens there in the same way, and the thread's own field writes to it.
    await app.press(`id:thread-row-${RUNNING.id}`);
    await app.waitFor(TAB_INPUT);
    expect(app.shows("id:board-section")).toBe(true);
    await app.type(TAB_INPUT, "Add two more sources");
    await app.submit(TAB_INPUT);
    await app.waitUntil(() => calls.some((call) => call.method === "thread.send"));
    const sent = calls.find((call) => call.method === "thread.send")!.params;
    expect(sent).toEqual({ actionId: sent.actionId, botId: "r", threadId: RUNNING.id, text: "Add two more sources" });

    // Choosing the thread's Bot keeps the thread beside its main.
    await app.press("id:conv-bot-r");
    await app.waitFor("id:conversation-thread");
    expect(app.shows("id:conv-thread-row >> text:Find sources")).toBe(true);
  });

  test("a row opens its thread in the right panel's Threads tab beside its Bot's main", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press("id:conv-bot-r");
    await app.keyboard.press("mod+alt+1");
    await app.waitFor(`id:thread-row-${RUNNING.id}`);
    await app.press(`id:thread-row-${RUNNING.id}`);
    await app.waitFor("id:conv-thread-row");
    expect(threadRead(calls)).toEqual({ botId: "r", threadId: RUNNING.id });
    // The centre is the Bot's `main`; the thread shows in the right panel's Threads tab, in its list's place (owner 2026-12-08).
    expect(app.shows("id:conversation-thread")).toBe(true);
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
    expect(app.shows("id:inspector-threads")).toBe(false);
    expect(app.accessibility("id:inspector-thread-back")?.label).toBe("Back to tasks");
    expect(app.accessibility("id:conv-bot-r")?.selected).toBe(true);
    expect(app.accessibility("id:shell-all")?.selected).toBe(false);
    expect(app.shows("id:conv-thread-row >> text:Find sources")).toBe(true);
    // Pending tool approvals are a fact beside the status, never a status of their own.
    expect(app.shows("id:conv-thread-row >> text:Working · 2 approvals pending")).toBe(true);

    // ‹ Back shows the list again, and the centre stays on `main`.
    await app.press("id:inspector-thread-back");
    await app.waitFor("id:inspector-threads");
    expect(app.shows("id:conv-thread-row")).toBe(false);
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
    expect(app.shows("id:conversation-thread")).toBe(true);

    // Summaries returns to the overview.
    await app.press("id:shell-all");
    await app.waitFor("id:board-section");
    expect(lastView(calls)).toEqual({ botId: null, threadId: null });
  });

  test("a task reference in the conversation opens the Bot's task, and the activity pill opens the Bot's work", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press("id:conv-bot-r");
    await app.waitFor("id:conv-row-sd-0");
    const card = app.accessibility("id:conv-row-sd-0")!;
    expect(card.role).toBe("button");
    expect(card.label).toBe("Find sources, Working · 2 approvals pending, 3 of 6 steps done");
    expect(app.accessibility("id:conv-row-sd-1")?.label).toBe("Check the quote, Needs you · Asks: Which year?");

    await app.press("id:conv-row-sd-1");
    await app.waitFor("id:conv-thread-row");
    expect(threadRead(calls)).toEqual({ botId: "r", threadId: ASKING.id });
    expect(app.shows("id:conv-thread-row >> text:Check the quote")).toBe(true);

    expect(app.accessibility("id:conv-activity-pill")?.label).toBe("Working · Find sources, 3 of 6 steps done");
    await app.press("id:conv-activity-pill");
    await app.waitFor("id:conv-thread-row >> text:Find sources");
    expect(threadRead(calls)).toEqual({ botId: "r", threadId: RUNNING.id });
    // One thread shows at a time, in the earlier one's place; Back leads to the list.
    expect(app.shows("id:conv-thread-row >> text:Check the quote")).toBe(false);
    await app.press("id:inspector-thread-back");
    await app.waitFor(`id:inspector-threads >> id:thread-row-${ASKING.id}`);
  });

  test("the right panel's Stop cancels its own thread's Turn, not the centre's main (#2845)", async () => {
    const calls: Call[] = [];
    const modules = shell(calls);
    const call = modules["byok-nsh-adapter"]["ByokShell.call"];
    // Both the centre's main and the panel thread have an open Turn; the panel's composer never had the focus.
    modules["byok-nsh-adapter"]["ByokShell.call"] = (method: string, params: any) => {
      const answer: any = call(method, params);
      return method === "board.view" && answer.thread !== undefined
        ? { ...answer, thread: { ...answer.thread, cancellable: [`turn:${answer.thread.threadId}`] } }
        : answer;
    };
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
    await app.waitFor("id:board-section");
    await app.keyboard.press("mod+alt+1");
    await app.waitFor(`id:thread-row-${RUNNING.id}`);
    await app.press(`id:thread-row-${RUNNING.id}`);
    await app.waitFor("id:inspector-thread >> id:conv-send-stop");
    await app.press("id:inspector-thread >> id:conv-send-stop");
    await app.waitUntil(() => calls.some((entry) => entry.method === "thread.cancel"));
    expect(calls.filter((entry) => entry.method === "thread.cancel").map((entry) => entry.params)).toEqual([{ turnId: `turn:${RUNNING.id}` }]);
  });

  test("the right panel's Threads tab lists the Bot's groups, idle ones too, with main selected; a row opens under Back", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press("id:conv-bot-r");
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("id:inspector-threads");
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
    expect(app.accessibility(`id:thread-row-${RESEARCHER_MAIN.id}`)?.selected).toBe(true);
    expect(app.accessibility(`id:thread-row-${RESEARCHER_MAIN.id}`)?.label).toBe("Main, Idle");
    // The Bot's own list leaves its name out.
    expect(app.accessibility(`id:thread-row-${ASKING.id}`)?.label).toBe("Check the quote, Needs you · Asks: Which year?");

    await app.press(`id:thread-row-${RUNNING.id}`);
    await app.waitFor("id:conv-thread-row");
    // The pinned Threads tab keeps the thread open; Back returns to the list.
    await app.press("id:inspector-tab-threads");
    await app.wait(100);
    expect(app.shows("id:conv-thread-row")).toBe(true);
    await app.press("id:inspector-thread-back");
    await app.waitFor("id:inspector-threads");
    expect(app.accessibility(`id:thread-row-${RESEARCHER_MAIN.id}`)?.selected).toBe(true);
  });

  test("the inbox answers, approves and handles as suggested in place; FYI marks results read (§30)", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.waitFor("id:inbox-item-qq1-y25");
    // An option answers the question by its id; nothing opens.
    await app.press("id:inbox-item-qq1-y25");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.act"));
    expect(calls.find((call) => call.method === "thread.act")?.params).toMatchObject({ botId: "r", itemKey: "qq1", action: "answer", values: { answer: "y25" } });
    expect(app.shows("id:conversation-thread")).toBe(false);

    // An approval is decided on its own task.
    await app.press("id:inbox-item-ak:a1-approve");
    await app.waitUntil(() => calls.some((call) => call.method === "activity.approve"));
    expect(calls.find((call) => call.method === "activity.approve")?.params).toEqual({ taskId: "k", approvalId: "a1" });

    // The batch holds only the question with a recommendation (approvals stay one by one) and answers it as suggested.
    expect(app.shows("id:inbox-batch >> text:1 ticked, each done the way the Bot suggests")).toBe(true);
    expect(app.shows("id:inbox-item-ak:a0-tick")).toBe(false);
    calls.length = 0;
    await app.press("id:inbox-batch-run");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.act"));
    expect(calls.find((call) => call.method === "thread.act")?.params).toMatchObject({ itemKey: "qq1", values: { answer: "y26" } });

    // Unticking leaves nothing to run.
    await app.press("id:inbox-item-qq1-tick");
    await app.waitUntil(() => app.accessibility("id:inbox-batch-run")?.disabled === true);
  });

  test("the inbox batch excludes suggestions hidden below the first eight rows (#3045)", async () => {
    const approvalThread = (n: number): ThreadSummary => ({
      id: `thread:ap${n}`, botId: "r", origin: "bot", title: `Tool step ${n}`,
      state: "open", status: "needs_you",
      approvals: [{ taskId: "k", approvalId: `a${n}`, summary: `Run tool ${n}`, undoability: "unknown" }],
      at: 200 - n,
    });
    const hiddenCard: ThreadSummary = {
      id: "thread:c9", botId: "r", origin: "bot", title: "Send summary",
      state: "open", status: "needs_you",
      reason: { kind: "card", cardId: "c9", summary: "Send the summary", undoability: "undoable" },
      approvals: [], at: 100,
    };
    const mountWith = (initial: ThreadSummary[]) => {
      const calls: Call[] = [];
      let rows = [...initial];
      const modules = shell(calls);
      const answer = modules["byok-nsh-adapter"]["ByokShell.call"];
      modules["byok-nsh-adapter"]["ByokShell.call"] = (method: string, params: any) => {
        if (method === "activity.approve") {
          calls.push({ method, params });
          rows = rows.filter((thread) => !thread.approvals.some((a) => a.taskId === params.taskId && a.approvalId === params.approvalId));
          return null;
        }
        if (method !== "board.view" || params?.botId != null) return answer(method, params);
        const base = view(params);
        return {
          ...base,
          groups: [{ status: "needs_you", threads: rows, total: rows.length }],
        };
      };
      return { calls, modules };
    };

    // First 8 rows are non-batchable approvals; 9th row is a reversible confirm card hidden below the cap.
    const hiddenOnly = mountWith([...Array.from({ length: 8 }, (_, n) => approvalThread(n)), hiddenCard]);
    const app1 = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: hiddenOnly.modules });
    await app1.waitFor("id:inbox-item-ak:a7");
    expect(app1.shows("id:inbox-item-cc9")).toBe(false);
    expect(app1.shows("id:inbox-more")).toBe(true);
    expect(app1.shows("id:inbox-batch")).toBe(false);
    expect(app1.shows("id:inbox-batch-run")).toBe(false);
    expect(hiddenOnly.calls.filter((call) => call.method === "thread.decideCard")).toEqual([]);

    // Once a visible row leaves and the 9th card enters the visible 8 rows, the owner sees its summary and can untick or confirm it.
    await app1.press("id:inbox-item-ak:a0-approve");
    await app1.waitFor("id:inbox-item-cc9");
    expect(app1.shows("id:inbox-item-cc9 >> text:Send the summary")).toBe(true);
    expect(app1.shows("id:inbox-item-cc9-tick")).toBe(true);
    expect(app1.shows("id:inbox-batch >> text:1 ticked, each done the way the Bot suggests")).toBe(true);
    await app1.press("id:inbox-item-cc9-tick");
    await app1.waitUntil(() => app1.accessibility("id:inbox-batch-run")?.disabled === true);
    await app1.press("id:inbox-item-cc9-tick");
    await app1.waitUntil(() => app1.accessibility("id:inbox-batch-run")?.disabled === false);
    await app1.press("id:inbox-batch-run");
    await app1.waitUntil(() => hiddenOnly.calls.some((call) => call.method === "thread.decideCard"));
    expect(hiddenOnly.calls.filter((call) => call.method === "thread.decideCard").map((call) => call.params))
      .toEqual([{ cardId: "c9", decision: "confirmed" }]);

    // Mixed: 1 visible recommended question + 7 non-batchable approvals + 9th hidden reversible card.
    // Batch count, select-all toggle and confirm only ever include the visible suggestion.
    const mixed = mountWith([ASKING, ...Array.from({ length: 7 }, (_, n) => approvalThread(n)), hiddenCard]);
    const app2 = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: mixed.modules });
    await app2.waitFor("id:inbox-item-ak:a6");
    expect(app2.shows("id:inbox-item-cc9")).toBe(false);
    expect(app2.shows("id:inbox-batch >> text:1 ticked, each done the way the Bot suggests")).toBe(true);
    expect(app2.shows("id:inbox-batch-run >> text:Handle 1 as suggested")).toBe(true);
    await app2.press("id:inbox-batch-all");
    await app2.waitUntil(() => app2.accessibility("id:inbox-batch-run")?.disabled === true);
    await app2.press("id:inbox-batch-all");
    await app2.waitUntil(() => app2.accessibility("id:inbox-batch-run")?.disabled === false);
    expect(app2.shows("id:inbox-batch >> text:1 ticked, each done the way the Bot suggests")).toBe(true);
    mixed.calls.length = 0;
    await app2.press("id:inbox-batch-run");
    await app2.waitUntil(() => mixed.calls.some((call) => call.method === "thread.act"));
    const acts = mixed.calls.filter((call) => call.method === "thread.act").map((call) => call.params);
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ itemKey: "qq1", values: { answer: "y26" } });
    expect(mixed.calls.filter((call) => call.method === "thread.decideCard")).toEqual([]);
  });
});

/**
 * A Host for one Bot whose threads the owner opens, closes and reopens (#2712): `thread.open` adds an open owner thread,
 * `thread.close` and `thread.reopen` change its state, and `thread.markViewed` turns ready for review into idle. A
 * title of "Full" is refused as the Host refuses an open past the Bot's limit. Its views say busy, so the app reads them again
 * as it does after the Host's state hints.
 */
function threadHost(
  calls: Call[],
  seed: {
    main?: Partial<ThreadSummary>;
    threads?: readonly ThreadSummary[];
    items?: Record<string, readonly ConversationItem[]>;
    relapse?: boolean;
    /** The Writer's skills and the skills library `settings.skills` answers with. */
    skills?: { readonly own: readonly string[]; readonly library: readonly { id: string; name: string; description: string }[] };
    /** What `settings.providers` answers with; `settings.setProviders` stores the configuration it gets. */
    providers?: any;
  } = {},
) {
  let providers = seed.providers;
  const threads = new Map<string, ThreadSummary>([
    [mainId("w"), mainSummary("w", seed.main)],
    ...(seed.threads ?? []).map((thread): [string, ThreadSummary] => [thread.id, thread]),
  ]);
  // `relapse`: once after the first mark, another Turn of `main` ends without a transcript row: its time stays, its
  // review position moves on.
  let relapsed = false;
  const targets = () => [...threads.values()].filter((thread) => thread.state === "open")
    .map((thread) => ({ botId: thread.botId, threadId: thread.id, title: thread.title }));
  const answer = (params: { botId: string | null; threadId: string | null }): BoardView => {
    const all = [...threads.values()];
    const base = {
      bots: [bot("w", "Writer", seed.skills === undefined ? {} : { skills: seed.skills.own })], roles: [], models: MODELS, groups: groups(all.filter((thread) => thread.status !== "idle")),
      needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: true, deviceName: "Studio Mac",
    };
    if (params.botId === null) return base;
    const thread = threads.get(params.threadId ?? mainId("w"));
    return {
      ...base,
      bot: { botId: "w", groups: groups(all), threadProviders: [] },
      ...(thread === undefined ? {} : {
        thread: {
          botId: "w", threadId: thread.id, thread, items: seed.items?.[thread.id] ?? [], artifacts: artifactsOf(seed.items?.[thread.id] ?? []), cancellable: [],
          forwardTargets: targets().filter((target) => target.threadId !== thread.id),
        },
      }),
    };
  };
  const update = (id: string, change: Partial<ThreadSummary>) => threads.set(id, { ...threads.get(id)!, ...change });
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        switch (method) {
          case "keys.list":
          case "activity.cards":
          case "routine.list":
            return [];
          case "bot.library":
            return { botId: params.botId, threads: [] };
          case "bot.memory":
            return { resident: null, notes: null, lastDream: null, nextDream: null };
          case "board.view":
            if (seed.relapse && !relapsed && threads.get(mainId("w"))!.status === "idle") {
              relapsed = true;
              update(mainId("w"), { status: "ready_for_review", reviewSeq: 12 });
            }
            return answer(params);
          case "thread.open": {
            if (params.title === "Full") {
              throw Object.assign(new Error("bot_thread_limit: A Bot has at most 32 open threads"), { code: "invalid_params" });
            }
            const id = `owner:${params.requestId}`;
            threads.set(id, {
              id, botId: "w", origin: "owner", title: params.title, state: "open", status: "idle", approvals: [], at: 9,
            });
            return { threadId: id };
          }
          case "thread.close":
            if (params.threadId === mainId("w")) throw Object.assign(new Error("main_thread: main stays open"), { code: "invalid_params" });
            update(params.threadId, { state: "closed", status: "resolved" });
            return null;
          case "thread.reopen":
            update(params.threadId, { state: "open", status: "idle" });
            return null;
          case "thread.markViewed":
            update(params.threadId, { status: "idle" });
            return null;
          case "thread.forward":
            return { turnId: "t-forward" };
          case "settings.skills":
            return {
              revision: "lib-1",
              skills: (seed.skills?.library ?? []).map((skill) => ({
                ...skill, source: "folder", contentHash: "sha256:x", status: "verified", usedByBots: [],
              })),
            };
          case "settings.providers":
            return providers ?? null;
          case "settings.setProviders":
            providers = { ...providers, configuration: params.configuration };
            return providers;
          default:
            return null;
        }
      },
    },
  };
}

async function openWriter(calls: Call[], seed?: Parameters<typeof threadHost>[1]) {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: threadHost(calls, seed) });
  await app.waitFor("id:board-section");
  await app.press("id:conv-bot-w");
  await app.waitFor("id:conv-composer-input");
  return app;
}

const commands = (calls: Call[], method: string) => calls.filter((call) => call.method === method).map((call) => call.params);

describe("Owner threads (#2712, ADR-057 D4a, D7)", () => {
  test("New thread opens an owner thread under the Bot and shows it, ready for its first message", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls);
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("id:thread-new-start");
    await app.press("id:thread-new-start");
    await app.waitFor("id:thread-new-title");
    expect(app.enabled("id:thread-new-create")).toBe(false);
    await app.type("id:thread-new-title", "  Q3 plan  ");
    await app.press("id:thread-new-create");
    await app.waitFor("id:conv-thread-row >> text:Q3 plan");
    const [opened] = commands(calls, "thread.open");
    expect(opened).toEqual({ requestId: opened.requestId, botId: "w", title: "Q3 plan" });
    expect(typeof opened.requestId).toBe("string");
    expect(threadRead(calls)).toEqual({ botId: "w", threadId: `owner:${opened.requestId}` });
    expect(app.shows(TAB_INPUT)).toBe(true);
    expect(app.shows("id:thread-new-title")).toBe(false);
    await app.press("id:inspector-thread-back");
    await app.waitFor(`id:thread-row-owner:${opened.requestId}`);
  });

  test("Return in the title field creates the thread, as the Create button does", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls);
    await app.keyboard.press("mod+alt+1");
    await app.press("id:thread-new-start");
    await app.waitFor("id:thread-new-title");
    // An empty title opens nothing.
    await app.keyboard.press("enter");
    expect(commands(calls, "thread.open")).toEqual([]);
    await app.type("id:thread-new-title", "Launch notes");
    await app.keyboard.press("enter");
    await app.waitFor("id:conv-thread-row >> text:Launch notes");
    const [opened] = commands(calls, "thread.open");
    expect(opened).toEqual({ requestId: opened.requestId, botId: "w", title: "Launch notes" });
    expect(app.shows("id:thread-new-title")).toBe(false);
  });

  test("a refused open shows its failure and keeps the title, and a retry reuses its request id", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls);
    await app.keyboard.press("mod+alt+1");
    await app.press("id:thread-new-start");
    await app.type("id:thread-new-title", "Full");
    await app.press("id:thread-new-create");
    await app.waitFor("id:thread-new-error");
    expect(app.accessibility("id:thread-new-error")?.role).toBe("alert");
    expect(app.value("id:thread-new-title")).toBe("Full");
    await app.press("id:thread-new-create");
    await app.waitUntil(() => commands(calls, "thread.open").length === 2);
    const [first, second] = commands(calls, "thread.open");
    expect(second.requestId).toBe(first.requestId);
  });

  test("a closed thread keeps its composer: a message reopens it and then sends; Reopen reopens it (#3144)", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls);
    await app.keyboard.press("mod+alt+1");
    await app.press("id:thread-new-start");
    await app.type("id:thread-new-title", "Draft");
    await app.press("id:thread-new-create");
    await app.waitFor("id:conv-thread-close");
    const id = threadRead(calls).threadId;
    await app.press("id:conv-thread-close");
    await app.waitFor("id:conv-thread-closed");
    expect(commands(calls, "thread.close")).toEqual([{ threadId: id }]);
    expect(app.shows("id:conv-thread-row >> text:Resolved")).toBe(true);
    expect(app.shows("id:conv-thread-closed >> text:Closed. Sending a message reopens it.")).toBe(true);
    expect(app.shows(TAB_INPUT)).toBe(true);

    await app.type(TAB_INPUT, "One more thing");
    await app.submit(TAB_INPUT);
    await app.waitUntil(() => commands(calls, "thread.send").length === 1);
    const chain = calls.filter((call) => call.method === "thread.reopen" || call.method === "thread.send");
    expect(chain.map((call) => call.method)).toEqual(["thread.reopen", "thread.send"]);
    expect(chain[0]!.params).toEqual({ threadId: id });
    expect(chain[1]!.params).toMatchObject({ botId: "w", threadId: id, text: "One more thing" });
    await app.waitFor("id:conv-thread-close");

    await app.press("id:conv-thread-close");
    await app.waitFor("id:conv-thread-closed");
    await app.press("id:conv-thread-closed-reopen");
    await app.waitFor("id:conv-thread-close");
    expect(commands(calls, "thread.reopen")).toEqual([{ threadId: id }, { threadId: id }]);
    expect(commands(calls, "thread.send")).toHaveLength(1);
  });

  test("showing a thread that is ready for review marks it viewed once", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { main: { status: "ready_for_review", at: 7 } });
    await app.waitUntil(() => commands(calls, "thread.markViewed").length === 1);
    expect(commands(calls, "thread.markViewed")).toEqual([{ threadId: mainId("w") }]);
    await app.wait(300);
    expect(commands(calls, "thread.markViewed").length).toBe(1);
  });

  test("a thread ready for review again with the same time is marked again", async () => {
    const calls: Call[] = [];
    await openWriter(calls, { main: { status: "ready_for_review", reviewSeq: 9, at: 7 }, relapse: true }).then(async (app) => {
      await app.waitUntil(() => commands(calls, "thread.markViewed").length === 2, { timeout: 8000 });
    });
  });

  test("a queued thread says only that it waits for its turn", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, {
      main: { status: "waiting", reason: { kind: "queued" } },
    });
    await app.keyboard.press("mod+alt+1");
    await app.waitFor(`id:thread-row-${mainId("w")}`);
    expect(app.accessibility(`id:thread-row-${mainId("w")}`)?.label).toBe("Main, Waiting · Waiting for its turn");
  });

  test("a failed Turn of the main chat asks for the owner: in the inbox of the overview and in the thread row", async () => {
    const failed = mainSummary("w", { status: "needs_you", reason: { kind: "failed", turnId: "t1", conclusion: "failed" }, at: 9 });
    const modules = shell([]);
    const answer = modules["byok-nsh-adapter"]["ByokShell.call"];
    modules["byok-nsh-adapter"]["ByokShell.call"] = (method: string, params: any) =>
      method === "board.view" && params?.botId == null
        ? { ...view(params), groups: [{ status: "needs_you", threads: [failed], total: 1 }], needsYou: 1 }
        : answer(method, params);
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
    await app.waitFor(`id:inbox-item-t${mainId("w")}:9`);
    expect(app.shows(`id:inbox-item-t${mainId("w")}:9 >> text:This didn't finish`)).toBe(true);

    const own = await openWriter([], { main: { status: "needs_you", reason: { kind: "failed", turnId: "t1", conclusion: "failed" } } });
    await own.keyboard.press("mod+alt+1");
    await own.waitFor(`id:thread-row-${mainId("w")}`);
    expect(own.accessibility(`id:thread-row-${mainId("w")}`)?.label).toBe("Main, Needs you · This didn't finish");
  });

  test("Forward sends a reply to another thread and opens it; a forwarded request shows quoted with its note", async () => {
    const calls: Call[] = [];
    const prompt: ConversationItem = {
      kind: "prompt", key: "pt1", origin: "forward", text: "Ship on Friday",
      forward: { author: "owner", from: { botId: "w", threadId: mainId("w"), title: null }, note: "Check this" }, folded: false,
    };
    const app = await openWriter(calls, {
      items: {
        [mainId("w")]: [prompt, { kind: "reply", key: "e2", text: "Ship on Friday", at: 2, folded: false, forwardable: true }],
      },
    });
    await app.waitFor("id:conv-row-pt1");
    expect(app.shows("id:conv-row-pt1 >> text:Forwarded from “Main”, written by you")).toBe(true);
    expect(app.shows("id:conv-row-pt1 >> text:Note: Check this")).toBe(true);
    // A second open thread to forward to.
    await app.keyboard.press("mod+alt+1");
    await app.press("id:thread-new-start");
    await app.type("id:thread-new-title", "Release");
    await app.press("id:thread-new-create");
    await app.waitFor("id:conv-thread-row >> text:Release");
    const target = threadRead(calls).threadId;
    // `main` stays in the centre beside the new thread's tab.
    await app.waitFor("id:conv-forward-e2-open");
    await app.press("id:conv-forward-e2-open");
    await app.press(`id:conv-forward-e2-${target}`);
    await app.waitUntil(() => commands(calls, "thread.forward").length === 1);
    const [first] = commands(calls, "thread.forward");
    expect(first).toEqual({ actionId: first!.actionId, botId: "w", threadId: mainId("w"), itemKey: "e2", toBotId: "w", toThreadId: target });
    await app.waitUntil(() => threadRead(calls)?.threadId === target);
    // The next press sends it again and is no retry.
    await app.press("id:conv-forward-e2-open");
    await app.press(`id:conv-forward-e2-${target}`);
    await app.waitUntil(() => commands(calls, "thread.forward").length === 2);
    expect(commands(calls, "thread.forward")[1]!.actionId === first!.actionId).toBe(false);
  });

  test("a task report is one label over the answer, other messages between threads one folded line, each opens on a press (DESIGN.md §24, §42)", async () => {
    const calls: Call[] = [];
    const report: ConversationItem = {
      kind: "prompt", key: "pr1", origin: "thread_report", text: "Three makers compared.\n\nBYD leads on price.",
      reports: [{ threadId: "owner:x", title: "EV market", status: "ready_for_review", summary: "Three makers compared.\n\nBYD leads on price." }],
      folded: false,
    };
    const message: ConversationItem = { kind: "prompt", key: "pm1", origin: "thread_message", text: "Also add Tesla.", folded: false };
    const app = await openWriter(calls, { items: { [mainId("w")]: [report, message] } });
    await app.waitFor("id:conv-row-pr1-toggle");
    // One report: the task's title alone; what it said waits behind the press.
    expect(app.shows("id:conv-row-pr1-toggle >> text:EV market")).toBe(true);
    expect(app.accessibility("id:conv-row-pr1-toggle")?.label).toBe("EV market, Ready for review");
    expect(app.shows("id:conv-row-pr1 >> text:Three makers compared.")).toBe(false);
    expect(app.accessibility("id:conv-row-pr1-toggle")?.expanded).toBe(false);
    expect(app.shows("id:conv-row-pm1 >> text:Message from the Bot")).toBe(true);
    expect(app.texts().some((text) => text.includes("conversation.prompt") || text.includes("--- thread report"))).toBe(false);
    await app.press("id:conv-row-pr1-toggle");
    await app.waitFor("id:conv-row-pr1-body");
    expect(app.accessibility("id:conv-row-pr1-toggle")?.expanded).toBe(true);
    expect(app.shows("id:conv-row-pr1-body >> text:BYD leads on price.")).toBe(true);
    await app.press("id:conv-report-open-owner:x");
    await app.waitUntil(() => threadRead(calls)?.threadId === "owner:x");
    await app.press("id:conv-row-pr1-toggle");
    await app.waitUntil(() => !app.shows("id:conv-row-pr1-body"));
  });
});

describe("Message reactions (#2751, DESIGN.md §28)", () => {
  test("the Bot's reactions show under the owner's message; the owner has no control to add or take one", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, {
      items: {
        [mainId("w")]: [
          { kind: "input", key: "i1", text: "Ship it", at: 1, folded: false, forwardable: true, reactions: ["👀", "👍"] },
          { kind: "reply", key: "e2", text: "Shipped", at: 2, folded: false, forwardable: true },
        ] as ConversationItem[],
      },
    });
    await app.waitFor("id:conv-reactions-i1");
    expect(app.accessibility("id:conv-reactions-i1")?.label).toBe("The Bot reacted 👀 👍");
    expect(app.shows("id:conv-reactions-i1 >> text:👀")).toBe(true);
    expect(app.shows("id:conv-reactions-i1 >> text:👍")).toBe(true);
    expect(app.count("label:React")).toBe(0);
    await app.rightClick("id:conv-row-i1");
    await app.wait(200);
    expect(app.texts()).not.toContain("Thumbs up");
    expect(commands(calls, "thread.react")).toEqual([]);
  });
});

describe("Message menu (owner 2026-12-08)", () => {
  const items = {
    [mainId("w")]: [
      { kind: "input", key: "i1", text: "Ship it", at: 1, folded: false, forwardable: true, reactions: [] },
      { kind: "reply", key: "e2", text: "**Shipped** on [Friday](https://example.com)", at: 2, folded: false, forwardable: true },
    ] as ConversationItem[],
  };

  test("a right click offers Reply, Copy, Copy as Markdown for a reply, and Delete in red; Copy says how it went", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { items });
    await app.waitFor("id:conv-row-e2");
    await app.rightClick("id:conv-row-e2");
    await app.waitFor("id:conv-message-e2-reply");
    for (const part of ["copy", "copy-markdown", "delete"]) expect(app.shows(`id:conv-message-e2-${part}`)).toBe(true);
    expect(app.shows("id:conv-message-e2-copy-markdown >> text:Copy as Markdown")).toBe(true);
    await app.press("id:conv-message-e2-copy");
    // Copied. shows only when the system confirms the write; a `requested` write (the headless clipboard) shows nothing.
    await app.wait(300);
    if (app.shows("id:conv-copy-notice")) {
      expect(["Copied.", "Couldn’t copy"].some((text) => app.shows(`id:conv-copy-notice >> text:${text}`))).toBe(true);
    }

    // The owner's own message is plain text: one Copy.
    await app.rightClick("id:conv-row-i1");
    await app.waitFor("id:conv-message-i1-reply");
    expect(app.shows("id:conv-message-i1-copy")).toBe(true);
    expect(app.shows("id:conv-message-i1-copy-markdown")).toBe(false);
  });

  test("every message has a Copy icon under it, beside Forward when it can go elsewhere (owner 2026-12-11)", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, {
      items: {
        [mainId("w")]: [
          ...items[mainId("w")]!,
          { kind: "reply", key: "e3", text: "Stays here", at: 3, folded: false, forwardable: false },
        ] as ConversationItem[],
      },
    });
    await app.waitFor("id:conv-copy-e2");
    for (const key of ["i1", "e2", "e3"]) {
      expect(app.accessibility(`id:conv-copy-${key}`)?.label).toBe("Copy message");
      // Under the message, not beside it.
      expect(app.layout(`id:conv-actions-${key}`)!.y).toBeGreaterThan(app.layout(`id:conv-row-${key}`)!.y);
    }
    expect(app.shows("id:conv-actions-e3 >> id:conv-forward-e3-open")).toBe(false);
    await app.press("id:conv-copy-e2");
    // The headless clipboard answers `requested`: nothing claims Copied, and nothing fails.
    await app.wait(300);
    expect(app.shows("id:conv-copy-notice >> text:Couldn’t copy")).toBe(false);
  });

  test("Reply quotes the message above the field and sends it as a quote with the answer", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { items });
    await app.waitFor("id:conv-row-e2");
    await app.rightClick("id:conv-row-e2");
    await app.press("id:conv-message-e2-reply");
    await app.waitFor("id:conv-composer-reply");
    expect(app.shows("id:conv-composer-reply >> text:Shipped on Friday")).toBe(true);
    await app.type("id:conv-composer-input", "Great, tell the team");
    await app.submit("id:conv-composer-input");
    await app.waitUntil(() => commands(calls, "thread.send").length === 1);
    expect(commands(calls, "thread.send")[0].text).toBe("> Shipped on Friday\n\nGreat, tell the team");
    await app.waitFor("id:conv-composer-reply", { state: "gone" });

    // Its ✕ takes the quote away.
    await app.rightClick("id:conv-row-i1");
    await app.press("id:conv-message-i1-reply");
    await app.waitFor("id:conv-composer-reply >> text:Ship it");
    await app.press("id:conv-composer-reply-clear");
    await app.waitFor("id:conv-composer-reply", { state: "gone" });
  });

  test("Delete asks once, says the Bot won't forget, and takes the message out of the conversation", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { items });
    await app.waitFor("id:conv-row-i1");
    await app.rightClick("id:conv-row-i1");
    await app.press("id:conv-message-i1-delete");
    await app.waitFor("id:conv-delete-dialog");
    await app.press("id:conv-delete-cancel");
    await app.waitFor("id:conv-delete-dialog", { state: "gone" });
    expect(app.shows("id:conv-row-i1")).toBe(true);

    await app.rightClick("id:conv-row-i1");
    await app.press("id:conv-message-i1-delete");
    await app.press("id:conv-delete-confirm");
    await app.waitFor("id:conv-row-i1", { state: "gone" });
    expect(app.shows("id:conv-row-e2")).toBe(true);
    // Only the view changes: nothing goes to the Host.
    expect(calls.some((call) => /delete|remove|hide/iu.test(call.method))).toBe(false);
  });
});

/** An open owner thread of Writer, idle. */
const owner = (key: string, title: string): ThreadSummary => ({
  id: `owner:${key}`, botId: "w", origin: "owner", title, state: "open", status: "idle", approvals: [], at: 8,
});
const RELEASE = owner("o1", "Release notes");
const BUDGET = owner("o2", "Draft budget");

describe("Composer @thread completion (#2716, DESIGN.md §25)", () => {
  test("@ lists the Bot's other open threads; choosing one sends the message there while the centre stays", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { threads: [RELEASE, BUDGET] });
    expect(app.shows("text:Reply to Writer…")).toBe(true);
    await app.type("id:conv-composer-input", "@");
    await app.waitFor("id:conv-mention-list");
    expect(app.shows(`id:conv-mention-${RELEASE.id}`)).toBe(true);
    expect(app.shows(`id:conv-mention-${BUDGET.id}`)).toBe(true);
    // The thread shown is not offered.
    expect(app.shows(`id:conv-mention-${mainId("w")}`)).toBe(false);
    expect(app.accessibility(`id:conv-mention-${RELEASE.id}`)?.label).toBe("Write to Release notes");

    await app.type("id:conv-composer-input", "bud");
    await app.waitUntil(() => !app.shows(`id:conv-mention-${RELEASE.id}`));
    // Return chooses the highlighted thread instead of sending.
    await app.keyboard.press("enter");
    await app.waitFor("id:conv-composer-target");
    expect(commands(calls, "thread.send")).toEqual([]);
    expect(app.shows("id:conv-mention-list")).toBe(false);
    expect(app.value("id:conv-composer-input")).toBe("");
    expect(app.shows("id:conv-composer-target >> text:Draft budget")).toBe(true);
    expect(app.shows("text:Message “Draft budget”")).toBe(true);

    await app.type("id:conv-composer-input", "Cut travel by 10%");
    await app.submit("id:conv-composer-input");
    await app.waitFor("id:conv-composer-sent");
    const [sent] = commands(calls, "thread.send");
    expect(sent).toEqual({ actionId: sent.actionId, botId: "w", threadId: BUDGET.id, text: "Cut travel by 10%" });
    expect(app.shows("text:Sent to “Draft budget”.")).toBe(true);
    expect(app.shows("id:conv-composer-target")).toBe(false);
    expect(threadRead(calls)).toBeUndefined();

    // Open shows the thread written to, in its right-panel tab.
    await app.press("id:conv-composer-sent-open");
    await app.waitFor("id:conv-thread-row >> text:Draft budget");
    expect(threadRead(calls)).toEqual({ botId: "w", threadId: BUDGET.id });
  });

  test("keyboard: Down moves the highlight, Escape closes the list until the text changes, Tab chooses, Backspace drops the target", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { threads: [RELEASE, BUDGET] });
    await app.type("id:conv-composer-input", "@");
    await app.waitFor("id:conv-mention-list");
    expect(app.accessibility(`id:conv-mention-${RELEASE.id}`)?.selected).toBe(true);
    await app.keyboard.press("down");
    await app.waitUntil(() => app.accessibility(`id:conv-mention-${BUDGET.id}`)?.selected === true);
    expect(app.accessibility(`id:conv-mention-${RELEASE.id}`)?.selected).toBe(false);

    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:conv-mention-list"));
    expect(app.value("id:conv-composer-input")).toBe("@");

    // "@r": names that start with it first, so Release notes leads.
    await app.type("id:conv-composer-input", "r");
    await app.waitFor("id:conv-mention-list");
    await app.keyboard.press("tab");
    await app.waitFor("id:conv-composer-target >> text:Release notes");
    expect(app.value("id:conv-composer-input")).toBe("");

    await app.keyboard.press("backspace");
    await app.waitUntil(() => !app.shows("id:conv-composer-target"));
    // An address is no mention, and Return sends to the thread shown.
    await app.type("id:conv-composer-input", "mail bo@example.com");
    expect(app.shows("id:conv-mention-list")).toBe(false);
    await app.submit("id:conv-composer-input");
    await app.waitUntil(() => commands(calls, "thread.send").length === 1);
    expect(commands(calls, "thread.send")[0].threadId).toBe(mainId("w"));
  });

  test("a Bot with no other open thread says what @ is for; Escape closes it and Return still sends", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls);
    expect(app.shows("text:Reply to Writer…")).toBe(true);
    await app.type("id:conv-composer-input", "@");
    await app.waitFor("id:conv-mention-empty");
    expect(app.shows("text:Nothing in progress")).toBe(true);
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:conv-mention-list"));
    await app.type("id:conv-composer-input", " hi");
    expect(app.shows("id:conv-mention-list")).toBe(false);
    await app.submit("id:conv-composer-input");
    await app.waitUntil(() => commands(calls, "thread.send").length === 1);
    expect(commands(calls, "thread.send")[0]).toMatchObject({ threadId: mainId("w"), text: "@ hi" });
  });

  test("@ with a name no thread has says so", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { threads: [RELEASE, BUDGET] });
    await app.type("id:conv-composer-input", "@zzz");
    await app.waitFor("id:conv-mention-empty");
    expect(app.shows("text:No task by that name.")).toBe(true);
  });
});

describe("Composer: / skills, + menu, model and 思考深度 (owner 2026-12-07, boards P-ComposerSlash / P-ComposerPlus / P-Chat)", () => {
  const SKILLS = {
    own: ["weekly", "slides"],
    library: [
      { id: "weekly", name: "weekly-report", description: "Sums up the week" },
      { id: "slides", name: "make-slides", description: "Turns notes into a deck" },
      { id: "other", name: "translate", description: "Not on this Bot" },
    ],
  };

  test("/ lists the Bot's own skills; a chosen one is a pill and leads the message as /name", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { skills: SKILLS });
    await app.type("id:conv-composer-input", "/");
    await app.waitFor("id:conv-skill-weekly");
    expect(app.shows("id:conv-skill-slides")).toBe(true);
    expect(app.shows("id:conv-skill-other")).toBe(false);
    expect(app.shows("id:conv-skill-list >> text:Sums up the week")).toBe(true);
    await app.type("id:conv-composer-input", "deck");
    await app.waitUntil(() => !app.shows("id:conv-skill-weekly"));
    await app.keyboard.press("enter");
    await app.waitFor("id:conv-composer-skill >> text:make-slides");
    expect(app.value("id:conv-composer-input")).toBe("");
    expect(commands(calls, "thread.send")).toEqual([]);
    expect(app.shows("id:conv-skill-list")).toBe(false);
    // A path typed mid-word is no skill query.
    await app.type("id:conv-composer-input", "from notes/q3");
    expect(app.shows("id:conv-skill-list")).toBe(false);
    await app.submit("id:conv-composer-input");
    await app.waitUntil(() => commands(calls, "thread.send").length === 1);
    expect(commands(calls, "thread.send")[0].text).toBe("/make-slides from notes/q3");
    await app.waitUntil(() => !app.shows("id:conv-composer-skill"));
  });

  test("a skill pill alone can be sent, and ✕ or Backspace in an empty field drops it", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { skills: SKILLS });
    const pickWeeklyByEnter = async (stage: string) => {
      await app.type("id:conv-composer-input", "/");
      await app.waitFor("id:conv-skill-weekly");
      expect(app.accessibility("id:conv-skill-weekly")?.selected).toBe(true);
      await app.keyboard.press("enter");
      try {
        await app.waitFor("id:conv-composer-skill");
      } catch (error) {
        const state = JSON.stringify({
          stage,
          inputValue: app.value("id:conv-composer-input"),
          showsSkillList: app.shows("id:conv-skill-list"),
          weeklySelected: app.accessibility("id:conv-skill-weekly")?.selected ?? null,
          showsSkillPill: app.shows("id:conv-composer-skill"),
        });
        throw new Error(`${error instanceof Error ? error.message : String(error)} (state: ${state})`);
      }
    };
    await pickWeeklyByEnter("clear-button");
    await app.press("id:conv-composer-skill-clear");
    await app.waitUntil(() => !app.shows("id:conv-composer-skill"));
    await pickWeeklyByEnter("backspace");
    await app.keyboard.press("backspace");
    await app.waitUntil(() => !app.shows("id:conv-composer-skill"));
    await pickWeeklyByEnter("send-alone");
    await app.press("id:conv-send-stop");
    await app.waitUntil(() => commands(calls, "thread.send").length === 1);
    expect(commands(calls, "thread.send")[0].text).toBe("/weekly-report");
  });

  test("+ adds a file to the Bot and offers its skills", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { skills: SKILLS });
    await app.press("id:conv-composer-plus");
    await app.waitFor("id:conv-plus-file");
    expect(app.shows("id:conv-plus-folder")).toBe(true);
    expect(app.shows("id:conv-plus-tools")).toBe(true);
    await app.press("id:conv-plus-skills");
    await app.waitFor("id:conv-plus-skill-weekly");
    await app.press("id:conv-plus-skill-weekly");
    await app.waitFor("id:conv-composer-skill >> text:weekly-report");
  });

  test("the model chip lists Auto and each model of the Bot's own AI (Opus / Sonnet / Haiku), with that model's 思考深度", async () => {
    const calls: Call[] = [];
    const BOT_OVERLAYS = { "claude:fable2": { enabled: true }, "claude:opus2": { unavailable: true } };
    const conf = (w: object) => ({ coordinator: "claude", overlays: { "claude:fable2": { enabled: false } }, bots: { w: { overlays: BOT_OVERLAYS, ...w } } });
    const classified = (speed: string) => ({ status: "classified", enabled: true, unavailable: false, relativeSpeed: { value: speed, source: "builtin" } });
    const model = (id: string, label: string, brain: string, extra: object = {}) => ({
      id, label, brain, executor: true, effort: true, keyProfile: false, admitted: true, effective: { status: "unclassified", enabled: true, unavailable: false }, ...extra,
    });
    const app = await openWriter(calls, {
      providers: {
        deviceId: "d", exhausted: [],
        // main runs on Claude's own default model (unclassified: no thread provider itself).
        // The Bot's overlay wins over the App's, as the Host merges them: the App switched Fable off but this Bot on; this Bot
        // marked a second Opus route unavailable.
        configuration: { coordinator: "claude", overlays: { "claude:fable2": { enabled: false } }, bots: { w: { overlays: BOT_OVERLAYS } } },
        models: [
          model("claude", "Claude", "claude", { coordinator: "tools-off", effortLevels: ["low", "medium", "high"] }),
          model("claude:opus", "opus · Claude", "claude", { logicalModelId: "opus", modelName: "Opus 5.5", effective: classified("slow"), effortLevels: ["low", "medium", "high", "max"] }),
          model("claude:sonnet", "sonnet · Claude", "claude", { logicalModelId: "sonnet", effective: classified("medium"), effortLevels: ["low", "medium", "high"] }),
          model("claude:haiku", "haiku · Claude", "claude", { logicalModelId: "haiku", modelName: "Haiku 5.5", effective: classified("fast") }),
          // Disabled in Claude's own list, or not runnable on this sign-in: never offered.
          model("claude:fable", "fable · Claude", "claude", { logicalModelId: "fable", effective: classified("slow"), modelUnavailable: "Update Claude Code" }),
          model("claude:gateway", "gw · Claude", "claude", { logicalModelId: "opus", effective: classified("slow"), admitted: false }),
          model("claude:fable2", "fable · Claude", "claude", { logicalModelId: "fable", effective: { ...classified("slow"), enabled: false } }),
          model("claude:opus2", "opus · Claude", "claude", { logicalModelId: "opus", effective: classified("slow") }),
          model("codex:astra", "astra · Codex", "codex", { logicalModelId: "astra", effective: classified("slow") }),
        ],
      },
    });
    await app.waitFor("id:conv-model-chip >> text:Auto");
    await app.press("id:conv-model-chip");
    await app.waitFor("id:conv-model-auto");
    await app.waitFor("id:conv-model-claude:opus >> text:Opus 5.5");
    expect(app.shows("id:conv-model-claude:opus >> text:Strongest")).toBe(true);
    expect(app.shows("id:conv-model-claude:sonnet >> text:Sonnet")).toBe(true);
    expect(app.shows("id:conv-model-claude:sonnet >> text:Balanced")).toBe(true);
    expect(app.shows("id:conv-model-claude:haiku >> text:Haiku 5.5")).toBe(true);
    // The brain's own default is no thread provider: picking it would mean Auto.
    expect(app.shows("id:conv-model-claude")).toBe(false);
    expect(app.shows("id:conv-model-claude:fable")).toBe(false);
    expect(app.shows("id:conv-model-claude:gateway")).toBe(false);
    expect(app.shows("id:conv-model-claude:fable2")).toBe(true);
    expect(app.shows("id:conv-model-claude:opus2")).toBe(false);
    // Another AI would move main's session: never offered here.
    expect(app.shows("id:conv-model-codex:astra")).toBe(false);
    expect(app.shows("id:conv-model-effort")).toBe(false);
    await app.press("id:conv-model-claude:opus");
    await app.waitFor("id:conv-model-effort-max");
    expect(commands(calls, "settings.setProviders").at(-1))
      .toEqual({ configuration: conf({ threadModel: { model: "claude:opus" } }) });
    await app.press("id:conv-model-effort-max");
    await app.waitUntil(() => commands(calls, "settings.setProviders").length === 2);
    expect(commands(calls, "settings.setProviders").at(-1))
      .toEqual({ configuration: conf({ threadModel: { model: "claude:opus", effort: "max" } }) });
    await app.waitFor("id:conv-model-chip >> text:Opus 5.5 · Deepest");
    // Each model shows only its own levels: Sonnet has no 最深, Haiku none at all.
    await app.press("id:conv-model-claude:sonnet");
    await app.waitUntil(() => commands(calls, "settings.setProviders").length === 3);
    await app.waitFor("id:conv-model-effort-high");
    expect(app.shows("id:conv-model-effort-max")).toBe(false);
    await app.press("id:conv-model-claude:haiku");
    await app.waitUntil(() => commands(calls, "settings.setProviders").length === 4);
    await app.waitUntil(() => !app.shows("id:conv-model-effort"));
    await app.waitFor("id:conv-model-chip >> text:Haiku 5.5");
    await app.press("id:conv-model-auto");
    await app.waitUntil(() => commands(calls, "settings.setProviders").length === 5);
    expect(commands(calls, "settings.setProviders").at(-1)).toEqual({ configuration: conf({}) });
  });
});

describe("Thread shortcuts (#2716, DESIGN.md §25)", () => {
  test("New Thread… opens the dialog with its focus; Previous and Next Thread walk the Threads tab in the right panel; All shows the board", async () => {
    const calls: Call[] = [];
    const app = await openWriter(calls, { threads: [RELEASE, BUDGET] });
    // With no thread open, Next Thread opens the Threads tab's first thread (main is the centre's, never stepped to).
    await app.keyboard.press("mod+shift+]");
    await app.waitUntil(() => threadRead(calls)?.threadId === RELEASE.id);
    await app.press("id:inspector-thread-back");
    await app.waitUntil(() => !app.shows("id:conv-thread-row"));

    await app.keyboard.press("mod+t");
    await app.waitFor("id:thread-new-title");
    expect(app.accessibility("id:thread-new")?.role).toBe("dialog");
    await app.type("id:thread-new-title", "Q4 plan");
    await app.submit("id:thread-new-title");
    await app.waitFor("id:conv-thread-row >> text:Q4 plan");
    const q4 = threadRead(calls).threadId;

    // The shortcuts work while a composer has the focus. The Threads tab lists main, Release notes, Draft budget, then
    // Q4 plan; each step opens that thread's tab.
    await app.waitFor(TAB_INPUT);
    await app.type(TAB_INPUT, "notes");
    await app.keyboard.press("mod+shift+[");
    await app.waitUntil(() => threadRead(calls)?.threadId === BUDGET.id);
    await app.keyboard.press("mod+shift+[");
    await app.waitUntil(() => threadRead(calls)?.threadId === RELEASE.id);
    await app.waitFor(TAB_INPUT);
    await app.type(TAB_INPUT, "draft");
    await app.keyboard.press("mod+shift+]");
    await app.waitUntil(() => threadRead(calls)?.threadId === BUDGET.id);
    await app.keyboard.press("mod+shift+]");
    await app.waitUntil(() => threadRead(calls)?.threadId === q4);

    await app.keyboard.press("mod+0");
    await app.waitFor("id:board-section");
    expect(lastView(calls)).toEqual({ botId: null, threadId: null });
  });
});

describe("Live thread status (#2751, DESIGN.md §27)", () => {
  test("a working thread's icon is a turning spinner, its todo progress shows as done/total, and reduced motion holds it still (§27)", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press("id:conv-bot-r");
    await app.waitFor("id:conv-row-sd-0");
    expect(app.layout("id:conv-row-sd-0-working") !== null).toBe(true);
    expect(app.shows("id:conv-row-sd-0 >> text:3/6")).toBe(true);
    // The asking thread has no plan and does not move.
    expect(app.layout("id:conv-row-sd-1-working") !== null).toBe(false);
    expect(app.shows("id:conv-row-sd-1-progress")).toBe(false);

    await app.press("id:conv-row-sd-0");
    await app.waitFor("id:conv-thread-row");
    expect(app.layout("id:conv-thread-working") !== null).toBe(true);
    expect(app.shows("id:conv-thread-row >> text:3/6")).toBe(true);
    expect(app.accessibility("id:conv-thread-status")?.label).toBe("Working · 2 approvals pending, 3 of 6 steps done");
    expect(app.layout("id:conv-activity-working") !== null).toBe(true);
    expect(app.shows("id:conv-activity-pill >> text:Working · Find sources · 3/6")).toBe(true);

    const still = await openApp([], { reducedMotion: true });
    await still.press("id:conv-bot-r");
    await still.waitFor("id:conv-row-sd-0");
    expect(still.layout("id:conv-row-sd-0-working") !== null).toBe(false);
    expect(still.shows("id:conv-row-sd-0 >> text:3/6")).toBe(true);
  });
});

describe("A thread's AI, fresh start and rename (#2856, ADR-057 D4, D9, ADR-064)", () => {
  const SHOP: ThreadSummary = {
    id: "owner:o1", botId: "w", origin: "owner", title: "Shop", state: "open", status: "working", approvals: [], at: 6,
    provider: "claude-sonnet", providerReason: "Fast enough for a price check",
    sessionReset: { turnId: "t2", reason: "retarget" },
  };
  const PROVIDERS = {
    deviceId: "dev", configuration: {}, exhausted: [],
    models: [{ id: "claude-sonnet", label: "Sonnet", brain: "claude", executor: true, keyProfile: false, effective: { status: "classified" } }],
  };

  function threadShell(calls: Call[]) {
    let title = SHOP.title;
    const summary = () => ({ ...SHOP, title });
    return {
      "byok-nsh-adapter": {
        "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
        "ByokShell.call": (method: string, params: any) => {
          calls.push({ method, params });
          if (method === "keys.list") return [];
          if (method === "settings.providers") return PROVIDERS;
          if (method === "effects.settings") {
            return {
              settings: {}, browserSessions: {}, desktopSession: null,
              threadPreviews: { [SHOP.id]: [{ id: "p1", kind: "browser", botId: "w", threadId: SHOP.id, turnId: "t2", tool: "open", target: "shop.example.com", ok: true, at: 1 }] },
            };
          }
          if (method === "thread.rename") {
            title = params.title;
            return null;
          }
          if (method === "board.view") {
            const base = { bots: [WRITER], roles: [], models: MODELS, groups: groups([summary()]), needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" };
            if (params.botId === null) return base;
            const thread = params.threadId === SHOP.id ? summary() : WRITER_MAIN;
            return {
              ...base, bot: { botId: "w", groups: groups([WRITER_MAIN, summary()]), threadProviders: [] },
              thread: { botId: "w", threadId: thread.id, thread, items: [], artifacts: [], cancellable: [], forwardTargets: [] },
            };
          }
          if (method === "bot.library") return { botId: params?.botId, threads: [] };
          if (method === "routine.list") return [];
          if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
          if (method === "activity.cards") return [];
          return null;
        },
      },
    };
  }

  test("the row and the thread's header name its AI, say it started over, link its browser steps, and Rename edits the title", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: threadShell(calls) });
    await app.waitFor("id:board-section");
    await app.keyboard.press("mod+alt+1");
    await app.waitFor(`id:thread-row-${SHOP.id}`);
    expect(app.shows("text:Sonnet works on it · Started over with another AI")).toBe(true);
    expect(app.accessibility(`id:thread-row-${SHOP.id}`)?.label).toContain("Sonnet works on it");

    await app.press(`id:thread-row-${SHOP.id}`);
    await app.waitFor("id:conv-thread-facts");
    expect(app.shows("text:Why: Fast enough for a price check")).toBe(false);
    await app.press("id:conv-thread-preview");
    await app.waitFor("id:effects-preview-p1");

    // Back on the Threads tab, the thread still shows, and Rename edits its title in place.
    await app.press("id:inspector-tab-threads");
    await app.waitFor("id:conv-thread-rename");
    await app.press("id:conv-thread-rename");
    await app.waitFor("id:conv-thread-title-input");
    await app.type("id:conv-thread-title-input", " prices");
    await app.press("id:conv-thread-rename-save");
    await app.waitFor("id:conv-thread-rename");
    expect(commands(calls, "thread.rename")).toEqual([{ threadId: SHOP.id, title: "Shop prices" }]);
  });
});
