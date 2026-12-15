import { describe, expect, open, test, type App } from "nsh/test";
import type { BoardView } from "../../../../../src/host/conversation/types.ts";
import type { BotLibrary, BotView, ConversationItem, PageItem } from "../../../../../src/host/conversation/view.ts";
import { mainThread } from "../../threads/testkit.ts";

type Call = { readonly method: string; readonly params: any };

const MODELS = [{ id: "zai-chat", label: "ZAI Chat", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: false, resources: true }];
const BOT: BotView = {
  id: "a", name: "Analyst", role: "Reads results", persona: "Short.", model: "zai-chat", archived: false, state: "idle",
  pendingApprovals: 0, mainThreadId: "main:a",
};

const HOUR = 3_600_000;
const NOW = Date.now();
const PAGE: PageItem = {
  kind: "page",
  key: "g7",
  pageId: 7,
  title: "Mortgage calculator",
  version: 3,
  versions: [
    { version: 1, bytes: 2_048, createdAt: NOW - 3 * HOUR },
    { version: 2, bytes: 2_304, note: "Adds an extra-payment field", createdAt: NOW - 2 * HOUR },
    { version: 3, bytes: 2_560, note: "Dark theme", createdAt: NOW - HOUR },
  ],
  folded: false,
};
const ITEMS: readonly ConversationItem[] = [
  { kind: "input", key: "e1", text: "Make me a mortgage calculator", at: 1, folded: false, forwardable: false, reactions: [] },
  PAGE,
];
const { folded: _folded, ...PAGE_ARTIFACT } = PAGE;
const LIBRARY: BotLibrary = { botId: "a", threads: [{ threadId: "main:a", title: null, artifacts: [PAGE_ARTIFACT] }] };

function shell(calls: Call[], failOpen: () => boolean) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") {
          const base: BoardView = { bots: [BOT], roles: [], models: MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" };
          return params.botId === null ? base : { ...base, ...mainThread("a", ITEMS) };
        }
        if (method === "bot.library") return LIBRARY;
        if (method === "shell.openPage") {
          if (failOpen()) throw Object.assign(new Error("gone"), { code: "method_failed" });
          return { path: "/tmp/v3.html" };
        }
        if (method === "shell.savePage") return { path: "/tmp/Mortgage calculator.html" };
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "activity.cards" || method === "routine.list") return [];
        return null;
      },
    },
  };
}

async function openApp(calls: Call[], failOpen: () => boolean = () => false): Promise<App> {
  const app = await open("../../../../App.tsx", { platform: "macos", width: 1200, height: 900, modules: shell(calls, failOpen) });
  await app.waitFor("id:conv-bot-a");
  await app.press("id:conv-bot-a");
  await app.waitFor("id:page-g7");
  return app;
}

const pageCalls = (calls: Call[]) => calls.filter((call) => call.method.startsWith("shell.") && call.method.endsWith("Page"));

describe("Web page artifacts in the app (ADR-0070, DESIGN.md §38)", () => {
  test("the card names the page, its version and that AI made it, and opens or saves the newest version", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    expect(app.shows("id:page-g7 >> role:header[Mortgage calculator]")).toBe(true);
    expect(app.shows("id:page-g7 >> text:Web page · Version 3 · 1h")).toBe(true);
    expect(app.shows("id:page-g7-notice >> text:Made by AI. Its data is not checked.")).toBe(true);
    expect(app.accessibility("id:page-g7-open")?.label).toBe("Open Mortgage calculator in your default browser");

    await app.press("id:page-g7-open");
    await app.press("id:page-g7-save");
    expect(pageCalls(calls)).toEqual([
      { method: "shell.openPage", params: { botId: "a", pageId: 7 } },
      { method: "shell.savePage", params: { botId: "a", pageId: 7 } },
    ]);
  });

  test("Versions lists every version, newest first with its note, and opens the one picked", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.press("id:page-g7-versions");
    await app.waitFor("id:page-g7-version-1");
    const y = (version: number) => app.layout(`id:page-g7-version-${version}`)!.y;
    expect(y(3) < y(2) && y(2) < y(1)).toBe(true);
    expect(app.accessibility("id:page-g7-version-2")?.label).toBe("Version 2, Adds an extra-payment field · 2h");
    await app.press("id:page-g7-version-1");
    expect(pageCalls(calls)).toEqual([{ method: "shell.openPage", params: { botId: "a", pageId: 7, version: 1 } }]);
  });

  test("a failed open says why on the card, in place of the notice, until the next try", async () => {
    let fail = true;
    const app = await openApp([], () => fail);
    await app.press("id:page-g7-open");
    await app.waitFor("id:page-g7-notice >> text:Couldn't open it: The operation failed.", { timeout: 2_000 });
    fail = false;
    await app.press("id:page-g7-open");
    await app.waitFor("id:page-g7-notice >> text:Made by AI. Its data is not checked.");
  });

  test("the carousel and the Library list the page as a Web page; pressing it opens the newest version in the browser", async () => {
    const calls: Call[] = [];
    const app = await openApp(calls);
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("id:artifact-carousel-g7");
    expect(app.accessibility("id:artifact-carousel-g7")?.label).toBe("Open Web page · Version 3: Mortgage calculator");
    await app.press("id:artifact-carousel-g7");

    await app.press("id:inspector-tab-library");
    await app.waitFor("id:artifact-library-g7");
    await app.press("id:inspector-library-filter-page");
    expect(app.shows("id:artifact-library-g7")).toBe(true);
    await app.press("id:inspector-library-filter-report");
    await app.waitFor("id:inspector-library-no-match");
    await app.press("id:inspector-library-filter-page");
    await app.press("id:artifact-library-g7");
    expect(pageCalls(calls)).toEqual([
      { method: "shell.openPage", params: { botId: "a", pageId: 7 } },
      { method: "shell.openPage", params: { botId: "a", pageId: 7 } },
    ]);
    // A page never opens the detail panel.
    expect(app.shows("id:inspector-doc-g7")).toBe(false);
  });
});
