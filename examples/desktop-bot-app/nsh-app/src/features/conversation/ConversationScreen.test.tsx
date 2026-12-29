import { describe, expect, open, test, type App } from "nsh/test";
import brand, { rolePreset } from "../../../../brand.config.ts";
import type { SkillsLibraryView, ToolsetView } from "../../../../src/bridge/domains/settings.ts";
import type { BoardView, BotMemory } from "../../../../src/host/conversation/types.ts";
import type { BotView, ConversationItem } from "../../../../src/host/conversation/view.ts";
import type { DeviceView, RuntimeView } from "../../../../src/host/settings/types.ts";
import { CHOICE, CLEAR_ALERTS, CONNECTION, MUTE_ALERTS, progress, READY, REMOVE, TEXT, widgetRow as fixtureRow } from "./genui/fixtures.ts";
import { bridge, createBridge } from "../../bridge.ts";
import { actOnItem } from "../../store.ts";
import { TEXT_SAVE_DELAY_MS } from "./BotSettingsPane.tsx";
import en from "../../../locales/en.json";
import { translations } from "./genui/translations.ts";
import { DARK_TOKENS, LIGHT_TOKENS } from "../../ui/resolved-tokens.fixture.ts";
import { mainThread } from "../threads/testkit.ts";

type Call = { method: string; params: any };

const FIRST_ROLE = brand.roles[0]!;
const FIRST_PRESET = rolePreset(FIRST_ROLE.id, "en");
const STARTER_ROLE = brand.roles.find((role) => rolePreset(role.id, "en").starters.length > 3) ?? FIRST_ROLE;
const STARTER_PRESET = rolePreset(STARTER_ROLE.id, "en");
const ROLES = [FIRST_ROLE];
const MODELS = [{ id: "zai-chat", label: "ZAI Chat", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: false, resources: true }];

function device(runtimes: readonly RuntimeView[]): DeviceView {
  return {
    paired: true,
    deviceId: "dev-1",
    lifecycle: { phase: "running", connection: "open" },
    activeTaskCount: 0,
    pendingTerminalCommits: 0,
    runtimes,
    clockSkew: { status: "unknown", reason: "not-observed" },
    doctor: { generatedAt: "2026-11-28T00:00:00.000Z", worst: "pass", checks: [] },
  };
}
const PI_READY: RuntimeView = { id: "pi", present: true, outcome: "available", version: "1.3.0", verdict: "allow" };

type LibrarySkill = SkillsLibraryView["skills"][number];
const SKILLS: SkillsLibraryView = {
  revision: "skills-r1",
  skills: [
    {
      id: "notes", source: { path: "/skills/notes" }, name: "notes", description: "", status: "verified", usedByBots: [],
      contentHash: `sha256:${"a".repeat(64)}` as Extract<LibrarySkill, { status: "verified" }>["contentHash"],
    },
    { id: "review", source: { path: "/skills/review" }, status: "missing", code: "path_not_found", message: "no such folder", usedByBots: [] },
    { id: "tables", source: { path: "/skills/tables" }, status: "invalid", code: "entry_missing", message: "no SKILL.md", usedByBots: [] },
  ],
};

