import type { ProviderStatus } from "../../../../src/custody/protocol.ts";
import { platform, Storage } from "nsh";
import { describe, expect, open, test, type App } from "nsh/test";
import type { SupervisedHostState } from "../../../../src/bridge/protocol.ts";
import brand from "../../../../brand.config.ts";
import brandUi from "../../../brand/ui.ts";
import {
  appMenuSections,
  buildApplicationMenuItems,
  buildTrayMenuItems,
  fitIntoWorkArea,
  mainWindowChrome,
  shortcutLabel,
  type ApplicationMenuBuildOptions,
} from "../../desktop.ts";
import { bridge, BridgeCallError, createBridge } from "../../bridge.ts";
import { boardPins, describeHostState, loadBoardPins, runShellStartFresh, trayStatusLabel, type ShellStart } from "../../store.ts";
import { mainThread } from "../threads/testkit.ts";
import { formatDate } from "../../i18n.ts";
import { LIGHT_TOKENS } from "../../ui/resolved-tokens.fixture.ts";

const SNAPSHOT_AT = "2026-12-01T08:30:00.000Z";

const RUNNING_HOST: SupervisedHostState = { state: "running", pid: 4100, activeWork: 0 };
const RETURNING_BOT = {
  id: "bot-1",
  name: "Writer",
  role: "Writes",
  persona: "Short.",
  model: "claude",
  archived: false,
  state: "idle",
  pendingApprovals: 0,
  mainThreadId: "main:bot-1",
};
const PENDING: ShellStart = { status: "pending" };
const STARTED: ShellStart = { status: "started" };
/** The labels of the latest tray menu the app set (`Tray.set`, faked: its arguments cross as JSON). */
const trayLabels = (trays: readonly unknown[]): string[] =>
  ((trays.at(-1) as { menu?: { label?: string }[] } | null | undefined)?.menu ?? []).flatMap((item) => (item.label === undefined ? [] : [item.label]));
const START_FAILED: ShellStart = {
  status: "failed",
  error: new BridgeCallError("host_exited", "No packaged Host binary"),
};

function makeStoredStatus(overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    profile_ref: "zai-tray",
    display_name: "ZAI Tray",
    enabled: true,
    provider_kind: "zai",
    adapter: "openai_compatible",
    auth_mode: "bearer",
    base_url: "https://api.z.ai/api/coding/paas/v4",
    model: "glm-4.7",
    capabilities: [],
    created_at: "2026-11-25T00:00:00.000Z",
    profile_revision: "rev-1",
    profile_hash: "0".repeat(64),
    secret_configured: true,
    configuration_pending: false,
    updated_at: "2026-11-25T00:00:00.000Z",
    pi_model: {
      api: "openai-completions",
      contextWindow: 204800,
      maxTokens: 131072,
      reasoning: true,
      thinkingLevel: "medium",
      compat: {
        supportsStore: false,
        supportsReasoningEffort: false,
        maxTokensField: "max_tokens",
        thinkingFormat: "zai",
      },
    },
    ...overrides,
  };
}

function shellModules(
  hostState: SupervisedHostState | null,
  onCall: (method: string, params: unknown) => unknown | Promise<unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: hostState },
      "ByokShell.call": onCall,
      ...extra,
    },
  };
}

const BOT_A = { ...RETURNING_BOT, id: "bot-a", mainThreadId: "main:bot-a", name: "Writer" };
const BOT_B = { ...RETURNING_BOT, id: "bot-b", mainThreadId: "main:bot-b", name: "Reviewer", role: "Reviews", model: "zai/glm-4.7" };
const MODELS = [{ id: "zai/glm-4.7", label: "ZAI GLM-4.7", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: true }];

/** A running shell listing `bots`; `conversation` answers `board.view` per selected Bot, `command` the rest (null). */
function botShell(
  calls: { method: string; params: any }[],
  bots: readonly unknown[] = [BOT_A, BOT_B],
  command: (method: string, params: any) => unknown = () => null,
  cancellable: readonly string[] = [],
) {
  return shellModules(RUNNING_HOST, (method, params: any) => {
    calls.push({ method, params });
    if (method === "keys.list") return [];
    if (method === "board.view") {
      return {
        bots,
        roles: [brand.roles[0]!],
        models: MODELS,
        groups: [], needsYou: 0, busy: false,
        ...(params?.botId ? { ...mainThread(params.botId, [], cancellable) } : {}),
      };
    }
    if (method === "bot.library") return { botId: params?.botId, threads: [] };
    if (method === "routine.list") return [];
    if (method === "bot.memory") {
      return { resident: { byteCount: 100, limitBytes: 8192, overLimit: false, modifiedAt: "2026-12-07T10:00:00.000Z", text: "" }, notes: null, schedule: { on: false, hour: 3, minute: 0, tz: "UTC" }, lastDream: null, nextDream: null };
    }
    if (method === "activity.cards") return [];
    if (method === "settings.loginItem") return { supported: true, enabled: false };
    if (method === "settings.get") return { dreaming: { models: [] }, nextPrompt: { enabled: true } };
    if (method === "settings.toolsets") return { revision: "r1", toolsets: [] };
    if (method === "settings.skills") return { revision: "s1", skills: [] };
    return command(method, params);
  });
}

/** Settings › Agents › Pi provider keys, reached from the keyboard as a person does. */
async function openPiKeys(app: App) {
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-agents");
  await app.press("id:settings-agents-pi");
  await app.waitFor("id:keys-screen");
}

