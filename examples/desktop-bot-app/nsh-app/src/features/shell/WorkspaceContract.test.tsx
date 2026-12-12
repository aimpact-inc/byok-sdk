import { describe, expect, open, test } from "nsh/test";
import type { BotConnectorsView, BotResourcesView } from "../../../../src/bridge/domains/bot.ts";
import type { BoardView } from "../../../../src/host/conversation/types.ts";
import type { BotLibrary, BotView } from "../../../../src/host/conversation/view.ts";
import type { ThreadGroup, ThreadSummary } from "../../../../src/host/threads/project.ts";
import { COMPARE, READY } from "../conversation/genui/fixtures.ts";
import { mainId, mainSummary } from "../threads/testkit.ts";
import { buildWorkspaceContract, workspaceContractTranslations } from "./workspaceContract.ts";

type Call = { readonly method: string; readonly params: any };

const SECRET_FOLDER_PATH = "/Users/alice/private-vault/portfolio-docs";
const SECRET_FILE_PATH = "/Users/alice/.byok/bots/analyst/files/q4-notes.pdf";

const BOT_A: BotView = {
  id: "bot-a",
  name: "Analyst",
  role: "Writes financial memos",
  persona: "Concise.",
  model: "zai-chat",
  toolsets: ["market-mcp"],
  skills: ["sec-filings"],
  archived: false,
  state: "idle",
  pendingApprovals: 0,
  mainThreadId: mainId("bot-a"),
};

const BOT_B: BotView = {
  id: "bot-b",
  name: "Coordinator",
  role: "Routes tasks",
  persona: "Direct.",
  model: "zai-chat",
  archived: false,
  state: "idle",
  pendingApprovals: 0,
  mainThreadId: mainId("bot-b"),
};

const MAIN_THREAD = mainSummary("bot-a");
const WATCH_THREAD: ThreadSummary = {
  id: "watch:a:nvda",
  botId: "bot-a",
  origin: "watch",
  title: "NVDA price alert",
  state: "open",
  status: "waiting",
  approvals: [],
  at: 30,
};
const ROUTINE_THREAD: ThreadSummary = {
  id: "routine:a:daily",
  botId: "bot-a",
  origin: "routine",
  title: "Morning digest",
  state: "open",
  status: "waiting",
  approvals: [],
  at: 20,
};
const DELEGATION_THREAD: ThreadSummary = {
  id: "del:a:d1",
  botId: "bot-a",
  origin: "delegation",
  title: "Review 10-K",
  state: "open",
  status: "working",
  from: "bot-b",
  approvals: [],
  at: 40,
};

const GROUPS: readonly ThreadGroup[] = [
  { status: "working", threads: [DELEGATION_THREAD], total: 1 },
  { status: "waiting", threads: [WATCH_THREAD, ROUTINE_THREAD], total: 2 },
  { status: "idle", threads: [MAIN_THREAD], total: 1 },
];

const RESOURCES_VIEW: BotResourcesView = {
  supported: true,
  resources: [
    { id: "r-folder", kind: "folder", name: "Filings", path: SECRET_FOLDER_PATH, access: "write", added: 1, available: true },
    { id: "r-file", kind: "file", name: "q4-notes.pdf", path: SECRET_FILE_PATH, access: "read", added: 2, available: false },
  ],
};

const CONNECTORS_VIEW: BotConnectorsView = {
  connectors: [
    { id: "cloudflare", connection: "connected", enabled: true, watches: 1 },
  ],
};

const LIBRARY: BotLibrary = {
  botId: "bot-a",
  threads: [
    {
      threadId: MAIN_THREAD.id,
      title: null,
      artifacts: [
        READY.item,
        COMPARE,
      ],
    },
  ],
};