function bot(id: string, overrides: Partial<BotView> = {}): BotView {
  return { id, name: `Bot ${id}`, role: "Writes", persona: "Short.", model: "zai-chat", archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${id}`, ...overrides };
}

function snapshot(
  bots: readonly BotView[],
  conversation?: { botId: string; items: readonly ConversationItem[]; cancellable?: readonly string[] },
  busy = false,
): BoardView {
  return {
    bots,
    roles: ROLES,
    models: MODELS,
    groups: [],
    needsYou: 0,
    topicNeedsYou: [], providerLabels: [],
    busy,
    deviceName: "Studio Mac",
    ...(conversation === undefined ? {} : mainThread(conversation.botId, conversation.items, conversation.cancellable)),
  };
}

const MEMORY: BotMemory = {
  resident: {
    byteCount: 100, limitBytes: 8192, overLimit: false, modifiedAt: "2026-12-07T10:00:00.000Z",
    text: "# Preferences\n\n- Likes short replies\n- Writes in English\n\n# Stocks\n\n- Watches AAPL\n",
  },
  notes: {
    count: 2, bytes: 30,
    files: [
      { name: "trips/tokyo.md", bytes: 20, modifiedAt: "2026-12-07T09:00:00.000Z" },
      { name: "ideas.md", bytes: 10, modifiedAt: "2026-12-06T09:00:00.000Z" },
    ],
  },
  schedule: { on: false, hour: 3, minute: 0, tz: "UTC" },
  lastDream: { outcome: "succeeded", reason: null, template: "cheap", fallback: false, report: null, at: "2026-11-27T19:00:00.000Z" },
  nextDream: null,
};

/**
 * A started shell whose Host runs; `view` answers `board.view`, `memory` `bot.memory`, `readDevice` `settings.device` (Pi ready
 * by default), `command` the other k8 methods (null by default).
 * Every bridge call lands in `calls`.
 */
function conversationShell(
  calls: Call[],
  view: (params: { botId: string | null }) => unknown,
  command: (method: string, params: any) => unknown = () => null,
  memory: (params: { botId: string; note?: string }) => unknown = () => MEMORY,
  readDevice: (params: any) => DeviceView = () => device([PI_READY]),
) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return view(params);
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return memory(params);
        if (method === "settings.device") return readDevice(params);
        if (method === "activity.cards") return [];
        if (method === "permissions.runWithoutAsking") return "off";
        return command(method, params);
      },
    },
  };
}

async function openConversation(modules: ReturnType<typeof conversationShell>, platform: "macos" | "windows" = "macos") {
  const app = await open("../../../App.tsx", { platform, width: 1280, height: 900, modules });
  // The window opens on All (DESIGN.md §23); with no Bot and no Pi key on first-run onboarding, which Find Bot leaves.
  await app.waitUntil(() => app.shows("id:board-section") || app.shows("id:onboarding-screen"));
  if (app.shows("id:onboarding-screen")) await app.keyboard.press("mod+f");
  await app.waitFor("id:board-section");
  return app;
}

const views = (calls: Call[]) => calls.filter((call) => call.method === "board.view");
const memories = (calls: Call[]) => calls.filter((call) => call.method === "bot.memory");

const WIDGETS = { w22: progress(1), "w22 rev 2": progress(2), w20: CHOICE, w19: CLEAR_ALERTS, w18: REMOVE, w17: CONNECTION, w23: MUTE_ALERTS } as const;

/** A gen-ui widget fixture as the Host's transcript row. */
const widgetRow = (name: keyof typeof WIDGETS): Extract<ConversationItem, { kind: "widget" }> => fixtureRow(WIDGETS[name]);

describe("ConversationScreen (#2461 Slice 4)", () => {
  test("one board.view serves the Bot list, Settings and Pi keys: switching never reads it again", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: conversationShell(calls, () => snapshot([bot("a")])),
    });
    await app.waitUntil(() => views(calls).length === 1);
    await app.waitFor("id:conv-bot-a");
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-agents");
    await app.press("id:settings-agents-pi");
    await app.waitFor("id:keys-screen");
    await app.press("id:settings-back");
    await app.waitFor("id:conv-bot-a");
    await app.keyboard.press("mod+alt+i");
    await app.waitFor("id:inspector");
    await app.wait(50);
    expect(views(calls)).toEqual([{ method: "board.view", params: { botId: null, threadId: null } }]);
  });

  test("switching Bots reads each Bot's conversation", async () => {
    const calls: Call[] = [];
    const bots = [bot("a", { state: "working" }), bot("b", { state: "waiting" })];
    const app = await openConversation(
      conversationShell(calls, (params) =>
        snapshot(
          bots,
          params.botId === null
            ? undefined
            : { botId: params.botId, items: [{ kind: "input", key: "e1", text: `Hello ${params.botId}`, at: 1, folded: false, forwardable: true, reactions: [] }] },
        ),
      ),
    );
    await app.waitFor("id:conv-bot-a");
    expect(app.shows("id:board-section")).toBe(true);
    expect(app.accessibility("id:conv-bot-a-state")?.label).toBe("Working");
    expect(app.accessibility("id:conv-bot-b-state")?.label).toBe("Waiting for you");

    await app.press("id:conv-bot-a");
    await app.waitFor("text:Hello a");
    expect(app.accessibility("id:conv-bot-a")?.selected).toBe(true);

    await app.press("id:conv-bot-b");
    await app.waitFor("text:Hello b");
    expect(app.shows("text:Hello a")).toBe(false);
    expect(app.accessibility("id:conv-bot-a")?.selected).toBe(false);
    expect(app.accessibility("id:conv-bot-b")?.selected).toBe(true);
    expect(views(calls).map((call) => call.params.botId)).toEqual([null, "a", "b"]);
  });

  test("a failed board.view keeps the last snapshot under an alert without the previous Bot's transcript, and Retry reads again", async () => {
    const calls: Call[] = [];
    let fail = false;
    const app = await openConversation(
      conversationShell(calls, (params) => {
        if (fail) {
          throw Object.assign(new Error("Host busy"), { code: "host_busy" });
        }
        return snapshot(
          [bot("a"), bot("b")],
          params.botId === null
            ? undefined
            : { botId: params.botId, items: [{ kind: "input", key: "e1", text: `Hello ${params.botId}`, at: 1, folded: false, forwardable: true, reactions: [] }] },
        );
      }),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:Hello a");
    fail = true;
    await app.press("id:conv-bot-b");
    await app.waitFor("id:conv-view-error");
    expect(app.accessibility("id:conv-view-error")?.role).toBe("alert");
    // The resource keeps Bot a's snapshot after the failure: the rail stays, Bot a's transcript does not show under b.
    expect(app.shows("id:conv-bot-a")).toBe(true);
    expect(app.shows("text:Hello a")).toBe(false);
    expect(app.shows("id:conv-composer-input")).toBe(false);

    fail = false;
    await app.press("id:conv-view-retry");
    await app.waitFor("id:conv-view-error", { state: "gone" });
    await app.waitFor("text:Hello b");
    expect(views(calls).map((call) => call.params.botId)).toEqual([null, "a", "b", "b"]);
  });

  test("a busy view is read again after BUSY_REREAD_MS and the streaming draft updates in place", async () => {
    const calls: Call[] = [];
    const drafts = ["Drafting **the", "Drafting **the answer**"];
    const app = await openConversation(
      conversationShell(calls, (params) => {
        if (params.botId === null) {
          return snapshot([bot("a", { state: "working" })], undefined, true);
        }
        const index = Math.min(views(calls).filter((call) => call.params.botId === "a").length - 1, drafts.length - 1);
        const streaming = index < drafts.length - 1;
        return snapshot(
          [bot("a", { state: streaming ? "working" : "idle" })],
          {
            botId: "a",
            cancellable: streaming ? ["t1"] : [],
            items: [
              { kind: "input", key: "e1", text: "Write it", at: 1, folded: false, forwardable: true, reactions: [] },
              { kind: "working", key: "tt1", turnId: "t1", draft: { text: drafts[index], state: "open" } },
            ],
          },
          streaming,
        );
      }),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-draft-t1");
    expect(app.texts().some((text) => text.includes("Drafting"))).toBe(true);
    expect(app.texts().some((text) => text.includes("answer"))).toBe(false);

    await app.waitUntil(() => app.texts().some((text) => text.includes("answer")), { timeout: 4000 });
    expect(views(calls).filter((call) => call.params.botId === "a").length).toBe(2);
    await app.wait(1700);
    expect(views(calls).filter((call) => call.params.botId === "a").length).toBe(2);
  });

  test("a cancelled Turn's row turns from the work card into Turn cancelled under the same key", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => {
        if (params.botId === null) return snapshot([bot("a", { state: "working" })]);
        const cancelled = calls.some((call) => call.method === "thread.cancel");
        return snapshot(
          [bot("a", { state: cancelled ? "idle" : "working" })],
          {
            botId: "a",
            cancellable: cancelled ? [] : ["t1"],
            items: [
              { kind: "input", key: "e1", text: "Write it", at: 1, folded: false, forwardable: true, reactions: [] },
              cancelled
                ? { kind: "ended", key: "tt1", folded: false, end: { turnId: "t1", conclusion: "cancelled" } }
                : { kind: "working", key: "tt1", turnId: "t1" },
            ],
          },
          !cancelled,
        );
      }),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:Working on it");
    await app.press("id:conv-send-stop");
    await app.waitFor("text:○ Stopped", { timeout: 4000 });
    expect(app.shows("text:Working on it")).toBe(false);
  });

  test("a widget row draws its card, and the rows after it still show", async () => {
    const app = await openConversation(
      conversationShell([], (params) =>
        params.botId === null
          ? snapshot([bot("a")])
          : snapshot([bot("a")], {
              botId: "a",
              items: [
                { kind: "input", key: "e1", text: "Show progress", at: 1, folded: false, forwardable: true, reactions: [] },
                widgetRow("w22"),
                { kind: "reply", key: "e2", text: "Done", at: 2, folded: false, forwardable: true },
              ],
            }),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:widget-w22");
    await app.waitFor("text:35% done");
    expect(app.texts()).toContain("Backfilling five years of daily bars");
    expect(app.shows("text:Done")).toBe(true);
  });

  test("a new rev replaces the widget card in place: same height and Y, and the row after it stays where it was", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => {
        if (params.botId === null) return snapshot([bot("a")], undefined, true);
        const first = views(calls).filter((call) => call.params.botId === "a").length === 1;
        return snapshot(
          [bot("a")],
          { botId: "a", items: [widgetRow(first ? "w22" : "w22 rev 2"), { kind: "reply", key: "e2", text: "Done", at: 2, folded: false, forwardable: true }] },
          first,
        );
      }),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:35% done");
    const card = app.layout("id:widget-w22");
    const next = app.layout("id:conv-row-e2");
    await app.waitFor("text:60% done", { timeout: 4000 });
    expect(app.texts()).not.toContain("35% done");
    expect(card === null || next === null).toBe(false);
    expect(app.layout("id:widget-w22")?.height).toBe(card!.height);
    expect(app.layout("id:widget-w22")?.y).toBe(card!.y);
    expect(app.layout("id:conv-row-e2")?.y).toBe(next!.y);
  });

  describe("one answer, one object (ADR-0090)", () => {
    const input = (key: string, text: string): ConversationItem => ({ kind: "input", key, text, at: 1, folded: false, forwardable: true, reactions: [] });
    const reply = (key: string, text: string): ConversationItem => ({ kind: "reply", key, text, at: 2, folded: false, forwardable: true });
    const brief: ConversationItem = { kind: "brief", key: "bt1", turnId: "t1", widgets: ["w22", "w17"], folded: false };
    const answered: readonly ConversationItem[] = [
      input("e1", "How is the backfill going?"),
      fixtureRow(progress(1), false, { as: "absorbed", in: "bt1" }),
      fixtureRow(CONNECTION, false, { as: "absorbed", in: "bt1" }),
      reply("e2", "Backfill is a third done and the source is connected."),
      brief,
    ];

    test("blocks a brief holds show only in it: the conversation has the reply and one chip, which opens them as one page", async () => {
      const app = await openConversation(conversationShell([], (params) =>
        params.botId === null ? snapshot([bot("a")]) : snapshot([bot("a")], { botId: "a", items: answered })));
      await app.press("id:conv-bot-a");
      await app.waitFor("id:brief-bt1");
      expect(app.count("id:widget-w22")).toBe(0);
      expect(app.count("id:widget-w17")).toBe(0);
      expect(app.shows("id:brief-bt1-open >> text:Backfill, Data connection")).toBe(true);
      expect(app.shows("id:brief-bt1-open >> text:This answer’s data · 2 blocks")).toBe(true);
      // Already there when the conversation mounted: it does not open by itself.
      expect(app.count("id:widget-inspector-panel")).toBe(0);
      await app.press("id:brief-bt1-open");
      await app.waitFor("id:widget-inspector-panel");
      await app.waitFor("text:35% done");
      expect(app.texts()).toContain("findata");
    });

    test("a running Turn's blocks wait behind its progress line, and its answer opens beside the conversation once it lands", async () => {
      const calls: Call[] = [];
      const app = await openConversation(conversationShell(calls, (params) => {
        if (params.botId === null) return snapshot([bot("a")], undefined, true);
        const first = views(calls).filter((call) => call.params.botId === "a").length === 1;
        return first
          ? snapshot([bot("a")], { botId: "a", items: [
            input("e1", "How is the backfill going?"),
            { kind: "working", key: "tt1", turnId: "t1", gathered: 2 },
            fixtureRow(progress(1), false, { as: "gathering" }),
            fixtureRow(CONNECTION, false, { as: "gathering" }),
          ] }, true)
          : snapshot([bot("a")], { botId: "a", items: answered });
      }));
      await app.press("id:conv-bot-a");
      await app.waitFor("id:conv-work-t1-gathered");
      expect(app.shows("text:2 data blocks so far — they show together when the answer is ready")).toBe(true);
      expect(app.count("id:widget-w22")).toBe(0);
      await app.waitFor("id:brief-bt1", { timeout: 4000 });
      await app.waitFor("id:widget-inspector-panel");
      expect(app.count("id:widget-w22")).toBe(0);
    });

    test("the one block of an answer shows inline, with no frame of fixed height", async () => {
      const app = await openConversation(conversationShell([], (params) =>
        params.botId === null ? snapshot([bot("a")]) : snapshot([bot("a")], { botId: "a", items: [
          input("e1", "Is the source connected?"),
          reply("e2", "Yes."),
          fixtureRow(CONNECTION, false, { as: "inline" }),
        ] })));
      await app.press("id:conv-bot-a");
      await app.waitFor("id:widget-w17");
      expect(app.texts()).toContain("Connected");
      expect(app.count("id:widget-w17-notice")).toBe(0);
      expect(app.shows("id:widget-w17-expand")).toBe(true);
    });

    test("a verified figure answers as a chip under the reply: its value, its move in arrow and words, its time; it opens its source", async () => {
      const figured = {
        ...fixtureRow(CONNECTION, false, { as: "figure" }),
        figure: {
          label: "Tencent",
          subject: { code: "0700.HK", name: "Tencent" },
          value: 128.4,
          kind: "per_share",
          currency: "HKD",
          asOf: "2026-12-05",
          change: { value: 2.35, kind: "percent" },
          source: "HKEX filings",
        },
      } as ConversationItem;
      const app = await openConversation(conversationShell([], (params) =>
        params.botId === null ? snapshot([bot("a")]) : snapshot([bot("a")], { botId: "a", items: [
          input("e1", "What is Tencent at?"),
          reply("e2", "Tencent closed higher."),
          figured,
        ] })));
      await app.press("id:conv-bot-a");
      await app.waitFor("id:figure-w17");
      expect(app.count("id:widget-w17")).toBe(0);
      expect(app.shows("id:figure-w17-open >> text:Tencent")).toBe(true);
      expect(app.shows("id:figure-w17-open >> text:128.4 HKD")).toBe(true);
      expect(app.shows("id:figure-w17-open >> text:▲ +2.35%")).toBe(true);
      expect(app.shows("id:figure-w17-open >> text:2026-12-05")).toBe(true);
      expect(app.shows("id:figure-w17-source >> text:Source: HKEX filings")).toBe(true);
      expect(app.shows("role:button[Tencent 128.4 HKD, up 2.35%, as of 2026-12-05. Open its source]")).toBe(true);
      await app.press("id:figure-w17-open >> role:button");
      await app.waitFor("id:widget-inspector-panel");
      expect(app.texts()).toContain("Connected");
    });

    test("a board's refresh leaves one update line; a pinned report stays first in the right panel, without ✕, until unpinned", async () => {
      const refreshed: readonly ConversationItem[] = [
        input("e1", "Review Harbourline's results."),
        reply("e2", "Here is the review."),
        { ...READY.item, folded: false } as ConversationItem,
        input("e3", "Refresh it."),
        reply("e4", "Refreshed to the latest close."),
        { kind: "update", key: "ut2", turnId: "t2", reports: [{ key: "r1", title: TEXT.title }], folded: false },
      ];
      const app = await openConversation(conversationShell(
        [],
        (params) => params.botId === null ? snapshot([bot("a")]) : snapshot([bot("a")], { botId: "a", items: refreshed }),
        (method) => (method === "thread.report" ? READY.read : null),
      ));
      await app.press("id:conv-bot-a");
      await app.waitFor("id:update-ut2-r1");
      expect(app.shows(`id:update-ut2-r1 >> text:Updated · ${TEXT.title}`)).toBe(true);
      await app.press("id:update-ut2-r1");
      await app.waitFor("id:report-pin");
      expect(app.shows("id:inspector-doc-r1")).toBe(true);
      expect(app.count("id:inspector-board-r1")).toBe(0);

      await app.press("id:report-pin");
      await app.waitFor("id:inspector-board-r1");
      expect(app.count("id:inspector-doc-r1")).toBe(0);
      expect(app.count("id:inspector-board-r1-close")).toBe(0);
      expect(app.shows(`role:tab[Board · ${TEXT.title}]`)).toBe(true);
      expect(app.shows("role:button[Unpin from board]")).toBe(true);

      await app.press("id:report-pin");
      await app.waitUntil(() => app.count("id:inspector-board-r1") === 0);
      expect(app.shows("id:inspector-doc-r1")).toBe(true);
      expect(app.shows("role:button[Pin to board]")).toBe(true);
    });

    test("replaces transitions on the same widget key switch reactively between figure chip and inline block without crashing", async () => {
      const calls: Call[] = [];
      const figure = { label: "Tencent", subject: { code: "0700.HK", name: "Tencent" }, value: 128.4, kind: "per_share" as const, currency: "HKD", asOf: "2026-12-05", change: { value: 2.35, kind: "percent" as const } };
      const figured = (rev: number) => ({ ...fixtureRow({ ...CONNECTION, rev }, false, { as: "figure" }), figure }) as ConversationItem;
      const inlined = (rev: number) => fixtureRow({ ...CONNECTION, rev }, false, { as: "inline" });
      const app = await openConversation(conversationShell(calls, (params) => {
        if (params.botId === null) return snapshot([bot("a")], undefined, true);
        const step = views(calls).filter((call) => call.params.botId === "a").length;
        if (step === 1) return snapshot([bot("a")], { botId: "a", items: [input("e1", "q"), reply("e2", "a"), figured(1)] }, true);
        if (step === 2) return snapshot([bot("a")], { botId: "a", items: [input("e1", "q"), reply("e2", "a"), inlined(2)] }, true);
        return snapshot([bot("a")], { botId: "a", items: [input("e1", "q"), reply("e2", "a"), figured(3)] }, false);
      }));
      await app.press("id:conv-bot-a");
      await app.waitFor("id:figure-w17");
      expect(app.count("id:widget-w17")).toBe(0);
      await app.waitFor("id:widget-w17", { timeout: 4000 });
      expect(app.count("id:figure-w17")).toBe(0);
      await app.waitFor("id:figure-w17", { timeout: 4000 });
      expect(app.count("id:widget-w17")).toBe(0);
    });

    test("below 1100 pt, a newly landed brief does not auto-open and its chip opens the right Sheet", async () => {
      const calls: Call[] = [];
      const app = await open("../../../App.tsx", {
        platform: "macos",
        width: 900,
        height: 900,
        modules: conversationShell(calls, (params) => {
          if (params.botId === null) return snapshot([bot("a")], undefined, true);
          const first = views(calls).filter((call) => call.params.botId === "a").length === 1;
          return first
            ? snapshot([bot("a")], { botId: "a", items: [
              input("e1", "How is the backfill going?"),
              { kind: "working", key: "tt1", turnId: "t1", gathered: 2 },
              fixtureRow(progress(1), false, { as: "gathering" }),
              fixtureRow(CONNECTION, false, { as: "gathering" }),
            ] }, true)
            : snapshot([bot("a")], { botId: "a", items: answered });
        }),
      });
      await app.waitUntil(() => app.shows("id:board-section") || app.shows("id:onboarding-screen"));
      if (app.shows("id:onboarding-screen")) await app.keyboard.press("mod+f");
      await app.waitFor("id:board-section");
      await app.press("id:conv-bot-a");
      await app.waitFor("id:brief-bt1", { timeout: 4000 });
      expect(app.count("id:widget-inspector-panel")).toBe(0);
      expect(app.count("id:widget-sheet-details")).toBe(0);
      await app.press("id:brief-bt1-open");
      await app.waitFor("id:widget-sheet-details");
    });

    test("the board caps pins at 3 reports and automatically prunes pins whose report disappears from the thread", async () => {
      const report = (key: `r${number}`, title: string): ConversationItem => ({
        ...READY.item,
        key,
        title,
        folded: false,
      }) as ConversationItem;
      const allFour = [report("r1", "First"), report("r2", "Second"), report("r3", "Third"), report("r4", "Fourth")];
      let dropSecond = false;
      const app = await openConversation(conversationShell(
        [],
        (params) => params.botId === null
          ? snapshot([bot("a"), bot("b")])
          : params.botId === "b"
            ? snapshot([bot("a"), bot("b")], { botId: "b", items: [] })
            : snapshot([bot("a"), bot("b")], { botId: "a", items: dropSecond ? allFour.filter((item) => item.key !== "r2") : allFour }),
        (method) => (method === "thread.report" ? READY.read : null),
      ));
      await app.press("id:conv-bot-a");
      await app.waitFor("id:report-r1-open");
      for (const key of ["r1", "r2", "r3"] as const) {
        await app.press(`id:report-${key}-open`);
        await app.waitFor("id:report-pin");
        await app.press("id:report-pin");
        await app.waitFor(`id:inspector-board-${key}`);
      }
      await app.press("id:report-r4-open");
      await app.waitFor("id:report-pin");
      await app.press("id:report-pin");
      await app.waitFor("id:report-pin-full");
      expect(app.shows("text:The board holds 3 reports. Unpin one first.")).toBe(true);
      expect(app.count("id:inspector-board-r4")).toBe(0);

      // Once r2 disappears from the Bot's thread, its stale pin is pruned and r4 can take the freed slot.
      dropSecond = true;
      await app.press("id:conv-bot-b");
      await app.press("id:conv-bot-a");
      await app.waitFor("id:report-r4-open");
      expect(app.count("id:inspector-board-r2")).toBe(0);
      await app.press("id:report-r4-open");
      await app.waitFor("id:report-pin");
      await app.press("id:report-pin");
      await app.waitFor("id:inspector-board-r4");
    });
  });

  describe("widget actions (ADR-053 D7.5)", () => {
    const MONTHLY = "id:a2ui-w20-c1-option-monthly";
    const SUBMIT = "id:a2ui-w20-c2-submit";
    const acts = (calls: Call[]) => calls.filter((call) => call.method === "thread.act");

    test("a choice sends through thread.act, keeps its selection and key after a transport failure, and its notice clears on success", async () => {
      const calls: Call[] = [];
      let refused = false;
      const app = await openConversation(
        conversationShell(
          calls,
          (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [widgetRow("w20")] }),
          (method) => {
            if (method !== "thread.act") return null;
            if (!refused) {
              refused = true;
              throw Object.assign(new Error("Host exited"), { code: "host_exited" });
            }
            return { turnId: "t9" };
          },
        ),
      );
      await app.press("id:conv-bot-a");
      await app.waitFor(MONTHLY);
      await app.press(MONTHLY);
      expect(app.accessibility(MONTHLY)?.selected).toBe(true);
      await app.press(SUBMIT);
      // The test transport replaces a thrown code, so the text is the generic refusal; the key stays for every such code.
      await app.waitUntil(() => app.texts().some((text) => text.startsWith("✕ ")));
      expect(app.accessibility(MONTHLY)?.selected).toBe(true);
      expect(app.enabled(SUBMIT)).toBe(true);

      await app.press(SUBMIT);
      await app.waitUntil(() => acts(calls).length === 2 && !app.texts().some((text) => text.startsWith("✕ ")));
      const [failed, retried] = acts(calls).map((call) => call.params);
      expect(failed).toEqual({ botId: "a", itemKey: "w20", action: "report.frequency", actionKey: failed.actionKey, values: { choice: "monthly" } });
      expect(typeof failed.actionKey === "string" && failed.actionKey.length > 0).toBe(true);
      expect(retried).toEqual(failed);
    });

    test("a destructive form submit asks in the transcript's one alert dialog, which a new snapshot keeps open, and Confirm sends", async () => {
      const calls: Call[] = [];
      // The snapshot with the new row is held until the dialog is open; the busy rereads before it change nothing.
      let released = false;
      const app = await openConversation(
        conversationShell(calls, (params) => {
          const items: ConversationItem[] = [widgetRow("w19")];
          if (released) items.push({ kind: "reply", key: "e2", text: "Still here", at: 2, folded: false, forwardable: true });
          return snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items }, true);
        }),
      );
      await app.press("id:conv-bot-a");
      await app.waitFor("id:a2ui-w19-c2-submit");
      await app.press("id:a2ui-w19-c2-submit");
      await app.waitFor("id:widget-confirmation");
      expect(app.count("id:widget-confirmation")).toBe(1);
      expect(app.shows("id:widget-confirmation >> text:Clear these alerts?")).toBe(true);
      expect(app.shows("id:widget-confirmation-cancel >> text:Keep")).toBe(true);
      expect(app.shows("text:Still here")).toBe(false);
      released = true;
      await app.waitFor("text:Still here", { timeout: 4000 });
      expect(app.shows("id:widget-confirmation")).toBe(true);
      expect(acts(calls)).toEqual([]);

      await app.press("id:widget-confirmation-submit");
      await app.waitUntil(() => acts(calls).length === 1);
      const [sent] = acts(calls).map((call) => call.params);
      expect(sent).toEqual({ botId: "a", itemKey: "w19", action: "alerts.clear", actionKey: sent.actionKey, values: { scope: "all" } });
      expect(app.shows("id:widget-confirmation")).toBe(false);
    });

    test("a destructive action from the card's Confirm still asks in the app's dialog, which sends it", async () => {
      const calls: Call[] = [];
      const app = await openConversation(
        conversationShell(calls, (params) =>
          snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [widgetRow("w18")] }),
        ),
      );
      await app.press("id:conv-bot-a");
      await app.waitFor("id:a2ui-w18-c1-confirm");
      await app.press("id:a2ui-w18-c1-confirm");
      await app.waitFor("id:widget-confirmation");
      expect(app.shows("id:widget-confirmation >> text:Remove HBLH?")).toBe(true);
      expect(app.shows("id:widget-confirmation-cancel >> text:Keep")).toBe(true);
      expect(acts(calls)).toEqual([]);

      await app.press("id:widget-confirmation-submit");
      await app.waitUntil(() => acts(calls).length === 1);
      const [sent] = acts(calls).map((call) => call.params);
      expect(sent).toEqual({ botId: "a", itemKey: "w18", action: "watchlist.remove", actionKey: sent.actionKey, values: {} });
      expect(app.shows("id:widget-confirmation")).toBe(false);
    });

    test("a confirm_action whose model set no destructive or confirm still asks first, in the app's own words", async () => {
      const calls: Call[] = [];
      const app = await openConversation(
        conversationShell(calls, (params) =>
          snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [widgetRow("w23")] }),
        ),
      );
      await app.press("id:conv-bot-a");
      await app.waitFor("id:a2ui-w23-c1-confirm");
      await app.press("id:a2ui-w23-c1-confirm");
      await app.waitFor("id:widget-confirmation");
      expect(app.shows(`id:widget-confirmation >> text:${translations.en["widget.confirm.title"]}`)).toBe(true);
      expect(app.shows(`id:widget-confirmation >> text:${translations.en["widget.confirm.body"].replace("%{action}", "Mute alerts")}`)).toBe(true);
      expect(app.shows("id:widget-confirmation-submit >> text:Mute alerts")).toBe(true);
      expect([LIGHT_TOKENS.primary, DARK_TOKENS.primary]).toContain(app.viewStyle("id:widget-confirmation-submit")?.backgroundColor);
      expect(acts(calls)).toEqual([]);

      await app.press("id:widget-confirmation-submit");
      await app.waitUntil(() => acts(calls).length === 1);
      const [sent] = acts(calls).map((call) => call.params);
      expect(sent).toEqual({ botId: "a", itemKey: "w23", action: "alerts.mute", actionKey: sent.actionKey, values: {} });
    });

    test("a widget whose stored record the Host could not restore shows that it can't be shown, and the rest of the thread stays", async () => {
      const calls: Call[] = [];
      const app = await openConversation(
        conversationShell(calls, (params) =>
          snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [{ ...widgetRow("w23"), surface: null }, widgetRow("w22")] }),
        ),
      );
      await app.press("id:conv-bot-a");
      await app.waitFor("id:widget-w23-unavailable");
      expect(app.shows(`text:${translations.en["widget.unavailable"]}`)).toBe(true);
      expect(app.shows("id:a2ui-w23-c1-confirm")).toBe(false);
      await app.waitFor("id:widget-w22");
    });

    // The request outlives the Transcript in the store. Only the disposed Transcript's cleanup clears it: the same
    // widget at the same rev is visible again on return, so a request left behind would reopen the dialog.
    test("disposing the transcript clears its confirmation request, so coming back shows no dialog", async () => {
      const calls: Call[] = [];
      const app = await openConversation(
        conversationShell(calls, (params) =>
          snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [widgetRow("w19")] }),
        ),
      );
      await app.press("id:conv-bot-a");
      await app.waitFor("id:a2ui-w19-c2-submit");
      await app.press("id:a2ui-w19-c2-submit");
      await app.waitFor("id:widget-confirmation");
      // The application menu's shortcuts work while a dialog covers the sidebar: Settings… leaves, Find Bot returns.
      await app.keyboard.press("mod+,");
      await app.waitUntil(() => !app.shows("id:widget-w19"));
      await app.keyboard.press("mod+f");
      await app.waitFor("id:widget-w19");
      await app.wait(50);
      expect(app.shows("id:widget-confirmation")).toBe(false);
      expect(acts(calls)).toEqual([]);
    });

    test("an accepted view folds the card to one Submitted line with no submit left, also after a failed call (ADR-0090)", async () => {
      let accepted = false;
      const app = await openConversation(
        conversationShell(
          [],
          (params) => {
            const item = accepted ? { ...widgetRow("w20"), acceptedActions: ["report.frequency"] } : widgetRow("w20");
            return snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [item] }, true);
          },
          (method) => {
            if (method === "thread.act") throw Object.assign(new Error("Host exited"), { code: "host_exited" });
            return null;
          },
        ),
      );
      await app.press("id:conv-bot-a");
      await app.waitFor(MONTHLY);
      await app.press(MONTHLY);
      await app.press(SUBMIT);
      await app.waitUntil(() => app.texts().some((text) => text.startsWith("✕ ")));
      expect(app.enabled(SUBMIT)).toBe(true);

      accepted = true;
      await app.waitUntil(() => app.count(SUBMIT) === 0, { timeout: 4000 });
      expect(app.shows("text:✓ Submitted · Report frequency")).toBe(true);
      expect(app.texts().some((text) => text.startsWith("✕ "))).toBe(false);
    });

    test("a kept key belongs to its action: another action of the item gets a new key, and a retry of the first reuses its own", async () => {
      const calls: Call[] = [];
      const originalCall = bridge.call;
      // The native-module test RPC replaces thrown error codes, so the store is driven through its bridge.
      bridge.call = createBridge(async (method, params) => {
        calls.push({ method, params });
        if (calls.length <= 2) throw Object.assign(new Error("Host exited"), { code: "host_exited" });
        return { turnId: "t1" };
      }).call;
      try {
        const first = { botId: "a", itemKey: "w901", action: "report.frequency", values: { choice: "monthly" } };
        await actOnItem(first);
        await actOnItem({ ...first, action: "report.frequency.2" });
        await actOnItem(first);
        const [a, b, retry] = calls.map((call) => call.params);
        expect(b).toEqual({ ...a, action: "report.frequency.2", actionKey: b.actionKey });
        expect(b.actionKey === a.actionKey).toBe(false);
        expect(retry).toEqual(a);
      } finally {
        bridge.call = originalCall;
      }
    });

    test("another action's success keeps the first action's key for its retry", async () => {
      const calls: Call[] = [];
      const originalCall = bridge.call;
      let refused = false;
      bridge.call = createBridge(async (method, params: any) => {
        calls.push({ method, params });
        if (params.action === "report.frequency" && !refused) {
          refused = true;
          throw Object.assign(new Error("Host exited"), { code: "host_exited" });
        }
        return { turnId: "t1" };
      }).call;
      try {
        const first = { botId: "a", itemKey: "w902", action: "report.frequency", values: { choice: "monthly" } };
        await actOnItem(first);
        await actOnItem({ ...first, action: "report.frequency.2" });
        await actOnItem(first);
        const [refusedA, retriedA] = calls.map((call) => call.params).filter((params) => params.action === "report.frequency");
        const [acceptedB] = calls.map((call) => call.params).filter((params) => params.action === "report.frequency.2");
        expect(acceptedB.actionKey === refusedA.actionKey).toBe(false);
        expect(retriedA).toEqual(refusedA);
      } finally {
        bridge.call = originalCall;
      }
    });

    test("Expand opens the Data panel in the inspector, Close closes it, and it closes for good when its widget leaves", async () => {
      const calls: Call[] = [];
      let present = true;
      const app = await openConversation(
        conversationShell(calls, (params) =>
          snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: present ? [widgetRow("w17")] : [] }, true),
        ),
      );
      const panel = "role:table[Data connection]";
      await app.press("id:conv-bot-a");
      await app.waitFor("id:widget-w17");
      await app.press("label:Expand Data connection");
      expect(app.shows(panel)).toBe(true);
      // At 1280 pt the panel is in the inspector (#2702 D11); widgets.test.tsx covers the Sheet of a narrower window.
      await app.press("id:widget-inspector-close");
      expect(app.shows(panel)).toBe(false);
      // The focus is back on the Expand button, so Return presses it.
      await app.keyboard.press("enter");
      expect(app.shows(panel)).toBe(true);

      present = false;
      await app.waitUntil(() => !app.shows(panel), { timeout: 4000 });
      expect(app.shows("id:widget-w17")).toBe(false);
      present = true;
      await app.waitFor("id:widget-w17", { timeout: 4000 });
      expect(app.shows(panel)).toBe(false);
    });
  });

  test("a question row that the Host replaces with another question starts with an empty answer", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => {
        if (params.botId === null) return snapshot([bot("a", { state: "waiting" })], undefined, true);
        const first = views(calls).filter((call) => call.params.botId === "a").length === 1;
        return snapshot(
          [bot("a", { state: "waiting" })],
          {
            botId: "a",
            items: [
              first
                ? { kind: "question", key: "qq1", id: "q1", question: { question: "Audience?", answerKind: "text" } }
                : { kind: "question", key: "qq2", id: "q2", question: { question: "Deadline?", answerKind: "text" } },
            ],
          },
          first,
        );
      }),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:Audience?");
    await app.type("id:conv-answer-q1", "Engineers");
    await app.waitFor("text:Deadline?", { timeout: 4000 });
    expect(app.value("id:conv-answer-q2")).toBe("");
    expect(app.enabled("id:conv-answer-q2-submit")).toBe(false);
  });

  test("a failed send keeps its action id for a retry of the same text; edited text starts a new one", async () => {
    const calls: Call[] = [];
    let sends = 0;
    const app = await openConversation(
      conversationShell(
        calls,
        (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] }),
        (method) => {
          if (method === "thread.send") {
            sends += 1;
            if (sends === 1) throw Object.assign(new Error("Host restarting"), { code: "host_exited" });
            return { turnId: `t${sends}` };
          }
          return null;
        },
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-composer-input");
    await app.type("id:conv-composer-input", "Hi there");
    await app.submit("id:conv-composer-input");
    await app.waitFor("id:conv-composer-error");
    expect(app.value("id:conv-composer-input")).toBe("Hi there");

    await app.press("id:conv-send-stop");
    await app.waitUntil(() => app.value("id:conv-composer-input") === "");
    await app.type("id:conv-composer-input", "Next");
    await app.submit("id:conv-composer-input");
    await app.waitUntil(() => app.value("id:conv-composer-input") === "");

    const sent = calls.filter((call) => call.method === "thread.send").map((call) => call.params);
    expect(sent.length).toBe(3);
    expect(sent[0].text).toBe("Hi there");
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2].text).toBe("Next");
    expect(sent[2].actionId === sent[0].actionId).toBe(false);
    expect(sent.every((params) => params.botId === "a")).toBe(true);
  });

  test("the last reply's next messages are listed; a press sends one as it stands, keeps the draft and takes the list away", async () => {
    const calls: Call[] = [];
    let sends = 0;
    const suggestions = ["Compare it with AMD", "Open the filing"];
    const items: ConversationItem[] = [
      { kind: "reply", key: "e2", text: "Revenue rose 62%.", at: 2, folded: false, forwardable: true, suggestions },
    ];
    const app = await openConversation(
      conversationShell(
        calls,
        (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items }),
        (method) => {
          if (method !== "thread.send") return null;
          sends += 1;
          if (sends === 1) throw Object.assign(new Error("Host restarting"), { code: "host_exited" });
          return { turnId: "t1" };
        },
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-suggestion-1");
    for (const suggestion of suggestions) expect(app.shows(`text:${suggestion}`)).toBe(true);
    expect(app.shows("id:conv-suggestion-2")).toBe(false);
    await app.type("id:conv-composer-input", "My own words");

    // A failed send says so and leaves the list, so the same press tries the same command again.
    await app.press("id:conv-suggestion-1");
    await app.waitFor("id:conv-composer-error");
    await app.waitUntil(() => app.enabled("id:conv-suggestion-1"));
    await app.press("id:conv-suggestion-1");
    await app.waitUntil(() => !app.shows("id:conv-suggestions"));

    const sent = calls.filter((call) => call.method === "thread.send").map((call) => call.params);
    expect(sent.length).toBe(2);
    expect(sent[0]).toMatchObject({ botId: "a", threadId: "main:a", text: "Open the filing" });
    expect(sent[1]).toEqual(sent[0]);
    expect(app.value("id:conv-composer-input")).toBe("My own words");
  });

  test("next messages are offered under a reply's own report, but not once a later row asks something or a Turn runs", async () => {
    const reply: ConversationItem = {
      kind: "reply", key: "e2", text: "Revenue rose 62%.", at: 2, folded: false, forwardable: true, suggestions: ["Compare it with AMD"],
    };
    const report: ConversationItem = { ...READY.item, folded: false };
    const question: ConversationItem = { kind: "question", key: "qq1", id: "q1", question: { question: "Audience?", answerKind: "text" } };
    const threads: Record<string, { items: ConversationItem[]; cancellable?: string[] }> = {
      a: { items: [reply, report] },
      b: { items: [reply, question] },
      c: { items: [reply], cancellable: ["t2"] },
    };
    const app = await openConversation(
      conversationShell([], (params) =>
        snapshot([bot("a"), bot("b"), bot("c")], params.botId === null ? undefined : { botId: params.botId, ...threads[params.botId]! })),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-suggestion-0");
    await app.press("id:conv-bot-b");
    await app.waitFor("text:Audience?");
    expect(app.shows("id:conv-suggestions")).toBe(false);
    await app.press("id:conv-bot-c");
    await app.waitUntil(() => app.accessibility("id:conv-send-stop")?.label === "Stop");
    expect(app.shows("id:conv-suggestions")).toBe(false);
  });

  test("text typed during a slow send stays in the field; the sent text goes out once", async () => {
    const calls: Call[] = [];
    let typingWhileSending: Promise<void> | undefined;
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      // A manual clock lets the input steps settle while the send is still in flight.
      clock: {},
      modules: conversationShell(
        calls,
        (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] }),
        async (method) => {
          if (method === "thread.send") {
            // Type before replying, even when waitUntil is the step serving this call.
            typingWhileSending = app.clear("id:conv-composer-input")
              .then(() => app.type("id:conv-composer-input", "Second"));
            await typingWhileSending;
            return { turnId: "t1" };
          }
          return null;
        },
      ),
    });
    await app.waitFor("id:conv-bot-a");
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-composer-input");
    await app.type("id:conv-composer-input", "First");
    await app.submit("id:conv-composer-input");
    await app.waitUntil(() => typingWhileSending !== undefined);
    // NSH sends handler errors to the app, so also await the input steps in the test.
    await typingWhileSending;
    await app.waitUntil(() => app.accessibility("id:conv-send-stop")?.busy === false);
    expect(app.value("id:conv-composer-input")).toBe("Second");
    const sent = calls.filter((call) => call.method === "thread.send").map((call) => call.params);
    expect(sent.map((params) => params.text)).toEqual(["First"]);
  });

  test("Stop cancels the oldest open Turn, a failed clear from the More menu keeps its action id for the retry across a Bot switch, and the composer locks for an archived Bot", async () => {
    const calls: Call[] = [];
    let clears = 0;
    const app = await openConversation(
      conversationShell(
        calls,
        (params) => {
          const bots = [bot("a", { state: "working" }), bot("z", { archived: true, state: "archived" })];
          if (params.botId === "a") return snapshot(bots, { botId: "a", items: [], cancellable: ["t1", "t2"] });
          if (params.botId === "z") return snapshot(bots, { botId: "z", items: [] });
          return snapshot(bots);
        },
        (method) => {
          if (method === "thread.clear") {
            clears += 1;
            if (clears === 1) throw Object.assign(new Error("Host restarting"), { code: "host_exited" });
          }
          return null;
        },
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitUntil(() => app.accessibility("id:conv-send-stop")?.label === "Stop");
    await app.press("id:conv-send-stop");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.cancel"));
    expect(calls.find((call) => call.method === "thread.cancel")?.params).toEqual({ turnId: "t1" });
    expect(app.shows("text:Clear context")).toBe(false);

    const clearCalls = () => calls.filter((call) => call.method === "thread.clear").map((call) => call.params);
    const clearFromMenu = async () => {
      await app.press("id:conv-more");
      await app.waitUntil(() => app.enabled("id:conv-more-clear"));
      await app.press("id:conv-more-clear");
    };
    await clearFromMenu();
    await app.waitFor("id:conv-header-error");
    // A Bot switch mounts a new composer; the store still holds the unconfirmed clear's action id for Bot a.
    await app.press("id:conv-bot-z");
    await app.waitFor("id:conv-archived");
    await app.press("id:conv-bot-a");
    await clearFromMenu();
    await app.waitUntil(() => clearCalls().length === 2);
    await clearFromMenu();
    await app.waitUntil(() => clearCalls().length === 3);
    const [failed, retried, next] = clearCalls();
    expect(failed.botId).toBe("a");
    expect(retried).toEqual(failed);
    expect(next.actionId === failed.actionId).toBe(false);

    await app.press("id:conv-bot-z");
    await app.waitFor("id:conv-archived");
    expect(app.enabled("id:conv-composer-input")).toBe(false);
    expect(app.enabled("id:conv-send-stop")).toBe(false);
    await app.press("id:conv-more");
    expect(app.enabled("id:conv-edit-profile")).toBe(false);
    expect(app.enabled("id:conv-more-clear")).toBe(false);
    expect(app.enabled("id:conv-more-archive")).toBe(false);
    await app.keyboard.press("escape");
  });

  test("the busy reread stops when the Bots are left for Settings and resumes on return", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) =>
        snapshot([bot("a", { state: "working" })], params.botId === null ? undefined : { botId: "a", items: [] }, true),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitUntil(() => views(calls).length === 2);
    await app.keyboard.press("mod+,");
    await app.wait(1700);
    expect(views(calls).length).toBe(2);

    await app.press("id:settings-back");
    await app.waitUntil(() => views(calls).length === 3, { timeout: 4000 });
    expect(views(calls).map((call) => call.params.botId)).toEqual([null, "a", "a"]);
  });

  test("questions take a single-choice or a text answer through thread.act", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) =>
        snapshot(
          [bot("a", { state: "waiting" })],
          params.botId === null
            ? undefined
            : {
                botId: "a",
                items: [
                  {
                    kind: "question",
                    key: "qq1",
                    id: "q1",
                    question: { question: "Which tone?", answerKind: "single_choice", options: [{ id: "warm", label: "Warm" }, { id: "dry", label: "Dry" }], recommended: "warm", undoable: true },
                  },
                  { kind: "question", key: "qq2", id: "q2", question: { question: "Audience?", answerKind: "text" } },
                  { kind: "question", key: "qq3", id: "q3", question: { question: "Done?", answerKind: "text" }, answer: "yes" },
                ],
              },
        ),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:Which tone?");
    expect(app.shows("text:Answered: yes")).toBe(true);
    await app.press("id:conv-answer-q1-dry");
    await app.type("id:conv-answer-q2", "Engineers");
    await app.press("id:conv-answer-q2-submit");
    const acts = () => calls.filter((call) => call.method === "thread.act");
    await app.waitUntil(() => acts().length === 2);
    const [choice, text] = acts().map((call) => call.params);
    expect(choice).toEqual({ botId: "a", itemKey: "qq1", action: "answer", actionKey: choice.actionKey, values: { answer: "dry" } });
    expect(text).toEqual({ botId: "a", itemKey: "qq2", action: "answer", actionKey: text.actionKey, values: { answer: "Engineers" } });
    expect([choice, text].every(({ actionKey }) => typeof actionKey === "string" && actionKey.length > 0)).toBe(true);
  });

  test("an answer retry keeps its key after a transport failure and clears the draft on success", async () => {
    const calls: Call[] = [];
    let refused = false;
    const bots = [bot("a", { state: "waiting" })];
    const question: ConversationItem = { kind: "question", key: "qq1", id: "q1", question: { question: "Audience?", answerKind: "text" } };
    const app = await openConversation(
      conversationShell(
        calls,
        (params) => snapshot(bots, params.botId === null ? undefined : { botId: "a", items: [question] }),
        (method) => {
          if (method === "thread.act" && !refused) {
            refused = true;
            throw Object.assign(new Error("Host exited"), { code: "host_exited" });
          }
          return null;
        },
      ),
    );
    const acts = () => calls.filter((call) => call.method === "thread.act");
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-answer-q1");
    await app.type("id:conv-answer-q1", "Engineers");
    await app.press("id:conv-answer-q1-submit");
    await app.waitFor("id:conv-answer-q1-error");

    await app.keyboard.press("mod+,");
    await app.press("id:settings-back");
    await app.waitFor("id:conv-answer-q1-error");
    expect(app.value("id:conv-answer-q1")).toBe("Engineers");
    await app.press("id:conv-answer-q1-submit");
    await app.waitUntil(() => app.value("id:conv-answer-q1") === "");
    expect(acts().length).toBe(2);
    expect(acts()[1]!.params).toEqual(acts()[0]!.params);
  });

  test("an answer retry starts a new key after invalid_params", async () => {
    const calls: Call[] = [];
    const originalCall = bridge.call;
    // The native-module test RPC replaces thrown error codes with ERR_NSH_HOST_ERROR.
    bridge.call = createBridge(async (method, params) => {
      calls.push({ method, params });
      if (calls.length === 1) {
        throw Object.assign(new Error("Invalid answer"), { code: "invalid_params" });
      }
      return null;
    }).call;
    try {
      const action = { botId: "a", itemKey: "qq1", action: "answer", values: { answer: "Engineers" } };
      await actOnItem(action);
      await actOnItem(action);
      const [refused, accepted] = calls.map((call) => call.params);
      expect(accepted).toEqual({ ...refused, actionKey: accepted.actionKey });
      expect(accepted.actionKey === refused.actionKey).toBe(false);
    } finally {
      bridge.call = originalCall;
    }
  });

  test("New Bot opens an empty sheet; Start from fills role and persona; it saves under one id across a retry, then selects the new Bot", async () => {
    const calls: Call[] = [];
    let saves = 0;
    const app = await openConversation(
      conversationShell(
        calls,
        (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] }),
        (method) => {
          if (method === "bot.save") {
            saves += 1;
            if (saves === 1) throw Object.assign(new Error("Host restarting"), { code: "host_exited" });
          }
          return null;
        },
      ),
    );
    await app.waitFor("id:conv-new-bot");
    await app.press("id:conv-new-bot");
    await app.waitFor("id:conv-profile");
    expect(app.accessibility("id:conv-profile")?.role).toBe("dialog");
    expect(app.shows("text:New Bot")).toBe(true);
    // An empty persona shows its placeholder, never a stringified object.
    expect(app.value("id:conv-profile-name")).toBe("");
    expect(app.value("id:conv-profile-persona")).toBe("");
    expect(app.shows("text:How it works and talks")).toBe(true);
    expect(app.texts().join(" ")).not.toContain("[object Object]");
    expect(app.shows("id:conv-profile-later")).toBe(false);
    expect(app.shows("id:conv-profile-archive")).toBe(false);
    await app.waitFor("text:Pi › Default model · ? not checked");
    expect(app.accessibility("id:conv-profile-save")?.disabled).toBe(true);

    await app.press("id:conv-profile-start");
    await app.press(`label:${FIRST_PRESET.label}`);
    expect(app.value("id:conv-profile-role")).toBe(FIRST_PRESET.role);
    expect(app.value("id:conv-profile-persona")).toBe(FIRST_PRESET.persona);
    // Back to Custom clears the untouched preset text.
    await app.press("id:conv-profile-start");
    await app.press("label:Custom");
    expect(app.value("id:conv-profile-role")).toBe("");
    await app.press("id:conv-profile-start");
    await app.press(`label:${FIRST_PRESET.label}`);
    await app.type("id:conv-profile-name", FIRST_PRESET.label);
    await app.press("id:conv-profile-save");
    await app.waitFor("id:conv-profile-error");
    await app.press("id:conv-profile-save");
    await app.waitFor("id:conv-profile", { state: "gone" });

    const saved = calls.filter((call) => call.method === "bot.save").map((call) => call.params);
    expect(saved.length).toBe(2);
    expect(saved[1]).toEqual(saved[0]);
    expect(saved[0]).toMatchObject({
      name: FIRST_PRESET.label,
      role: FIRST_PRESET.role,
      persona: FIRST_PRESET.persona,
      model: "zai-chat",
      preset: FIRST_ROLE.id,
      autonomy: "auto",
    });
    await app.waitUntil(() => views(calls).some((call) => call.params.botId === saved[0].id));

    // A Bot created from Custom (even after picking a preset and switching back) carries no preset (#2983).
    await app.press("id:conv-new-bot");
    await app.waitFor("id:conv-profile");
    await app.waitFor("text:Pi › Default model · ? not checked");
    await app.press("id:conv-profile-start");
    await app.press(`label:${FIRST_PRESET.label}`);
    await app.press("id:conv-profile-start");
    await app.press("label:Custom");
    await app.type("id:conv-profile-name", "Helper");
    await app.type("id:conv-profile-role", "Helps out");
    await app.press("id:conv-profile-save");
    await app.waitFor("id:conv-profile", { state: "gone" });
    const customSaved = calls.filter((call) => call.method === "bot.save").at(-1)!.params;
    expect(customSaved).toMatchObject({ name: "Helper", role: "Helps out", model: "zai-chat" });
    expect("preset" in customSaved).toBe(false);
  });

  test("Persona is optional: an emptied persona saves once typing rests, and the field is not marked required (#2704)", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] })),
    );
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.waitFor("id:bot-settings");
    expect(app.value("id:bot-settings-persona")).toBe("Short.");
    await app.clear("id:bot-settings-persona");
    expect(app.value("id:bot-settings-persona")).toBe("");
    expect(app.shows(`text:${en["botSettings.required"]}`)).toBe(false);
    // Typing rests before it is saved.
    expect(calls.some((call) => call.method === "bot.save")).toBe(false);
    await app.waitUntil(() => calls.some((call) => call.method === "bot.save"));
    const saved = calls.filter((call) => call.method === "bot.save").map((call) => call.params);
    expect(saved).toEqual([{ id: "a", name: "Bot a", role: "Writes", persona: "", model: "zai-chat" }]);
    await app.waitFor("id:bot-settings-state >> text:Saved.");
  });

  test("Archive asks first: Escape and Keep Bot keep it, Archive permanently archives it and closes its settings", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] })),
    );
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-archive");
    await app.waitFor("id:bot-settings-archive-dialog");
    expect(app.accessibility("id:bot-settings-archive-dialog")?.role).toBe("alertdialog");
    await app.keyboard.press("escape");
    await app.waitFor("id:bot-settings-archive-dialog", { state: "gone" });

    await app.press("id:bot-settings-archive");
    await app.press("id:bot-settings-archive-keep");
    await app.waitFor("id:bot-settings-archive-dialog", { state: "gone" });
    expect(calls.some((call) => call.method === "bot.archive")).toBe(false);

    await app.press("id:bot-settings-archive");
    await app.press("id:bot-settings-archive-confirm");
    await app.waitFor("id:bot-settings", { state: "gone" });
    expect(calls.filter((call) => call.method === "bot.archive").map((call) => call.params)).toEqual([{ id: "a" }]);
  });

  test("Archive alertdialog focuses Keep initially and returns focus to Archive… on Enter and Escape", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] })),
    );
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-archive");
    await app.waitFor("id:bot-settings-archive-dialog");

    await app.keyboard.press("enter");
    await app.waitFor("id:bot-settings-archive-dialog", { state: "gone" });
    expect(calls.some((call) => call.method === "bot.archive")).toBe(false);

    await app.keyboard.press("enter");
    await app.waitFor("id:bot-settings-archive-dialog");
    await app.keyboard.press("escape");
    await app.waitFor("id:bot-settings-archive-dialog", { state: "gone" });

    await app.keyboard.press("enter");
    await app.waitFor("id:bot-settings-archive-dialog");
  });

  test("folded history opens per Bot and stays open across Bot switches", async () => {
    const calls: Call[] = [];
    const items = (botId: string): ConversationItem[] => [
      { kind: "input", key: "e1", text: `Old ${botId}`, at: 1, folded: true, forwardable: true, reactions: [] },
      { kind: "clear", key: "e2", at: 2 },
      { kind: "input", key: "e3", text: `New ${botId}`, at: 3, folded: false, forwardable: true, reactions: [] },
    ];
    const app = await openConversation(
      conversationShell(calls, (params) =>
        snapshot([bot("a"), bot("b")], params.botId === null ? undefined : { botId: params.botId, items: items(params.botId) }),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:New a");
    expect(app.shows("text:Old a")).toBe(false);
    await app.press("text:Show earlier messages (1)");
    await app.waitFor("text:Old a");

    await app.press("id:conv-bot-b");
    await app.waitFor("text:New b");
    expect(app.shows("text:Old b")).toBe(false);
    expect(app.shows("text:Show earlier messages (1)")).toBe(true);

    await app.press("id:conv-bot-a");
    await app.waitFor("text:New a");
    expect(app.shows("text:Old a")).toBe(true);
    expect(app.shows("text:Hide earlier messages (1)")).toBe(true);
  });

  test("a Bot that leaves the snapshot drops its unfolded history", async () => {
    const calls: Call[] = [];
    let dropA = false;
    const items = (botId: string): ConversationItem[] => [
      { kind: "input", key: "e1", text: `Old ${botId}`, at: 1, folded: true, forwardable: true, reactions: [] },
      { kind: "clear", key: "e2", at: 2 },
      { kind: "input", key: "e3", text: `New ${botId}`, at: 3, folded: false, forwardable: true, reactions: [] },
    ];
    const app = await openConversation(
      conversationShell(calls, (params) => {
        const conversation = params.botId === null ? undefined : { botId: params.botId, items: items(params.botId) };
        if (dropA) {
          // One read without Bot a; `busy` brings the next read, which lists it again.
          dropA = false;
          return snapshot([bot("b")], conversation, true);
        }
        return snapshot([bot("a"), bot("b")], conversation);
      }),
    );
    await app.press("id:conv-bot-a");
    await app.press("text:Show earlier messages (1)");
    await app.waitFor("text:Old a");

    dropA = true;
    await app.press("id:conv-bot-b");
    await app.waitFor("id:conv-bot-a", { state: "gone" });
    await app.waitFor("id:conv-bot-a");
    await app.press("id:conv-bot-a");
    await app.waitFor("text:New a");
    expect(app.shows("text:Old a")).toBe(false);
    expect(app.shows("text:Show earlier messages (1)")).toBe(true);
  });


  test("a reply's link goes only through the links.ts allowlist (the brand allows no origin)", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) =>
        snapshot(
          [bot("a")],
          params.botId === null
            ? undefined
            : { botId: "a", items: [{ kind: "reply", key: "e1", text: "[guide](https://example.org/docs)", at: 1, folded: false, forwardable: true }] },
        ),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:guide");
    await app.press("text:guide");
    await app.wait(20);
    expect(app.openedUrls()).toEqual([]);
  });

  test("Windows composer keeps CJK text", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] })),
      "windows",
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-composer-input");
    await app.type("id:conv-composer-input", "你好，机器人");
    expect(app.value("id:conv-composer-input")).toBe("你好，机器人");
  });
  describe("voice input (ADR-0074)", () => {
    const SPEECH = "nsh-extra/speech";
    async function voiceChat(calls: Call[], platform: "macos" | "windows" = "macos") {
      const app = await openConversation(
        conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] })),
        platform,
      );
      await app.press("id:conv-bot-a");
      await app.waitFor("id:conv-voice-start");
      return app;
    }

    test("what is heard goes in after the draft as it is recognized; Done keeps it and nothing is sent", async () => {
      const calls: Call[] = [];
      const app = await voiceChat(calls);
      await app.type("id:conv-composer-input", "Check");
      await app.press("id:conv-voice-start");
      await app.waitFor("id:conv-voice-bar");
      expect(app.shows("id:conv-send-stop")).toBe(false);
      await app.fake(SPEECH, "hear", ["the weather"]);
      await app.waitUntil(() => app.value("id:conv-composer-input") === "Check the weather");
      await app.fake(SPEECH, "hear", ["the weather in Tokyo"]);
      await app.waitUntil(() => app.value("id:conv-composer-input") === "Check the weather in Tokyo");
      await app.press("id:conv-voice-done");
      await app.waitUntil(() => !app.shows("id:conv-voice-bar"));
      expect(app.value("id:conv-composer-input")).toBe("Check the weather in Tokyo");
      expect(app.shows("id:conv-voice-problem")).toBe(false);
      expect(calls.some((call) => call.method === "thread.send")).toBe(false);
      // The system's language: the app asks for none.
      expect(await app.fake(SPEECH, "requests")).toEqual([{ lang: null, interim: true }]);
    });

    test("Chinese joins without a space, and Return ends listening instead of sending", async () => {
      const calls: Call[] = [];
      const app = await voiceChat(calls);
      await app.type("id:conv-composer-input", "帮我看看");
      await app.press("id:conv-voice-start");
      await app.fake(SPEECH, "hear", ["这周的美股"]);
      await app.waitUntil(() => app.value("id:conv-composer-input") === "帮我看看这周的美股");
      await app.submit("id:conv-composer-input");
      await app.waitUntil(() => !app.shows("id:conv-voice-bar"));
      expect(app.value("id:conv-composer-input")).toBe("帮我看看这周的美股");
      expect(calls.some((call) => call.method === "thread.send")).toBe(false);
    });

    test("Cancel and Escape put the draft back; typing ends listening and keeps what the field shows", async () => {
      const calls: Call[] = [];
      const app = await voiceChat(calls);
      await app.type("id:conv-composer-input", "Draft");
      await app.press("id:conv-voice-start");
      await app.fake(SPEECH, "hear", ["spoken words"]);
      await app.waitUntil(() => app.value("id:conv-composer-input") === "Draft spoken words");
      await app.press("id:conv-voice-cancel");
      await app.waitUntil(() => !app.shows("id:conv-voice-bar"));
      expect(app.value("id:conv-composer-input")).toBe("Draft");

      await app.press("id:conv-voice-start");
      await app.fake(SPEECH, "hear", ["more"]);
      await app.waitUntil(() => app.value("id:conv-composer-input") === "Draft more");
      await app.keyboard.press("escape");
      await app.waitUntil(() => !app.shows("id:conv-voice-bar"));
      expect(app.value("id:conv-composer-input")).toBe("Draft");

      await app.press("id:conv-voice-start");
      await app.fake(SPEECH, "hear", ["said"]);
      await app.waitUntil(() => app.value("id:conv-composer-input") === "Draft said");
      await app.type("id:conv-composer-input", ", typed");
      await app.waitUntil(() => !app.shows("id:conv-voice-bar"));
      expect(app.value("id:conv-composer-input")).toBe("Draft said, typed");
      expect(calls.some((call) => call.method === "thread.send")).toBe(false);
    });

    test("a refused permission says why under the box and opens the settings page; on Windows it names online speech recognition", async () => {
      const calls: Call[] = [];
      const app = await voiceChat(calls, "windows");
      await app.press("id:conv-voice-start");
      await app.fake(SPEECH, "end", ["not-allowed"]);
      await app.waitFor("id:conv-voice-problem");
      expect(app.shows(`text:${en["composer.voice.problem.permission.windows"]}`)).toBe(true);
      await app.press("id:conv-voice-settings");
      await app.waitUntil(() => calls.some((call) => call.method === "shell.openVoiceSettings"));
      await app.press("id:conv-voice-dismiss");
      await app.waitUntil(() => !app.shows("id:conv-voice-problem"));

      // Done before any word: "didn't catch that", with no settings to open.
      await app.press("id:conv-voice-start");
      await app.press("id:conv-voice-done");
      await app.waitFor("id:conv-voice-problem");
      expect(app.shows(`text:${en["composer.voice.problem.noSpeech"]}`)).toBe(true);
      expect(app.shows("id:conv-voice-settings")).toBe(false);
    });
  });

  test("an empty chat offers its preset's starter tasks; a chip fills the composer without sending, More ideas shows the next three (DESIGN.md §31)", async () => {
    const starters = STARTER_PRESET.starters;
    const chipIndex = starters.length > 1 ? 1 : 0;
    const calls: Call[] = [];
    const app = await openConversation(conversationShell(calls, (params) => snapshot(
      [bot("a", { preset: STARTER_ROLE.id }), bot("b")],
      params.botId === null ? undefined : { botId: params.botId, items: [] },
    )));
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-starters");
    expect(app.texts()).toContain("Try handing me one of these");
    expect(app.texts()).toContain(starters[0]!);
    await app.press(`id:conv-starter-${chipIndex}`);
    expect(app.value("id:conv-composer-input")).toBe(starters[chipIndex]!);
    expect(calls.filter((call) => call.method === "thread.send")).toEqual([]);
    if (starters.length > 3) {
      await app.press("id:conv-starters-more");
      expect(app.texts()).toContain(starters[3]!);
      expect(app.texts()).not.toContain(starters[0]!);
    } else {
      expect(app.shows("id:conv-starters-more")).toBe(false);
    }
    await app.press("id:conv-bot-b");
    await app.waitFor("id:conv-starters");
    expect(app.texts()).toContain("Plan my week from the things I tell you");
  });

  test("Tools: offers every toolset, flags collisions without saving them, and saves the selection with its registry revision", async () => {
    const calls: Call[] = [];
    const toolsets: ToolsetView[] = ["docs", "copy", "private"].map((id) => ({
      id, botAdmitted: false, lifecycle: "unobserved",
      definitionRevision: id, observedTools: null, usedByBots: id === "docs" ? [{ id: "a", name: "Bot a" }] : [],
      servers: [{ name: "shared", command: "/opt/mcp", args: [], approveTools: [] }],
    }));
    const app = await openConversation(conversationShell(calls,
      (params) => snapshot([bot("a", { toolsets: ["docs"] })], params.botId === null ? undefined : { botId: "a", items: [] }),
      (method) => {
        if (method === "settings.toolsets") return { revision: "host-revision", toolsets };
        if (method === "settings.get") return { dreaming: { models: [] }, nextPrompt: { enabled: true } };
        if (method === "settings.loginItem") return { supported: true, enabled: false };
        return null;
      },
    ));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.waitFor("id:bot-settings");
    expect(calls.filter(({ method }) => method === "settings.toolsets")).toHaveLength(0);
    await app.press("id:bot-settings-tab-tools");
    await app.waitFor("id:conv-toolset-docs");
    expect(app.accessibility("id:conv-toolset-docs")?.checked).toBe("true");
    expect(app.accessibility("id:conv-toolset-private")?.disabled).toBe(false);
    await app.press("id:conv-toolset-copy");
    await app.waitFor("id:conv-tools-collision");
    await app.wait(50);
    expect(calls.some(({ method }) => method === "bot.save")).toBe(false);
    await app.press("id:conv-toolset-docs");
    await app.waitUntil(() => calls.some(({ method }) => method === "bot.save"));
    expect(calls.filter(({ method }) => method === "bot.save").map(({ params }) => params)).toEqual([{
      id: "a", name: "Bot a", role: "Writes", persona: "Short.", model: "zai-chat", toolsets: ["copy"], toolsetsRevision: "host-revision",
    }]);
    await app.press("id:conv-tools-settings");
    await app.waitFor("id:settings-mcp-card");
    await app.waitFor("text:Selected by Bot a");
  });

  test("Tools: one switch turns a whole plugin on or off for the Bot, and its skills and tools are not listed again below", async () => {
    const calls: Call[] = [];
    const entry = { lifecycle: "unobserved", definitionRevision: "d", observedTools: null, usedByBots: [] };
    const app = await openConversation(conversationShell(calls,
      (params) => snapshot([bot("a", { toolsets: ["docs", "quotes"], skills: ["earnings"] })], params.botId === null ? undefined : { botId: "a", items: [] }),
      (method) => {
        if (method === "settings.toolsets") {
          return { revision: "t1", toolsets: [
            { ...entry, id: "docs", servers: [{ name: "docs", command: "/opt/mcp", args: [], approveTools: [] }] },
            { ...entry, id: "quotes", source: { plugin: "stocks" }, servers: [{ name: "quotes", command: "", args: [], approveTools: [] }] },
          ] };
        }
        if (method === "settings.skills") {
          return { revision: "s1", skills: [{ id: "earnings", plugin: "stocks", source: { path: "/copy" }, name: "earnings", description: "", contentHash: "sha256:a", status: "verified", usedByBots: [] }] };
        }
        if (method === "plugins.list") {
          return { plugins: [
            {
              name: "stocks", displayName: "Stocks", enabled: true, state: "needs_key", problems: [],
              skills: [{ id: "earnings", status: "verified" }, { id: "gone", status: "missing" }],
              servers: [{ name: "news", toolsetId: null, state: "needs_key" }, { name: "quotes", toolsetId: "quotes", state: "usable" }],
            },
            { name: "off", enabled: false, state: "usable", skills: [], servers: [], problems: [] },
          ] };
        }
        return null;
      },
    ));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.waitFor("id:bot-settings");
    await app.press("id:bot-settings-tab-tools");
    await app.waitFor("id:bot-plugin-stocks");
    await app.waitFor("id:conv-toolset-docs");
    expect(app.shows("id:bot-plugin-stocks >> text:Needs a key")).toBe(true);
    expect(app.shows("id:bot-plugin-off")).toBe(false);
    expect(app.shows("id:conv-toolset-quotes")).toBe(false);
    expect(app.shows("id:conv-skill-earnings")).toBe(false);

    const saves = () => calls.filter(({ method }) => method === "bot.save").map(({ params }) => params);
    await app.waitUntil(() => app.enabled("id:bot-plugin-stocks-switch"));
    await app.press("id:bot-plugin-stocks-switch");
    await app.waitUntil(() => saves().length === 1 && app.enabled("id:bot-plugin-stocks-switch"));
    await app.press("id:bot-plugin-stocks-switch");
    await app.waitUntil(() => saves().length === 2);
    const revisions = { toolsetsRevision: "t1", skillsRevision: "s1" };
    expect(saves()).toMatchObject([
      { toolsets: ["docs"], skills: [], ...revisions },
      { toolsets: ["docs", "news", "quotes"], skills: ["earnings"], ...revisions },
    ]);
  });

  test("Tools: a model without MCP or skills support still opens Tools for its connectors, and each section says what it can't take", async () => {
    const calls: Call[] = [];
    const app = await openConversation(conversationShell(calls, (params) => ({
      ...snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] }),
      models: [{ ...MODELS[0], mcpToolsets: false, skills: false }],
    })));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    expect(app.enabled("id:bot-settings-tab-tools")).toBe(true);
    await app.press("id:bot-settings-tab-tools");
    await app.waitFor("id:conv-profile-connectors");
    expect(app.shows("id:conv-profile-toolsets-unsupported")).toBe(true);
    expect(app.shows("id:conv-profile-skills-unsupported")).toBe(true);
  });

  test("Tools: a model that takes skills but no toolsets says so in the Toolsets section", async () => {
    const calls: Call[] = [];
    const app = await openConversation(conversationShell(calls, (params) => ({
      ...snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] }),
      models: [{ ...MODELS[0], mcpToolsets: false }],
    }), (method) => (method === "settings.skills" ? SKILLS : null)));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-tools");
    await app.waitFor("id:conv-profile-toolsets-unsupported");
    expect(app.shows("text:This model does not support MCP toolsets.")).toBe(true);
    expect(app.shows("id:conv-profile-skills-unsupported")).toBe(false);
  });

  /** `settings.toolsets` and `settings.skills` answer with `SKILLS`; each `bot.save` takes the next answer of `saves`. */
  const skillsCommand = (saves: unknown[]) => (method: string) => {
    if (method === "settings.toolsets") return { revision: "toolsets-r1", toolsets: [] };
    if (method === "settings.skills") return SKILLS;
    if (method === "bot.save") return saves.shift() ?? null;
    return null;
  };

  test("Skills: a model that takes toolsets but no skills opens Tools with its skills disabled and says why", async () => {
    const calls: Call[] = [];
    const app = await openConversation(conversationShell(calls, (params) => ({
      ...snapshot([bot("a")], params.botId === null ? undefined : { botId: "a", items: [] }),
      models: [{ ...MODELS[0], skills: false }],
    }), skillsCommand([])));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    expect(app.enabled("id:bot-settings-tab-tools")).toBe(true);
    await app.press("id:bot-settings-tab-tools");
    await app.waitFor("id:conv-skill-notes");
    expect(app.enabled("id:conv-skill-notes")).toBe(false);
    expect(app.shows("id:conv-profile-skills-unsupported")).toBe(true);
  });

  test("Skills: a broken selected skill warns and can only be cleared; each change saves with its library revision and shows each skill refusal", async () => {
    const calls: Call[] = [];
    const saves: unknown[] = [
      { ok: false, code: "skill_not_verified", ids: ["review"], message: "Host text" },
      null,
      null,
      { ok: false, code: "skill_model_unsupported", message: "Host text" },
      { ok: false, code: "skill_library_revision_conflict", message: "Host text" },
      null,
    ];
    const app = await openConversation(conversationShell(calls,
      (params) => snapshot([bot("a", { skills: ["review"] })], params.botId === null ? undefined : { botId: "a", items: [] }),
      skillsCommand(saves),
    ));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-tools");
    await app.waitFor("id:conv-skill-review");
    expect(app.accessibility("id:conv-skill-review")?.checked).toBe("true");
    expect(app.shows("id:conv-skill-review-broken")).toBe(true);
    expect(app.enabled("id:conv-skill-review")).toBe(true);
    expect(app.enabled("id:conv-skill-tables")).toBe(false);
    expect(app.shows("id:conv-skill-tables-broken")).toBe(false);

    const saveParams = () => calls.filter(({ method }) => method === "bot.save").map(({ params }) => params);
    const refused = async (key: keyof typeof en) => {
      await app.waitUntil(() => app.shows(`id:bot-settings-state >> text:Not saved: ${en[key]}`));
    };
    // The saved selection still holds the broken skill, so a save that leaves the skills alone is refused too.
    await app.press("id:bot-settings-tab-profile");
    await app.type("id:bot-settings-persona", " Kind.");
    await refused("profile.skillsNotVerified");
    expect(saveParams().every((params) => !Object.hasOwn(params, "skills"))).toBe(true);

    // Leaving Profile tries the typed persona once more (the Host takes it this time).
    await app.press("id:bot-settings-tab-tools");
    await app.waitUntil(() => saveParams().length === 2);
    expect(saveParams()[1]).toMatchObject({ persona: "Short. Kind." });
    await app.waitFor("id:conv-skill-review");
    await app.press("id:conv-skill-review");
    await app.waitUntil(() => saveParams().length === 3);
    await app.waitFor("id:bot-settings-state >> text:Saved.");
    expect(app.shows("id:conv-skill-review-broken")).toBe(false);
    await app.press("id:conv-skill-notes");
    await refused("profile.skillsUnsupported");
    // A refused change shows the saved selection again.
    await app.waitUntil(() => app.accessibility("id:conv-skill-notes")?.checked === "false");
    await app.press("id:conv-skill-notes");
    await refused("profile.skillsConflict");
    await app.waitUntil(() => app.accessibility("id:conv-skill-notes")?.checked === "false");
    await app.press("id:conv-skill-notes");
    await app.waitUntil(() => saveParams().length === 6);
    await app.waitFor("id:bot-settings-state >> text:Saved.");
    expect(app.accessibility("id:conv-skill-notes")?.checked).toBe("true");
    const sent = saveParams().filter((params) => Object.hasOwn(params, "skills"))
      .map(({ skills, skillsRevision }) => ({ skills, skillsRevision }));
    const selection = { skills: ["notes"], skillsRevision: "skills-r1" };
    expect(sent).toEqual([{ skills: [], skillsRevision: "skills-r1" }, selection, selection, selection]);
  });

  test("Memory: the settings section reads bot.memory once that Bot shows, in plain words", async () => {
    const calls: Call[] = [];
    const app = await openConversation(conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] })));
    await app.waitFor("id:conv-bot-a");
    expect(memories(calls)).toEqual([]);
    // The right panel's Threads tab shows no memory line while MEMORY.md is within its limit.
    await app.keyboard.press("mod+alt+1");
    await app.press("id:conv-bot-a");
    await app.waitFor("id:threads-routines");
    await app.waitUntil(() => memories(calls).length > 0);
    expect(app.shows("id:threads-memory-over-limit")).toBe(false);
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitFor("id:conv-memory-resident");
    for (const text of ["Always remembered", "3 things: Preferences, Stocks", "1% used", "2 notes"]) {
      expect(app.texts()).toContain(text);
    }
    expect(app.texts().some((text) => text.startsWith("Last tidied "))).toBe(true);
    // No sizes, folders or file names.
    expect(app.texts().join(" ")).not.toMatch(/KiB|\bB\b|notes\/|MEMORY\.md/u);
    expect(app.shows("id:conv-memory-over-limit")).toBe(false);
    expect(memories(calls).every((call) => call.params.botId === "a")).toBe(true);
  });

  test("Memory: View opens a memory tab beside the settings; notes list and read in the app; Edit hands MEMORY.md to the editor", async () => {
    const calls: Call[] = [];
    const app = await openConversation(conversationShell(
      calls,
      (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] }),
      (method) => {
        if (method === "shell.openMemory" && calls.filter((call) => call.method === method).length === 2) {
          throw Object.assign(new Error("Bot a has no MEMORY.md"), { code: "method_failed" });
        }
        return null;
      },
      (params) => params.note === undefined ? MEMORY : { ...MEMORY, note: { name: params.note, text: "# Tokyo\n\nBook the hotel near the station." } },
    ));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.press("id:conv-memory-resident-view");
    await app.waitFor("id:memory-tab-text");
    expect(app.shows("id:inspector-tab-memory >> text:Always remembered")).toBe(true);
    expect(app.shows("id:inspector-tab-settings")).toBe(true);
    expect(app.shows("text:What Bot a always remembers")).toBe(true);
    expect(app.shows("text:Likes short replies")).toBe(true);

    await app.press("id:memory-tab-edit");
    const opened = () => calls.filter((call) => call.method === "shell.openMemory").map((call) => call.params);
    await app.waitUntil(() => opened().length === 1);
    expect(opened()).toEqual([{ botId: "a" }]);
    await app.press("id:memory-tab-edit");
    await app.waitFor("id:memory-tab-edit-error");
    expect(app.accessibility("id:memory-tab-edit-error")?.role).toBe("alert");

    // The settings stay open beside it; their notes row opens the list in the same tab.
    await app.press("id:inspector-tab-settings");
    await app.press("id:conv-memory-notes-view");
    await app.waitFor("id:memory-note-trips/tokyo.md");
    expect(app.shows("id:inspector-tab-memory >> text:Notes")).toBe(true);
    expect(app.shows("id:memory-note-trips/tokyo.md >> text:tokyo")).toBe(true);
    await app.press("id:memory-note-trips/tokyo.md");
    await app.waitFor("id:memory-tab-note-text");
    expect(memories(calls).some((call) => call.params.note === "trips/tokyo.md")).toBe(true);
    expect(app.shows("text:Book the hotel near the station.")).toBe(true);
    expect(app.shows("id:inspector-tab-memory >> text:tokyo")).toBe(true);
    await app.press("id:memory-tab-back");
    await app.waitFor("id:memory-note-ideas.md");

    await app.press("id:inspector-tab-memory-close");
    await app.waitFor("id:memory-tab", { state: "gone" });
    expect(app.shows("id:bot-settings")).toBe(true);
  });

  test("Memory: the memory tab says when a read fails, with Retry, and when the notes can't be read", async () => {
    const calls: Call[] = [];
    let failB = true;
    const app = await openConversation(conversationShell(
      calls,
      (params) => snapshot([bot("a"), bot("b")], params.botId === null ? undefined : { botId: params.botId, items: [] }),
      () => null,
      (params) => {
        if (params.botId !== "b") return MEMORY;
        if (failB) {
          failB = false;
          throw Object.assign(new Error("memory read failed"), { code: "method_failed" });
        }
        return { ...MEMORY, notes: null };
      },
    ));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.press("id:conv-memory-notes-view");
    await app.waitFor("id:memory-note-ideas.md");

    // Another Bot's read fails: the tab says so with Retry instead of loading for ever.
    await app.press("id:conv-bot-b");
    await app.waitFor("id:memory-tab-error");
    expect(app.accessibility("id:memory-tab-error")?.role).toBe("alert");
    expect(app.shows("id:memory-note-ideas.md")).toBe(false);
    await app.press("id:memory-tab-retry");
    await app.waitFor("id:memory-tab-notes-unavailable");
    expect(app.shows("id:memory-tab-error")).toBe(false);
    expect(app.shows(`text:${en["memory.notesUnavailable"]}`)).toBe(true);
  });

  test("Memory: a new Bot's Memory tab reads nothing, and tidying is off until it is turned on", async () => {
    const calls: Call[] = [];
    const app = await openConversation(conversationShell(calls, () => snapshot([])));
    await app.press("id:conv-new-bot");
    await app.press("id:conv-profile-tab-memory");
    await app.waitFor("id:conv-memory-dreaming");
    expect(app.accessibility("id:conv-memory-dreaming")?.checked).toBe("false");
    expect(app.shows("id:conv-memory-new")).toBe(false);
    expect(app.shows("id:conv-memory-resident")).toBe(false);
    expect(memories(calls)).toEqual([]);

    // Turned on here, it is sent once the Bot exists, with the time that the Host gives it.
    expect(app.shows("id:conv-memory-dreaming-hour")).toBe(false);
    await app.press("id:conv-memory-dreaming");
    await app.press("id:conv-profile-tab-profile");
    await app.waitFor("text:Pi › Default model · ? not checked");
    await app.type("id:conv-profile-name", "Helper");
    await app.type("id:conv-profile-role", "Helps out");
    await app.press("id:conv-profile-save");
    await app.waitFor("id:conv-profile", { state: "gone" });
    const saves = calls.filter(({ method }) => method === "bot.save" || method === "bot.setDreaming");
    expect(saves.map(({ method }) => method)).toEqual(["bot.save", "bot.setDreaming"]);
    expect(saves[1]!.params).toEqual({ botId: saves[0]!.params.id, on: true, hour: 3, minute: 0, timeZone: "UTC" });
  });

  test("Bot settings: sections switch in place, an emptied name is not saved, and a typed name saves when the tab closes", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] })),
    );
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.waitFor("id:bot-settings");
    expect(app.shows("id:inspector-tab-settings >> text:Bot a settings")).toBe(true);
    expect(app.value("id:bot-settings-persona")).toBe("Short.");
    await app.press("id:bot-settings-tab-memory");
    await app.waitFor("id:conv-memory-resident");
    await app.press("id:bot-settings-tab-tools");
    await app.waitFor("id:conv-profile-connectors");
    await app.press("id:bot-settings-tab-profile");

    await app.clear("id:bot-settings-name");
    await app.waitFor(`text:${en["botSettings.required"]}`);
    await app.wait(TEXT_SAVE_DELAY_MS + 100);
    expect(calls.some((call) => call.method === "bot.save")).toBe(false);
    await app.type("id:bot-settings-name", "Bot z");
    await app.press("id:inspector-tab-settings-close");
    await app.waitFor("id:bot-settings", { state: "gone" });
    await app.waitUntil(() => calls.some((call) => call.method === "bot.save"));
    expect(calls.filter((call) => call.method === "bot.save").map((call) => call.params)).toEqual([
      { id: "a", name: "Bot z", role: "Writes", persona: "Short.", model: "zai-chat" },
    ]);
  });

  /** The hour as the picker lists it. */
  const wallTime = (hour: number, minute: number) =>
    new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 1, hour, minute)));

  test("Memory: a Bot tidies up at night only when it is turned on, at its own hour and in the zone of this computer", async () => {
    const calls: Call[] = [];
    let refuse = false;
    // Bot b was set up in another zone.
    const schedules = new Map<string, BotMemory["schedule"]>([
      ["a", { on: false, hour: 4, minute: 0, tz: "UTC" }],
      ["b", { on: true, hour: 22, minute: 30, tz: "Asia/Shanghai" }],
    ]);
    const app = await openConversation(conversationShell(
      calls,
      (params) => snapshot([bot("a"), bot("b")], params.botId === null ? undefined : { botId: params.botId, items: [] }),
      (method, params) => {
        if (method !== "bot.setDreaming") return null;
        if (refuse) throw Object.assign(new Error("refused"), { code: "method_failed" });
        const { botId, timeZone, ...time } = params;
        schedules.set(botId, { ...time, tz: timeZone });
        return { ...MEMORY, schedule: schedules.get(botId) };
      },
      (params) => ({ ...MEMORY, schedule: schedules.get(params.botId) }),
    ));
    const sent = () => calls.filter(({ method }) => method === "bot.setDreaming").map(({ params }) => params);
    const checked = () => app.accessibility("id:conv-memory-dreaming")?.checked;
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitUntil(() => app.enabled("id:conv-memory-dreaming"));
    expect(checked()).toBe("false");
    expect(app.shows("text:Uses some of your AI quota each night")).toBe(true);
    expect(app.shows("id:conv-memory-dreaming-hour")).toBe(false);

    await app.press("id:conv-memory-dreaming");
    await app.waitFor(`id:conv-memory-dreaming-hour >> text:${wallTime(4, 0)}`);
    await app.waitUntil(() => app.enabled("id:conv-memory-dreaming-hour"));
    expect(app.texts("id:conv-memory-dreaming-zone")).toEqual(["UTC"]);
    await app.press("id:conv-memory-dreaming-hour");
    await app.press(`role:option[${wallTime(1, 0)}]`);
    await app.waitUntil(() => sent().length === 2 && app.enabled("id:conv-memory-dreaming"));

    // A refused change shows the saved value again.
    refuse = true;
    await app.press("id:conv-memory-dreaming");
    await app.waitUntil(() => sent().length === 3 && checked() === "true");
    refuse = false;
    await app.waitUntil(() => app.enabled("id:conv-memory-dreaming"));
    await app.press("id:conv-memory-dreaming");
    await app.waitFor("id:conv-memory-dreaming-hour", { state: "gone" });
    await app.waitUntil(() => sent().length === 4);

    // The hour stays while it is off, also after the section was left.
    await app.press("id:bot-settings-tab-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitUntil(() => app.enabled("id:conv-memory-dreaming"));
    await app.press("id:conv-memory-dreaming");
    await app.waitFor(`id:conv-memory-dreaming-hour >> text:${wallTime(1, 0)}`);
    await app.waitUntil(() => sent().length === 5);
    const a = { botId: "a", minute: 0, timeZone: "UTC" };
    expect(sent()).toEqual([
      { ...a, on: true, hour: 4 }, { ...a, on: true, hour: 1 }, { ...a, on: false, hour: 1 }, { ...a, on: false, hour: 1 }, { ...a, on: true, hour: 1 },
    ]);

    // It keeps its zone and its minute until the owner picks this computer's.
    await app.press("id:conv-bot-b");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitFor(`id:conv-memory-dreaming-hour >> text:${wallTime(22, 30)}`);
    await app.press("id:conv-memory-dreaming-zone");
    await app.press("role:option[UTC (this computer)]");
    await app.waitUntil(() => sent().length === 6);
    expect(sent()[5]).toEqual({ botId: "b", on: true, hour: 22, minute: 30, timeZone: "UTC" });
    expect(calls.some(({ method }) => method === "bot.save")).toBe(false);
  });

  test("Memory: the last night shows what the Bot tidied, or why it was left out", async () => {
    const at = "2026-11-27T19:00:00.000Z";
    const dreams: Readonly<Record<string, BotMemory["lastDream"]>> = {
      a: { outcome: "succeeded", reason: null, template: "cheap", fallback: false, report: "Merged two notes about Tokyo.", at },
      b: { outcome: "skipped", reason: "no_place", template: null, fallback: null, report: null, at },
    };
    const app = await openConversation(conversationShell(
      [],
      (params) => snapshot([bot("a"), bot("b")], params.botId === null ? undefined : { botId: params.botId, items: [] }),
      () => null,
      (params) => ({ ...MEMORY, lastDream: dreams[params.botId] }),
    ));
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitFor("id:conv-memory-report");
    expect(app.shows("text:Merged two notes about Tokyo.")).toBe(true);

    await app.press("id:conv-bot-b");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(at));
    await app.waitUntil(() => app.texts("id:conv-memory-last-dream")[0] === `Didn’t tidy on ${date} (no AI was free)`);
    expect(app.shows("id:conv-memory-report")).toBe(false);
  });

  test("Memory: loading shows in the tab, and a failed read shows there and offers Retry", async () => {
    const calls: Call[] = [];
    const loadingSeen: string[] = [];
    let app: Awaited<ReturnType<typeof openConversation>> | undefined;
    const delayed = (record: string, settle: (resolve: (value: unknown) => void, reject: (error: Error) => void) => void) =>
      new Promise((resolve, reject) =>
        setTimeout(() => {
          if (app?.shows(`text:${record}`)) {
            loadingSeen.push(record);
          }
          settle(resolve, reject);
        }, 50),
      );
    app = await openConversation(
      conversationShell(
        calls,
        (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] }),
        () => null,
        () =>
          memories(calls).length === 1
            ? delayed("Loading memory…", (_, reject) => reject(Object.assign(new Error("Host busy"), { code: "method_failed" })))
            : delayed("Loading memory…", (resolve) => resolve(MEMORY)),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitFor("id:conv-memory-error");
    expect(app.accessibility("id:conv-memory-error")?.role).toBe("alert");
    expect(app.shows("text:Memory unavailable: The operation failed.")).toBe(true);
    expect(app.texts().join(" ")).not.toContain("Host busy");

    await app.press("id:conv-memory-retry");
    await app.waitFor("id:conv-memory-resident");
    expect(app.shows("id:conv-memory-error")).toBe(false);
    expect(loadingSeen).toContain("Loading memory…");
  });

  test("Memory: when it is full the Threads tab and the settings say so, and View opens it", async () => {
    const calls: Call[] = [];
    const over = { ...MEMORY, resident: { ...MEMORY.resident!, byteCount: 9000, limitBytes: 8192, overLimit: true } };
    const app = await openConversation(
      conversationShell(calls, (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] }), () => null, () => over),
    );
    const full = "Memory is full";
    // The Threads tab (View › Threads Tab) says so while it lasts.
    await app.keyboard.press("mod+alt+1");
    await app.press("id:conv-bot-a");
    await app.waitFor(`id:threads-memory-over-limit >> text:${full}`);
    expect(app.accessibility("id:threads-memory-over-limit")?.role).toBe("alert");
    await app.press("id:threads-memory-view");
    await app.waitFor("id:memory-tab-full");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitFor("id:conv-memory-over-limit");
    expect(app.accessibility("id:conv-memory-over-limit")?.role).toBe("alert");
    expect(app.shows(`id:conv-memory-over-limit >> text:${full}`)).toBe(true);
  });

  test("Memory: with no memory file and unreadable notes it says so plainly, never 0, and offers nothing to view", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(
        calls,
        (params) => snapshot([bot("a")], params.botId === null ? undefined : { botId: params.botId, items: [] }),
        () => null,
        () => ({ resident: null, notes: null, schedule: { on: false, hour: 3, minute: 0, tz: "UTC" }, lastDream: null, nextDream: null }),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-memory");
    await app.waitFor("id:conv-memory-resident");
    expect(app.shows("id:conv-memory-resident >> text:Nothing yet")).toBe(true);
    expect(app.shows("id:conv-memory-notes >> text:Unavailable")).toBe(true);
    expect(app.shows("text:Not tidied yet")).toBe(true);
    expect(app.shows("id:conv-memory-resident-view")).toBe(false);
    expect(app.shows("id:conv-memory-notes-view")).toBe(false);
  });

  describe("Bot picker availability (#2546)", () => {
    const PICKER_MODELS = [
      { id: "codex", label: "Codex", runtime: "codex", mcpToolsets: true, skills: false, keyProfile: false, resources: false },
      { id: "claude", label: "Claude Code", runtime: "claude", mcpToolsets: true, skills: false, keyProfile: false, resources: false },
      { id: "grok", label: "grok", runtime: "grok", mcpToolsets: false, skills: false, keyProfile: false, resources: false },
      { id: "pi", label: "Pi", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: false, resources: true },
    ];
    const pickerSnapshot = (bots: readonly BotView[]) => ({ ...snapshot(bots), models: PICKER_MODELS });
    const item = (app: Awaited<ReturnType<typeof openConversation>>, title: string) => app.accessibility(`label:${title}`);

    /** Opens a New Bot sheet and fills it from the brand's first preset, so only the agent decides whether it saves. */
    const startNewBot = async (app: Awaited<ReturnType<typeof openConversation>>) => {
      await app.press("id:conv-new-bot");
      await app.press("id:conv-profile-start");
      await app.press(`label:${FIRST_PRESET.label}`);
      await app.type("id:conv-profile-name", FIRST_PRESET.label);
    };

    test("a new Bot starts on the first selectable agent: a sign-out and a blocked version are greyed out, a missing runtime is not listed", async () => {
      const calls: Call[] = [];
      const app = await openConversation(
        conversationShell(calls, () => pickerSnapshot([]), () => null, () => MEMORY, () =>
          device([
            { id: "codex", present: true, outcome: "available", version: "0.1.0", verdict: "block", authPresent: true },
            { id: "claude", present: true, outcome: "available", version: "2.0.0", verdict: "allow", authPresent: false },
            { id: "grok", present: false, outcome: "not-found" },
            { id: "pi", present: true, outcome: "available", version: "1.3.0", verdict: "allow" },
          ]),
        ),
      );
      await startNewBot(app);
      // The picker's trigger shows the chosen model under its agent (#2992).
      await app.waitFor("text:Pi › Default model · ? not checked");
      expect(app.shows("id:conv-profile-model-status")).toBe(false);
      await app.press("id:conv-profile-model");
      // One section per agent, each listing that agent's models.
      expect(app.shows("text:Codex")).toBe(true);
      expect(app.shows("text:Claude Code")).toBe(true);
      expect(item(app, "Default model · ⊘ version can’t be used")?.disabled).toBe(true);
      expect(item(app, "Default model · ▲ signed out")?.disabled).toBe(true);
      expect(item(app, "Default model · ? not checked")?.disabled).toBe(false);
      expect(app.shows("label:Default model · – not installed")).toBe(false);
      expect(app.shows("text:grok")).toBe(false);
      await app.keyboard.press("escape");
      await app.press("id:conv-profile-save");
      await app.waitFor("id:conv-profile", { state: "gone" });
      expect(calls.find((call) => call.method === "bot.save")?.params).toMatchObject({ model: "pi" });
    });

    test("a saved Bot whose agent is signed out keeps it and points to the one-button sign-in", async () => {
      const calls: Call[] = [];
      const app = await openConversation(
        conversationShell(
          calls,
          (params) => ({ ...pickerSnapshot([bot("a", { model: "claude" })]), ...(params.botId === null ? {} : { ...mainThread(params.botId) }) }),
          () => null,
          () => MEMORY,
          () => device([{ id: "claude", present: true, outcome: "available", version: "2.0.0", verdict: "allow", authPresent: false }, PI_READY]),
        ),
      );
      await app.press("id:conv-bot-a");
      await app.press("id:conv-more");
      await app.press("id:conv-edit-profile");
      await app.waitFor("id:bot-settings-model-signin");
      expect(app.shows("text:Claude Code › Default model · ▲ signed out")).toBe(true);
      expect(app.accessibility("id:bot-settings-model-status-badge")?.label).toBe("signed out");
      expect(app.shows("id:bot-settings-model-signin >> text:Sign in")).toBe(true);
      expect(calls.some((call) => call.method === "bot.save")).toBe(false);
    });

    test("with no selectable model a new Bot cannot save, and the picker offers Check again and the Pi key setup", async () => {
      const calls: Call[] = [];
      const app = await openConversation(
        conversationShell(calls, () => pickerSnapshot([]), () => null, () => MEMORY, () =>
          device([{ id: "pi", present: false, outcome: "not-found" }]),
        ),
      );
      await startNewBot(app);
      await app.waitFor("id:conv-profile-no-agent");
      expect(app.shows("text:Select an option")).toBe(true);
      expect(app.accessibility("id:conv-profile-save")?.disabled).toBe(true);
      await app.press("id:conv-profile-check-again");
      await app.waitUntil(() => calls.some((call) => call.method === "settings.device" && call.params?.checkAuth === true));
      await app.press("id:conv-profile-setup-pi");
      await app.waitFor("id:conversation-section", { state: "gone" });
      expect(app.shows("id:settings-page-agents-pi")).toBe(true);
      expect(app.accessibility("id:settings-nav-agents")?.selected).toBe(true);
    });

    test("a saved Bot whose runtime check timed out keeps its model; Check again recovers it without a save", async () => {
      const calls: Call[] = [];
      let timedOut = true;
      const app = await openConversation(
        conversationShell(
          calls,
          (params) => ({ ...pickerSnapshot([bot("a", { model: "codex" })]), ...(params.botId === null ? {} : { ...mainThread(params.botId) }) }),
          () => null,
          () => MEMORY,
          () =>
            device([
              timedOut
                ? { id: "codex", present: false, outcome: "timeout" }
                : { id: "codex", present: true, outcome: "available", version: "0.9.0", verdict: "allow", authPresent: true },
              PI_READY,
            ]),
        ),
      );
      await app.press("id:conv-bot-a");
      await app.press("id:conv-more");
      await app.press("id:conv-edit-profile");
      await app.waitFor("id:bot-settings-model-status");
      expect(app.accessibility("id:bot-settings-model-status-badge")?.label).toBe("check timed out");
      expect(app.shows("text:Codex › Default model · ◐ check timed out")).toBe(true);
      timedOut = false;
      await app.press("id:bot-settings-check-again");
      await app.waitFor("id:bot-settings-model-status", { state: "gone" });
      // A signed-in choice shows the shared status symbol and text too.
      expect(app.shows("text:Codex › Default model · ✓ signed in")).toBe(true);
      expect(calls.some((call) => call.method === "bot.save")).toBe(false);
      expect(calls.filter((call) => call.method === "settings.device").map((call) => call.params ?? null)).toEqual([null, { checkAuth: true }]);
    });

    /** Opens the settings of Bot a on Claude Code, with Claude Code and Pi both ready; `save` answers each `bot.save`. */
    const openSettingsOnClaude = async (calls: Call[], save: (params: any) => unknown = () => null) => {
      const app = await openConversation(
        conversationShell(
          calls,
          (params) => ({ ...pickerSnapshot([bot("a", { model: "claude" })]), ...(params.botId === null ? {} : { ...mainThread(params.botId) }) }),
          (method, params) => (method === "bot.save" ? save(params) : null),
          () => MEMORY,
          () => device([{ id: "claude", present: true, outcome: "available", version: "2.0.0", verdict: "allow", authPresent: true }, PI_READY]),
        ),
      );
      await app.press("id:conv-bot-a");
      await app.press("id:conv-more");
      await app.press("id:conv-edit-profile");
      await app.waitFor("text:Claude Code › Default model · ✓ signed in");
      return app;
    };
    const choosePi = async (app: Awaited<ReturnType<typeof openConversation>>) => {
      await app.press("id:bot-settings-model");
      await app.waitFor("role:option[Default model · ? not checked]");
      await app.press("role:option[Default model · ? not checked]");
      await app.waitUntil(() => !app.shows("role:option"));
    };

    test("a new AI picked while the name is empty saves with the last saved name", async () => {
      const calls: Call[] = [];
      const app = await openSettingsOnClaude(calls);
      await app.clear("id:bot-settings-name");
      await choosePi(app);
      await app.waitUntil(() => calls.some((call) => call.method === "bot.save"));
      expect(calls.filter((call) => call.method === "bot.save").map((call) => call.params)).toEqual([
        { id: "a", name: "Bot a", role: "Writes", persona: "Short.", model: "pi" },
      ]);
    });

    test("typing saved while a slow AI change is still saving keeps the new AI", async () => {
      const calls: Call[] = [];
      const app = await openSettingsOnClaude(calls, (params) =>
        params.model === "pi" && params.persona === "Short." ? new Promise((resolve) => setTimeout(() => resolve(null), TEXT_SAVE_DELAY_MS * 2)) : null);
      await choosePi(app);
      await app.type("id:bot-settings-persona", " Kind.");
      await app.waitUntil(() => calls.filter((call) => call.method === "bot.save").length === 2, { timeout: 8000 });
      await app.waitFor("id:bot-settings-state >> text:Saved.");
      expect(calls.filter((call) => call.method === "bot.save").map((call) => call.params)).toEqual([
        { id: "a", name: "Bot a", role: "Writes", persona: "Short.", model: "pi" },
        { id: "a", name: "Bot a", role: "Writes", persona: "Short. Kind.", model: "pi" },
      ]);
    });

    test("a name typed back while its first save is still running is saved once that save lands", async () => {
      const calls: Call[] = [];
      const app = await openSettingsOnClaude(calls, (params) =>
        params.name === "Bot b" ? new Promise((resolve) => setTimeout(() => resolve(null), TEXT_SAVE_DELAY_MS * 2)) : null);
      const names = () => calls.filter((call) => call.method === "bot.save").map((call) => call.params.name);
      await app.clear("id:bot-settings-name");
      await app.type("id:bot-settings-name", "Bot b");
      await app.waitUntil(() => names().length === 1);
      await app.clear("id:bot-settings-name");
      await app.type("id:bot-settings-name", "Bot a");
      await app.press("id:inspector-tab-settings-close");
      await app.waitFor("id:bot-settings", { state: "gone" });
      await app.waitUntil(() => names().length === 2, { timeout: 8000 });
      expect(names()).toEqual(["Bot b", "Bot a"]);
    });

    const WORK_KEY = { id: "pi:work", label: "Work key", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: true, resources: true };
    const profileShell = (calls: Call[], pi: RuntimeView) =>
      conversationShell(calls, () => ({ ...snapshot([]), models: [...PICKER_MODELS, WORK_KEY] }), () => null, () => MEMORY, () => device([pi]));

    test("a keys-profile choice ignores the standalone Pi login: no sign-out status and no sign-in guidance", async () => {
      const calls: Call[] = [];
      const app = await openConversation(profileShell(calls, { ...PI_READY, authPresent: false }));
      await startNewBot(app);
      // The signed-out standalone Pi is greyed out, so the new Bot starts on the keys profile.
      await app.waitFor("text:Pi › Work key · ✓ key set");
      await app.press("id:conv-profile-model");
      // The keys profile is one of Pi's models, under Pi, never an agent beside it (#2992).
      expect(app.texts().filter((text) => text === "Pi").length).toBe(1);
      expect(item(app, "Default model · ▲ signed out")?.disabled).toBe(true);
      expect(item(app, "Work key · ✓ key set")?.disabled).toBe(false);
      await app.press("label:Work key · ✓ key set");
      expect(app.shows("id:conv-profile-model-status")).toBe(false);
      expect(app.shows("id:conv-profile-model-signin")).toBe(false);
      await app.press("id:conv-profile-save");
      await app.waitFor("id:conv-profile", { state: "gone" });
      expect(calls.find((call) => call.method === "bot.save")?.params).toMatchObject({ model: "pi:work" });
    });

    test("a keys-profile choice shows its runtime's version status and is not selectable while the version is blocked", async () => {
      const calls: Call[] = [];
      const app = await openConversation(profileShell(calls, { ...PI_READY, verdict: "block", authPresent: true }));
      await startNewBot(app);
      await app.waitFor("id:conv-profile-no-agent");
      await app.press("id:conv-profile-model");
      expect(item(app, "Work key · ⊘ version can’t be used")?.disabled).toBe(true);
    });
  });
});

describe("Conversation pane (#2697)", () => {
  type Card = import("../../../../src/host/activity/cards.ts").ActivityCard;
  type TimelineItem = NonNullable<Card["timeline"]>["items"][number];
  const START = Date.UTC(2026, 11, 3, 13, 58);

  function tool(taskId: string, offset: number, name: string, state: string, input: unknown): TimelineItem {
    return { kind: "tool", tool: name, state, input, eventKeys: [], orderKey: { taskId, revision: 1, offset } } as TimelineItem;
  }

  function card(taskId: string, items: readonly TimelineItem[], activeTool?: string): Card {
    return {
      taskId,
      timeline: { taskId, items, gaps: [], dropped: 0 },
      approvals: null,
      summary: { tools: items.length, failures: 0, pendingApprovals: 0, ...(activeTool === undefined ? {} : { activeTool }) },
    };
  }

  function working(
    taskId: string,
    approvals: readonly import("../../../../src/host/conversation/view.ts").ToolApprovalView[] = [],
    startedAt?: number,
  ): ConversationItem {
    return { kind: "working", key: "tt1", turnId: "t1", taskId, deviceId: "dev-1", approvals, ...(startedAt === undefined ? {} : { startedAt }) };
  }

  async function openAt(modules: ReturnType<typeof conversationShell>) {
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, clock: { time: START }, modules });
    await app.waitFor("id:conv-bot-a");
    await app.press("id:conv-bot-a");
    return app;
  }

  const elapsedSeconds = (app: App) => {
    const text = app.texts().find((entry) => /^· \d+s$/.test(entry));
    return text === undefined ? null : Number(text.slice(2, -1));
  };

  test("the work card counts the elapsed time and words its steps, with no commands behind a disclosure", async () => {
    const calls: Call[] = [];
    const steps = card("task-1", [
      tool("task-1", 1, "bash", "output-available", { command: "gh pr checks 2496" }),
      tool("task-1", 2, "read", "output-available", { path: "src/a.ts" }),
      tool("task-1", 3, "read", "output-available", { path: "src/b.ts" }),
      tool("task-1", 4, "edit", "input-available", { path: "src/b.ts" }),
    ], "edit");
    const numbered: Card = { ...steps, turnOrdinal: 12 };
    const app = await openAt(
      conversationShell(
        calls,
        (params) =>
          params.botId === null
            ? snapshot([bot("a", { state: "working" })])
            : snapshot([bot("a", { state: "working" })], {
                botId: "a",
                cancellable: ["t1"],
                items: [
                  { kind: "input", key: "e1", text: "Review #2496", at: START - 60_000, folded: false, forwardable: true, reactions: [] },
                  working("task-1", [], START - 42_000),
                ],
              }),
        (method) => (method === "activity.card" ? numbered : null),
      ),
    );
    await app.waitFor("text:Working on it");
    await app.waitFor("text:Ran a command");
    expect(calls.filter((call) => call.method === "activity.card").every((call) => call.params.taskId === "task-1")).toBe(true);
    expect(app.shows("text:Read a file")).toBe(true);
    expect(app.shows("text:×2")).toBe(true);
    expect(app.shows("text:Editing a file")).toBe(true);
    expect(app.shows("text:gh pr checks 2496")).toBe(false);
    // The Turn's absolute number in its thread, from the Host through the activity card (#2847).
    expect(app.shows("text:Turn 12")).toBe(true);

    const first = elapsedSeconds(app);
    expect(first !== null && first >= 42 && first < 60).toBe(true);
    await app.clock!.runFor(3000);
    const later = elapsedSeconds(app);
    expect(later !== null && later >= first! + 3).toBe(true);
    expect(app.shows("id:conv-work-t1-commands")).toBe(false);
  });

  test("an approval card asks a question, focuses its reject button, and decides with the latest task id", async () => {
    const calls: Call[] = [];
    let taskId = "task-1";
    const app = await openAt(
      conversationShell(
        calls,
        (params) =>
          params.botId === null
            ? snapshot([bot("a", { state: "working" })])
            : snapshot([bot("a", { state: "working" })], {
                botId: "a",
                cancellable: ["t1"],
                items: [working(taskId, [{ approvalId: "ap-1", undoability: "unknown", summary: "gh pr merge 2496 --squash" }], START)],
              }),
        (method, params) => {
          if (method === "activity.card") {
            return card(params.taskId, [tool(params.taskId, 1, "bash", "input-available", { command: "gh pr merge 2496 --squash" })], "bash");
          }
          if (method === "activity.reject") {
            // The Host refuses a stale decision; meanwhile the Host ran the Turn again under a new task id.
            taskId = "task-2";
            throw Object.assign(new Error("stale"), { code: "stale_approval" });
          }
          return null;
        },
      ),
    );
    await app.waitFor("text:Run a command?");
    expect(app.shows("text:Waiting for you to approve")).toBe(true);
    // The card is the question and what it approves: no explanatory sentence, scope line or technical details.
    expect(app.shows("text:gh pr merge 2496 --squash")).toBe(true);
    for (const word of ["Approving covers", "Device:", "Task:"]) expect(app.texts().join(" ")).not.toContain(word);

    // The reject button took the focus when the card appeared: Return refuses, it never approves.
    await app.keyboard.press("enter");
    await app.waitUntil(() => calls.some((call) => call.method === "activity.reject"));
    expect(calls.find((call) => call.method === "activity.reject")?.params).toEqual({ taskId: "task-1", approvalId: "ap-1" });
    expect(calls.some((call) => call.method === "activity.approve")).toBe(false);

    // The decision reloads the view, which carries the new task id: Approve answers that one.
    await app.waitUntil(() => calls.some((call) => call.method === "activity.card" && call.params.taskId === "task-2"));
    await app.press("id:conv-approval-ap-1-approve");
    await app.waitUntil(() => calls.some((call) => call.method === "activity.approve"));
    expect(calls.find((call) => call.method === "activity.approve")?.params).toEqual({ taskId: "task-2", approvalId: "ap-1" });
  });

  test("Send turns into Stop while a Turn runs, and Stop cancels the oldest open Turn", async () => {
    const calls: Call[] = [];
    let running = false;
    const app = await openConversation(
      conversationShell(
        calls,
        (params) =>
          snapshot(
            [bot("a", { state: running ? "working" : "idle" })],
            params.botId === null ? undefined : { botId: "a", items: [], cancellable: running ? ["t1", "t2"] : [] },
            // Busy keeps the view reading again, as the Host's hints after a send or a cancel do.
            true,
          ),
        (method) => {
          if (method === "thread.send") {
            running = true;
            return { turnId: "t1" };
          }
          if (method === "thread.cancel") running = false;
          return null;
        },
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-send-stop");
    expect(app.accessibility("id:conv-send-stop")?.label).toBe("Send");
    expect(app.enabled("id:conv-send-stop")).toBe(false);
    // The keys are the field's accessibility hint, not a line under it (board P-Chat).
    expect(app.shows("text:Return to send · ⇧Return for a new line")).toBe(false);

    await app.type("id:conv-composer-input", "Merge it if CI is green.");
    expect(app.enabled("id:conv-send-stop")).toBe(true);
    await app.press("id:conv-send-stop");
    await app.waitUntil(() => app.accessibility("id:conv-send-stop")?.label === "Stop", { timeout: 4000 });
    expect(calls.filter((call) => call.method === "thread.send").map((call) => call.params.text)).toEqual(["Merge it if CI is green."]);

    await app.press("id:conv-send-stop");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.cancel"));
    expect(calls.find((call) => call.method === "thread.cancel")?.params).toEqual({ turnId: "t1" });
    await app.waitUntil(() => app.accessibility("id:conv-send-stop")?.label === "Send", { timeout: 4000 });
  });

  test("Escape closes an open overlay (an alert dialog) before it stops the running Turn; the settings tab is no overlay", async () => {
    const calls: Call[] = [];
    const app = await openConversation(
      conversationShell(calls, (params) =>
        snapshot(
          [bot("a", { state: "working" })],
          params.botId === null ? undefined : { botId: "a", items: [working("task-1")], cancellable: ["t1"] },
        ),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:Working on it");
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.waitFor("id:bot-settings");

    await app.press("id:conv-more");
    await app.press("id:conv-more-archive");
    await app.waitFor("id:bot-archive-dialog");

    await app.keyboard.press("escape");
    await app.waitFor("id:bot-archive-dialog", { state: "gone" });
    await app.wait(50);
    expect(calls.some((call) => call.method === "thread.cancel")).toBe(false);

    await app.keyboard.press("escape");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.cancel" && call.params.turnId === "t1"));
    expect(calls.some((call) => call.method === "bot.archive")).toBe(false);
  });

  test("a user message is a bubble, a reply is plain text, a clear shows its time, and an ended Turn is a quiet line with the way to the setting that stopped it", async () => {
    const at = Date.UTC(2026, 10, 30, 9, 5);
    const app = await openConversation(
      conversationShell([], (params) =>
        snapshot(
          [bot("a")],
          params.botId === null
            ? undefined
            : {
                botId: "a",
                items: [
                  { kind: "clear", key: "e1", at },
                  { kind: "input", key: "e2", text: "Hello", at, folded: false, forwardable: true, reactions: [] },
                  { kind: "reply", key: "e3", text: "Hi **there**", at, folded: false, forwardable: true },
                  { kind: "ended", key: "tt9", folded: false, end: { turnId: "t9", conclusion: "failed" } },
                  { kind: "ended", key: "tt8", folded: false, end: { turnId: "t8", conclusion: "declined" } },
                  { kind: "ended", key: "tt6", folded: false, end: { turnId: "t6", conclusion: "no_result" } },
                  { kind: "ended", key: "tt7", folded: false, end: { turnId: "t7", conclusion: "quota" } },
                  { kind: "ended", key: "tt10", folded: false, end: { turnId: "t10", conclusion: "failed", reason: "tool_authorization_unsupported" } },
                ],
              },
        ),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("text:Hello");
    const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(new Date(at));
    expect(app.shows(`text:Context cleared · ${date}`)).toBe(true);
    expect(app.accessibility("id:conv-row-e1")?.label).toBe(`Context cleared ${date}`);
    expect(app.shows("id:conv-row-tt9 >> text:✕ Didn’t finish")).toBe(true);
    expect(app.shows("id:conv-row-tt8 >> text:○ This computer did not take the task")).toBe(true);
    expect(app.shows("id:conv-row-tt6 >> text:○ The answer got lost")).toBe(true);
    expect(app.shows("id:conv-row-tt7 >> text:○ The AI has used up its quota")).toBe(true);
    expect(app.viewStyle("id:conv-row-e2")?.backgroundColor).not.toBe(undefined);
    expect(app.viewStyle("id:conv-row-e3")?.backgroundColor).toBe(undefined);

    // An agent that never asks says why it did not run and leads to the setting that lets it.
    expect(app.shows("id:conv-row-tt10 >> text:This AI can’t ask before it acts. To use it, let Bots work without asking.")).toBe(true);
    expect(app.shows("id:conv-row-tt9-settings")).toBe(false);
    await app.press("id:conv-row-tt10-settings");
    await app.waitFor("id:abilities-page");
    await app.waitFor("id:abilities-alone-switch");
  });

  test("a message that cannot start because the work has used up its budget says so instead of waiting", async () => {
    const app = await openConversation(
      conversationShell([], (params) =>
        snapshot(
          [bot("a")],
          params.botId === null ? undefined : { botId: "a", items: [{ kind: "working", key: "tt1", turnId: "t1", blocked: "budget_exhausted" }] },
        ),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-work-t1 >> text:This work has reached its limit");
  });

  test("a message that waits for the yes to work without asking says so and leads to the setting", async () => {
    const app = await openConversation(
      conversationShell([], (params) =>
        snapshot(
          [bot("a")],
          params.botId === null
            ? undefined
            : { botId: "a", items: [{ kind: "working", key: "tt1", turnId: "t1", blocked: "tool_authorization_unsupported" }] },
        ),
      ),
    );
    await app.press("id:conv-bot-a");
    await app.waitFor("id:conv-work-t1 >> text:Waiting: This AI can’t ask before it acts. To use it, let Bots work without asking.");
    await app.press("id:conv-work-t1-settings");
    await app.waitFor("id:abilities-page");
    await app.waitFor("id:abilities-alone-switch");
  });

  test("a fork page from brand/ui.ts opens in the centre, and a prepared message lands below the owner's draft unsent (ADR-0091)", async () => {
    const calls: Call[] = [];
    const modules = conversationShell(calls, (params) => snapshot(
      [bot("a")],
      params.botId === null ? undefined : { botId: params.botId, items: [] },
    ));
    const app = await open("../shell/brandPages.fixture.tsx", { platform: "macos", width: 1280, height: 900, modules });
    await app.waitUntil(() => app.shows("id:board-section") || app.shows("id:onboarding-screen"));
    if (app.shows("id:onboarding-screen")) await app.keyboard.press("mod+f");
    await app.waitFor("id:board-section");

    await app.press("id:shell-page-skills");
    await app.waitFor("id:fixture-skills");
    expect(app.shows("id:page-title")).toBe(true);
    expect(app.texts().filter((text) => text === "Skills")).toHaveLength(2);
    expect(app.shows("id:board-section")).toBe(false);

    await app.press("id:fixture-run-momentum");
    await app.waitFor("id:conv-composer-input");
    expect(app.value("id:conv-composer-input")).toBe("Run Momentum leaders");
    expect(app.shows("id:fixture-skills")).toBe(false);
    // A second prepared message while the composer holds text goes below it.
    await app.press("id:shell-page-skills");
    await app.press("id:fixture-run-again");
    await app.waitUntil(() => app.value("id:conv-composer-input") === "Run Deep value\n\nRun Momentum leaders");
    expect(calls.filter((call) => call.method === "thread.send")).toEqual([]);
  });
});
