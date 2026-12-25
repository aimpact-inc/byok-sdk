import { describe, expect, open, test } from "nsh/test";
import brand, { firstRunRoleIds, rolePreset } from "../../../../brand.config.ts";
import type { ConnectView } from "../../../../src/bridge/domains/connect.ts";
import type { ModelChoice, RolePreset } from "../../../../src/host/conversation/catalog.ts";
import type { BoardView } from "../../../../src/host/conversation/types.ts";
import type { BotView } from "../../../../src/host/conversation/view.ts";
import type { DeviceView, RuntimeView } from "../../../../src/host/settings/types.ts";
import type { ProviderModelView, ProvidersView } from "../../../../src/bridge/domains/settings.ts";
import { BUSY_REREAD_MS } from "../../store.ts";
import { mainThread } from "../threads/testkit.ts";

type Call = { method: string; params: any };

const ROLES: readonly RolePreset[] = brand.roles;
const DEFAULT_FIRST_RUN_PRESETS = firstRunRoleIds(ROLES, brand.firstRun).map((id) => ({ id, ...rolePreset(id, "en") }));
const ALL_ROLE_PRESETS = ROLES.map((role) => ({ id: role.id, ...rolePreset(role.id, "en") }));

const CATALOG_MODELS: readonly ModelChoice[] = [
  { id: "pi", label: "Pi", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: false, resources: true },
  { id: "claude", label: "Claude Code", runtime: "claude", mcpToolsets: true, skills: false, keyProfile: false, resources: false },
  { id: "codex", label: "Codex", runtime: "codex", mcpToolsets: true, skills: false, keyProfile: false, resources: false },
  { id: "opencode", label: "OpenCode", runtime: "opencode", mcpToolsets: false, skills: false, keyProfile: false, resources: false },
  { id: "grok", label: "Grok", runtime: "grok", mcpToolsets: false, skills: false, keyProfile: false, resources: false },
];

function makeDevice(runtimes: readonly RuntimeView[]): DeviceView {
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

function makeProviderModel(id: string, label: string, enabled = true): ProviderModelView {
  return {
    id,
    label,
    runtime: id.split(":")[0]!,
    executor: true,
    effort: false,
    keyProfile: false,
    admitted: true,
    effective: { status: "classified", baseSource: "sdk", routes: [], tier: { value: "deep", source: "sdk" }, capabilities: [], enabled, unavailable: false },
  };
}

function onboardingShell(
  calls: Call[],
  options: {
    view: (params: { botId: string | null }) => BoardView;
    device: (params: any) => DeviceView;
    saveBot?: (profile: any) => unknown;
    connect?: () => ConnectView;
    onConnectCall?: (method: string, params: any) => unknown;
    providers?: ProvidersView;
  },
) {
  let currentProviders = options.providers ?? null;
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": {
        started: true,
        alreadyStarted: false,
        state: { state: "running", pid: 1, activeWork: 0 },
      },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return options.view(params);
        if (method === "settings.device") return options.device(params);
        if (method === "bot.save") return options.saveBot ? options.saveBot(params) : null;
        if (method === "settings.providers") return currentProviders;
        if (method === "settings.setProviders") {
          if (currentProviders === null) return null;
          currentProviders = { ...currentProviders, configuration: params.configuration };
          return currentProviders;
        }
        if (method === "connect.view") return options.connect ? options.connect() : { account: null, inboundMcp: null };
        if (method.startsWith("connect.") && options.onConnectCall) return options.onConnectCall(method, params);
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "permissions.runWithoutAsking") return "unasked";
        return null;
      },
    },
  };
}

const count = (calls: Call[], method: string) => calls.filter((call) => call.method === method).length;

