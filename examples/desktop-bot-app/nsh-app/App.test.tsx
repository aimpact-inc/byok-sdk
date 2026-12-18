import { ByokShell } from "byok-nsh-adapter";
import { describe, expect, open, test, type App } from "nsh/test";
import config from "./nsh.json";
import brand from "../brand.config.ts";
import bridgeContract from "../src/bridge/bridge-contract.json";
import { createBridge, submitSecret } from "./src/bridge.ts";
import { parseAllowedExternalUrl } from "./src/links.ts";
import { mainThread } from "./src/features/threads/testkit.ts";

const RUNNING_HOST = { state: "running", pid: 1, activeWork: 0 };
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

/** The dev-only Debug menu's Component Gallery item (DESIGN.md §16); nothing else in the shell reaches it. */
async function openGallery(app: App) {
  await app.keyboard.press("mod+alt+shift+g");
  await app.waitFor("id:gallery-section");
}

/** Settings › Agents › Pi provider keys, reached from the keyboard as a person does. */
async function openPiKeys(app: App) {
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-agents");
  await app.press("id:settings-agents-pi");
  await app.waitFor("id:keys-screen");
}

/**
 * Adapter stand-ins so `open("./App.tsx")` never starts a real Host supervisor; `stubs` add or override members. By
 * default the start refuses as it does without a packaged Host, so the app shows Offline instead of the whole-window
 * Host state screen (which a started supervisor without a Host state yet would show as starting).
 */
function headlessShell(stubs: Record<string, {} | null | ((...args: any[]) => unknown)> = {}) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": () => {
        throw Object.assign(new Error("No packaged Host binary"), { code: "host_exited" });
      },
      ...stubs,
    },
  };
}

