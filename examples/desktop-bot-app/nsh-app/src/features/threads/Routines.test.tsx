import { describe, expect, open, test } from "nsh/test";
import type { BotAutonomyView } from "../../../../src/host/autonomy/view.ts";
import type { RoutineView } from "../../../../src/host/routines/view.ts";
import { mainThread } from "./testkit.ts";

type Call = { method: string; params: any };

const WRITER = {
  id: "writer", name: "Writer", role: "Writes", persona: "Short.", model: "claude", archived: false, state: "idle", pendingApprovals: 0,
  mainThreadId: "main:writer",
};
const READER = { ...WRITER, id: "reader", name: "Reader", mainThreadId: "main:reader" };
const NEXT = Date.UTC(2026, 11, 5, 9, 0);

function routine(overrides: Partial<RoutineView> = {}): RoutineView {
  return {
    id: "routine-1", botId: "writer", threadId: "routine:writer:routine-1", title: "Summarise the news", prompt: "Summarise the news",
    schedule: { minute: 0, hour: 9, daysOfWeek: ["wed", "mon"], tz: "UTC" }, lifecycle: "active", nextRunAt: NEXT, ...overrides,
  };
}

function profileShell(calls: Call[], routines: () => RoutineView[], autonomy: () => BotAutonomyView) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") {
          return { bots: [WRITER, READER], roles: [], models: [], groups: [], needsYou: 0, busy: false, ...(params?.botId ? mainThread(params.botId) : {}) };
        }
        if (method === "activity.cards") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "routine.list") return routines();
        if (method === "bot.autonomy") return autonomy();
        if (method === "channel.list") return [];
        return null;
      },
    },
  };
}

async function openBot(modules: ReturnType<typeof profileShell>, tab: "mod+alt+1" | "mod+alt+2") {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
  await app.waitFor("id:conv-bot-writer");
  await app.press("id:conv-bot-writer");
  await app.keyboard.press(tab);
  return app;
}

const lifecycles = (calls: Call[]) => calls.filter((entry) => entry.method === "routine.setLifecycle").map((entry) => entry.params.lifecycle);

