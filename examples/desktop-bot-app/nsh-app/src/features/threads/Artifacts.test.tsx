import { describe, expect, open, test, type App } from "nsh/test";
import type { BoardView } from "../../../../src/host/conversation/types.ts";
import type { BotLibrary, BotView, ConversationItem } from "../../../../src/host/conversation/view.ts";
import type { ThreadSummary } from "../../../../src/host/threads/project.ts";
import { COMPARE, READY, STATEMENT, TEXT, readOf, widgetRow, type WidgetFixture } from "../conversation/genui/fixtures.ts";
import { artifactsOf, mainId, mainSummary } from "./testkit.ts";

type Call = { readonly method: string; readonly params: any };

const MODELS = [{ id: "zai-chat", label: "ZAI Chat", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: false, resources: true }];
const BOT: BotView = {
  id: "a", name: "Analyst", role: "Reads results", persona: "Short.", model: "zai-chat", archived: false, state: "idle",
  pendingApprovals: 0, mainThreadId: mainId("a"),
};
const MAIN = mainSummary("a");
const REVIEW: ThreadSummary = { id: "thread:review", botId: "a", origin: "owner", title: "Results review", state: "open", status: "idle", approvals: [], at: 2 };

const input = (key: string, text: string, folded = false): ConversationItem =>
  ({ kind: "input", key, text, at: 1, folded, forwardable: false, reactions: [] });
const widget = (item: WidgetFixture, folded = false): ConversationItem => widgetRow(item, folded);

/** `main` has an older, folded widget above a clear and the r1 report under it; the review thread has one widget. */
const ITEMS: Readonly<Record<string, readonly ConversationItem[]>> = {
  [MAIN.id]: [
    input("e1", "Compare the years", true),
    widget(COMPARE, true),
    { kind: "clear", key: "e2", at: 1 },
    input("e3", "Write it up"),
    { ...READY.item, folded: false },
    { ...READY.item, key: "r3", envelope: null, folded: false },
  ],
  [REVIEW.id]: [input("e4", "Show the statement"), widget(STATEMENT)],
  "thread:empty": [input("e5", "Hello")],
};

const EMPTY: ThreadSummary = { ...REVIEW, id: "thread:empty", title: "Small talk" };

/** The Library as the Host lists it: the thread with the newest artifact first, each thread's newest first. */
const LIBRARY: BotLibrary = {
  botId: "a",
  threads: [
    { threadId: REVIEW.id, title: REVIEW.title, artifacts: [STATEMENT] },
    {
      threadId: MAIN.id, title: null,
      artifacts: [READY.item, COMPARE],
    },
  ],
};

function view(params: { botId: string | null; threadId: string | null }): BoardView {
  const base = { bots: [BOT], roles: [], models: MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" };
  if (params.botId === null) return base;
  const thread = [MAIN, REVIEW, EMPTY].find((candidate) => candidate.id === (params.threadId ?? MAIN.id))!;
  const items = ITEMS[thread.id]!;
  return {
    ...base,
    bot: { botId: "a", groups: [{ status: "idle", threads: [MAIN, REVIEW, EMPTY], total: 3 }], threadProviders: [] },
    thread: { botId: "a", threadId: thread.id, thread, items, artifacts: artifactsOf(items), cancellable: [], forwardTargets: [] },
  };
}

function shell(calls: Call[], library: () => BotLibrary | Error = () => LIBRARY) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return view(params);
        if (method === "bot.library") {
          const answer = library();
          if (answer instanceof Error) throw Object.assign(answer, { code: "method_failed" });
          return answer;
        }
        if (method === "thread.report") return readOf(params.itemKey);
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "activity.cards" || method === "routine.list") return [];
        return null;
      },
    },
  };
}

/** Bot a's `main` at 1200 pt with the right panel open on Threads. */
async function openApp(calls: Call[], library?: () => BotLibrary | Error): Promise<App> {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1200, height: 900, modules: shell(calls, library) });
  await app.waitFor("id:conv-bot-a");
  await app.press("id:conv-bot-a");
  await app.waitFor("id:report-r1");
  await app.keyboard.press("mod+alt+1");
  await app.waitFor("id:artifact-carousel");
  return app;
}

const lastView = (calls: Call[]) => calls.filter((call) => call.method === "board.view").at(-1)?.params;