function boardView(params: { botId: string | null; threadId: string | null }): BoardView {
  const base: BoardView = {
    bots: [BOT_A, BOT_B],
    roles: [],
    models: [{ id: "zai-chat", label: "ZAI Chat", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: false, resources: true }],
    groups: [],
    needsYou: 0,
    topicNeedsYou: [],
    busy: false,
    deviceName: "Studio Mac",
  };
  if (params.botId === null) return base;
  const threads = [MAIN_THREAD, WATCH_THREAD, ROUTINE_THREAD, DELEGATION_THREAD];
  const current = threads.find((t) => t.id === (params.threadId ?? MAIN_THREAD.id)) ?? MAIN_THREAD;
  return {
    ...base,
    bot: { botId: params.botId, groups: params.botId === "bot-a" ? GROUPS : [] },
    thread: {
      botId: params.botId,
      threadId: current.id,
      thread: current,
      items: [],
      artifacts: [],
      cancellable: [],
      forwardTargets: [],
    },
  };
}

function shellModules(
  calls: Call[],
  options: { resources?: BotResourcesView | null; connectors?: BotConnectorsView | null; library?: BotLibrary } = {},
) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return boardView(params);
        if (method === "bot.library") return options.library ?? LIBRARY;
        if (method === "routine.list") return [];
        if (method === "bot.resources") return options.resources === undefined ? RESOURCES_VIEW : options.resources;
        if (method === "bot.connectors") return options.connectors === undefined ? CONNECTORS_VIEW : options.connectors;
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "activity.cards") return [];
        return null;
      },
    },
  };
}