describe("Threads › Routines and Suggested, and Edit Bot's Act on its own (#2713)", () => {
  test("Routines head the Threads tab; the switch pauses and resumes, ⋯ › End stops after a confirmation, a row opens its thread", async () => {
    const calls: Call[] = [];
    let lifecycle: RoutineView["lifecycle"] = "active";
    const shell = profileShell(calls, () => [routine({ lifecycle, nextRunAt: lifecycle === "paused" ? null : NEXT })],
      () => ({ autonomy: "auto", suggested: [] }));
    const call = shell["byok-nsh-adapter"]["ByokShell.call"];
    shell["byok-nsh-adapter"]["ByokShell.call"] = (method: string, params: any) => {
      if (method === "routine.setLifecycle" && params.lifecycle !== "completed") lifecycle = params.lifecycle;
      return call(method, params);
    };
    const app = await openBot(shell, "mod+alt+1");
    const row = "id:threads-routine-routine-1";
    await app.waitFor(row);
    expect(app.shows("id:threads-routines >> text:Routines")).toBe(true);
    expect(app.shows(`${row} >> text:Summarise the news`)).toBe(true);
    expect(app.shows(`${row} >> text:Mon & Wed at 9:00 AM (UTC)`)).toBe(true);
    expect(app.accessibility(`${row}-open`)?.label).toMatch(/^Summarise the news, Mon & Wed at 9:00 AM \(UTC\), Next run /);
    expect(app.accessibility(`${row}-active`)?.checked).toBe("true");
    expect(app.accessibility(`${row}-active`)?.label).toBe("Run “Summarise the news”");

    await app.press(`${row}-active`);
    await app.waitUntil(() => app.accessibility(`${row}-active`)?.checked === "false");
    expect(app.shows(`${row} >> text:/· Paused$/`)).toBe(true);
    await app.press(`${row}-active`);
    await app.waitUntil(() => app.accessibility(`${row}-active`)?.checked === "true");

    app.onDialog(() => "Cancel");
    await app.press(`${row}-more`);
    await app.press(`${row}-end`);
    app.onDialog(() => "End");
    await app.press(`${row}-more`);
    await app.press(`${row}-end`);
    await app.waitUntil(() => lifecycles(calls).includes("completed"));
    expect(lifecycles(calls)).toEqual(["paused", "active", "completed"]);

    await app.press(`${row}-open`);
    await app.waitUntil(() => calls.some((entry) => entry.method === "board.view" && entry.params.threadId === "routine:writer:routine-1"));
  });

  test("a routine that did not start last time is marked and says when; no routines is one muted line; Library reads none", async () => {
    const calls: Call[] = [];
    let routines = [routine({ lastError: { at: NEXT } })];
    const app = await openBot(profileShell(calls, () => routines, () => ({ autonomy: "auto", suggested: [] })), "mod+alt+1");
    await app.waitFor("id:threads-routine-routine-1-error-dot");
    const at = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(NEXT));
    expect(app.shows(`text:Didn’t start last time (${at})`)).toBe(true);
    expect(calls.some((entry) => entry.method === "routine.list")).toBe(true);

    routines = [];
    await app.keyboard.press("mod+alt+2");
    await app.waitFor("id:inspector-library");
    const reads = calls.filter((entry) => entry.method === "routine.list").length;
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("id:threads-routines-empty");
    expect(app.shows("id:threads-routines >> text:/^No scheduled routines/")).toBe(true);
    // No suggestions: the group is not drawn.
    expect(app.shows("id:threads-suggested")).toBe(false);
    expect(calls.filter((entry) => entry.method === "routine.list").length).toBeGreaterThan(reads);
  });

  test("an observing Bot's suggestions list under Routines; Act on its own is in the Bot's settings and saves at once", async () => {
    const calls: Call[] = [];
    let autonomy: BotAutonomyView["autonomy"] = "observe";
    const shell = profileShell(calls, () => [], () => ({
      autonomy,
      suggested: [
        { id: "w2", turnId: "t2", at: Date.now(), action: "open_thread", title: "Check sources" },
        { id: "w1", turnId: "t1", at: Date.now() - 1000, action: "create_routine", prompt: "Summarise the news\nShort", schedule: { minute: 30, hour: 8, tz: "UTC" } },
      ],
    }));
    const call = shell["byok-nsh-adapter"]["ByokShell.call"];
    shell["byok-nsh-adapter"]["ByokShell.call"] = (method: string, params: any) => {
      if (method === "bot.setAutonomy") autonomy = params.autonomy;
      return call(method, params);
    };
    const app = await openBot(shell, "mod+alt+1");
    await app.waitFor("id:threads-suggested-w2");
    expect(app.shows("id:threads-suggested-w2 >> text:Open the task “Check sources”")).toBe(true);
    expect(app.shows("id:threads-suggested-w1 >> text:Schedule “Summarise the news”: Every day at 8:30 AM (UTC)")).toBe(true);
    expect(app.layout("id:threads-routines")!.y).toBeLessThan(app.layout("id:threads-suggested")!.y);
    // The right panel holds no switch: the Bot's settings are Edit Bot's.
    expect(app.shows("id:inspector-autonomy-switch")).toBe(false);

    await app.press("id:inspector-tab-library");
    await app.press("id:inspector-edit-bot");
    await app.waitFor("id:bot-settings-autonomy-switch");
    await app.waitUntil(() => app.accessibility("id:bot-settings-autonomy-switch")?.checked === "false");
    expect(app.shows("text:/in the Threads tab\\.$/")).toBe(false);
    // Settings save as they change: the switch reaches the Host at once, with no Done.
    await app.press("id:bot-settings-autonomy-switch");
    expect(app.accessibility("id:bot-settings-autonomy-switch")?.checked).toBe("true");
    await app.waitUntil(() => calls.some((entry) => entry.method === "bot.setAutonomy"));
    expect(calls.filter((entry) => entry.method === "bot.setAutonomy").map((entry) => entry.params)).toEqual([{ botId: "writer", autonomy: "auto" }]);
    expect(calls.some((entry) => entry.method === "bot.save")).toBe(false);
  });
});