describe("BYOK NSH shell: Bot list, conversation, inspector, settings mode (#2696)", () => {
  test("opens in Bots mode with the Bot list and no hidden Settings, Activity or Keys trees", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 820, modules: botShell(calls) });

    await app.waitFor("id:conv-bot-bot-a");
    // It opens on All, above the Bot list; no Bot row is selected while All shows.
    expect(app.shows("id:board-section")).toBe(true);
    expect(app.shows("id:conversation-section")).toBe(false);
    expect(app.accessibility("id:shell-all")?.selected).toBe(true);
    expect(app.accessibility("id:conv-bot-bot-a")?.selected).toBe(false);
    expect(app.shows("id:conv-bot-bot-b")).toBe(true);
    // A Bot shows its role, never which AI runs it: that stays in its settings (owner 2026-12-11).
    expect(app.shows("id:conv-bot-bot-b >> text:Reviews")).toBe(true);
    expect(app.shows("text:ZAI GLM-4.7")).toBe(false);
    expect(app.shows("id:settings-section")).toBe(false);
    expect(app.shows("id:keys-screen")).toBe(false);
    expect(app.shows("id:inspector")).toBe(false);
    expect(app.shows("id:host-status")).toBe(true);
    expect(app.shows("id:open-settings")).toBe(true);
    // The old shell's debug header, sections and sidebar controls are gone.
    expect(app.texts().join(" ")).not.toContain("Platform:");
    expect(app.shows("id:quit-app-btn")).toBe(false);
    expect(app.shows("id:appearance-tabs")).toBe(false);
    expect(app.window("main").state()?.visible).toBe(true);

    await app.press("id:conv-bot-bot-b");
    expect(app.accessibility("id:conv-bot-bot-b")?.selected).toBe(true);
    await app.waitFor("id:conv-header-role >> text:Reviews");
    // One store-owned board.view load per Bot selection: nothing else in the shell reads it.
    await app.waitUntil(() => calls.some((call) => call.method === "board.view" && call.params?.botId === "bot-b"));
  });

  test("each Bot row previews its latest row with its time, or names its role while it has none (#2698 D1)", async () => {
    const calls: { method: string; params: any }[] = [];
    const now = Date.now();
    const bots = [
      { ...BOT_A, last: { kind: "reply", text: "Draft ready.", at: now } },
      { ...BOT_B, last: { kind: "input", text: "Check this", at: now } },
      { ...RETURNING_BOT, id: "bot-c", name: "Cleaner", last: { kind: "clear", at: now } },
      { ...RETURNING_BOT, id: "bot-d", name: "Plain" },
    ];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 820, modules: botShell(calls, bots) });
    await app.waitFor("id:conv-bot-bot-a");
    expect(app.shows("id:conv-bot-bot-a >> text:Draft ready.")).toBe(true);
    expect(app.shows("id:conv-bot-bot-b >> text:You: Check this")).toBe(true);
    expect(app.shows("id:conv-bot-bot-c >> text:Context cleared")).toBe(true);
    expect(app.shows("id:conv-bot-bot-d >> text:Writes")).toBe(true);
    expect(app.shows("id:conv-bot-bot-a-time")).toBe(true);
    expect(app.shows("id:conv-bot-bot-d-time")).toBe(false);
  });

  test("a long preview stays on one line, so every Bot row keeps its height (#2716)", async () => {
    const calls: { method: string; params: any }[] = [];
    const now = Date.now();
    // The Host's longest preview: 120 code points (`PREVIEW_MAX_CHARS`), here CJK, which wraps the most.
    const long = `${"这是一条很长的回复，会在侧栏里被截成一行。".repeat(6).slice(0, 119)}…`;
    const bots = [
      { ...BOT_A, last: { kind: "reply", text: long, at: now } },
      { ...BOT_B, last: { kind: "reply", text: "On it.", at: now } },
    ];
    const app = await open("../../../App.tsx", { platform: "windows", width: 1280, height: 820, modules: botShell(calls, bots) });
    await app.waitFor("id:conv-bot-bot-a");
    expect(app.layout("id:conv-bot-bot-a")?.height).toBe(app.layout("id:conv-bot-bot-b")?.height);
  });

  test("a Bot row shows its pending approvals as a badge and a glyph before its preview; the tray totals them (#2698 D2)", async () => {
    const calls: { method: string; params: any }[] = [];
    const now = Date.now();
    const bots = [
      { ...BOT_A, state: "working", pendingApprovals: 2, last: { kind: "input", text: "Merge it", at: now } },
      { ...BOT_B, state: "working", last: { kind: "reply", text: "On it.", at: now } },
      { ...RETURNING_BOT, id: "bot-c", name: "Stuck", state: "runtime_unavailable", pendingApprovals: 1 },
    ];
    const trays: unknown[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      modules: { ...botShell(calls, bots), "nsh/desktop": { "Tray.set": (options: unknown) => trays.push(options) } },
    });
    await app.waitFor("id:conv-bot-bot-a-approvals");
    expect(app.accessibility("id:conv-bot-bot-a-approvals")?.label).toBe("2 approvals pending");
    expect(app.shows("id:conv-bot-bot-a-approvals >> text:2")).toBe(true);
    expect(app.accessibility("id:conv-bot-bot-a")?.label).toBe("Writer, Writes, Working, 2 approvals pending");
    // Pending approvals take the glyph over Working; an unavailable runtime keeps its own.
    expect(app.accessibility("id:conv-bot-bot-a-state")?.label).toBe("2 approvals pending");
    expect(app.shows("id:conv-bot-bot-a-state >> text:!")).toBe(true);
    expect(app.accessibility("id:conv-bot-bot-b-state")?.label).toBe("Working");
    expect(app.shows("id:conv-bot-bot-b-approvals")).toBe(false);
    expect(app.accessibility("id:conv-bot-bot-b")?.label).toBe("Reviewer, Reviews, Working");
    expect(app.accessibility("id:conv-bot-bot-c-state")?.label).toBe("AI unavailable");
    expect(app.accessibility("id:conv-bot-bot-c-approvals")?.label).toBe("1 approval pending");

    // The same numbers, summed, are the tray's line under its status.
    await app.waitUntil(() => trayLabels(trays).includes("3 approvals needed"));
    expect(trayLabels(trays).slice(0, 2)).toEqual(["● Active tasks: 0", "3 approvals needed"]);
  });

  test("the app-icon badge follows the Bot list's pending approvals total and clears at 0 (ADR-055 D2)", async () => {
    const calls: { method: string; params: any }[] = [];
    // `board.view` answers from these rows on each read, so changing them and reading again moves the total.
    const bots = [{ ...BOT_A }, { ...BOT_B }];
    const badges: number[] = [];
    const trays: unknown[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      modules: {
        ...botShell(calls, bots),
        nsh: { "Notifications.setBadge": (count: number) => void badges.push(count) },
        "nsh/desktop": { "Tray.set": (options: unknown) => trays.push(options) },
      },
    });
    await app.waitFor("id:conv-bot-bot-a");
    await app.waitUntil(() => badges.length > 0);
    expect(badges).toEqual([0]);

    bots[0]!.pendingApprovals = 2;
    await app.press("id:conv-bot-bot-b");
    await app.waitFor("id:conv-bot-bot-a-approvals");
    await app.waitUntil(() => badges.at(-1) === 2);
    // One number in three places: the row's badge, the tray line and the app icon.
    expect(app.accessibility("id:conv-bot-bot-a-approvals")?.label).toBe("2 approvals pending");
    expect(trayLabels(trays)).toContain("2 approvals needed");

    bots[0]!.pendingApprovals = 0;
    await app.press("id:conv-bot-bot-a");
    await app.waitUntil(() => badges.at(-1) === 0);
    expect(app.shows("id:conv-bot-bot-a-approvals")).toBe(false);
    // Each change sets the badge once; resyncs of the menus with the same total leave it alone.
    expect(badges).toEqual([0, 2, 0]);
  });

  test("a platform that refuses the badge shows nothing about it and keeps the tray line (ADR-055 D2)", async () => {
    const calls: { method: string; params: any }[] = [];
    const trays: unknown[] = [];
    let refused = 0;
    const app = await open("../../../App.tsx", {
      platform: "linux",
      width: 1280,
      height: 820,
      modules: {
        ...botShell(calls, [{ ...BOT_A, pendingApprovals: 1 }, BOT_B]),
        nsh: {
          "Notifications.setBadge": () => {
            refused += 1;
            throw Object.assign(new Error("notifications are not granted"), { code: "ERR_ACCESS_DENIED" });
          },
        },
        "nsh/desktop": { "Tray.set": (options: unknown) => trays.push(options) },
      },
    });
    await app.waitFor("id:conv-bot-bot-a-approvals");
    await app.waitUntil(() => trayLabels(trays).includes("1 approval needed"));
    await app.waitUntil(() => refused > 0);
    expect(app.shows("role:alert")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("not granted");
  });

  test("Settings mode replaces the sidebar with its pages, keeps each page's cards, and Back returns to the Bots", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");

    await app.press("id:open-settings");
    await app.waitFor("id:settings-page-general");
    expect(app.shows("id:conv-bot-bot-a")).toBe(false);
    expect(app.shows("id:conversation-section")).toBe(false);
    expect(app.accessibility("id:settings-nav-general")?.selected).toBe(true);
    expect(app.shows("id:appearance-tabs")).toBe(true);
    expect(app.shows("id:settings-language")).toBe(true);
    expect(app.shows("id:settings-price-convention")).toBe(true);

    const pages: [string, string][] = [
      ["settings-nav-device", "settings-page-device"],
      ["settings-nav-agents", "settings-page-agents"],
      ["settings-nav-skills", "settings-page-skills"],
      ["settings-nav-mcp", "settings-mcp-card"],
      ["settings-nav-updates", "update-card"],
    ];
    for (const [nav, page] of pages) {
      await app.press(`id:${nav}`);
      await app.waitFor(`id:${page}`);
      expect(app.accessibility(`id:${nav}`)?.selected).toBe(true);
      expect(app.shows("id:settings-page-general")).toBe(false);
    }

    await app.press("id:settings-nav-agents");
    await app.press("id:settings-agents-pi");
    await app.waitFor("id:keys-screen");
    expect(app.accessibility("id:settings-nav-agents")?.selected).toBe(true);
    await app.press("id:settings-back-agents");
    await app.waitFor("id:settings-page-agents");

    await app.press("id:settings-back");
    await app.waitFor("id:conv-bot-bot-a");
    expect(app.shows("id:settings-section")).toBe(false);
    // The selected Bot stays selected across settings and back.
    expect(app.accessibility("id:conv-bot-bot-a")?.selected).toBe(true);

    // Settings… (mod+,) and Check for Updates… reach the same pages from the keyboard.
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-page-general");
  });

  test("web pages are tabs of the right panel's bar after Threads and Library, with ✕ on the selected one only (ADR-0073 D5)", async () => {
    const calls: { method: string; params: any }[] = [];
    const page = (id: string, title: string, control: "bot" | "user" | "idle", opener: unknown) => ({
      id, url: `https://${id}.example/report`, title, opener, control, clean: false,
      canGoBack: true, canGoForward: false, needsYou: null, viewerUrl: `http://127.0.0.1:9482/view?tab=${id}&t=x`,
    });
    let tabs = [
      page("p1", "Quarterly results", "bot", { kind: "bot", botId: "bot-a", threadId: "t1", threadTitle: "Research" }),
      page("p2", "Docs", "idle", { kind: "user" }),
    ];
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1440, height: 820,
      modules: botShell(calls, [BOT_A, BOT_B], (method, params) => {
        if (method === "browser.view") return { state: "ready", viewerOrigin: "http://127.0.0.1:9482", tabs, importOffered: false };
        if (method === "browser.close") {
          tabs = tabs.filter((tab) => tab.id !== params.tabId);
          return null;
        }
        return null;
      }),
    });
    await app.press("id:conv-bot-bot-a");
    await app.press("id:inspector-toggle");
    await app.waitFor("id:inspector-page-p1");
    await app.waitFor("id:inspector-new-page");
    // Threads shows: no page tab is selected, so none shows its ✕.
    expect(app.shows("id:inspector-page-p1-close")).toBe(false);
    expect(app.shows("id:inspector-page-p2-close")).toBe(false);

    await app.press("id:inspector-page-p1");
    await app.waitFor("id:browser-pane");
    expect(app.accessibility("id:inspector-page-p1")?.selected).toBe(true);
    expect(app.shows("id:inspector-page-p1-close")).toBe(true);
    expect(app.shows("id:inspector-page-p2-close")).toBe(false);
    await app.waitFor("text:p1.example");
    // The Bot's thread works on it: Pause and Let me do it hand the page to the person.
    await app.waitFor("id:browser-status-working");
    await app.press("id:browser-take-over");
    await app.waitUntil(() => calls.some((call) => call.method === "browser.setControl" && call.params.control === "user"));

    // ✕ closes the page; the tab before it, else Threads, shows.
    await app.press("id:inspector-page-p1-close");
    await app.waitUntil(() => calls.some((call) => call.method === "browser.close" && call.params.tabId === "p1"));
    await app.waitFor("id:inspector-page-p1", { state: "gone" });
    expect(app.accessibility("id:inspector-page-p2")?.selected).toBe(true);
  });

  test("closing the last page keeps it selected with its error visible on failure, and Clear browser data confirms on null reply (ADR-0073)", async () => {
    const calls: { method: string; params: any }[] = [];
    let failClose = true;
    let tabs = [{
      id: "p1", url: "", title: "", opener: { kind: "user" as const }, control: "idle" as const, clean: false,
      canGoBack: false, canGoForward: false, needsYou: null, viewerUrl: "http://127.0.0.1:9482/view?tab=p1&t=x",
    }];
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1440, height: 820,
      modules: botShell(calls, [BOT_A], (method, params) => {
        if (method === "browser.view") return { state: "ready", viewerOrigin: "http://127.0.0.1:9482", tabs, importOffered: false };
        if (method === "browser.close") {
          if (failClose) throw new Error("Browser tab busy");
          tabs = tabs.filter((tab) => tab.id !== params.tabId);
          return null;
        }
        if (method === "browser.clearData") return null;
        if (method === "effects.settings") {
          return { settings: { browser: true, desktop: false }, tools: { browser: "ready", desktop: "missing" }, browserSessions: {}, desktopSession: null, threadPreviews: {} };
        }
        if (method === "permissions.rules") return { revision: "p1", tools: [], products: [] };
        return null;
      }),
    });
    await app.press("id:conv-bot-bot-a");
    await app.press("id:inspector-toggle");
    await app.waitFor("id:inspector-page-p1");
    await app.press("id:inspector-page-p1");
    await app.waitFor("id:browser-pane");

    // When browser.close fails on the only tab, the tab stays selected so the error remains visible and retryable.
    await app.press("id:inspector-page-p1-close");
    await app.waitFor("id:browser-action-error");
    expect(app.shows("text:Browser tab busy")).toBe(true);
    expect(app.accessibility("id:inspector-page-p1")?.selected).toBe(true);
    expect(app.shows("id:browser-pane")).toBe(true);

    failClose = false;
    await app.press("id:inspector-page-p1-close");
    await app.waitFor("id:inspector-page-p1", { state: "gone" });

    // Settings › What Bots can do: browser.clearData returns null on success and must show Cleared.
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-abilities");
    await app.waitFor("id:settings-browser-clear-start");
    await app.press("id:settings-browser-clear-start");
    await app.press("id:settings-browser-clear-confirm");
    await app.waitUntil(() => calls.some((call) => call.method === "browser.clearData"));
    await app.waitFor("id:settings-browser-clear >> text:Cleared. Bots start signed out everywhere.");
  });

  test("links inside Bot replies and streaming drafts open as right-panel browser tabs when the browser is ready (ADR-0073 D5)", async () => {
    const calls: { method: string; params: any }[] = [];
    const items = [
      { kind: "reply", key: "e1", text: "See [Docs](https://docs.example/guide) for details.", at: 1, folded: false, forwardable: false },
      { kind: "working", key: "tt1", turnId: "t1", draft: { text: "Checking [Live](https://live.example/status) now.", state: "open" } },
    ] as const;
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1440, height: 820,
      modules: shellModules(RUNNING_HOST, (method, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") {
          return {
            bots: [BOT_A],
            roles: [brand.roles[0]!],
            models: MODELS,
            groups: [], needsYou: 0, busy: false,
            ...(params?.botId ? mainThread(params.botId, items) : {}),
          };
        }
        if (method === "browser.view") return { state: "ready", viewerOrigin: "http://127.0.0.1:9482", tabs: [], importOffered: false };
        if (method === "browser.open") {
          return {
            id: `tab-${calls.length}`, url: params?.url ?? "", title: "", opener: { kind: "user" }, control: "idle",
            clean: false, canGoBack: false, canGoForward: false, needsYou: null, viewerUrl: "http://127.0.0.1:9482/view?tab=1&t=x",
          };
        }
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return { resident: null, notes: null, schedule: { on: false, hour: 3, minute: 0, tz: "UTC" }, lastDream: null, nextDream: null };
        if (method === "activity.cards") return [];
        return null;
      }),
    });
    await app.press("id:conv-bot-bot-a");
    await app.waitUntil(() => calls.some((call) => call.method === "browser.view"));
    await app.waitFor("text:Docs");
    await app.press("text:Docs");
    await app.waitUntil(() => calls.some((call) => call.method === "browser.open" && call.params?.url === "https://docs.example/guide"));
    await app.press("text:Live");
    await app.waitUntil(() => calls.some((call) => call.method === "browser.open" && call.params?.url === "https://live.example/status"));
  });

  test("with the browser off there are no page tabs and no + (ADR-0073 D5)", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1440, height: 820,
      modules: botShell(calls, [BOT_A, BOT_B], (method) =>
        method === "browser.view" ? { state: "off", viewerOrigin: null, tabs: [], importOffered: true } : null),
    });
    await app.press("id:conv-bot-bot-a");
    await app.press("id:inspector-toggle");
    await app.waitUntil(() => calls.some((call) => call.method === "browser.view"));
    await app.waitFor("id:inspector-tab-threads");
    expect(app.shows("id:inspector-new-page")).toBe(false);
  });

  test("the page header's sidebar button folds the whole sidebar away and brings it back; Settings and Find Bot keep it (owner 2026-12-11)", async () => {
    const calls: { method: string; params: any }[] = [];
    const LIGHTS = 78;
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      modules: { ...botShell(calls), "nsh/desktop": { titleBar: { height: 52, left: LIGHTS, right: 0 } } },
    });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.waitFor("id:conv-header");
    const toggle = app.layout("id:sidebar-toggle")!;
    const name = app.layout("id:conv-header >> text:Writer")!;
    // First in the header, before the Bot's name.
    expect(toggle.x).toBeLessThan(name.x);
    expect(app.accessibility("id:sidebar-toggle")?.label).toBe("Hide sidebar");
    expect(app.layout("id:main-pane")!.x).toBeGreaterThan(0);

    await app.press("id:sidebar-toggle");
    await app.waitUntil(() => !app.shows("id:conv-bot-bot-a"));
    expect(app.layout("id:main-pane")!.x).toBe(0);
    expect(app.accessibility("id:sidebar-toggle")?.label).toBe("Show sidebar");
    // The page now reaches the window's left edge: its header keeps clear of the traffic lights.
    expect(app.layout("id:sidebar-toggle")!.x).toBeGreaterThanOrEqual(LIGHTS);

    // The overview keeps the button, so the sidebar can always come back.
    await app.keyboard.press("mod+0");
    await app.waitFor("id:board-header >> id:sidebar-toggle");
    await app.press("id:sidebar-toggle");
    await app.waitFor("id:conv-bot-bot-a");

    // Find Bot brings a folded sidebar back for its search field; Settings always shows its navigation.
    await app.press("id:sidebar-toggle");
    await app.waitUntil(() => !app.shows("id:conv-bot-bot-a"));
    await app.keyboard.press("mod+f");
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:sidebar-toggle");
    await app.waitUntil(() => !app.shows("id:conv-bot-bot-a"));
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-section");
    expect(app.layout("id:main-pane")!.x).toBeGreaterThan(0);
    expect(app.shows("id:sidebar-toggle")).toBe(false);
  });

  test("the inspector is closed by default, toggles with its button and mod+alt+i, and switches tabs with mod+alt+1..3", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");
    // The overview reads every Bot's routines and Library; from here on, only the inspector's tabs read them.
    await app.waitUntil(() => calls.some((call) => call.method === "routine.list") && calls.some((call) => call.method === "bot.library"));
    await app.press("id:conv-bot-bot-a");
    await app.waitFor("id:inspector-toggle");
    const mark = calls.length;
    const since = () => calls.slice(mark);
    expect(app.shows("id:inspector")).toBe(false);
    expect(since().some((call) => call.method === "routine.list")).toBe(false);

    await app.press("id:inspector-toggle");
    await app.waitFor("id:inspector");
    // It opens on Threads, which reads the Bot's routines; the Library is read only once its tab shows.
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
    const inspector = app.layout("id:inspector")!;
    expect(inspector.width).toBe(360);
    expect(inspector.x + inspector.width).toBe(1280);
    await app.waitUntil(() => since().some((call) => call.method === "routine.list"));
    expect(since().some((call) => call.method === "bot.library")).toBe(false);
    // The renderer no longer lists activity cards: what the Bot does is the Threads tab's.
    expect(calls.some((call) => call.method === "activity.cards")).toBe(false);

    await app.keyboard.press("mod+alt+2");
    await app.waitFor("id:inspector-library-tab");
    // Library is the Bot's page: its name and role over its artifacts, no settings (persona, switches), no sub-tabs.
    expect(app.shows("id:inspector-library-tab >> text:Writes")).toBe(true);
    expect(app.shows("text:Short.")).toBe(false);
    expect(app.shows("id:inspector-autonomy-switch")).toBe(false);
    await app.waitFor("id:inspector-library");
    await app.waitUntil(() => since().some((call) => call.method === "bot.library"));

    await app.keyboard.press("mod+alt+3");
    await app.waitFor("id:inspector-preview-empty");
    expect(app.accessibility("id:inspector-tab-preview")?.selected).toBe(true);
    expect(app.shows("id:inspector-library")).toBe(false);
    // Preview is a closable tab: its ✕ takes it away and Threads shows; mod+alt+3 brings it back.
    await app.press("id:inspector-tab-preview-close");
    await app.waitFor("id:inspector-tab-preview", { state: "gone" });
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
    await app.keyboard.press("mod+alt+3");
    await app.waitFor("id:inspector-tab-preview");

    await app.keyboard.press("mod+alt+i");
    await app.waitFor("id:inspector", { state: "gone" });
    await app.keyboard.press("mod+alt+i");
    await app.waitFor("id:inspector");

    // Library's Edit Bot… opens the Bot's settings as a closable tab beside the others.
    await app.press("id:inspector-tab-library");
    await app.press("id:inspector-edit-bot");
    await app.waitFor("id:bot-settings");
    expect(app.accessibility("id:inspector-tab-settings")?.selected).toBe(true);
    await app.press("id:inspector-tab-settings-close");
    await app.waitFor("id:inspector-tab-settings", { state: "gone" });
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
  });

  test("dragging a column's edge resizes it within its limits; the widths are kept and come back at launch", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1400,
      height: 820,
      modules: botShell(calls),
      storage: { "pane-widths": JSON.stringify({ sidebar: 260, inspector: 400 }) },
    });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("id:inspector");
    // The kept widths come back at launch.
    await app.waitUntil(() => app.layout("id:inspector")?.width === 400);
    expect(app.layout("id:shell-sidebar-column")?.width).toBe(260);

    // The first handle is the sidebar's edge, the second the inspector's.
    expect(app.count("label:Resize columns")).toBe(2);
    await app.drag("label:Resize columns >> nth=0", { x: 60 });
    await app.waitUntil(() => JSON.parse(app.storage()["pane-widths"] ?? "{}").sidebar === 320);
    expect(app.layout("id:shell-sidebar-column")?.width).toBe(320);
    expect(JSON.parse(app.storage()["pane-widths"]!).inspector).toBe(400);
    // Past its maximum the sidebar stops at 400.
    await app.drag("label:Resize columns >> nth=0", { x: 300 });
    await app.waitUntil(() => JSON.parse(app.storage()["pane-widths"] ?? "{}").sidebar === 400);
    expect(app.layout("id:shell-sidebar-column")?.width).toBe(400);
    // The inspector grows when its edge moves left.
    await app.drag("label:Resize columns >> nth=1", { x: -80 });
    await app.waitUntil(() => app.layout("id:inspector")?.width === 480);
    expect(JSON.parse(app.storage()["pane-widths"]!).inspector).toBe(480);

    // Widen takes the panel to the widest this window allows (1400 − the 400 pt sidebar − the centre's 400 pt);
    // pressed again, back to the width it had.
    await app.press("id:inspector-widen");
    await app.waitUntil(() => app.layout("id:inspector")?.width === 600);
    expect(app.accessibility("id:inspector-widen")?.label).toBe("Narrow panel");
    await app.press("id:inspector-widen");
    await app.waitUntil(() => app.layout("id:inspector")?.width === 480);
  });

  test("the right panel is a browser-like strip in the title bar row: pinned icon tabs, Widen and Hide; Hide gives the focus back", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1400, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.press("id:inspector-toggle");
    await app.waitFor("id:inspector");
    // The page's Show button leaves while the panel's own Hide shows; the strip shares the title bar row.
    expect(app.shows("id:inspector-toggle")).toBe(false);
    expect(app.layout("id:inspector-header")?.y).toBe(0);
    // Threads and Library are pinned, as a browser's pinned tabs: an icon, the name in the label and a tooltip.
    expect(app.shows("id:inspector-tab-threads >> text:Tasks")).toBe(false);
    expect(app.accessibility("id:inspector-tab-threads")?.label).toBe("Tasks (⌥⌘1)");
    expect(app.layout("id:inspector-tab-threads")!.width).toBeLessThanOrEqual(40);
    expect(app.accessibility("id:inspector-tab-threads")?.selected).toBe(true);
    await app.press("id:inspector-tab-library");
    expect(app.accessibility("id:inspector-tab-library")?.selected).toBe(true);

    await app.press("id:inspector-close");
    await app.waitFor("id:inspector", { state: "gone" });
    await app.waitFor("id:inspector-toggle");
    // The focus came back to the page's Show button: Space presses it and the panel opens again.
    await app.keyboard.press("space");
    await app.waitFor("id:inspector");
  });

  test("the inspector collapses below 1100 pt of window width and can still be opened there", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.keyboard.press("mod+alt+1");
    await app.waitFor("id:inspector");

    await app.setViewport(1024, 720);
    await app.waitFor("id:inspector", { state: "gone" });
    const sidebar = app.layout("id:bot-list")!;
    expect(sidebar.width).toBeLessThanOrEqual(240);
    expect(app.layout("id:conversation-section")!.x + app.layout("id:conversation-section")!.width).toBe(1024);

    await app.press("id:inspector-toggle");
    await app.waitFor("id:inspector");
  });

  test("Find Bot, New Bot, mod+1..9, Edit Bot and Clear Context are reachable from the keyboard", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");

    // mod+1..9 follow the sidebar's filtered order.
    await app.keyboard.press("mod+2");
    expect(app.accessibility("id:conv-bot-bot-b")?.selected).toBe(true);
    await app.keyboard.press("mod+f");
    await app.keyboard.press("w");
    expect(app.value("id:bot-search")).toBe("w");
    await app.type("id:bot-search", "riter");
    await app.waitFor("id:conv-bot-bot-b", { state: "gone" });
    await app.keyboard.press("mod+1");
    expect(app.accessibility("id:conv-bot-bot-a")?.selected).toBe(true);
    await app.clear("id:bot-search");
    await app.type("id:bot-search", "nobody");
    await app.waitFor("text:No Bots match “nobody”.");
    await app.clear("id:bot-search");
    await app.waitFor("id:conv-bot-bot-b");

    // Find Bot from Settings returns to the Bot list.
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-page-general");
    await app.keyboard.press("mod+f");
    await app.waitFor("id:bot-search");

    await app.keyboard.press("mod+n");
    await app.waitFor("id:conv-profile-save");
    expect(app.shows("text:New Bot")).toBe(true);
    expect(app.value("id:conv-profile-name")).toBe("");
    await app.press("id:conv-profile-close");
    await app.waitFor("id:conv-profile", { state: "gone" });

    await app.press("id:conv-new-bot");
    await app.waitFor("id:conv-profile-save");
    await app.press("id:conv-profile-close");
    await app.waitFor("id:conv-profile", { state: "gone" });

    await app.keyboard.press("mod+e");
    await app.waitFor("id:bot-settings");
    expect(app.value("id:bot-settings-name")).toBe("Writer");
    await app.press("id:inspector-tab-settings-close");
    await app.waitFor("id:bot-settings", { state: "gone" });

    await app.keyboard.press("mod+shift+k");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.clear" && call.params.botId === "bot-a"));
  });

  test("the More menu edits, clears, toggles the inspector, and archives only after a confirmation", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");

    await app.press("id:conv-more");
    await app.press("id:conv-more-inspector");
    await app.waitFor("id:inspector");

    await app.press("id:conv-more");
    await app.press("id:conv-more-clear");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.clear"));

    await app.press("id:conv-more");
    await app.press("id:conv-more-archive");
    await app.waitFor("id:bot-archive-dialog");
    expect(app.accessibility("id:bot-archive-dialog")?.role).toBe("alertdialog");
    await app.keyboard.press("escape");
    await app.waitFor("id:bot-archive-dialog", { state: "gone" });
    expect(calls.some((call) => call.method === "bot.archive")).toBe(false);

    await app.press("id:conv-more");
    await app.press("id:conv-more-archive");
    await app.press("id:bot-archive-confirm");
    await app.waitUntil(() => calls.some((call) => call.method === "bot.archive" && call.params.id === "bot-a"));
    await app.waitFor("id:bot-archive-dialog", { state: "gone" });

    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.waitFor("id:bot-settings");
  });

  test("Escape closes the topmost overlay first and stops the running turn only when none is open", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 820,
      modules: botShell(calls, [BOT_A, BOT_B], () => null, ["turn-1"]),
    });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.waitFor("id:conv-composer-input");

    await app.press("id:conv-more");
    await app.waitFor("id:conv-more-clear");
    await app.keyboard.press("escape");
    await app.waitFor("id:conv-more-clear", { state: "gone" });
    expect(calls.some((call) => call.method === "thread.cancel")).toBe(false);

    await app.keyboard.press("escape");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.cancel" && call.params.turnId === "turn-1"));
  });

  test("close-to-tray hides main window and preserves active keys.submit lock across reopen", async () => {
    const initial = makeStoredStatus();
    const updated = makeStoredStatus({ display_name: "Renamed ZAI Tray", profile_revision: "rev-2" });
    let listCalls = 0;
    let submitCalls = 0;
    let checkedWhileSubmitting: Promise<void> | undefined;

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(RUNNING_HOST, async (method, params: any) => {
        if (method === "routine.list") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "keys.list") {
          listCalls += 1;
          return listCalls === 1 ? [initial] : [updated];
        }
        if (method === "keys.submit") {
          submitCalls += 1;
          checkedWhileSubmitting = checkWhileSubmitting();
          await checkedWhileSubmitting;
          return updated;
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.waitFor("id:conv-bot-bot-1");
    await openPiKeys(app);
    await app.waitFor("id:keys-stored-zai-tray");
    await app.press("id:keys-stored-zai-tray");
    await app.press("id:keys-advanced-toggle");
    await app.waitFor("id:keys-field-display_name");
    await app.clear("id:keys-field-display_name");
    await app.type("id:keys-field-display_name", "Renamed ZAI Tray");
    expect(app.enabled("id:keys-save-btn")).toBe(true);

    // Drive the pending phase from the handler so whichever step serves it can finish.
    // The test also awaits the checks because NSH sends handler errors to the app.
    async function checkWhileSubmitting(): Promise<void> {
      await app.waitUntil(() => submitCalls === 1 && !app.enabled("id:keys-save-btn"));

      await app.window("main").pressClose();
      expect(app.quit()).toBe(false);
      expect(app.window("main").state()?.visible).toBe(false);

      await app.reopen();
      expect(app.quit()).toBe(false);
      expect(app.window("main").state()?.visible).toBe(true);
      expect(app.shows("id:keys-screen")).toBe(true);
      expect(app.enabled("id:keys-save-btn")).toBe(false);
      expect(submitCalls).toBe(1);
    }

    await app.press("id:keys-save-btn");
    await app.waitUntil(() => checkedWhileSubmitting !== undefined);
    await checkedWhileSubmitting;
    await app.waitFor("id:keys-receipt");
    expect(app.shows("text:Saved Renamed ZAI Tray")).toBe(true);
  });

  test("Host state screen takes the whole window while the Host starts or restarts, with a progress bar and no actions", async () => {
    const cases: { host: SupervisedHostState | null; title: string; value: string }[] = [
      { host: null, title: `Starting ${brand.productName}`, value: "Working…" },
      { host: { state: "starting", pid: 7 }, title: `Starting ${brand.productName}`, value: "Working…" },
      { host: { state: "restarting", inMs: 1200, reason: "Host exited with status 9" }, title: `${brand.productName} is restarting`, value: "Trying again in 2 s" },
    ];
    for (const { host, title, value } of cases) {
      const app = await open("../../../App.tsx", {
        platform: "macos",
        width: 1200,
        height: 820,
        modules: shellModules(host, (method, params: any) => (method === "keys.list" || method === "routine.list" ? [] : method === "bot.library" ? { botId: params?.botId, threads: [] } : null)),
      });
      await app.waitFor("id:host-state-screen");
      expect(app.shows(`text:${title}`)).toBe(true);
      expect(app.accessibility("role:header")?.name).toBe(title);
      const bar = app.accessibility("id:host-state-progressbar");
      expect(bar?.role).toBe("progressbar");
      expect(bar?.label).toBe("Getting ready");
      expect(bar?.value).toBe(value);
      // The whole window: no sidebar, page or recovery actions; the app needs nothing from the user.
      expect(app.shows("id:main-pane")).toBe(false);
      expect(app.shows("id:host-status")).toBe(false);
      expect(app.shows("id:recovery-panel")).toBe(false);
      expect(app.count("role:button")).toBe(0);
      expect(app.texts().join(" ")).not.toContain("Host");
    }
  });

  test("a refused store shows one primary action (go back before the update), then Start over… and Export problem report, in Tab order", async () => {
    const calls: string[] = [];
    const stoppedHost: SupervisedHostState = {
      state: "stopped",
      pid: 4100,
      reason: "Store server at /data/host/server.sqlite is newer (store_newer): written by 0.46.0",
      storeRefused: true,
    };
    let restartCalls = 0;

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(
        stoppedHost,
        (method) => {
          calls.push(method);
          if (method === "shell.state") {
            return { host: stoppedHost, restore: { version: "0.45.0", at: SNAPSHOT_AT }, restoreError: null };
          }
          if (method === "settings.exportDiagnostics") {
            return { path: "/Users/me/Downloads/problem-report.json", inReports: true };
          }
          if (method === "shell.restore") {
            throw new Error("Snapshot directory locked");
          }
          if (method === "shell.startFresh") {
            return { moved: [{ from: "/tmp/data", to: "/tmp/data.aside-2" }] };
          }
          return null;
        },
        {
          "ByokShell.restart": () => {
            restartCalls += 1;
          },
        },
      ),
    });

    await app.waitFor("id:recovery-actions");
    expect(app.shows("id:main-pane")).toBe(false);
    expect(app.accessibility("role:header")?.name).toBe(`${brand.productName} couldn’t open your data`);
    expect(app.shows("text:Your data is safe")).toBe(false);
    expect(app.shows("id:host-state-progress")).toBe(false);

    // One primary action, as wide as the column; the others are links on one line under it, in Tab order.
    expect(app.accessibility("id:recovery-restore")?.name).toBe(`Go back to how it was before the ${formatDate(SNAPSHOT_AT)} update`);
    expect(app.accessibility("id:recovery-start-fresh")?.name).toBe("Start over…");
    expect(app.accessibility("id:recovery-export-diagnostics")?.name).toBe("Export problem report");
    expect(app.accessibility("id:recovery-actions")?.children.map((node) => node.name)).toEqual([
      `Go back to how it was before the ${formatDate(SNAPSHOT_AT)} update`,
      "Start over…",
      "Export problem report",
    ]);
    const column = app.layout("id:recovery-actions")!;
    const primary = app.layout("id:recovery-restore")!;
    const startFresh = app.layout("id:recovery-start-fresh")!;
    const exportLink = app.layout("id:recovery-export-diagnostics")!;
    expect(primary.width).toBe(column.width);
    expect(startFresh.width < primary.width / 2).toBe(true);
    expect(startFresh.y).toBe(exportLink.y);
    expect(startFresh.y > primary.y).toBe(true);
    expect(startFresh.x < exportLink.x).toBe(true);

    // No Host, store words, codes, paths or versions on the screen: they go only into the exported problem report.
    const visible = app.texts().join(" ");
    for (const word of ["Host", "Store", "store_newer", "server.sqlite", "0.45.0", "0.46.0", "Technical details"]) {
      expect(visible).not.toContain(word);
    }
    expect(app.shows("id:recovery-details")).toBe(false);

    // The menus' Settings… leaves the gate in place: the stopped Host still owns the window.
    await app.keyboard.press("mod+,");
    expect(app.shows("id:host-state-screen")).toBe(true);
    expect(app.shows("id:settings-nav-recovery")).toBe(false);

    await app.press("id:recovery-export-diagnostics");
    await app.waitFor("id:recovery-export-diagnostics-status");
    expect(app.shows("text:The problem report is in your Downloads folder. Send it to us if you need help.")).toBe(true);

    // Escape closes the alertdialog without running shell.restore.
    await app.press("id:recovery-restore");
    await app.waitFor("id:recovery-restore-dialog");
    expect(app.accessibility("id:recovery-restore-dialog")?.role).toBe("alertdialog");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:recovery-restore-dialog"));
    expect(calls.includes("shell.restore")).toBe(false);

    // A restore refusal shows coded copy, never the message, and leaves the other actions on.
    await app.press("id:recovery-restore");
    await app.waitFor("id:recovery-restore-confirm");
    await app.press("id:recovery-restore-confirm");
    await app.waitFor("id:recovery-error");
    expect(app.shows("text:Couldn’t go back: The operation failed.")).toBe(true);
    expect(app.texts().join(" ")).not.toContain("Snapshot directory locked");
    expect(app.enabled("id:recovery-start-fresh")).toBe(true);

    // Start over… confirms and calls shell.startFresh; the menu's Restart BYOK Bots stays off while it hands over.
    await app.press("id:recovery-start-fresh");
    await app.waitFor("id:recovery-start-fresh-dialog");
    expect(app.accessibility("id:recovery-start-fresh-dialog")?.role).toBe("alertdialog");
    expect(app.shows("id:recovery-start-fresh-other-copy")).toBe(false);
    await app.press("id:recovery-start-fresh-confirm");
    await app.waitUntil(() => calls.includes("shell.startFresh"));
    expect(calls.filter((entry) => entry === "shell.startFresh")).toHaveLength(1);
    expect(app.enabled("id:recovery-start-fresh")).toBe(false);
    expect(app.enabled("id:recovery-restore")).toBe(false);
    await app.keyboard.press("mod+shift+r");
    expect(restartCalls).toBe(0);
  });

  test("keyboard only: Tab reaches the primary action, then Start over…, then Export problem report", async () => {
    const calls: string[] = [];
    const stoppedHost: SupervisedHostState = { state: "stopped", pid: 4100, reason: "Store refused", storeRefused: true };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(stoppedHost, (method) => {
        calls.push(method);
        if (method === "shell.state") return { host: stoppedHost, restore: { version: "0.45.0", at: SNAPSHOT_AT }, restoreError: null };
        if (method === "settings.exportDiagnostics") return { path: "/tmp/problem-report.json", inReports: false };
        return null;
      }),
    });
    await app.waitFor("id:recovery-actions");

    await app.keyboard.press("tab");
    await app.keyboard.press("space");
    await app.waitFor("id:recovery-restore-dialog");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:recovery-restore-dialog"));

    // Focus came back to the primary action, so the next Tab stop is Start over…, and the one after it the export.
    await app.keyboard.press("tab");
    await app.keyboard.press("space");
    await app.waitFor("id:recovery-start-fresh-dialog");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("id:recovery-start-fresh-dialog"));

    await app.keyboard.press("tab");
    await app.keyboard.press("space");
    await app.waitFor("id:recovery-export-diagnostics-status");
    expect(calls.filter((call) => call === "settings.exportDiagnostics")).toHaveLength(1);
    expect(calls.includes("shell.restore")).toBe(false);
    expect(calls.includes("shell.startFresh")).toBe(false);
  });

  test("a refused store without a snapshot makes Start over… the primary action", async () => {
    const stoppedHost: SupervisedHostState = { state: "stopped", pid: 4100, reason: "Store refused", storeRefused: true };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(stoppedHost, (method) =>
        method === "shell.state" ? { host: stoppedHost, restore: null, restoreError: null } : null,
      ),
    });
    await app.waitFor("id:recovery-actions");
    expect(app.accessibility("id:recovery-actions")?.children.map((node) => node.name)).toEqual([
      "Start over…",
      "Export problem report",
    ]);
    expect(app.layout("id:recovery-start-fresh")!.width).toBe(app.layout("id:recovery-actions")!.width);
    expect(app.shows("id:recovery-restore")).toBe(false);
    expect(app.shows("id:recovery-restart")).toBe(false);
  });

  test("another copy holding the sign-in is said in plain words, never the code or the path, and only Start over… fixes it", async () => {
    const stoppedHost: SupervisedHostState = {
      state: "stopped",
      pid: 4100,
      reason: "Pairing with the embedded server refused: store_not_bound (/Users/me/.byok/byok-desktop-bots)",
      storeRefused: true,
      storeNotBound: true,
    };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(stoppedHost, (method) =>
        method === "shell.state" ? { host: stoppedHost, restore: null, restoreError: null } : null,
      ),
    });
    await app.waitFor("id:recovery-actions");
    expect(app.accessibility("role:header")?.name).toBe(`${brand.productName} couldn’t open your data`);
    expect(
      app.shows(
        `text:Another copy of ${brand.productName} on this computer uses the same sign-in`,
      ),
    ).toBe(true);
    const visible = app.texts().join(" ");
    for (const word of ["store_not_bound", "Pairing", "embedded server", ".byok", "Host"]) {
      expect(visible).not.toContain(word);
    }
    // A snapshot of this copy would be refused the same way, so going back is not offered even with one kept.
    expect(app.accessibility("id:recovery-actions")?.children.map((node) => node.name)).toEqual(["Start over…", "Export problem report"]);
  });

  test("Start over… after another copy held the sign-in: Cancel resets nothing", async () => {
    const calls: string[] = [];
    const stoppedHost: SupervisedHostState = {
      state: "stopped", pid: 4100, reason: "Pairing with the embedded server refused: store_not_bound", storeRefused: true, storeNotBound: true,
    };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(stoppedHost, (method) => {
        calls.push(method);
        if (method === "shell.state") return { host: stoppedHost, restore: { version: "0.49.0", at: "2026-12-01T00:00:00.000Z" }, restoreError: null };
        if (method === "shell.startFresh") return { moved: [] };
        return null;
      }),
    });
    await app.waitFor("id:recovery-start-fresh");
    expect(app.shows("id:recovery-restore")).toBe(false);
    await app.press("id:recovery-start-fresh");
    await app.waitFor("id:recovery-start-fresh-dialog");
    await app.press("id:recovery-start-fresh-cancel");
    await app.waitUntil(() => !app.shows("id:recovery-start-fresh-dialog"));
    expect(calls.includes("shell.startFresh")).toBe(false);
    await app.press("id:recovery-start-fresh");
    await app.waitFor("id:recovery-start-fresh-dialog");
    await app.press("id:recovery-start-fresh-confirm");
    await app.waitUntil(() => calls.includes("shell.startFresh"));
  });

  test("a daemon halt offers Try again first, going back as a link, and no Start over", async () => {
    const stoppedHost: SupervisedHostState = { state: "stopped", pid: 4100, reason: "Daemon halted: lease lost", storeRefused: false };
    let restartCalls = 0;
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(
        stoppedHost,
        (method) => (method === "shell.state" ? { host: stoppedHost, restore: { version: "0.45.0", at: SNAPSHOT_AT }, restoreError: null } : null),
        {
          "ByokShell.restart": () => {
            restartCalls += 1;
          },
        },
      ),
    });
    await app.waitFor("id:recovery-actions");
    expect(app.accessibility("role:header")?.name).toBe(`${brand.productName} stopped`);
    expect(app.accessibility("id:recovery-actions")?.children.map((node) => node.name)).toEqual([
      "Try again",
      `Go back to how it was before the ${formatDate(SNAPSHOT_AT)} update`,
      "Export problem report",
    ]);
    expect(app.shows("id:recovery-start-fresh")).toBe(false);
    await app.press("id:recovery-restart");
    await app.waitUntil(() => restartCalls === 1);
  });

  /**
   * The app on Settings › Updates installs an update that Rust refuses with `refusal` after it stopped the Host, which
   * then reports `after` (`updateFailure.fixture.tsx`): the window ends on the Host state screen. Each Try again then
   * starts the Host into the next of `retries`.
   */
  async function failUpdateInto(
    after: SupervisedHostState,
    refusal: { code: string; hostRecovered: boolean; recoveryCode?: string },
    retries: readonly SupervisedHostState[] = [],
  ) {
    let starts = 0;
    const app = await open("./updateFailure.fixture.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      locale: "en-US",
      modules: shellModules(
        RUNNING_HOST,
        (method, params: any) => {
          if (method === "routine.list") return [];
          if (method === "bot.library") return { botId: params?.botId, threads: [] };
          if (method === "keys.list") return [];
          if (method === "board.view") return { bots: [RETURNING_BOT], roles: [brand.roles[0]!], models: [], groups: [], needsYou: 0, busy: false };
          if (method === "shell.state") return { host: after, restore: null, restoreError: null };
          return null;
        },
        {
          "ByokShell.start": () => {
            starts += 1;
            const state = starts === 1 ? RUNNING_HOST : starts === 2 ? after : retries[starts - 3];
            return { started: true, alreadyStarted: starts > 1, state };
          },
          "ByokShell.checkUpdate": { canInstall: true, version: "2.0.0", notes: null, releasePageUrl: null },
          "ByokShell.stageUpdate": null,
          "ByokShell.discardUpdate": null,
          "ByokShell.installUpdate": refusal,
        },
      ),
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-updates");
    await app.press("id:update-check");
    await app.waitFor("id:update-download");
    await app.press("id:update-download");
    await app.waitFor("id:update-install");
    await app.press("id:update-install");
    await app.press("id:update-install-confirm");
    await app.waitFor("id:host-state-screen");
    return app;
  }

  test("an update whose recovery failed explains itself on the Host state screen, in the app's words", async () => {
    const cases: readonly SupervisedHostState[] = [
      { state: "stopped", pid: 4100, reason: "Host exited during update recovery", storeRefused: false },
      { state: "failed", reason: "Host exited during update recovery" },
      { state: "restarting", inMs: 1200, reason: "Host exited during update recovery" },
    ];
    for (const after of cases) {
      const app = await failUpdateInto(after, {
        code: "update_install_failed",
        hostRecovered: false,
        recoveryCode: "update_host_recovery_failed",
      });
      // Settings and its Updates page are gone with the rest of the window; the failure is on the screen instead.
      expect(app.shows("id:update-card")).toBe(false);
      expect(app.accessibility("id:host-state-screen >> id:update-error")?.role).toBe("alert");
      expect(app.shows("id:update-error >> text:The update could not be installed. The current version is still in place.")).toBe(true);
      expect(app.shows("id:update-error >> text:The app didn’t start again after the update.")).toBe(true);
      expect(app.shows("id:update-recovery-failed")).toBe(true);
      expect(app.shows("id:update-recovered")).toBe(false);
      // The screen's own copy names the app, never the Host.
      expect(app.shows("text:Native text")).toBe(false);
      expect(app.texts().join(" ")).not.toContain("Host");
    }
  });

  test("an update failure that stopped the app stays while a start fails again, and clears once the app runs", async () => {
    const stopped: SupervisedHostState = { state: "stopped", pid: 4100, reason: "Host exited during update recovery", storeRefused: false };
    const app = await failUpdateInto(
      stopped,
      { code: "update_install_failed", hostRecovered: false, recoveryCode: "update_host_recovery_failed" },
      [stopped, RUNNING_HOST],
    );
    await app.waitFor("id:recovery-restart");
    expect(app.shows("id:host-state-screen >> id:update-recovery-failed")).toBe(true);

    // Try again, and the app stops again: the failure and its recovery code still say what happened.
    await app.press("id:recovery-restart");
    await app.waitUntil(() => app.enabled("id:recovery-restart"));
    expect(app.shows("id:host-state-screen")).toBe(true);
    expect(app.shows("id:update-error >> text:The update could not be installed. The current version is still in place.")).toBe(true);
    expect(app.shows("id:update-recovery-failed")).toBe(true);

    // Try again, and the app runs: the gate lifts onto Settings › Updates, where neither the failure nor Restart app is left.
    await app.press("id:recovery-restart");
    await app.waitFor("id:update-card");
    expect(app.shows("id:host-state-screen")).toBe(false);
    expect(app.shows("id:update-error")).toBe(false);
    expect(app.shows("id:update-recovery-failed")).toBe(false);
    expect(app.shows("id:update-restart-host")).toBe(false);
    expect(app.shows("id:update-unchecked")).toBe(true);
  });

  test("the Host state screen shows no update text when no update failure stopped the app", async () => {
    // An install whose Host recovered says nothing about a Host that stops later.
    const app = await failUpdateInto(
      { state: "stopped", pid: 4100, reason: "Daemon halted: lease lost", storeRefused: false },
      { code: "update_install_failed", hostRecovered: true },
    );
    await app.waitFor("id:recovery-actions");
    expect(app.shows("id:update-error")).toBe(false);
    expect(app.accessibility("role:header")?.name).toBe(`${brand.productName} stopped`);
    expect(app.accessibility("id:recovery-actions")?.children.map((node) => node.name)).toEqual(["Try again", "Export problem report"]);
  });

  test("while the app cannot start, the screen links the brand's release page through the app's link path", async () => {
    const cases: readonly SupervisedHostState[] = [
      { state: "stopped", pid: 4100, reason: "Store refused", storeRefused: true },
      { state: "failed", reason: "Host exited" },
    ];
    for (const host of cases) {
      const app = await open("./releasePage.fixture.tsx", {
        platform: "macos",
        width: 1200,
        height: 820,
        locale: "en-US",
        modules: shellModules(host, (method) => (method === "shell.state" ? { host, restore: null, restoreError: null } : null)),
      });
      await app.waitFor("id:host-state-download");
      expect(app.accessibility("id:host-state-download")?.role).toBe("link");
      expect(app.accessibility("id:host-state-download")?.name).toBe("Download the latest version");
      await app.press("id:host-state-download");
      expect(app.openedUrls()).toEqual(["https://releases.byok.test/latest"]);
    }
  });

  test("the release page link stays off the screen while the app starts, restarts or was halted", async () => {
    const cases: readonly SupervisedHostState[] = [
      { state: "starting", pid: 7 },
      { state: "restarting", inMs: 1200, reason: "Host exited with status 9" },
      { state: "stopped", pid: 4100, reason: "Daemon halted: lease lost", storeRefused: false },
    ];
    for (const host of cases) {
      const app = await open("./releasePage.fixture.tsx", {
        platform: "macos",
        width: 1200,
        height: 820,
        locale: "en-US",
        modules: shellModules(host, (method) => (method === "shell.state" ? { host, restore: null, restoreError: null } : null)),
      });
      await app.waitFor(host.state === "stopped" ? "id:recovery-actions" : "id:host-state-progress");
      expect(app.shows("id:host-state-screen")).toBe(true);
      expect(app.shows("id:host-state-download")).toBe(false);
    }
  });

  test("a brand without an allowed release page shows no download link while the app cannot start", async () => {
    const host: SupervisedHostState = { state: "failed", reason: "Host exited" };
    const app = await open("./releasePageNone.fixture.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      locale: "en-US",
      modules: shellModules(host, (method) => (method === "shell.state" ? { host, restore: null, restoreError: null } : null)),
    });
    await app.waitFor("id:recovery-actions");
    expect(app.shows("id:host-state-download")).toBe(false);
  });

  test("the Host state screen's diagnostics export turns off once the app starts quitting", async () => {
    const stoppedHost: SupervisedHostState = { state: "stopped", pid: 4100, reason: "Host crashed", storeRefused: false };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(stoppedHost, (method) => {
        if (method === "shell.state") return { host: stoppedHost, restore: null, restoreError: null };
        return null;
      }),
    });
    await app.waitFor("id:recovery-export-diagnostics");
    expect(app.enabled("id:recovery-export-diagnostics")).toBe(true);
    // The adapter's quit hook hears the request and announces the drain (`ByokShell.onQuitting`).
    await app.quitRequest();
    await app.waitUntil(() => !app.enabled("id:recovery-export-diagnostics"));
  });

  test("blocks the menu's Restart BYOK Bots while shell.restore is in flight and re-enables it on refusal", async () => {
    const stoppedHost: SupervisedHostState = {
      state: "stopped",
      pid: 4100,
      reason: "Store schema is newer than this binary",
      storeRefused: true,
    };
    let restoreCalls = 0;
    let restartCalls = 0;
    let checkedWhileRestoring: Promise<void> | undefined;

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(
        stoppedHost,
        async (method) => {
          if (method === "shell.state") {
            return { host: stoppedHost, restore: { version: "0.45.0", at: SNAPSHOT_AT }, restoreError: null };
          }
          if (method === "shell.restore") {
            restoreCalls += 1;
            checkedWhileRestoring = checkWhileRestoring();
            await checkedWhileRestoring;
            throw new Error("Restore snapshot corrupt");
          }
          return null;
        },
        {
          "ByokShell.restart": () => {
            restartCalls += 1;
          },
        },
      ),
    });

    await app.waitFor("id:recovery-restore");
    await app.press("id:recovery-restore");
    await app.waitFor("id:recovery-restore-confirm");

    async function checkWhileRestoring(): Promise<void> {
      await app.waitUntil(() => restoreCalls === 1 && !app.enabled("id:recovery-start-fresh"));
      await app.keyboard.press("mod+shift+r");
      expect(restartCalls).toBe(0);
    }

    await app.press("id:recovery-restore-confirm");
    await app.waitUntil(() => checkedWhileRestoring !== undefined);
    await checkedWhileRestoring;
    await app.waitFor("id:recovery-error");
    expect(app.shows("text:Couldn’t go back: The operation failed.")).toBe(true);
    expect(app.texts().join(" ")).not.toContain("Restore snapshot corrupt");
    expect(restartCalls).toBe(0);
    await app.keyboard.press("mod+shift+r");
    await app.waitUntil(() => restartCalls === 1);
  });

  test("a failed Host offers only Try again, without asking for a snapshot or offering an export", async () => {
    const calls: string[] = [];
    let restartCalls = 0;

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(
        { state: "failed", reason: "Host exited with status 42" },
        (method) => {
          calls.push(method);
          return null;
        },
        {
          "ByokShell.restart": () => {
            restartCalls += 1;
          },
        },
      ),
    });

    await app.waitFor("id:recovery-actions");
    expect(app.accessibility("role:header")?.name).toBe(`${brand.productName} couldn’t keep running`);
    expect(app.accessibility("id:recovery-actions")?.children.map((node) => node.name)).toEqual(["Try again"]);
    expect(app.layout("id:recovery-restart")!.width).toBe(app.layout("id:recovery-actions")!.width);
    expect(calls.includes("shell.state")).toBe(false);
    // The exited Host cannot export diagnostics, and main offers restore and start fresh only for a stopped Host.
    expect(app.shows("id:recovery-export-diagnostics")).toBe(false);
    expect(app.shows("id:recovery-start-fresh")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("Host");

    expect(app.texts().join(" ")).not.toContain("status 42");
    expect(app.shows("id:recovery-details")).toBe(false);

    await app.press("id:recovery-restart");
    await app.waitUntil(() => restartCalls === 1);

    // The application menu's Restart BYOK Bots shortcut reaches the same guarded store command.
    await app.keyboard.press("mod+shift+r");
    await app.waitUntil(() => restartCalls === 2);
  });

  test("a failed Host start shows no supervisor state and the tray reports the refusal", async () => {
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: {
        "byok-nsh-adapter": {
          "ByokShell.start": () => {
            throw Object.assign(new Error("No packaged Host binary"), { code: "host_exited" });
          },
          "ByokShell.call": () => null,
        },
      },
    });
    await app.waitFor("id:host-status");
    expect(app.accessibility("id:host-status")?.label).toBe("Offline");
    expect(app.texts().join(" ")).not.toContain("No packaged Host binary");
  });

  test("LoginItemControl lazy-loads on Settings › General and toggles OS setting", async () => {
    const calls: { method: string; params: unknown }[] = [];
    let enabled = false;

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: shellModules(RUNNING_HOST, (method, params: any) => {
        calls.push({ method, params });
        if (method === "settings.loginItem") {
          return { supported: true, enabled };
        }
        if (method === "settings.setLoginItem") {
          const next = (params as { enabled?: boolean } | null)?.enabled;
          enabled = Boolean(next);
          return { supported: true, enabled };
        }
        if (method === "routine.list") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "keys.list") {
          return [];
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.waitFor("id:board-section");
    expect(calls.some((entry) => entry.method === "settings.loginItem")).toBe(false);

    await app.keyboard.press("mod+,");
    await app.waitFor("id:login-item-switch");
    expect(calls.filter((entry) => entry.method === "settings.loginItem")).toHaveLength(1);
    expect(app.accessibility("id:login-item-switch")?.checked).toBe("false");

    await app.press("id:login-item-switch");
    await app.waitUntil(() => app.accessibility("id:login-item-switch")?.checked === "true");
    expect(calls.some((entry) => entry.method === "settings.setLoginItem")).toBe(true);
    const setCall = calls.find((entry) => entry.method === "settings.setLoginItem");
    expect(setCall?.params).toEqual({ enabled: true });
  });

  test("LoginItemControl shows non-toggle notice on unsupported Linux platform", async () => {
    const app = await open("../../../App.tsx", {
      platform: "linux",
      width: 1200,
      height: 820,
      modules: shellModules(RUNNING_HOST, (method, params: any) => {
        if (method === "settings.loginItem") {
          return { supported: false, enabled: false };
        }
        if (method === "routine.list") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "keys.list") {
          return [];
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.keyboard.press("mod+,");
    await app.waitFor("id:login-item-unsupported");
    expect(app.shows("text:Not available on this computer.")).toBe(true);
    expect(app.shows("id:login-item-switch")).toBe(false);
  });

  test("Windows and Linux reach every application menu item from the in-window … menu", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "windows", width: 1280, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");

    await app.press("id:app-menu-btn");
    await app.press(`text:${brand.productName}`);
    await app.press("label:Settings…");
    await app.waitFor("id:settings-page-general");

    await app.press("id:settings-back");
    await app.press("id:app-menu-btn");
    await app.press("text:View");
    await app.press("label:Show Side Panel");
    await app.waitFor("id:inspector");

    // Ctrl is the modifier: Ctrl+Alt+I closes the inspector again.
    await app.keyboard.press("mod+alt+i");
    await app.waitFor("id:inspector", { state: "gone" });
  });
});

describe("Windows: no Win32 menu bar, every shortcut (#2704, Owner decision 4)", () => {
  type TemplateEntry = { label?: string; shortcut?: string; role?: string; type?: string; disabled?: boolean; checked?: boolean; submenu?: TemplateEntry[] };
  /** The platform role items the `…` menu leaves out: the field's own keys and context menu, NSH's caption buttons and Ctrl+W. */
  const PLATFORM_ROLES = ["undo", "redo", "cut", "copy", "paste", "selectAll", "close", "minimize"];
  const menuItems = (node: { role?: string | null; label?: string | null; children: readonly any[] } | null): string[] =>
    node === null ? [] : [...(node.role?.startsWith("menuitem") && node.label ? [node.label] : []), ...node.children.flatMap(menuItems)];

  test("the window hides its title bar on macOS (52 pt, traffic lights inline) and Windows (no Win32 menu bar)", () => {
    expect(mainWindowChrome("windows")).toEqual({ titleBar: { style: "hidden" } });
    expect(mainWindowChrome("macos")).toEqual({ titleBar: { style: "hidden", height: 52 } });
    expect(mainWindowChrome("linux")).toEqual({});
  });

  test("the column tops are the title bar: no separate title row over the shell, one over a whole-window screen", async () => {
    const calls: { method: string; params: any }[] = [];
    for (const os of ["windows", "macos"] as const) {
      const app = await open("../../../App.tsx", { platform: os, width: 1280, height: 820, modules: botShell(calls) });
      await app.waitFor("id:conv-bot-bot-a");
      await app.press("id:conv-bot-bot-a");
      await app.waitFor("id:conv-header");
      expect(app.shows("id:window-title-bar")).toBe(false);
      // The sidebar's and the page's tops share one row at the window's top edge.
      expect(app.layout("id:sidebar-header")?.y).toBe(0);
      expect(app.layout("id:conv-header")?.y).toBe(0);
      expect(app.layout("id:conv-header")?.height).toBe(app.layout("id:sidebar-header")?.height);
      // Sidebar brand mark follows brand/ui.ts: absent in the default brand, rendered when a fork configures `mark`.
      const hasMark = brandUi.mark !== undefined;
      expect(app.shows("id:sidebar-brand")).toBe(hasMark);
      expect(app.shows("id:sidebar-brand-mark")).toBe(hasMark);
      if (hasMark) {
        expect(app.shows(`id:sidebar-brand >> text:${brand.productName}`)).toBe(true);
      }
    }
  });

  test("ShellSidebar draws brand mark and productName at the start of the top row in both appearances, and keeps the unmarked row when brand/ui.ts omits mark (#2985)", async () => {
    const TRAFFIC_LIGHTS = 78;
    const app = await open("./brandMark.fixture.tsx", {
      platform: "macos",
      width: 600,
      height: 600,
      colorScheme: "light",
      modules: { "nsh/desktop": { titleBar: { height: 52, left: TRAFFIC_LIGHTS, right: 0 } } },
    });
    const readMark = () =>
      JSON.parse(app.texts().find((entry) => entry.startsWith('{"scheme":'))!) as {
        scheme: string;
        bothIsDark: boolean;
        bothIsLight: boolean;
        lightOnlyIsLight: boolean;
      };

    expect(app.shows("id:sidebar-brand")).toBe(true);
    expect(app.shows("id:sidebar-brand-mark")).toBe(true);
    expect(app.shows("id:sidebar-brand-name")).toBe(true);
    expect(app.shows(`id:sidebar-brand >> text:${brand.productName}`)).toBe(true);
    expect(app.shows("id:conv-new-bot")).toBe(true);
    expect(app.layout("id:sidebar-header")?.y).toBe(0);
    expect(app.layout("id:sidebar-header")!.height).toBeGreaterThanOrEqual(52);
    expect(app.layout("id:sidebar-brand")!.x).toBeGreaterThanOrEqual(TRAFFIC_LIGHTS);
    expect(app.layout("id:sidebar-brand")!.x).toBeLessThan(app.layout("id:conv-new-bot")!.x);
    expect(readMark()).toEqual({ scheme: "light", bothIsDark: false, bothIsLight: true, lightOnlyIsLight: true });

    await app.setColorScheme("dark");
    expect(app.shows("id:sidebar-brand-mark")).toBe(true);
    expect(app.shows(`id:sidebar-brand >> text:${brand.productName}`)).toBe(true);
    expect(readMark()).toEqual({ scheme: "dark", bothIsDark: true, bothIsLight: false, lightOnlyIsLight: true });

    // Unmarked configuration through the same brand/ui.ts boundary: keeps the top row without a brand mark slot.
    const unmarked = await open("./brandMarkNone.fixture.tsx", {
      platform: "macos",
      width: 600,
      height: 600,
      colorScheme: "light",
      modules: { "nsh/desktop": { titleBar: { height: 52, left: TRAFFIC_LIGHTS, right: 0 } } },
    });
    expect(unmarked.shows("id:sidebar-brand")).toBe(false);
    expect(unmarked.shows("id:sidebar-brand-mark")).toBe(false);
    expect(unmarked.shows("id:conv-new-bot")).toBe(true);
    expect(unmarked.layout("id:sidebar-header")?.y).toBe(0);
    expect(unmarked.layout("id:sidebar-header")!.height).toBeGreaterThanOrEqual(52);
  });

  test("Mica shows through on Windows: a translucent canvas, no sidebar fill; other platforms keep opaque surfaces", async () => {
    const calls: { method: string; params: any }[] = [];
    const fills: Record<string, Record<"root" | "sidebar" | "inspector", string | null | undefined>> = {};
    for (const os of ["windows", "macos", "linux"] as const) {
      const app = await open("../../../App.tsx", { platform: os, width: 1280, height: 820, colorScheme: "light", modules: botShell(calls) });
      await app.waitFor("id:conv-bot-bot-a");
      await app.press("id:conv-bot-bot-a");
      await app.press("id:inspector-toggle");
      await app.waitFor("id:inspector");
      fills[os] = {
        root: app.viewStyle("id:app-root")?.backgroundColor,
        sidebar: app.viewStyle("id:shell-sidebar")?.backgroundColor,
        inspector: app.viewStyle("id:inspector")?.backgroundColor,
      };
    }
    // `background` at 50 % over the material; the sidebar and the inspector paint nothing of their own.
    expect(fills.windows).toEqual({ root: `${String(LIGHT_TOKENS.background).slice(0, 7)}80`, sidebar: undefined, inspector: undefined });
    for (const os of ["macos", "linux"] as const) {
      expect(fills[os]).toEqual({ root: LIGHT_TOKENS.background, sidebar: LIGHT_TOKENS.sidebar, inspector: undefined });
    }
  });

  test("the caption buttons' inset follows the rightmost column, through a maximize and a restore (#2811)", async () => {
    const calls: { method: string; params: any }[] = [];
    const CAPTION = 138;
    const app = await open("../../../App.tsx", {
      platform: "windows",
      width: 1280,
      height: 820,
      modules: { ...botShell(calls), "nsh/desktop": { titleBar: { height: 32, left: 0, right: CAPTION } } },
    });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.waitFor("id:conv-header");
    const rightEnd = (target: string) => app.layout(target)!.x + app.layout(target)!.width;
    // Two columns: the page's row stops short of the caption buttons; the sidebar's, at the left, needs no inset.
    expect(rightEnd("id:inspector-toggle")).toBeLessThanOrEqual(1280 - CAPTION);
    expect(app.layout("id:sidebar-header")!.height).toBeGreaterThanOrEqual(32);

    // Three columns: the inspector's strip keeps clear of them, the page's row reaches the inspector.
    await app.press("id:inspector-toggle");
    await app.waitFor("id:inspector-close");
    const clear = (width: number) => {
      expect(rightEnd("id:inspector-close")).toBeLessThanOrEqual(width - CAPTION);
      expect(rightEnd("id:inspector-close")).toBeGreaterThan(width - CAPTION - 24);
      expect(app.layout("id:inspector-tabs")!.width).toBeGreaterThan(80);
    };
    clear(1280);
    // A maximize moves the fixed-width inspector without changing its frame in its column; a restore moves it back.
    await app.setViewport(1920, 1040);
    clear(1920);
    await app.setViewport(1280, 820);
    clear(1280);

    // Closed again, the page's row is the rightmost and takes the inset back.
    await app.press("id:inspector-close");
    await app.waitFor("id:inspector", { state: "gone" });
    expect(rightEnd("id:inspector-toggle")).toBeLessThanOrEqual(1280 - CAPTION);
  });

  test("the … menu lists every command of the application menu, in order, with its Windows shortcut label", async () => {
    const calls: { method: string; params: any }[] = [];
    const menus: TemplateEntry[][] = [];
    const app = await open("../../../App.tsx", {
      platform: "windows",
      width: 1280,
      height: 820,
      modules: { ...botShell(calls), "nsh/desktop": { "Menu.setApplicationMenu": (items: TemplateEntry[] | null) => void (items && menus.push(items)) } },
    });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.waitUntil(() => JSON.stringify(menus.at(-1) ?? []).includes("Writer"));
    const template = menus.at(-1)!.flatMap((menu) => menu.submenu ?? []);
    const commands = template.filter((entry) => entry.type === undefined && entry.role === undefined);
    const roles = template.flatMap((entry) => (entry.role === undefined ? [] : [entry.role]));
    // Only the platform's role items stay out of the `…` menu, each reachable without it (DESIGN.md §20).
    expect(roles.sort()).toEqual([...PLATFORM_ROLES].sort());

    // The top level is one submenu per menu with commands, in the menu bar's order: a handful of rows at any scale.
    const commandsOf = (menu: TemplateEntry) => (menu.submenu ?? []).filter((entry) => entry.type === undefined && entry.role === undefined);
    const sections = menus.at(-1)!.filter((menu) => commandsOf(menu).length > 0);
    const titles = sections.map((menu) => menu.label!);
    await app.press("id:app-menu-btn");
    await app.waitFor(`role:menuitem[${titles[0]}]`);
    expect(menuItems(app.accessibility())).toEqual(titles);
    for (const menu of sections) {
      const own = commandsOf(menu);
      await app.press(`text:${menu.label}`);
      await app.waitFor(`role:menuitem[${own[0]!.label}]`);
      expect(menuItems(app.accessibility()).filter((label) => !titles.includes(label))).toEqual(own.map((entry) => entry.label));
      for (const entry of own) {
        if (entry.shortcut !== undefined) {
          expect(app.shows(`label:${entry.label} >> text:${shortcutLabel(entry.shortcut, "windows")}`)).toBe(true);
        }
        expect(app.accessibility(`label:${entry.label}`)?.disabled).toBe(entry.disabled === true);
      }
      // Escape closes the submenu alone, back to the top level.
      await app.keyboard.press("escape");
      await app.waitFor(`role:menuitem[${own[0]!.label}]`, { state: "gone" });
    }
    const labels = commands.flatMap((entry) => (entry.shortcut === undefined ? [] : [shortcutLabel(entry.shortcut, "windows")]));
    for (const key of ["Ctrl+,", "Ctrl+N", "Ctrl+E", "Ctrl+Alt+I", "Ctrl+Q"]) expect(labels).toContain(key);
  });

  test("Ctrl+N, Ctrl+, Ctrl+E, Ctrl+Alt+I, Ctrl+Shift+K and Ctrl+2 still reach their store commands", async () => {
    const calls: { method: string; params: any }[] = [];
    const app = await open("../../../App.tsx", { platform: "windows", width: 1280, height: 820, modules: botShell(calls) });
    await app.waitFor("id:conv-bot-bot-a");
    await app.press("id:conv-bot-bot-a");
    await app.waitFor("id:conv-composer-input");

    await app.keyboard.press("mod+n");
    await app.waitFor("id:conv-profile-save");
    expect(app.value("id:conv-profile-name")).toBe("");
    await app.press("id:conv-profile-close");
    await app.waitFor("id:conv-profile", { state: "gone" });

    await app.keyboard.press("mod+e");
    await app.waitFor("id:bot-settings");
    expect(app.value("id:bot-settings-name")).toBe("Writer");
    await app.press("id:inspector-tab-settings-close");
    await app.waitFor("id:bot-settings", { state: "gone" });

    // Edit Bot opened the inspector; closing its settings tab leaves the inspector open.
    expect(app.shows("id:inspector")).toBe(true);
    await app.keyboard.press("mod+alt+i");
    await app.waitFor("id:inspector", { state: "gone" });
    await app.keyboard.press("mod+alt+i");
    await app.waitFor("id:inspector");

    await app.keyboard.press("mod+shift+k");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.clear" && call.params.botId === "bot-a"));

    await app.keyboard.press("mod+2");
    expect(app.accessibility("id:conv-bot-bot-b")?.selected).toBe(true);

    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-page-general");
  });
});

describe("desktop menus and tray (Shortcuts board, D15)", () => {
  function menuOptions(overrides: Partial<ApplicationMenuBuildOptions> = {}): ApplicationMenuBuildOptions {
    return {
      host: { state: "running", pid: 7, activeWork: 0 },
      start: STARTED,
      quitting: false,
      recoveryBusy: false,
      productName: brand.productName,
      pendingApprovals: 0,
      asks: 0,
      onShowAsks: () => undefined,
      bots: [],
      selectedBotId: null,
      inspector: null,
      botEditable: true,
      botActionable: true,
      canStopTurn: false,
      boardShown: false,
      canPreviousThread: false,
      canNextThread: false,
      onShow: () => {},
      onShowApprovals: () => {},
      onOpenSettings: () => {},
      onQuit: () => {},
      onRestartHost: () => {},
      onNewBot: () => {},
      onNewThread: () => {},
      onFindBot: () => {},
      onEditBot: () => {},
      onClearContext: () => {},
      onStopTurn: () => {},
      onArchiveBot: () => {},
      onToggleInspector: () => {},
      onShowInspectorTab: () => {},
      onShowAll: () => {},
      onPreviousThread: () => {},
      onNextThread: () => {},
      onSelectBot: () => {},
      onOpenGallery: () => {},
      onExportDiagnostics: () => {},
      ...overrides,
    };
  }
  type Entry = { label?: string; shortcut?: string; disabled?: boolean; checked?: boolean; role?: string; onSelect?: () => void; type?: string };
  const submenu = (items: readonly unknown[], label: string) =>
    (items.find((item) => (item as { label?: string }).label === label) as { submenu: Entry[] }).submenu;
  const shortcuts = (entries: readonly Entry[]) => entries.filter((entry) => entry.shortcut).map((entry) => `${entry.label} ${entry.shortcut}`);

  test("trayStatusLabel and describeHostState map all Host states", () => {
    expect(trayStatusLabel(null, PENDING)).toBe(`Starting ${brand.productName}`);
    expect(trayStatusLabel(null, START_FAILED)).toBe(`${brand.productName} stopped: The app has stopped running.`);
    expect(trayStatusLabel({ state: "starting", pid: 7 }, STARTED)).toBe(`Starting ${brand.productName}`);
    expect(trayStatusLabel({ state: "running", pid: 7, activeWork: 2 }, STARTED)).toBe("Active tasks: 2");
    expect(trayStatusLabel({ state: "restarting", inMs: 1200, reason: "crash" }, STARTED)).toBe(`${brand.productName} restarts in 2 s`);
    expect(trayStatusLabel({ state: "stopped", pid: 7, reason: "schema mismatch", storeRefused: true }, STARTED)).toBe(`${brand.productName} stopped`);
    expect(trayStatusLabel({ state: "failed", reason: "exit 1" }, STARTED)).toBe(`${brand.productName} stopped working`);

    expect(describeHostState(null, PENDING)).toBe(`Starting ${brand.productName}`);
    expect(describeHostState(null, START_FAILED)).toBe(`${brand.productName} stopped: The app has stopped running.`);
    expect(describeHostState({ state: "running", pid: 7, activeWork: 0 }, STARTED)).toBe(`${brand.productName} is running`);
    expect(describeHostState({ state: "restarting", inMs: 1200, reason: "oops" }, STARTED)).toBe(`${brand.productName} restarts in 2 s`);
    expect(describeHostState({ state: "failed", reason: "boom" }, STARTED)).toBe(`${brand.productName} stopped working`);
  });

  test("the tray shows the status, Open, Settings… and Quit", () => {
    let shown = 0;
    const pages: unknown[] = [];
    let quit = 0;
    const tray = buildTrayMenuItems({
      ...menuOptions({ host: { state: "running", pid: 7, activeWork: 2 } }),
      onShow: () => {
        shown += 1;
      },
      onOpenSettings: (page) => pages.push(page),
      onQuit: () => {
        quit += 1;
      },
    }) as Entry[];
    expect(tray.map((item) => item.type ?? item.label)).toEqual([
      "● Active tasks: 2",
      "separator",
      `Open ${brand.productName}`,
      "Settings…",
      "Quit",
    ]);
    expect(tray[0]!.disabled).toBe(true);
    tray[2]!.onSelect?.();
    tray[3]!.onSelect?.();
    tray[4]!.onSelect?.();
    expect([shown, pages, quit]).toEqual([1, [undefined], 1]);

    const startFailed = buildTrayMenuItems(menuOptions({ host: null, start: START_FAILED })) as Entry[];
    expect(startFailed[0]!.label).toBe(`■ ${brand.productName} stopped: The app has stopped running.`);
  });

  test("the tray adds the approvals line under the status while any Bot has one, singular and plural (#2698)", () => {
    let asked = 0;
    const one = buildTrayMenuItems(menuOptions({ pendingApprovals: 1, onShowApprovals: () => (asked += 1) })) as Entry[];
    expect(one.map((item) => item.type ?? item.label)).toEqual([
      "● Active tasks: 0",
      "1 approval needed",
      "separator",
      `Open ${brand.productName}`,
      "Settings…",
      "Quit",
    ]);
    expect(one[1]!.disabled).toBeUndefined();
    one[1]!.onSelect?.();
    expect(asked).toBe(1);
    expect((buildTrayMenuItems(menuOptions({ pendingApprovals: 3 })) as Entry[])[1]!.label).toBe("3 approvals needed");
  });

  test("the application menu carries every Shortcuts-board item and no section shortcuts", () => {
    const selected: string[] = [];
    const tabs: string[] = [];
    const items = buildApplicationMenuItems(
      menuOptions({
        bots: Array.from({ length: 11 }, (_, index) => ({ id: `b${index + 1}`, name: `Bot ${index + 1}` })),
        selectedBotId: "b2",
        inspector: "library",
        onSelectBot: (id) => selected.push(id),
        onShowInspectorTab: (tab) => tabs.push(tab),
      }),
    );
    expect(items.map((item) => (item as { label?: string }).label)).toEqual([brand.productName, "File", "Edit", "Bot", "View", "Window", "Debug"]);
    // macOS quits through the Quit role item; elsewhere the menu carries its own Quit with Ctrl+Q.
    expect(shortcuts(submenu(items, brand.productName))).toEqual([
      "Settings… mod+,",
      `Restart ${brand.productName} mod+shift+r`,
      ...(platform.os === "macos" ? [] : [`Quit ${brand.productName} mod+q`]),
    ]);
    expect(submenu(items, brand.productName).some((entry) => entry.label === "Check for Updates…")).toBe(true);
    expect(shortcuts(submenu(items, "File"))).toEqual(["New Bot… mod+n", "New Task… mod+t", "Find Bot mod+f"]);
    expect(shortcuts(submenu(items, "Bot"))).toEqual(["Edit Bot… mod+e", "Clear Context mod+shift+k", "Stop escape"]);
    expect(submenu(items, "Bot").find((entry) => entry.label === "Archive Bot…")?.shortcut).toBeUndefined();
    const view = submenu(items, "View");
    expect(shortcuts(view)).toEqual([
      "Hide Side Panel mod+alt+i",
      "Tasks Tab mod+alt+1",
      "Library Tab mod+alt+2",
      "Preview Tab mod+alt+3",
      "Show All mod+0",
      "Previous Task mod+shift+[",
      "Next Task mod+shift+]",
      ...Array.from({ length: 9 }, (_, index) => `Bot ${index + 1} mod+${index + 1}`),
    ]);
    expect(view.find((entry) => entry.label === "Library Tab")?.checked).toBe(true);
    expect(view.find((entry) => entry.label === "Bot 2")?.checked).toBe(true);
    view.find((entry) => entry.label === "Bot 3")?.onSelect?.();
    view.find((entry) => entry.label === "Preview Tab")?.onSelect?.();
    expect(selected).toEqual(["b3"]);
    expect(tabs).toEqual(["preview"]);
    expect(JSON.stringify(items)).not.toContain("Keys");
    expect(submenu(items, "Debug").map((entry) => entry.label)).toEqual(["Component Gallery", "Export problem report"]);
  });

  test("each Bot item disables with its predicate, so its shortcut chooses nothing", () => {
    const idle = buildApplicationMenuItems(menuOptions({ botEditable: false, botActionable: false, canStopTurn: false }));
    expect(submenu(idle, "File").find((entry) => entry.label === "New Task…")?.disabled).toBe(true);
    // Thread navigation follows what shows: Previous / Next while the Threads tab has a row there. The centre is always
    // the Bot's `main`, so there is no Back to Main (owner 2026-12-08).
    expect(
      submenu(idle, "View")
        .filter((entry) => ["Back to Main", "Previous Task", "Next Task"].includes(entry.label ?? ""))
        .map((entry) => entry.disabled),
    ).toEqual([true, true]);
    const threaded = submenu(buildApplicationMenuItems(menuOptions({ canNextThread: true, boardShown: true })), "View");
    expect(threaded.find((entry) => entry.label === "Previous Task")?.disabled).toBe(true);
    expect(threaded.find((entry) => entry.label === "Next Task")?.disabled).toBe(false);
    expect(threaded.find((entry) => entry.label === "Show All")?.checked).toBe(true);
    const bot = submenu(idle, "Bot");
    expect(bot.filter((entry) => entry.label).map((entry) => [entry.label, entry.disabled])).toEqual([
      ["Edit Bot…", true],
      ["Clear Context", true],
      ["Stop", true],
      ["Archive Bot…", true],
    ]);
    expect(submenu(buildApplicationMenuItems(menuOptions({ canStopTurn: true })), "Bot").find((entry) => entry.label === "Stop")?.disabled).toBe(false);

    const busy = buildApplicationMenuItems(menuOptions({ host: { state: "failed", reason: "exit" }, recoveryBusy: true }));
    expect(submenu(busy, brand.productName).find((entry) => entry.label === `Restart ${brand.productName}`)?.disabled).toBe(true);
    const starting = buildApplicationMenuItems(menuOptions({ host: { state: "starting", pid: 7 } }));
    expect(submenu(starting, brand.productName).find((entry) => entry.label === `Restart ${brand.productName}`)?.disabled).toBe(true);
  });

  test("appMenuSections lists each menu's own items without the platform's role items", () => {
    const sections = appMenuSections(buildApplicationMenuItems(menuOptions()));
    expect(sections.map((section) => section.label)).toEqual([brand.productName, "File", "Bot", "View", "Debug"]);
    const labels = sections.map((section) => section.entries.map((entry) => entry.label));
    expect(labels[0]).toContain("Settings…");
    expect(labels.flat()).not.toContain("Undo");
    expect(labels.flat()).not.toContain("Close Window");
    expect(labels.flat()).toContain("Stop");
    expect(labels.flat()).toContain("Show Side Panel");
  });

  test("shortcutLabel writes each keystroke as its platform does", () => {
    expect(shortcutLabel("mod+shift+k", "macos")).toBe("⇧⌘K");
    expect(shortcutLabel("mod+alt+i", "macos")).toBe("⌥⌘I");
    expect(shortcutLabel("mod+,", "macos")).toBe("⌘,");
    expect(shortcutLabel("escape", "macos")).toBe("Esc");
    expect(shortcutLabel("mod+shift+k", "windows")).toBe("Ctrl+Shift+K");
    expect(shortcutLabel("mod+alt+i", "linux")).toBe("Ctrl+Alt+I");
    // Win-Main and the Shortcuts board: ⌘ becomes Ctrl, ⌥ becomes Alt, Settings is Ctrl+,.
    expect(shortcutLabel("mod+,", "windows")).toBe("Ctrl+,");
    expect(shortcutLabel("mod+alt+2", "windows")).toBe("Ctrl+Alt+2");
    expect(shortcutLabel("mod+9", "windows")).toBe("Ctrl+9");
    expect(shortcutLabel("mod+q", "windows")).toBe("Ctrl+Q");
    expect(shortcutLabel("escape", "windows")).toBe("Esc");
    expect(shortcutLabel("enter", "windows")).toBe("Enter");
    expect(shortcutLabel("enter", "macos")).toBe("Return");
    expect(shortcutLabel("mod+shift+]", "macos")).toBe("⇧⌘]");
    expect(shortcutLabel("mod+shift+[", "windows")).toBe("Ctrl+Shift+[");
    expect(shortcutLabel("mod+[", "macos")).toBe("⌘[");
    expect(shortcutLabel("mod+0", "windows")).toBe("Ctrl+0");
  });

  test("fitIntoWorkArea moves and shrinks a first window that overflows the work area, and leaves one that fits", () => {
    // #2516 win2: 1920 × 1080 at 150 % with a 48 px taskbar is a 1280 × 688 pt work area; the window opened at
    // 190,190 px with 1822 × 1106 px outer bounds.
    const workArea = { origin: { x: 0, y: 0 }, size: { width: 1280, height: 688 } };
    const opened = { origin: { x: 190 / 1.5, y: 190 / 1.5 }, size: { width: 1822 / 1.5, height: 1106 / 1.5 } };
    expect(fitIntoWorkArea(opened, workArea)).toEqual({ origin: { x: 1280 - 1822 / 1.5, y: 0 }, size: { width: 1822 / 1.5, height: 688 } });
    expect(fitIntoWorkArea({ origin: { x: 40, y: 30 }, size: { width: 900, height: 600 } }, workArea)).toBeNull();
  });

  test("runShellStartFresh clears board-pins in Storage before calling shell.startFresh and restores them on rejection", async () => {
    const originalCall = bridge.call;
    const saved = JSON.stringify({ writer: [{ itemKey: "r1", threadId: "main:writer" }] });
    await Storage.setItem("board-pins-v2", saved);
    await loadBoardPins();
    expect(boardPins("writer")).toEqual([{ itemKey: "r1", threadId: "main:writer" }]);

    const observedDuringCall: Array<{ attempt: number; stored: string | null; memory: number }> = [];
    let attempt = 0;
    bridge.call = createBridge(async (method) => {
      if (method !== "shell.startFresh") return null;
      attempt += 1;
      observedDuringCall.push({
        attempt,
        stored: await Storage.getItem("board-pins-v2"),
        memory: boardPins("writer").length,
      });
      if (attempt === 1) throw new BridgeCallError("precondition_failed", "Host still running");
      return { moved: [] };
    }).call;

    try {
      let rejected: unknown;
      try {
        await runShellStartFresh();
      } catch (error) {
        rejected = error;
      }
      expect(rejected).toMatchObject({ code: "precondition_failed" });
      expect(observedDuringCall[0]).toEqual({ attempt: 1, stored: "{}", memory: 0 });
      expect(await Storage.getItem("board-pins-v2")).toBe(saved);
      expect(boardPins("writer")).toEqual([{ itemKey: "r1", threadId: "main:writer" }]);

      expect(await runShellStartFresh()).toEqual({ moved: [] });
      expect(observedDuringCall[1]).toEqual({ attempt: 2, stored: "{}", memory: 0 });
      expect(await Storage.getItem("board-pins-v2")).toBe("{}");
      expect(boardPins("writer")).toEqual([]);
    } finally {
      bridge.call = originalCall;
    }
  });
});