describe("Profile › Workspace contract projection & view (#2707)", () => {
  test("buildWorkspaceContract groups Inputs, strips resource paths, projects Capabilities & Outputs, and keeps all locales aligned", () => {
    const model = buildWorkspaceContract({
      bot: BOT_A,
      threadGroups: [
        ...GROUPS,
        {
          status: "idle",
          threads: [{ ...WATCH_THREAD, id: "watch:b:other", botId: "bot-b", title: "Other Bot watch" }],
          total: 1,
        },
      ],
      resourcesView: RESOURCES_VIEW,
      connectorsView: CONNECTORS_VIEW,
      library: LIBRARY,
    });

    expect(model.inputs).toEqual({
      watches: [{ threadId: "watch:a:nvda", title: "NVDA price alert", origin: "watch", status: "waiting" }],
      routines: [{ threadId: "routine:a:daily", title: "Morning digest", origin: "routine", status: "waiting" }],
      delegations: [{ threadId: "del:a:d1", title: "Review 10-K", origin: "delegation", status: "working", from: "bot-b" }],
    });
    expect(model.capabilities.resourcesSupported).toBe(true);
    expect(model.capabilities.resources).toEqual([
      { id: "r-folder", name: "Filings", kind: "folder", access: "write", available: true },
      { id: "r-file", name: "q4-notes.pdf", kind: "file", access: "read", available: false },
    ]);
    const serialized = JSON.stringify(model);
    expect(serialized).not.toContain(SECRET_FOLDER_PATH);
    expect(serialized).not.toContain(SECRET_FILE_PATH);
    expect(serialized).not.toContain("Writes financial memos");
    expect(model.capabilities.confirmableActions).toEqual([
      { id: "connector:cloudflare", kind: "connector", name: "cloudflare", labelKey: "workspaceContract.capabilities.action.cloudflareWatches" },
      { id: "toolset:market-mcp", kind: "toolset", name: "market-mcp" },
      { id: "skill:sec-filings", kind: "skill", name: "sec-filings" },
    ]);
    expect(model.outputs).toEqual({ artifacts: 2, reports: 1, widgets: 1 });

    // Null / unmocked responses degrade safely without throwing.
    const empty = buildWorkspaceContract({ bot: BOT_B, threadGroups: null, resourcesView: null, connectorsView: null, library: null });
    expect(empty).toEqual({
      inputs: { watches: [], routines: [], delegations: [] },
      capabilities: { resourcesSupported: null, resources: [], confirmableActions: [] },
      outputs: { artifacts: 0, reports: 0, widgets: 0 },
    });

    // Feature-local translations keep identical key sets across en, zh-Hans, and zh-Hant.
    const enKeys = Object.keys(workspaceContractTranslations.en).sort();
    expect(Object.keys(workspaceContractTranslations["zh-Hans"]).sort()).toEqual(enKeys);
    expect(Object.keys(workspaceContractTranslations["zh-Hant"]).sort()).toEqual(enKeys);
  });

  test("Inspector › Library renders Inputs → Capabilities → Outputs in order, never exposes paths/persona/switches, and never calls watch.view or routine.list", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1100,
      modules: shellModules(calls),
    });

    await app.waitFor("id:conv-bot-bot-a");
    // The overview reads every Bot's routines; from here on, the Library reads none.
    await app.waitUntil(() => calls.some((call) => call.method === "routine.list"));
    await app.press("id:conv-bot-bot-a");
    const mark = calls.length;
    await app.keyboard.press("mod+alt+2");
    await app.waitFor("id:inspector-library-tab");
    await app.waitFor("id:workspace-contract-resource-r-folder");
    await app.waitFor("id:workspace-contract-action-connector:cloudflare");
    await app.waitFor("id:inspector-library");

    // Vertical order: Inputs -> Capabilities -> Outputs (wrapping LibrarySection).
    const inputsBox = app.layout("id:workspace-contract-inputs")!;
    const capabilitiesBox = app.layout("id:workspace-contract-capabilities")!;
    const outputsBox = app.layout("id:workspace-contract-outputs")!;
    const libraryBox = app.layout("id:inspector-library")!;
    expect(inputsBox.y).toBeLessThan(capabilitiesBox.y);
    expect(capabilitiesBox.y).toBeLessThan(outputsBox.y);
    expect(outputsBox.y).toBeLessThanOrEqual(libraryBox.y);

    // Inputs show watches, routines, and delegations with sender Bot name.
    expect(app.shows("id:workspace-contract-input-watch:a:nvda >> text:NVDA price alert")).toBe(true);
    expect(app.shows("id:workspace-contract-input-routine:a:daily >> text:Morning digest")).toBe(true);
    expect(app.shows("id:workspace-contract-input-del:a:d1 >> text:Review 10-K")).toBe(true);
    expect(app.shows("id:workspace-contract-input-del:a:d1 >> text:From Coordinator")).toBe(true);

    // Capabilities show resources (with unavailable warning) and read-only confirmable action badges.
    expect(app.shows("id:workspace-contract-resource-r-folder >> text:Filings")).toBe(true);
    expect(app.shows("id:workspace-contract-resource-r-file-unavailable >> text:Unavailable")).toBe(true);
    expect(app.shows("id:workspace-contract-action-connector:cloudflare >> text:Cloudflare watches")).toBe(true);
    expect(app.shows("id:workspace-contract-action-toolset:market-mcp >> text:Toolset: market-mcp")).toBe(true);
    expect(app.shows("id:workspace-contract-action-skill:sec-filings >> text:Skill: sec-filings")).toBe(true);

    // Outputs summary & embedded LibrarySection stay intact.
    expect(app.shows("id:workspace-contract-outputs >> text:1 report · 1 widget")).toBe(true);
    expect(app.shows("id:inspector-library-search")).toBe(true);
    expect(app.shows("id:inspector-edit-bot")).toBe(true);

    // Strict non-leakage & read-only invariants.
    const allText = app.texts().join(" ");
    expect(allText).not.toContain(SECRET_FOLDER_PATH);
    expect(allText).not.toContain(SECRET_FILE_PATH);
    // The role is the Bot's tag under its name (owner 2026-12-11); its persona stays in its settings.
    expect(app.shows("id:inspector-library-tab >> text:Writes financial memos")).toBe(true);
    expect(allText).not.toContain("Concise.");
    expect(app.shows("id:inspector-autonomy-switch")).toBe(false);
    expect(app.shows("id:conv-connector-cloudflare-switch")).toBe(false);
    expect(calls.some((call) => call.method === "watch.view")).toBe(false);
    expect(calls.slice(mark).some((call) => call.method === "routine.list")).toBe(false);

    // Pressing an Input item opens its thread.
    await app.press("id:workspace-contract-input-watch:a:nvda");
    await app.waitUntil(() => calls.some((call) => call.method === "board.view" && call.params?.threadId === "watch:a:nvda"));
  });
});