describe("OnboardingScreen (#2547)", () => {
  test("signed-in CLI Continue retries idempotently with the same Bot id, reloads board.view, and opens Conversation", async () => {
    const calls: Call[] = [];
    const savedBots: BotView[] = [];
    let saveAttempts = 0;

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: (params) => ({
          bots: savedBots,
          roles: ROLES,
          models: CATALOG_MODELS,
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
          ...(params.botId !== null && savedBots.some((bot) => bot.id === params.botId)
            ? { ...mainThread(params.botId) }
            : {}),
        }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: (profile) => {
          saveAttempts += 1;
          if (saveAttempts === 1) {
            throw Object.assign(new Error("Host busy saving"), { code: "method_failed" });
          }
          savedBots.push({ ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
      }),
    });

    await app.waitFor("id:onboarding-cli-claude");
    expect(app.shows("text:Choose where your Bots run")).toBe(true);
    expect(app.accessibility("id:onboarding-agents")?.role).toBe("list");
    expect(app.accessibility("id:onboarding-cli-claude")?.role).toBe("checkbox");
    expect(app.accessibility("id:onboarding-cli-claude")?.checked).toBe("true");
    // The only ticked agent is the default; nothing to switch to.
    expect(app.shows("id:onboarding-cli-claude-is-default")).toBe(true);
    expect(app.shows("id:onboarding-cli-claude-default")).toBe(false);
    expect(app.accessibility("id:onboarding-cli-claude-status")?.label).toBe("signed in");
    expect(app.texts().join(" ")).not.toContain("2.1.0");
    // The primary button names the choice.
    expect(app.accessibility("id:onboarding-continue")?.name).toBe("Continue with Claude Code");
    expect(app.enabled("id:onboarding-continue")).toBe(true);

    // First attempt fails: stays on onboarding with role="alert" banner.
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-save-error");
    expect(app.accessibility("id:onboarding-save-error")?.role).toBe("alert");
    expect(app.shows("text:The operation failed.")).toBe(true);
    expect(app.shows("text:Host busy saving")).toBe(false);
    expect(app.shows("id:onboarding-screen")).toBe(true);

    // Retry sends the exact same generated id and transitions to the Bots with the Bot selected.
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    await app.waitFor("id:conversation-section");
    expect(app.shows("id:settings-section")).toBe(false);
    // A new owner is not asked about Bots that work without asking until the next start.
    expect(count(calls, "permissions.runWithoutAsking")).toBe(1);
    expect(app.shows("id:start-alone-dialog")).toBe(false);

    const savePayloads = calls.filter((call) => call.method === "bot.save").map((call) => call.params);
    expect(savePayloads).toHaveLength(DEFAULT_FIRST_RUN_PRESETS.length + 1);
    expect(savePayloads[0]).toEqual(savePayloads[1]);
    for (const [index, preset] of DEFAULT_FIRST_RUN_PRESETS.entries()) {
      const saved = savePayloads[index + 1]!;
      expect(typeof saved.id).toBe("string");
      expect(saved.id.length).toBeGreaterThan(0);
      expect(saved).toEqual({
        id: index === 0 ? savePayloads[0].id : saved.id,
        name: preset.label,
        role: preset.role,
        persona: preset.persona,
        model: "claude",
        preset: preset.id,
        autonomy: "auto",
      });
    }

    await app.waitFor(`id:conv-bot-${savePayloads[0].id}`);
    expect(app.accessibility(`id:conv-bot-${savePayloads[0].id}`)?.selected).toBe(true);
    const boardViews = calls.filter((call) => call.method === "board.view");
    expect(boardViews.some((call) => call.params?.botId === savePayloads[0].id)).toBe(true);
  });

  test("signed-out CLI is a disabled checkbox with its status glyph and label (no sign-in command); Check again enables Continue", async () => {
    const calls: Call[] = [];
    const savedBots: BotView[] = [];
    let signedIn = false;

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: () => ({ bots: savedBots, roles: ROLES, models: CATALOG_MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" }),
        device: (params) => {
          if (params?.checkAuth === true) {
            signedIn = true;
          }
          return makeDevice([
            {
              id: "claude",
              present: true,
              outcome: "available",
              version: "2.1.0",
              verdict: "allow",
              authPresent: signedIn,
            },
          ]);
        },
        saveBot: (profile) => {
          savedBots.push({ ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
      }),
    });

    await app.waitFor("id:onboarding-cli-claude");
    expect(app.enabled("id:onboarding-cli-claude")).toBe(false);
    expect(app.accessibility("id:onboarding-cli-claude")?.disabled).toBe(true);
    expect(app.accessibility("id:onboarding-cli-claude-status")?.label).toBe("signed out");
    expect(app.accessibility("id:onboarding-cli-claude")?.checked).toBe("false");
    expect(app.shows("text:▲")).toBe(true);
    expect(app.shows("text:Sign in to Claude Code first, then check again")).toBe(false);
    // No terminal sign-in command (or any copy affordance) on first run.
    expect(app.shows("text:claude auth login")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("login");
    expect(app.shows("text:Copy")).toBe(false);
    // A disabled entry cannot be chosen, so nothing is chosen and the button names no agent.
    await expect(app.press("id:onboarding-cli-claude")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    expect(app.accessibility("id:onboarding-cli-claude")?.checked).toBe("false");
    expect(app.accessibility("id:onboarding-continue")?.name).toBe("Continue");
    expect(app.enabled("id:onboarding-continue")).toBe(false);

    // Check again probes authPresent and auto-selects Claude once signed in.
    await app.press("id:onboarding-check-again");
    await app.waitUntil(() => app.accessibility("id:onboarding-cli-claude-status")?.label === "signed in");
    expect(app.enabled("id:onboarding-cli-claude")).toBe(true);
    expect(app.accessibility("id:onboarding-cli-claude")?.checked).toBe("true");
    expect(app.accessibility("id:onboarding-continue")?.name).toBe("Continue with Claude Code");
    expect(app.enabled("id:onboarding-continue")).toBe(true);

    const deviceCalls = calls.filter((call) => call.method === "settings.device");
    expect(deviceCalls).toHaveLength(2);
    expect(deviceCalls[0]?.params).toBeNull();
    expect(deviceCalls[1]?.params).toEqual({ checkAuth: true });

    await app.press("id:onboarding-continue");
    await app.waitFor("id:conversation-section");
    expect(count(calls, "bot.save")).toBe(DEFAULT_FIRST_RUN_PRESETS.length);
  });

  test("hides not-installed and unreported runtimes, disables blocked/timed-out entries, and omits Pi from CLI rows", async () => {
    const calls: Call[] = [];

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: () => ({ bots: [], roles: ROLES, models: CATALOG_MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" }),
        device: () =>
          makeDevice([
            { id: "pi", present: true, outcome: "available", version: "1.3.0", verdict: "allow" },
            { id: "claude", present: false, outcome: "not-found", reason: "not on PATH" },
            { id: "codex", present: true, outcome: "available", version: "0.1.0", verdict: "block", authPresent: true },
            { id: "opencode", present: false, outcome: "timeout" },
          ]),
      }),
    });

    await app.waitFor("id:onboarding-cli-codex");
    expect(app.shows("id:onboarding-cli-claude")).toBe(false);
    expect(app.shows("id:onboarding-cli-grok")).toBe(false);
    expect(app.shows("id:onboarding-cli-pi")).toBe(false);

    expect(app.enabled("id:onboarding-cli-codex")).toBe(false);
    expect(app.accessibility("id:onboarding-cli-codex-status")?.label).toBe("version can’t be used");
    expect(app.enabled("id:onboarding-cli-opencode")).toBe(false);
    expect(app.accessibility("id:onboarding-cli-opencode-status")?.label).toBe("check timed out");

    expect(app.enabled("id:onboarding-continue")).toBe(false);
    expect(app.shows("id:onboarding-pi-key")).toBe(true);
    expect(app.enabled("id:onboarding-pi-key")).toBe(true);
    // The not-installed agent is left out of the list, and no footer names it.
    expect(app.shows("id:onboarding-not-installed")).toBe(false);
  });

  test("zero selectable CLIs disables Continue; Pi with your own key opens Keys and import opens AI accounts", async () => {
    const calls: Call[] = [];

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: () => ({ bots: [], roles: ROLES, models: CATALOG_MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" }),
        device: () =>
          makeDevice([
            { id: "codex", present: false, outcome: "not-found" },
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: false },
          ]),
      }),
    });

    await app.waitFor("id:onboarding-no-selectable");
    expect(app.enabled("id:onboarding-continue")).toBe(false);
    expect(app.enabled("id:onboarding-cli-claude")).toBe(false);
    expect(app.enabled("id:onboarding-pi-key")).toBe(true);

    expect(app.enabled("id:onboarding-import")).toBe(true);
    expect(app.accessibility("id:onboarding-pi-key")?.role).toBe("button");

    await app.press("id:onboarding-pi-key");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    expect(count(calls, "bot.save")).toBe(0);
    await app.waitFor("id:keys-screen");
    expect(app.shows("id:settings-page-agents-pi")).toBe(true);
    expect(app.accessibility("id:settings-nav-agents")?.selected).toBe(true);
  });

  test("several ready agents start ticked; Make default moves the default, and an unticked agent is switched off before the Bots save", async () => {
    const calls: Call[] = [];
    const savedBots: BotView[] = [];
    const providers: ProvidersView = {
      deviceId: "dev-1",
      configuration: { overlays: { "codex:gpt": { priority: 2 } } },
      models: [makeProviderModel("claude:opus", "Claude Opus"), makeProviderModel("claude:sonnet", "Claude Sonnet"), makeProviderModel("codex:gpt", "Codex")],
      exhausted: [],
    };

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: () => ({ bots: savedBots, roles: ROLES, models: CATALOG_MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
            { id: "codex", present: true, outcome: "available", version: "0.9.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: (profile) => {
          savedBots.push({ ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
        providers,
      }),
    });

    await app.waitFor("id:onboarding-cli-codex");
    expect(app.accessibility("id:onboarding-cli-claude")?.checked).toBe("true");
    expect(app.accessibility("id:onboarding-cli-codex")?.checked).toBe("true");
    expect(app.shows("id:onboarding-cli-claude-is-default")).toBe(true);
    expect(app.shows("id:onboarding-cli-codex-default")).toBe(true);
    expect(app.accessibility("id:onboarding-continue")?.name).toBe("Continue with Claude Code");

    await app.press("id:onboarding-cli-codex-default");
    await app.waitFor("id:onboarding-cli-codex-is-default");
    expect(app.shows("id:onboarding-cli-claude-default")).toBe(true);
    expect(app.accessibility("id:onboarding-continue")?.name).toBe("Continue with Codex");

    // Unticking the default hands the default to the other ticked agent; unticking both leaves nothing to continue with.
    await app.press("id:onboarding-cli-codex");
    await app.waitUntil(() => app.accessibility("id:onboarding-cli-codex")?.checked === "false");
    expect(app.shows("id:onboarding-cli-claude-is-default")).toBe(true);
    expect(app.shows("id:onboarding-cli-codex-default")).toBe(false);
    await app.press("id:onboarding-cli-claude");
    await app.waitUntil(() => app.accessibility("id:onboarding-continue")?.name === "Continue");
    expect(app.enabled("id:onboarding-continue")).toBe(false);
    await app.press("id:onboarding-cli-claude");
    await app.waitUntil(() => app.enabled("id:onboarding-continue"));
    expect(count(calls, "settings.setProviders")).toBe(0);

    await app.press("id:onboarding-continue");
    await app.waitFor("id:conversation-section");
    const writes = calls.filter((call) => call.method === "settings.setProviders");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.params.configuration).toEqual({ overlays: { "codex:gpt": { priority: 2, enabled: false } } });
    const saveIndex = calls.findIndex((call) => call.method === "bot.save");
    expect(calls.findIndex((call) => call.method === "settings.setProviders")).toBeLessThan(saveIndex);
    expect(calls[saveIndex]?.params.model).toBe("claude");
  });

  test("retry after settings.setProviders succeeds and bot.save fails reverts only this flow's disables when the agent is re-selected as default (#3053)", async () => {
    const calls: Call[] = [];
    const savedById = new Map<string, BotView>();
    const savedBots = () => [...savedById.values()];
    let saveAttempts = 0;
    const providers: ProvidersView = {
      deviceId: "dev-1",
      configuration: {
        overlays: {
          "codex:gpt": { priority: 2 },
          "codex:fast": { enabled: true, note: "quick" },
          "codex:mini": { enabled: false },
          "opencode:default": { enabled: false },
        },
      },
      models: [
        makeProviderModel("claude:opus", "Claude Opus"),
        makeProviderModel("codex:gpt", "Codex"),
        makeProviderModel("codex:o3", "Codex o3"),
        makeProviderModel("codex:fast", "Codex Fast"),
        makeProviderModel("codex:mini", "Codex Mini", false),
        makeProviderModel("opencode:default", "OpenCode", false),
      ],
      exhausted: [],
    };

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: (params) => ({
          bots: savedBots(),
          roles: ROLES,
          models: CATALOG_MODELS,
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
          ...(params.botId !== null && savedById.has(params.botId) ? { ...mainThread(params.botId) } : {}),
        }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
            { id: "codex", present: true, outcome: "available", version: "0.9.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: (profile) => {
          saveAttempts += 1;
          if (saveAttempts === 1) {
            throw Object.assign(new Error("Transient save failure"), { code: "method_failed" });
          }
          savedById.set(profile.id, { ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
        providers,
      }),
    });

    await app.waitFor("id:onboarding-cli-codex");
    await app.press("id:onboarding-cli-codex");
    await app.waitUntil(() => app.accessibility("id:onboarding-cli-codex")?.checked === "false");

    // Attempt 1: settings.setProviders disables Codex models, then bot.save fails and keeps onboarding mounted.
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-save-error");
    expect(app.shows("id:onboarding-screen")).toBe(true);
    expect(savedBots()).toHaveLength(0);

    // Re-check Codex, make it default (all ready agents ticked -> left.size === 0), and retry Continue.
    await app.press("id:onboarding-cli-codex");
    await app.waitUntil(() => app.accessibility("id:onboarding-cli-codex")?.checked === "true");
    await app.press("id:onboarding-cli-codex-default");
    await app.waitFor("id:onboarding-cli-codex-is-default");
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    await app.waitFor("id:conversation-section");

    const writes = calls.filter((call) => call.method === "settings.setProviders");
    expect(writes).toHaveLength(2);
    expect(writes[0]?.params.configuration).toEqual({
      overlays: {
        "codex:gpt": { priority: 2, enabled: false },
        "codex:o3": { enabled: false },
        "codex:fast": { enabled: false, note: "quick" },
        "codex:mini": { enabled: false },
        "opencode:default": { enabled: false },
      },
    });
    expect(writes[1]?.params.configuration).toEqual({
      overlays: {
        "codex:gpt": { priority: 2 },
        "codex:fast": { enabled: true, note: "quick" },
        "codex:mini": { enabled: false },
        "opencode:default": { enabled: false },
      },
    });

    const providerWriteIndices = calls.flatMap((call, index) => (call.method === "settings.setProviders" ? [index] : []));
    const botSaveIndices = calls.flatMap((call, index) => (call.method === "bot.save" ? [index] : []));
    expect(providerWriteIndices[0]).toBeLessThan(botSaveIndices[0]!);
    expect(providerWriteIndices[1]).toBeLessThan(botSaveIndices[1]!);

    const savePayloads = calls.filter((call) => call.method === "bot.save").map((call) => call.params as { id: string; model: string });
    expect(savePayloads).toHaveLength(DEFAULT_FIRST_RUN_PRESETS.length + 1);
    expect(savePayloads[0]!.id).toBe(savePayloads[1]!.id);
    expect(savePayloads[0]!.model).toBe("claude");
    expect(savePayloads.slice(1).every((payload) => payload.model === "codex")).toBe(true);
    expect(savedBots()).toHaveLength(DEFAULT_FIRST_RUN_PRESETS.length);
    expect(savedBots().every((bot) => bot.model === "codex")).toBe(true);
  });

  test("retry with another agent still unticked re-enables the re-selected default while keeping the remaining unticked agent off (#3053)", async () => {
    const calls: Call[] = [];
    const savedById = new Map<string, BotView>();
    const savedBots = () => [...savedById.values()];
    let saveAttempts = 0;
    const providers: ProvidersView = {
      deviceId: "dev-1",
      configuration: {
        overlays: {
          "codex:gpt": { priority: 2 },
          "codex:mini": { enabled: false },
        },
      },
      models: [
        makeProviderModel("claude:opus", "Claude Opus"),
        makeProviderModel("codex:gpt", "Codex"),
        makeProviderModel("codex:mini", "Codex Mini", false),
        makeProviderModel("opencode:pro", "OpenCode Pro"),
      ],
      exhausted: [],
    };

    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: (params) => ({
          bots: savedBots(),
          roles: ROLES,
          models: CATALOG_MODELS,
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
          ...(params.botId !== null && savedById.has(params.botId) ? { ...mainThread(params.botId) } : {}),
        }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
            { id: "codex", present: true, outcome: "available", version: "0.9.0", verdict: "allow", authPresent: true },
            { id: "opencode", present: true, outcome: "available", version: "1.0.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: (profile) => {
          saveAttempts += 1;
          if (saveAttempts === 1) {
            throw Object.assign(new Error("Transient save failure"), { code: "method_failed" });
          }
          savedById.set(profile.id, { ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
        providers,
      }),
    });

    await app.waitFor("id:onboarding-cli-opencode");
    await app.press("id:onboarding-cli-codex");
    await app.waitUntil(() => app.accessibility("id:onboarding-cli-codex")?.checked === "false");
    await app.press("id:onboarding-cli-opencode");
    await app.waitUntil(() => app.accessibility("id:onboarding-cli-opencode")?.checked === "false");

    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-save-error");

    // Re-check Codex and make it default while OpenCode stays unticked (left.size > 0).
    await app.press("id:onboarding-cli-codex");
    await app.waitUntil(() => app.accessibility("id:onboarding-cli-codex")?.checked === "true");
    await app.press("id:onboarding-cli-codex-default");
    await app.waitFor("id:onboarding-cli-codex-is-default");
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    await app.waitFor("id:conversation-section");

    const writes = calls.filter((call) => call.method === "settings.setProviders");
    expect(writes).toHaveLength(2);
    expect(writes[0]?.params.configuration).toEqual({
      overlays: {
        "codex:gpt": { priority: 2, enabled: false },
        "codex:mini": { enabled: false },
        "opencode:pro": { enabled: false },
      },
    });
    expect(writes[1]?.params.configuration).toEqual({
      overlays: {
        "codex:gpt": { priority: 2 },
        "codex:mini": { enabled: false },
        "opencode:pro": { enabled: false },
      },
    });

    const providerWriteIndices = calls.flatMap((call, index) => (call.method === "settings.setProviders" ? [index] : []));
    const botSaveIndices = calls.flatMap((call, index) => (call.method === "bot.save" ? [index] : []));
    expect(providerWriteIndices[0]).toBeLessThan(botSaveIndices[0]!);
    expect(providerWriteIndices[1]).toBeLessThan(botSaveIndices[1]!);

    const savePayloads = calls.filter((call) => call.method === "bot.save").map((call) => call.params as { id: string; model: string });
    expect(savePayloads).toHaveLength(DEFAULT_FIRST_RUN_PRESETS.length + 1);
    expect(savePayloads[0]!.id).toBe(savePayloads[1]!.id);
    expect(savePayloads.slice(1).every((payload) => payload.model === "codex")).toBe(true);
    expect(savedBots()).toHaveLength(DEFAULT_FIRST_RUN_PRESETS.length);
    expect(savedBots().every((bot) => bot.model === "codex")).toBe(true);
  });

  test("import from cc-switch or Magpie leaves first run for Settings › AI accounts without creating Bots", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: () => ({ bots: [], roles: ROLES, models: CATALOG_MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" }),
        device: () => makeDevice([{ id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true }]),
      }),
    });

    await app.waitFor("id:onboarding-import");
    expect(app.shows("text:Other ways to start")).toBe(true);
    await app.press("id:onboarding-import");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    await app.waitFor("id:settings-page-agents");
    expect(app.accessibility("id:settings-nav-agents")?.selected).toBe(true);
    expect(count(calls, "bot.save")).toBe(0);
    expect(count(calls, "settings.setProviders")).toBe(0);
  });

  test("never shows onboarding or calls settings.device when a Bot (even archived) or a Pi key profile exists", async () => {
    // Path (a): archived Bot exists.
    const archivedCalls: Call[] = [];
    const archivedBot: BotView = {
      id: "bot-archived",
      name: "Old Writer",
      role: "Writes",
      persona: "Short.",
      model: "claude",
      archived: true,
      state: "archived",
      pendingApprovals: 0,
      mainThreadId: "main:bot-archived",
    };
    const archivedApp = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(archivedCalls, {
        view: () => ({ bots: [archivedBot], roles: ROLES, models: CATALOG_MODELS, groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" }),
        device: () => makeDevice([]),
      }),
    });

    await archivedApp.waitFor("id:board-section");
    expect(archivedApp.shows("id:onboarding-screen")).toBe(false);
    expect(count(archivedCalls, "settings.device")).toBe(0);

    // Path (b): zero Bots, but a Pi BYOK key profile model exists.
    const keyProfileCalls: Call[] = [];
    const keyProfileApp = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(keyProfileCalls, {
        view: () => ({
          bots: [],
          roles: ROLES,
          models: [
            ...CATALOG_MODELS,
            { id: "pi:work", label: "Work key", runtime: "pi", mcpToolsets: true, skills: true, keyProfile: true, resources: true },
          ],
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
        }),
        device: () => makeDevice([]),
      }),
    });

    await keyProfileApp.waitFor("id:board-section");
    expect(keyProfileApp.shows("id:onboarding-screen")).toBe(false);
    expect(count(keyProfileCalls, "settings.device")).toBe(0);
  });

  test("firstRunRoleIds selects first/all/listed presets in brand order and rejects unknown preset ids (#2984)", () => {
    const roles: readonly RolePreset[] = [{ id: "writer" }, { id: "researcher" }];
    expect(firstRunRoleIds(roles)).toEqual(["writer"]);
    expect(firstRunRoleIds(roles, { bots: "first" })).toEqual(["writer"]);
    expect(firstRunRoleIds(roles, { bots: "all" })).toEqual(["writer", "researcher"]);
    expect(firstRunRoleIds(roles, { bots: ["researcher", "writer"] })).toEqual(["writer", "researcher"]);
    expect(firstRunRoleIds(roles, { bots: ["researcher"] })).toEqual(["researcher"]);
    expect(() => firstRunRoleIds(roles, { bots: ["missing"] })).toThrow(/Unknown role preset: missing/);
  });

  test("bots: 'all' creates every preset once when Continue is pressed twice or retried after a mid-batch error (#2984)", async () => {
    const calls: Call[] = [];
    const roles: readonly RolePreset[] = ROLES;
    const firstPreset = ALL_ROLE_PRESETS[0]!;
    const failPreset = ALL_ROLE_PRESETS[1] ?? firstPreset;
    const savedById = new Map<string, BotView>();
    const savedBots = () => [...savedById.values()];
    let checkedWhileSaving: Promise<void> | undefined;
    let failAttempts = 0;

    const app = await open("./firstRunAll.fixture.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      clock: {},
      modules: onboardingShell(calls, {
        view: (params) => ({
          bots: savedBots(),
          roles,
          models: CATALOG_MODELS,
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
          ...(params.botId !== null && savedById.has(params.botId) ? { ...mainThread(params.botId) } : {}),
        }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: async (profile) => {
          if (profile.preset === firstPreset.id && savedById.size === 0) {
            checkedWhileSaving = checkWhileSaving();
            await checkedWhileSaving;
          }
          if (profile.preset === failPreset.id) {
            failAttempts += 1;
            if (failAttempts === 1) {
              throw Object.assign(new Error("Transient save failure"), { code: "method_failed" });
            }
          }
          savedById.set(profile.id, {
            ...profile,
            archived: false,
            state: "idle",
            pendingApprovals: 0,
            mainThreadId: `main:${profile.id}`,
          });
          return null;
        },
      }),
    });

    async function checkWhileSaving(): Promise<void> {
      expect(app.enabled("id:onboarding-continue")).toBe(false);
      expect(app.accessibility("id:onboarding-continue")?.busy).toBe(true);
      await expect(app.press("id:onboarding-continue")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    }

    await app.waitFor("id:onboarding-cli-claude");
    const boardReadsBeforeContinue = count(calls, "board.view");

    // Press Continue: while Bot #1 is saving, Continue is busy/disabled so a second press is rejected.
    await app.press("id:onboarding-continue");
    await app.waitUntil(() => checkedWhileSaving !== undefined);
    await checkedWhileSaving;

    // Bot #1 saved, Bot #2 failed (when the brand has >= 2 presets): onboarding stays mounted with the error and never reloaded board.view.
    await app.waitFor("id:onboarding-save-error");
    expect(app.shows("id:onboarding-screen")).toBe(true);
    expect(savedBots().map((bot) => bot.name)).toEqual(ALL_ROLE_PRESETS.length > 1 ? [firstPreset.label] : []);
    expect(count(calls, "board.view")).toBe(boardReadsBeforeContinue);

    // Retry Continue: re-saves Bot #1 with its exact same id, then finishes the remaining presets once in brand order.
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    await app.waitFor("id:conversation-section");

    const saves = calls.filter((call) => call.method === "bot.save").map((call) => call.params as { id: string; name: string; preset?: string });
    const firstSaves = saves.filter((entry) => entry.preset === firstPreset.id);
    expect(firstSaves).toHaveLength(2);
    expect(firstSaves[0]!.id).toBe(firstSaves[1]!.id);
    if (ALL_ROLE_PRESETS.length > 1) {
      const failSaves = saves.filter((entry) => entry.preset === failPreset.id);
      expect(failSaves).toHaveLength(2);
      expect(failSaves[0]!.id).toBe(failSaves[1]!.id);
      expect(firstSaves[0]!.id).not.toBe(failSaves[0]!.id);
      for (const preset of ALL_ROLE_PRESETS.slice(2)) {
        expect(saves.filter((entry) => entry.preset === preset.id)).toHaveLength(1);
      }
    }
    expect(savedBots().map((bot) => bot.name)).toEqual(ALL_ROLE_PRESETS.map((preset) => preset.label));
    for (const bot of savedBots()) {
      expect(app.shows(`id:conv-bot-${bot.id}`)).toBe(true);
    }
    expect(app.accessibility(`id:conv-bot-${firstSaves[0]!.id}`)?.selected).toBe(true);
  });

  test("shows a skippable product account sign-in step only when the build composes one, and Skip enters the app (#2984)", async () => {
    // Without a product account: enters the app directly with no account step.
    const noAccountCalls: Call[] = [];
    const noAccountBots: BotView[] = [];
    const plainApp = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(noAccountCalls, {
        view: (params) => ({
          bots: noAccountBots,
          roles: ROLES,
          models: CATALOG_MODELS,
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
          ...(params.botId !== null && noAccountBots.some((bot) => bot.id === params.botId) ? { ...mainThread(params.botId) } : {}),
        }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: (profile) => {
          noAccountBots.push({ ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
        connect: () => ({ account: null, inboundMcp: null }),
      }),
    });
    await plainApp.waitFor("id:onboarding-cli-claude");
    await plainApp.press("id:onboarding-continue");
    await plainApp.waitFor("id:conversation-section");
    expect(plainApp.shows("id:onboarding-account-step")).toBe(false);

    // With a product account: shows AccountSection after creating Bots, reads connectView live, and Skip enters the app.
    const accountCalls: Call[] = [];
    const accountBots: BotView[] = [];
    let currentConnect: ConnectView = {
      account: { label: "Acme", status: { state: "disconnected" } },
      inboundMcp: null,
    };
    const accountApp = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(accountCalls, {
        view: (params) => ({
          bots: accountBots,
          roles: ROLES,
          models: CATALOG_MODELS,
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
          ...(params.botId !== null && accountBots.some((bot) => bot.id === params.botId) ? { ...mainThread(params.botId) } : {}),
        }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: (profile) => {
          accountBots.push({ ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
        connect: () => currentConnect,
        onConnectCall: (method) => {
          if (method === "connect.accountStart") {
            currentConnect = {
              account: {
                label: "Acme",
                status: {
                  state: "authorizing",
                  sessionId: "s-onboard",
                  userCode: "ACME-4242",
                  verificationUrl: "https://acme.example/device",
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                },
              },
              inboundMcp: null,
            };
            return currentConnect.account;
          }
          return null;
        },
      }),
    });
    await accountApp.waitFor("id:onboarding-cli-claude");
    await accountApp.press("id:onboarding-continue");
    await accountApp.waitFor("id:onboarding-account-step");
    expect(accountApp.shows("id:connect-account-disconnected")).toBe(true);
    expect(accountApp.shows("id:onboarding-account-skip")).toBe(true);
    expect(accountBots).toHaveLength(DEFAULT_FIRST_RUN_PRESETS.length);

    // Signing in inside the first-run account step reloads connectView live.
    await accountApp.press("id:connect-account-sign-in");
    await accountApp.waitFor("id:connect-account-authorizing");
    expect(accountApp.shows("text:ACME-4242")).toBe(true);

    // Skip enters the app with the created Bot selected.
    await accountApp.press("id:onboarding-account-skip");
    await accountApp.waitFor("id:onboarding-screen", { state: "gone" });
    await accountApp.waitFor("id:conversation-section");
    expect(accountApp.accessibility(`id:conv-bot-${accountBots[0]!.id}`)?.selected).toBe(true);
  });

  test("a failed connect.view lookup after Bot saves shows a skippable error without failing or repeating bot.save (R1, #2988)", async () => {
    const calls: Call[] = [];
    const savedBots: BotView[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      modules: onboardingShell(calls, {
        view: (params) => ({
          bots: savedBots,
          roles: ROLES,
          models: CATALOG_MODELS,
          groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac",
          ...(params.botId !== null && savedBots.some((bot) => bot.id === params.botId) ? { ...mainThread(params.botId) } : {}),
        }),
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: (profile) => {
          savedBots.push({ ...profile, archived: false, state: "idle", pendingApprovals: 0, mainThreadId: `main:${profile.id}` });
          return null;
        },
        connect: () => {
          throw Object.assign(new Error("Account adapter unavailable"), { code: "method_failed" });
        },
      }),
    });

    await app.waitFor("id:onboarding-cli-claude");
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-account-step");
    expect(app.shows("id:onboarding-save-error")).toBe(false);
    expect(app.shows("id:onboarding-account-error")).toBe(true);
    expect(app.accessibility("id:onboarding-account-error")?.role).toBe("alert");
    expect(app.shows("id:onboarding-account-skip")).toBe(true);
    expect(count(calls, "bot.save")).toBe(DEFAULT_FIRST_RUN_PRESETS.length);

    // Retry re-reads connect.view without repeating bot.save.
    const connectReadsBeforeRetry = count(calls, "connect.view");
    await app.press("id:onboarding-account-retry");
    await app.waitUntil(() => count(calls, "connect.view") > connectReadsBeforeRetry);
    expect(count(calls, "bot.save")).toBe(DEFAULT_FIRST_RUN_PRESETS.length);
    expect(app.shows("id:onboarding-account-skip")).toBe(true);

    // Skip finishes first run and opens Conversation with the saved Bot selected.
    await app.press("id:onboarding-account-skip");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    await app.waitFor("id:conversation-section");
    expect(count(calls, "bot.save")).toBe(DEFAULT_FIRST_RUN_PRESETS.length);
    expect(app.accessibility(`id:conv-bot-${savedBots[0]!.id}`)?.selected).toBe(true);
  });

  test("a mid-batch board.view refresh and error after Bot #1 saves keep onboarding mounted so retry finishes the team (R2, #2988)", async () => {
    const calls: Call[] = [];
    const roles: readonly RolePreset[] = ROLES;
    const firstPreset = ALL_ROLE_PRESETS[0]!;
    const failPreset = ALL_ROLE_PRESETS[1] ?? firstPreset;
    const savedById = new Map<string, BotView>();
    const savedBots = () => [...savedById.values()];
    let boardReads = 0;
    let failAttempts = 0;
    let midBatchRefresh: Promise<void> | undefined;

    const app = await open("./firstRunAll.fixture.tsx", {
      platform: "macos",
      width: 1200,
      height: 860,
      clock: {},
      modules: onboardingShell(calls, {
        view: (params) => {
          boardReads += 1;
          // 3rd board.view simulates a hint-driven refresh failing mid-batch after Bot #1 saved.
          if (boardReads === 3) {
            throw Object.assign(new Error("Roster refresh failed"), { code: "method_failed" });
          }
          return {
            bots: savedBots(),
            roles,
            models: CATALOG_MODELS,
            groups: [],
            needsYou: 0,
            topicNeedsYou: [], providerLabels: [],
            busy: boardReads < 3,
            deviceName: "Studio Mac",
            ...(params.botId !== null && savedById.has(params.botId) ? { ...mainThread(params.botId) } : {}),
          };
        },
        device: () =>
          makeDevice([
            { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
          ]),
        saveBot: async (profile) => {
          if (profile.preset === failPreset.id) {
            failAttempts += 1;
            if (failAttempts === 1) {
              midBatchRefresh = runMidBatchRefresh();
              await midBatchRefresh;
              throw Object.assign(new Error("Transient save failure"), { code: "method_failed" });
            }
          }
          savedById.set(profile.id, {
            ...profile,
            archived: false,
            state: "idle",
            pendingApprovals: 0,
            mainThreadId: `main:${profile.id}`,
          });
          return null;
        },
      }),
    });

    async function runMidBatchRefresh(): Promise<void> {
      // Board refresh #2 sees Bot #1 saved (non-empty roster) while the batch is still running.
      await app.clock!.runFor(BUSY_REREAD_MS);
      await app.waitUntil(() => boardReads === 2);
      await app.clock!.runFor(10);
      expect(app.shows("id:onboarding-screen")).toBe(true);
      // Board refresh #3 fails (setting boardView.error()); the active onboarding hold must keep the screen mounted.
      await app.clock!.runFor(BUSY_REREAD_MS);
      await app.waitUntil(() => boardReads === 3);
      await app.clock!.runFor(10);
      expect(app.shows("id:onboarding-screen")).toBe(true);
    }

    await app.waitFor("id:onboarding-cli-claude");
    await app.press("id:onboarding-continue");
    await app.waitUntil(() => midBatchRefresh !== undefined);
    await midBatchRefresh;
    await app.waitFor("id:onboarding-save-error");
    expect(app.shows("id:onboarding-screen")).toBe(true);
    expect(savedBots().map((bot) => bot.name)).toEqual(ALL_ROLE_PRESETS.length > 1 ? [firstPreset.label] : []);

    // Retry re-saves Bot #1 (same id), saves the rest, recovers board.view, and enters Conversation with every preset Bot.
    await app.press("id:onboarding-continue");
    await app.waitFor("id:onboarding-screen", { state: "gone" });
    await app.waitFor("id:conversation-section");

    const saves = calls.filter((call) => call.method === "bot.save").map((call) => call.params as { id: string; name: string; preset?: string });
    const firstSaves = saves.filter((entry) => entry.preset === firstPreset.id);
    expect(firstSaves).toHaveLength(2);
    expect(firstSaves[0]!.id).toBe(firstSaves[1]!.id);
    if (ALL_ROLE_PRESETS.length > 1) {
      const failSaves = saves.filter((entry) => entry.preset === failPreset.id);
      expect(failSaves).toHaveLength(2);
      expect(failSaves[0]!.id).toBe(failSaves[1]!.id);
      for (const preset of ALL_ROLE_PRESETS.slice(2)) {
        expect(saves.filter((entry) => entry.preset === preset.id)).toHaveLength(1);
      }
    }
    expect(savedBots().map((bot) => bot.name)).toEqual(ALL_ROLE_PRESETS.map((preset) => preset.label));
    for (const bot of savedBots()) {
      expect(app.shows(`id:conv-bot-${bot.id}`)).toBe(true);
    }
    expect(app.accessibility(`id:conv-bot-${firstSaves[0]!.id}`)?.selected).toBe(true);
  });
});