describe("Artifacts: the thread's carousel and the Bot's Library (#2733, DESIGN.md §29)", () => {
  test("the Threads tab heads with the shown thread's artifacts, newest first, folded ones too, each named by kind and title", async () => {
    const app = await openApp([]);
    expect(app.accessibility("role:header[Artifacts · 3]")).not.toBeNull();
    const tiles = ["r3", "r1", COMPARE.key].map((key) => app.accessibility(`id:artifact-carousel-${key}`));
    expect(tiles.map((tile) => tile?.role)).toEqual(["button", "button", "button"]);
    expect(tiles[1]?.label).toBe(`Open Report: ${TEXT.title}`);
    expect(tiles[2]?.label).toBe("Open Metric comparison: FY2025 vs FY2024");
    // The report placed without an envelope cannot open (ADR-056 D5).
    expect(tiles[0]?.disabled).toBe(true);
    const x = (key: string) => app.layout(`id:artifact-carousel-${key}`)!.x;
    expect(x("r3") < x("r1") && x("r1") < x(COMPARE.key)).toBe(true);
  });

  test("a tile opens the detail panel in a document tab of its own, and Close gives the focus back to the tile", async () => {
    const app = await openApp([]);
    await app.press("id:artifact-carousel-r1");
    await app.waitFor(`id:inspector >> id:widget-inspector-panel >> role:header[${TEXT.title}]`);
    expect(app.accessibility("id:inspector-doc-r1")?.selected).toBe(true);
    expect(app.shows("id:inspector-tab-preview")).toBe(false);
    await app.press("id:widget-inspector-close");
    await app.waitFor("id:artifact-carousel");
    // The focus is back on the tile, so Return opens it again.
    await app.keyboard.press("enter");
    await app.waitFor(`id:inspector >> id:widget-inspector-panel >> role:header[${TEXT.title}]`);
  });

  test("each opened artifact keeps a closable tab, like a browser; ✕ shows its neighbour, the last ✕ shows Threads", async () => {
    const app = await openApp([]);
    await app.press("id:artifact-carousel-r1");
    await app.waitFor("id:inspector-doc-r1");
    await app.press("id:inspector-tab-threads");
    await app.press(`id:artifact-carousel-${COMPARE.key}`);
    await app.waitFor("id:inspector >> id:widget-inspector-panel >> role:header[FY2025 vs FY2024]");
    expect(app.accessibility(`id:inspector-doc-${COMPARE.key}`)?.selected).toBe(true);
    expect(app.layout("id:inspector-doc-r1")!.x < app.layout(`id:inspector-doc-${COMPARE.key}`)!.x).toBe(true);

    // Pressing a document's tab shows it again.
    await app.press("id:inspector-doc-r1");
    await app.waitFor(`id:inspector >> id:widget-inspector-panel >> role:header[${TEXT.title}]`);
    await app.press(`id:inspector-doc-${COMPARE.key}`);
    await app.waitFor("id:inspector >> id:widget-inspector-panel >> role:header[FY2025 vs FY2024]");

    expect(app.accessibility(`id:inspector-doc-${COMPARE.key}-close`)?.label).toBe("Close FY2025 vs FY2024");
    await app.press(`id:inspector-doc-${COMPARE.key}-close`);
    await app.waitFor(`id:inspector-doc-${COMPARE.key}`, { state: "gone" });
    await app.waitFor(`id:inspector >> id:widget-inspector-panel >> role:header[${TEXT.title}]`);
    expect(app.accessibility("id:inspector-doc-r1")?.selected).toBe(true);

    await app.press("id:inspector-doc-r1-close");
    await app.waitFor("id:inspector-doc-r1", { state: "gone" });
    expect(app.shows("id:widget-inspector-panel")).toBe(false);
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
  });

  test("✕ shows on the selected tab only, and a crowded strip shows the others as icons, each title in its label", async () => {
    const app = await openApp([]);
    await app.press("id:artifact-carousel-r1");
    await app.waitFor("id:inspector-doc-r1");
    await app.press("id:inspector-tab-threads");
    await app.press(`id:artifact-carousel-${COMPARE.key}`);
    await app.waitFor(`id:inspector-doc-${COMPARE.key}`);
    // In the 360 pt panel the selected document keeps its title and ✕; the other is an icon tab, its title in its
    // label (ADR-0073 D5's tiers: 112 pt + 80 pt do not fit beside the pinned tabs).
    expect(app.shows(`id:inspector-doc-${COMPARE.key} >> text:FY2025 vs FY2024`)).toBe(true);
    expect(app.shows(`id:inspector-doc-${COMPARE.key}-close`)).toBe(true);
    await app.waitUntil(() => app.layout("id:inspector-doc-r1")!.width <= 40);
    expect(app.shows(`id:inspector-doc-r1 >> text:${TEXT.title}`)).toBe(false);
    expect(app.accessibility("id:inspector-doc-r1")?.label).toBe(TEXT.title);
    expect(app.shows("id:inspector-doc-r1-close")).toBe(false);
    expect(app.shows("id:inspector-tabs-more")).toBe(false);

    // Widened, both keep their titles; ✕ still shows on the selected one only.
    await app.press("id:inspector-widen");
    await app.waitFor(`id:inspector-doc-r1 >> text:${TEXT.title}`);
    expect(app.shows("id:inspector-doc-r1-close")).toBe(false);
    expect(app.shows(`id:inspector-doc-${COMPARE.key}-close`)).toBe(true);

    // Selecting the other moves ✕ to it.
    await app.press("id:inspector-doc-r1");
    await app.waitFor("id:inspector-doc-r1-close");
    expect(app.shows(`id:inspector-doc-${COMPARE.key}-close`)).toBe(false);
  });

  test("a folded artifact shows the earlier rows, so its card and its panel stay", async () => {
    const app = await openApp([]);
    expect(app.layout(`id:widget-${COMPARE.key}`)).toBeNull();
    await app.press(`id:artifact-carousel-${COMPARE.key}`);
    await app.waitFor("id:inspector >> id:widget-inspector-panel >> role:header[FY2025 vs FY2024]");
    expect(app.layout(`id:widget-${COMPARE.key}`)).not.toBeNull();
  });

  test("a thread without artifacts draws no carousel", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press(`id:thread-row-${EMPTY.id}`);
    await app.waitFor("id:artifact-carousel", { state: "gone" });
    expect(lastView(calls)).toEqual({ botId: "a", threadId: EMPTY.id });
  });

  test("the Library tab lists the Bot's artifacts by thread and reads only while it shows", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    // The overview read every Bot's Library before the Bot opened; the Bot's own reads only once its tab shows.
    const mark = calls.length;
    expect(calls.slice(mark).some((call) => call.method === "bot.library")).toBe(false);
    await app.press("id:inspector-tab-library");
    await app.waitFor(`id:library-thread-${REVIEW.id}`);
    expect(calls.slice(mark).filter((call) => call.method === "bot.library").map((call) => call.params)).toEqual([{ botId: "a" }]);
    expect(app.shows(`id:library-thread-${REVIEW.id} >> role:header[Results review]`)).toBe(true);
    expect(app.shows(`id:library-thread-${MAIN.id} >> role:header[Main]`)).toBe(true);
    expect(app.layout(`id:library-thread-${REVIEW.id}`)!.y < app.layout(`id:library-thread-${MAIN.id}`)!.y).toBe(true);
    expect(app.accessibility(`id:artifact-library-${STATEMENT.key}`)?.label).toBe("Open Financial statement: Statement lines, FY2025 vs FY2024");
  });

  test("the Library's search and Reports / Widgets chips narrow the list", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press("id:inspector-tab-library");
    await app.waitFor(`id:artifact-library-${STATEMENT.key}`);
    expect(app.accessibility("id:inspector-library-filter-all")?.selected).toBe(true);
    await app.press("id:inspector-library-filter-report");
    expect(app.accessibility("id:inspector-library-filter-report")?.selected).toBe(true);
    expect(app.shows(`id:artifact-library-${STATEMENT.key}`)).toBe(false);
    await app.press("id:inspector-library-filter-widget");
    await app.waitFor(`id:artifact-library-${STATEMENT.key}`);
    await app.type("id:inspector-library-search", "no such artifact");
    await app.waitFor("id:inspector-library-no-match");
    expect(app.shows(`id:artifact-library-${STATEMENT.key}`)).toBe(false);
  });

  test("a Library artifact of another thread opens that thread, then its detail panel", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press("id:inspector-tab-library");
    await app.waitFor(`id:artifact-library-${STATEMENT.key}`);
    await app.press(`id:artifact-library-${STATEMENT.key}`);
    await app.waitFor("id:inspector >> id:widget-inspector-panel >> role:header[Statement lines, FY2025 vs FY2024]");
    expect(calls.filter((call) => call.method === "board.view" && call.params.threadId !== null).at(-1)?.params).toEqual({ botId: "a", threadId: REVIEW.id });
    // Closing returns to Library, and the row takes the focus back.
    await app.press("id:widget-inspector-close");
    await app.waitFor(`id:artifact-library-${STATEMENT.key}`);
    expect(app.accessibility("id:inspector-tab-library")?.selected).toBe(true);
    await app.keyboard.press("enter");
    await app.waitFor("id:inspector >> id:widget-inspector-panel >> role:header[Statement lines, FY2025 vs FY2024]");
    // The thread opened underneath, in the Threads tab; the centre stays on the Bot's `main`.
    await app.press("id:inspector-tab-threads");
    await app.waitFor(`id:inspector-thread >> id:conv-thread-row`);
    expect(app.shows("id:conversation-thread")).toBe(true);
  });

  test("an empty Library says so, and a failed read offers Retry", async () => {
    let answer: BotLibrary | Error = new Error("Host stopped");
    const app = await openApp([], () => answer);
    await app.press("id:inspector-tab-library");
    await app.waitFor("id:inspector-library-retry");
    answer = { botId: "a", threads: [] };
    await app.press("id:inspector-library-retry");
    await app.waitFor("id:inspector-library >> text:No cards, reports or pages yet.");
  });
});