describe("BYOK NSH Foundations Gallery", () => {
  test("mounts desktop gallery, switches Light/Dark appearance, and previews Host states", async () => {
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      colorScheme: "light",
      modules: headlessShell(),
    });

    // Appearance lives on Settings › General.
    await app.keyboard.press("mod+,");
    await app.press("id:theme-dark");
    expect(app.accessibility("id:theme-dark")?.selected).toBe(true);

    await app.press("id:theme-light");
    expect(app.accessibility("id:theme-light")?.selected).toBe(true);

    await openGallery(app);
    expect(app.shows("text:Foundations Gallery")).toBe(true);
    expect(app.shows("id:host-status")).toBe(true);

    await app.press("id:host-preview-running");
    expect(app.shows("text:Running (2 active)")).toBe(true);

    await app.press("id:host-preview-failed");
    expect(app.shows("text:Failed")).toBe(true);
  });

  test("previews the Host state screen for the preview state, whose buttons only notify; the composer's Send sits inside its frame", async () => {
    const app = await open("./App.tsx", { platform: "macos", width: 1200, height: 820, modules: headlessShell() });
    await openGallery(app);
    expect(app.shows("id:gallery-host-screen >> text:The Host is running")).toBe(true);

    await app.press("id:host-preview-stopped");
    await app.waitFor("id:gallery-host-screen-frame >> id:recovery-restart");
    await app.press("id:recovery-restart");
    await app.waitFor("text:Preview only: nothing was restarted, restored or moved.");

    await app.press("id:host-preview-refused");
    await app.waitFor("id:gallery-host-screen-frame >> id:recovery-start-fresh");
    expect(app.shows("id:gallery-host-screen-frame >> id:recovery-restore")).toBe(true);

    await app.press("id:host-preview-running");
    expect(app.shows("id:gallery-host-screen-frame")).toBe(false);

    expect(app.shows("id:gallery-composer-frame >> id:gallery-composer-send")).toBe(true);
    expect(app.enabled("id:gallery-composer-send")).toBe(false);
    await app.type("id:gallery-composer", "Hello");
    expect(app.enabled("id:gallery-composer-send")).toBe(true);
    await app.press("id:gallery-composer-send");
    expect(app.value("id:gallery-composer")).toBe("");
  });

  test("interacts cleanly with Disclosure, Switch, Checkbox, Tabs, and Escape-dismissible Dialog", async () => {
    const app = await open("./App.tsx", { platform: "macos", width: 1200, height: 820, modules: headlessShell() });
    await openGallery(app);

    expect(app.accessibility("id:disclosure-trigger")?.expanded).toBe(false);
    await app.press("id:disclosure-trigger");
    expect(app.accessibility("id:disclosure-trigger")?.expanded).toBe(true);
    expect(app.shows("text:Expanded")).toBe(true);
    await app.press("id:disclosure-trigger");
    expect(app.accessibility("id:disclosure-trigger")?.expanded).toBe(false);

    await app.press("id:toggle-autosave");
    expect(app.shows("text:Auto-save Off")).toBe(true);

    await app.press("id:check-terms");
    expect(app.shows("text:Audit Confirmed")).toBe(true);

    await app.press("id:tab-tokens");
    expect(app.shows("text:Selected tab: Tokens • Runtime: pi")).toBe(true);

    await app.press("id:open-dialog-btn");
    expect(app.shows("text:Foundations Dialog")).toBe(true);
    await app.keyboard.press("escape");
    expect(app.shows("text:Foundations Dialog")).toBe(false);
  });

  test("ADR-052 D2 Option A: clears masked credential signal before ByokShell.call('keys.submit')", async () => {
    let signalAtInvoke: string | null = null;
    let signal = "sk-sync-order-secret";
    await submitSecret({
      buildPayload: () => ({
        op: "replace_secret",
        profileRef: "foundations-demo",
        secret: signal,
      }),
      clearSecret: () => {
        signal = "";
      },
      client: createBridge(async (method, params) => {
        signalAtInvoke = signal;
        expect(method).toBe("keys.submit");
        expect(params).toEqual({
          op: "replace_secret",
          profileRef: "foundations-demo",
          secret: "sk-sync-order-secret",
        });
        return {
          profile_ref: "foundations-demo",
          provider: "openai",
          configured: true,
          has_secret: true,
        };
      }),
    });
    expect(signalAtInvoke).toBe("");
    expect(signal).toBe("");

    const calls: { method: string; params: unknown }[] = [];
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: headlessShell({
        "ByokShell.call": (method: string, params: unknown) => {
          calls.push({ method, params });
          if (method === "keys.list") {
            return [];
          }
          if (method === "board.view") {
            return { bots: [], roles: [], models: [], groups: [], needsYou: 0, busy: false };
          }
          if (method === "connect.view") {
            return { account: null, inboundMcp: null };
          }
          return {
            profile_ref: "foundations-demo",
            provider: "openai",
            configured: true,
            has_secret: true,
          };
        },
      }),
    });

    await openGallery(app);
    const testSecret = "sk-test-secret-42";
    await app.type("id:secret-input", testSecret);
    expect(app.value("id:secret-input")).toBe(testSecret);

    await app.press("id:secret-submit");
    await app.waitFor("text:Secret status: Submitted (signal cleared before bridge call)");

    expect(calls.filter((entry) => entry.method === "keys.submit")).toEqual([
      {
        method: "keys.submit",
        params: {
          op: "replace_secret",
          profileRef: "foundations-demo",
          secret: testSecret,
        },
      },
    ]);
    expect(app.value("id:secret-input")).toBe("");
    expect(app.texts().join("\n").includes(testSecret)).toBe(false);
  });

  test("app startup passes the build version before the first bridge call", async () => {
    const calls: string[] = [];
    const versions: unknown[] = [];
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: {
        "byok-nsh-adapter": {
          "ByokShell.start": (version: unknown) => {
            versions.push(version);
            calls.push("start");
            return { started: true, alreadyStarted: false, state: RUNNING_HOST };
          },
          "ByokShell.call": (method: string, params: any) => {
            calls.push(method);
            if (method === "keys.list") {
              return [];
            }
            if (method === "board.view") {
              return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
            }
            if (method === "bot.library") return { botId: params?.botId, threads: [] };
            if (method === "routine.list") return [];
            return null;
          },
        },
      },
    });

    await app.waitUntil(() => calls.includes("board.view"));
    expect(calls[0]).toBe("start");
    expect(versions).toEqual([config.version]);
    await openPiKeys(app);
    await app.waitFor("text:No provider profiles stored");
    expect(calls.includes("keys.list")).toBe(true);
  });

  test("a failed Host start shows the Keys refusal and retries only on Reload", async () => {
    const calls: string[] = [];
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1200,
      height: 820,
      modules: {
        "byok-nsh-adapter": {
          "ByokShell.start": () => {
            calls.push("start");
            throw Object.assign(new Error("No packaged Host binary"), { code: "host_exited" });
          },
          "ByokShell.call": (method: string) => {
            calls.push(method);
            return null;
          },
        },
      },
    });

    await openPiKeys(app);
    await app.waitFor("id:keys-list-refusal");
    // Settings › General reads the login item on the way to Pi keys; nothing else calls, and nothing restarts.
    const others = () => calls.filter((call) => call !== "settings.loginItem");
    expect(others()).toEqual(["start"]);
    // The status pill reads the same start refusal: no supervisor runs, so it never reports "Starting".
    expect(app.accessibility("id:host-status")?.label).toBe("Offline");
    expect(app.texts().join(" ")).not.toContain("No packaged Host binary");
    expect(app.shows("text:Starting")).toBe(false);

    // A valid draft still cannot be saved: keys.submit would only refuse with host_exited.
    await app.press("id:keys-field-provider_kind");
    await app.press("text:Z.AI");
    await app.waitFor("id:keys-field-model");
    await app.type("id:keys-field-model", "glm-4.7");
    await app.type("id:keys-field-secret", "sk-failed-start-secret");
    expect(app.enabled("id:keys-save-btn")).toBe(false);
    expect(app.enabled("id:keys-reload-btn")).toBe(true);
    expect(others()).toEqual(["start"]);

    await app.press("id:keys-reload-btn");
    await app.waitUntil(() => others().length === 2);
    await app.waitFor("id:keys-list-refusal");
    expect(others()).toEqual(["start", "start"]);
  });

  test("real ByokShell adapter enforces bridge contract allowlist and exposes Stop listeners", async () => {
    expect(ByokShell.bridgeVersion()).toBe(bridgeContract.bridgeVersion);

    for (const forbidden of ["hello", "shutdown", "keys.profilesChanged", "bot.pageFile", "unknown.op"]) {
      await expect(ByokShell.call(forbidden, null)).rejects.toMatchObject({ code: "unknown_method" });
    }
    await expect(ByokShell.call("status", null)).rejects.toMatchObject({ code: "host_exited" });
    await expect(ByokShell.restart()).rejects.toMatchObject({ code: "host_exited" });

    const stops = [
      ByokShell.onState(() => {}),
      ByokShell.onStateHint(() => {}),
      ByokShell.onPowerError(() => {}),
      ByokShell.onHostEvent(() => {}),
      ByokShell.onQuitting(() => {}),
    ];
    for (const stop of stops) {
      expect(typeof stop).toBe("function");
      stop();
    }
  });

  test("UI-layer external link allowlist permits only allowlisted https origins and drops unsafe schemes", async () => {
    expect(parseAllowedExternalUrl("https://docs.byok.test/guide", ["https://docs.byok.test"])).toBe(
      "https://docs.byok.test/guide",
    );
    expect(parseAllowedExternalUrl("https://other.byok.test/guide", ["https://docs.byok.test"])).toBeNull();
    expect(parseAllowedExternalUrl("http://docs.byok.test/guide", ["https://docs.byok.test"])).toBeNull();
    expect(parseAllowedExternalUrl("javascript:alert(1)", ["https://docs.byok.test"])).toBeNull();
    expect(parseAllowedExternalUrl("file:///etc/passwd", ["https://docs.byok.test"])).toBeNull();

    const app = await open("./App.tsx", { platform: "macos", width: 1200, height: 820, modules: headlessShell() });
    await openGallery(app);
    await app.press("id:link-blocked");
    expect(app.openedUrls()).toEqual([]);
    expect(app.shows("text:Link status: Blocked https://evil.example/phish")).toBe(true);

    const expectedAllowedOrigin = brand.externalOrigins[0] ?? "https://example.org";
    await app.press("id:link-allowed");
    expect(app.openedUrls()).toEqual([`${expectedAllowedOrigin}/docs`]);
  });

  test("Windows platform preserves CJK text in Input and Textarea cleanly", async () => {
    const app = await open("./App.tsx", { platform: "windows", width: 1200, height: 820, modules: headlessShell() });
    await openGallery(app);

    await app.type("id:text-input", "你好世界");
    expect(app.value("id:text-input")).toBe("你好世界");

    await app.type("id:text-area", "中文笔记");
    expect(app.value("id:text-area")).toBe("中文笔记");
  });

  test("native quit hook handles desktop quitRequest and quits gracefully", async () => {
    const app = await open("./App.tsx", { platform: "macos", width: 1200, height: 820, modules: headlessShell() });
    expect(app.quit()).toBe(false);
    await app.quitRequest();
    await app.waitUntil(() => app.quit());
    expect(app.quit()).toBe(true);
  });

  test("centers Dialog cleanly and manages open/return focus on macOS and Windows viewports", async () => {
    for (const [platform, width, height] of [
      ["macos", 1200, 820],
      ["macos", 840, 560],
      ["windows", 1200, 820],
      ["windows", 840, 560],
    ] as const) {
      const app = await open("./App.tsx", { platform, width, height, modules: headlessShell() });
      await openGallery(app);
      await app.press("id:open-dialog-btn");
      await app.waitFor("id:dialog-close-confirm");

      const titleBox = app.layout("text:Foundations Dialog");
      const closeBox = app.layout("id:dialog-close-confirm");
      expect(titleBox).not.toBeNull();
      expect(closeBox).not.toBeNull();
      expect(titleBox!.hidden).toBe(false);
      expect(closeBox!.hidden).toBe(false);
      // A Dialog is a native modal layer: only the window clips it, so the check is that both boxes lie inside the
      // window. `layout().clipped` cannot answer this for a modal: the pinned harness (nsh-testing `screen.rs:1216`)
      // tests every ancestor's clip, including the main pane's Scroll the Dialog is declared in, although it places a
      // `ViewKind::Modal` in window points (`screen.rs:1408`). At 840 pt the centred Dialog starts left of that pane.
      expect(titleBox!.x).toBeGreaterThan(0);
      expect(titleBox!.y).toBeGreaterThan(0);
      expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(width);
      expect(closeBox!.x).toBeGreaterThan(0);
      expect(closeBox!.y).toBeGreaterThan(0);
      expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(width);
      expect(closeBox!.y + closeBox!.height).toBeLessThanOrEqual(height);
      const cardCenterX = (titleBox!.x + closeBox!.x + closeBox!.width) / 2;
      const cardCenterY = (titleBox!.y + closeBox!.y + closeBox!.height) / 2;
      expect(Math.abs(cardCenterX - width / 2)).toBeLessThan(40);
      expect(Math.abs(cardCenterY - height / 2)).toBeLessThan(40);

      await app.keyboard.press("enter");
      await app.waitFor("id:dialog-close-confirm", { state: "gone" });
      await app.keyboard.press("enter");
      await app.waitFor("id:dialog-close-confirm");
      await app.keyboard.press("escape");
      await app.waitFor("id:dialog-close-confirm", { state: "gone" });
      await app.keyboard.press("enter");
      await app.waitFor("id:dialog-close-confirm");
    }
  });

  test("ToastRegion anchors at bottom-right, auto-dismisses, and leaves Escape for an open Dialog", async () => {
    const app = await open("./App.tsx", { platform: "macos", width: 1200, height: 820, clock: {}, modules: headlessShell() });
    await openGallery(app);
    await app.press("id:toast-trigger-btn");
    await app.waitFor("id:toast-stack");

    const stack = app.layout("id:toast-stack");
    expect(stack).not.toBeNull();
    expect(stack!.hidden).toBe(false);
    expect(stack!.x).toBeGreaterThan(1200 / 2);
    expect(stack!.y).toBeGreaterThan(820 / 2);

    await app.press("id:open-dialog-btn");
    await app.waitFor("id:dialog-close-confirm");
    await app.keyboard.press("escape");
    await app.waitFor("id:dialog-close-confirm", { state: "gone" });
    expect(app.shows("id:toast-stack")).toBe(true);

    await app.clock!.runFor(6000);
    await app.waitFor("id:toast-stack", { state: "gone" });

    // Pushing a 5th toast evicts the 1st cleanly; dismissing #5 does not resurrect #1, and clearing while hovered resets expansion.
    await app.press("text:Primary");
    await app.press("label:Refresh preview");
    await app.press("id:list-item-demo");
    await app.type("id:secret-input", "sk-test");
    await app.press("id:secret-submit");
    await app.press("id:toast-trigger-btn");
    await app.clock!.runFor(300);
    expect(app.shows("text:Primary action")).toBe(false);
    expect(app.shows("text:Notice banner")).toBe(true);

    await app.hover("id:toast-stack");
    await app.press("label:Dismiss Notice banner");
    await app.clock!.runFor(300);
    expect(app.shows("text:Primary action")).toBe(false);

    for (const title of ["Bridge unavailable in preview", "Selected Writer Bot", "Preview refreshed"]) {
      await app.press(`label:Dismiss ${title}`);
      await app.clock!.runFor(300);
    }
    await app.waitFor("id:toast-stack", { state: "gone" });

    await app.press("id:toast-trigger-btn");
    await app.waitFor("id:toast-stack");
    await app.clock!.runFor(6000);
    await app.waitFor("id:toast-stack", { state: "gone" });
  });

  test("each Settings page starts at the top of its scroll, stays put on board.view refresh, and the Tools tab's MCP link opens Settings › MCP", async () => {
    let k8Calls = 0;
    // Short enough that the Pi API keys page (providers beside the form) scrolls.
    const height = 420;
    const app = await open("./App.tsx", {
      platform: "macos",
      width: 1200,
      height,
      modules: headlessShell({
        "ByokShell.start": { started: true, alreadyStarted: false, state: RUNNING_HOST },
        "ByokShell.call": (method: string, params: { botId?: string | null }) => {
          if (method === "keys.list") return [];
          if (method === "board.view") {
            k8Calls += 1;
            return {
              bots: [RETURNING_BOT],
              roles: [brand.roles[0]!],
              models: [{ id: "claude", label: "Claude", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: true }],
              groups: [], needsYou: 0, busy: false,
              ...(params?.botId ? mainThread(params.botId) : {}),
            };
          }
          if (method === "settings.device") {
            return {
              paired: true,
              deviceId: "dev-1",
              lifecycle: { phase: "running", connection: "open" },
              activeTaskCount: 0,
              pendingTerminalCommits: 0,
              runtimes: [{ id: "pi", present: true, outcome: "available", version: "1.3.0", verdict: "allow" }],
              clockSkew: { status: "unknown", reason: "not-observed" },
              doctor: { generatedAt: "2026-11-28T00:00:00.000Z", worst: "pass", checks: [] },
            };
          }
          if (method === "settings.get") return { dreaming: { enabled: false, models: [] }, nextPrompt: { enabled: true } };
          if (method === "settings.loginItem") return { supported: true, enabled: false };
          if (method === "settings.toolsets") return { revision: "r1", toolsets: [] };
          if (method === "settings.skills") return { revision: "s1", skills: [] };
          if (method === "bot.library") return { botId: params?.botId, threads: [] };
          if (method === "routine.list") return [];
          if (method === "bot.memory") {
            return {
              resident: { byteCount: 100, limitBytes: 8192, overLimit: false },
              notes: { count: 2, bytes: 30 },
              lastDream: null,
              nextDream: null,
            };
          }
          return null;
        },
      }),
    });

    await app.waitFor(`id:conv-bot-${RETURNING_BOT.id}`);
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-page-general");
    const settingsTopY = app.layout("id:settings-section")!.y;

    await openGallery(app);
    const galleryBeforeY = app.layout("id:gallery-section")!.y;
    await app.scroll("id:gallery-scroll", 400);
    expect(app.layout("id:gallery-section")!.y).toBeLessThan(galleryBeforeY);

    await app.keyboard.press("mod+,");
    expect(app.layout("id:settings-section")!.y).toBe(settingsTopY);

    await app.press("id:settings-nav-agents");
    await app.press("id:settings-agents-pi");
    await app.waitFor("id:keys-models-refresh-btn");
    const keysTopY = app.layout("id:keys-screen")!.y;
    await app.scroll("id:settings-scroll", 400);
    const keysScrolledY = app.layout("id:keys-screen")!.y;
    expect(keysScrolledY).toBeLessThan(keysTopY);

    const beforeRefreshCalls = k8Calls;
    await app.press("id:keys-models-refresh-btn");
    await app.waitUntil(() => k8Calls > beforeRefreshCalls);
    expect(app.layout("id:keys-screen")!.y).toBe(keysScrolledY);

    await app.press("id:settings-nav-device");
    expect(app.layout("id:settings-section")!.y).toBe(settingsTopY);

    await app.press("id:settings-back");
    await app.press(`id:conv-bot-${RETURNING_BOT.id}`);
    await app.press("id:conv-more");
    await app.press("id:conv-edit-profile");
    await app.press("id:bot-settings-tab-tools");
    await app.press("id:conv-tools-settings");
    await app.waitFor("id:settings-mcp-card");
    expect(app.accessibility("id:settings-nav-mcp")?.selected).toBe(true);

    // MCP opens at the top of its page: its first line shows, and the page scrolls from there.
    const mcpCard = app.layout("id:settings-mcp-card")!;
    expect(mcpCard.y).toBeGreaterThanOrEqual(settingsTopY);
    expect(mcpCard.y).toBeLessThan(height);
    expect(app.layout("id:settings-section")!.y).toBe(settingsTopY);
  });

  test("cold start in OS dark mode selects System Appearance on Settings › General and follows OS switches", async () => {
    const app = await open("./App.tsx", { platform: "macos", width: 1200, height: 820, colorScheme: "dark", modules: headlessShell() });

    await app.keyboard.press("mod+,");
    await app.waitFor("id:appearance-tabs");
    expect(app.accessibility("id:theme-system")?.selected).toBe(true);
    expect(app.accessibility("id:theme-light")?.selected).toBe(false);
    expect(app.accessibility("id:theme-dark")?.selected).toBe(false);

    await app.setColorScheme("light");
    expect(app.accessibility("id:theme-system")?.selected).toBe(true);
  });
});
