import { describe, expect, open, test } from "nsh/test";
import type { BrainView } from "../../../../src/host/settings/types.ts";
import type { ProviderConfiguration, ProviderModelView, ProvidersView } from "../../../../src/bridge/domains/settings.ts";
import {
  defaultModelOf, isDefaultAgent, moveWorker, orderedWorkers, ownerOrdered, withCoordinator, withDefault, withEnabled, withOrdering, withOverlay,
} from "./ProvidersSection.tsx";

type Call = { method: string; params: any };

const BOT = {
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

function model(id: string, label: string, overrides: Partial<ProviderModelView> = {}): ProviderModelView {
  return {
    id,
    label,
    brain: id.split(":")[0]!,
    executor: true,
    effort: false,
    keyProfile: false,
    admitted: true,
    effective: {
      status: "classified",
      baseSource: "sdk",
      routes: [],
      tier: { value: "deep", source: "sdk" },
      capabilities: [],
      enabled: true,
      unavailable: false,
    },
    ...overrides,
  };
}

/** Claude Code has three models, Codex and Antigravity one each; the Host lays the saved overlays over them. */
function providers(configuration: ProviderConfiguration = {}): ProvidersView {
  const laid = (row: ProviderModelView): ProviderModelView => {
    const overlay = configuration.overlays?.[row.id];
    if (overlay === undefined || row.effective.status !== "classified") return row;
    const { priority, enabled, note, tier } = overlay;
    return {
      ...row,
      effective: {
        ...row.effective,
        ...(priority === undefined ? {} : { priority }),
        ...(enabled === undefined ? {} : { enabled }),
        ...(note === undefined ? {} : { note: { value: note, source: "user" } }),
        ...(tier === undefined ? {} : { tier: { value: tier, source: "user" } }),
      } as ProviderModelView["effective"],
    };
  };
  return {
    deviceId: "device-1",
    configuration,
    models: [
      model("claude", "Claude Code", { coordinator: "tools-off" }),
      model("claude:opus", "Claude Opus", { coordinator: "tools-off", logicalModelId: "opus" }),
      model("claude:haiku", "Claude Haiku", { coordinator: "tools-off", logicalModelId: "haiku" }),
      model("codex", "Codex", { coordinator: "tools-off", quota: { kind: "available", readAt: 1, windows: [{ usedRatio: 0.4 }] } }),
      model("agy", "Antigravity", {
        exhausted: { deviceId: "device-1", provider: "agy", until: Date.parse("2026-12-08T09:00:00Z"), turnId: "t-1" },
      }),
    ].map(laid),
    exhausted: [],
  };
}

const ready = (id: string): BrainView => ({ id, present: true, outcome: "available", version: "1.0.0", verdict: "allow", authPresent: true });
const BRAINS: readonly BrainView[] = [
  ready("claude"),
  ready("codex"),
  ready("agy"),
  { id: "grok", present: false, outcome: "not-found" },
  { id: "dsh", present: false, outcome: "not-found" },
];

function shell(calls: Call[], state: { view: ProvidersView; brains?: readonly BrainView[]; saveFails?: boolean }) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return { bots: [BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        if (method === "activity.cards") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "settings.device") {
          return {
            paired: true, lifecycle: { phase: "running", connection: "open" }, activeTaskCount: 0, pendingTerminalCommits: 0,
            brains: state.brains ?? BRAINS, clockSkew: { status: "unknown", reason: "not-observed" },
            doctor: { generatedAt: "2026-11-26T00:00:00.000Z", worst: "pass", checks: [] },
          };
        }
        if (method === "settings.providers") return state.view;
        if (method === "settings.setProviders") {
          if (state.saveFails) throw Object.assign(new Error("disk full"), { code: "method_failed" });
          state.view = providers(params.configuration);
          return state.view;
        }
        if (method === "settings.clearProviderExhaustion") {
          state.view = { ...state.view, models: state.view.models.map((row) => (row.id === params.provider ? { ...row, exhausted: undefined } : row)) };
          return state.view;
        }
        return null;
      },
    },
  };
}

async function openAiAccounts(modules: ReturnType<typeof shell>, shown = "id:settings-agent-claude-enabled") {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-agents");
  await app.waitFor(shown);
  return app;
}

const saved = (calls: readonly Call[]) => calls.filter((call) => call.method === "settings.setProviders");

describe("AI accounts: one row per AI (ADR-064 D3–D6, #2856 W7)", () => {
  test("the order ranks the AIs that are on, and an emptied note is dropped", () => {
    const view = providers({ overlays: { claude: { enabled: false }, "claude:haiku": { enabled: false } } });
    expect(orderedWorkers(view).map((row) => row.label)).toEqual(["Antigravity", "Claude Opus", "Codex"]);
    const moved = moveWorker(view, "codex", -1);
    expect(moved.overlays).toEqual({
      claude: { enabled: false }, "claude:haiku": { enabled: false }, agy: { priority: 1 }, codex: { priority: 2 }, "claude:opus": { priority: 3 },
    });
    expect(moveWorker(view, "agy", -1)).toBe(view.configuration);
    const noted = withOverlay(providers({ overlays: { codex: { note: "good at code", priority: 2 } } }), "codex", { note: "  " });
    expect(noted.overlays?.["codex"]).toEqual({ priority: 2 });
  });

  test("Automatic drops every rank and keeps the rest; ordering ranks them as they show", () => {
    const ranked = providers({ coordinator: "claude:opus", overlays: { codex: { priority: 1, note: "code" }, agy: { priority: 2 } } });
    expect(ownerOrdered(ranked)).toBe(true);
    expect(withOrdering(ranked, false)).toEqual({ coordinator: "claude:opus", overlays: { codex: { note: "code" } } });
    const plain = providers();
    expect(ownerOrdered(plain)).toBe(false);
    expect(withOrdering(plain, true).overlays).toEqual({
      agy: { priority: 1 }, claude: { priority: 2 }, "claude:haiku": { priority: 3 }, "claude:opus": { priority: 4 }, codex: { priority: 5 },
    });
  });

  test("the default is the AI's own usual model, turns on with it, and goes when its model is turned off", () => {
    expect(defaultModelOf(providers(), "claude")?.id).toBe("claude");
    expect(defaultModelOf(providers(), "agy")).toBeUndefined();
    expect(withDefault(providers({ overlays: { codex: { enabled: false, note: "code" } } }), "codex")).toEqual({
      coordinator: "codex", overlays: { codex: { enabled: true, note: "code" } },
    });
    const view = providers({ coordinator: "claude:opus" });
    expect(isDefaultAgent(view, "claude")).toBe(true);
    expect(isDefaultAgent(view, "codex")).toBe(false);
    expect(withEnabled(view, ["claude:haiku"], false)).toEqual({ coordinator: "claude:opus", overlays: { "claude:haiku": { enabled: false } } });
    expect(withEnabled(view, ["claude:opus"], false)).toEqual({ overlays: { "claude:opus": { enabled: false } } });
    expect(withCoordinator({ coordinator: "claude:opus", overlays: {} }, "")).toEqual({ overlays: {} });
  });

  test("turning an AI on again after a failed save still leaves off the models the owner had off", async () => {
    const calls: Call[] = [];
    const state: Parameters<typeof shell>[1] = { view: providers({ overlays: { "claude:haiku": { enabled: false } } }) };
    const app = await openAiAccounts(shell(calls, state));
    const on = () => app.accessibility("id:settings-agent-claude-enabled")?.checked;
    await app.press("id:settings-agent-claude-enabled");
    await app.waitUntil(() => on() === "false");

    state.saveFails = true;
    await app.press("id:settings-agent-claude-enabled");
    await app.waitFor("id:providers-save-error");
    expect(on()).toBe("false");

    state.saveFails = false;
    await app.press("id:settings-agent-claude-enabled");
    await app.waitUntil(() => on() === "true");
    expect(state.view.models.filter((row) => row.brain === "claude" && row.effective.enabled).map((row) => row.id)).toEqual(["claude", "claude:opus"]);
  });

  test("the switch turns every model of an AI off, and back on only the ones that were on", async () => {
    const calls: Call[] = [];
    const state = { view: providers({ overlays: { "claude:opus": { enabled: false } } }) };
    const app = await openAiAccounts(shell(calls, state));
    expect(app.shows("id:settings-agent-claude-line >> text:Signed in · 2 of 3 models on")).toBe(true);

    await app.press("id:settings-agent-claude-enabled");
    await app.waitUntil(() => saved(calls).length === 1);
    const off = { enabled: false };
    expect(saved(calls)[0]?.params.configuration.overlays).toEqual({ claude: off, "claude:opus": off, "claude:haiku": off });
    await app.waitUntil(() => app.accessibility("id:settings-agent-claude-enabled")?.checked === "false");

    await app.press("id:settings-agent-claude-enabled");
    await app.waitUntil(() => saved(calls).length === 2);
    expect(saved(calls)[1]?.params.configuration.overlays).toEqual({ claude: { enabled: true }, "claude:opus": off, "claude:haiku": { enabled: true } });
  });

  test("an AI that can only talk can be made the default and not, and has no switch for work", async () => {
    const calls: Call[] = [];
    const view = providers();
    const talker = model("opencode", "OpenCode", { coordinator: "prompt-only", executor: false });
    const state: Parameters<typeof shell>[1] = { view: { ...view, models: [...view.models, talker] }, brains: [...BRAINS, { id: "opencode", present: true, outcome: "available", version: "1.0.0", verdict: "allow" }] };
    const modules = shell(calls, state);
    const invoke = modules["byok-nsh-adapter"]["ByokShell.call"];
    modules["byok-nsh-adapter"]["ByokShell.call"] = (method: string, params: any) => {
      const answer = invoke(method, params) as any;
      return method === "settings.setProviders" ? { ...answer, models: [...answer.models, talker] } : answer;
    };
    const app = await openAiAccounts(modules, "id:settings-agent-opencode");
    await app.waitFor("id:settings-agent-opencode-more");
    expect(app.shows("id:settings-agent-opencode-enabled")).toBe(false);

    await app.press("id:settings-agent-opencode-more");
    // What a worker is for and a note for the work order do not apply to it.
    expect(app.shows("id:provider-opencode-note")).toBe(false);
    await app.press("id:settings-agent-opencode-make-default");
    await app.waitFor("id:settings-agent-opencode-default");
    expect(saved(calls).at(-1)?.params.configuration.coordinator).toBe("opencode");

    await app.press("id:settings-agent-opencode-more");
    await app.press("id:settings-agent-opencode-make-default");
    await app.waitUntil(() => !app.shows("id:settings-agent-opencode-default"));
    expect(saved(calls).at(-1)?.params.configuration.coordinator).toBe(undefined);
  });

  test("Set as default marks the AI that every Bot talks with; pressed again, each Bot has its own AI back (#2995)", async () => {
    const calls: Call[] = [];
    const app = await openAiAccounts(shell(calls, { view: providers() }));
    expect(app.shows("id:settings-agent-claude-default")).toBe(false);
    await app.press("id:settings-agent-claude-more");
    await app.press("id:settings-agent-claude-make-default");
    await app.waitFor("id:settings-agent-claude-default");
    expect(saved(calls)[0]?.params.configuration.coordinator).toBe("claude");

    await app.press("id:settings-agent-codex-more");
    await app.press("id:settings-agent-codex-make-default");
    await app.waitFor("id:settings-agent-codex-default");
    expect(app.shows("id:settings-agent-claude-default")).toBe(false);

    await app.press("id:settings-agent-codex-more");
    await app.press("id:settings-agent-codex-make-default");
    await app.waitFor("id:settings-agent-codex-default", { state: "gone" });
    expect(Object.hasOwn(saved(calls)[2]!.params.configuration, "coordinator")).toBe(false);

    // Antigravity cannot talk with the owner here, so it has no such entry.
    await app.press("id:settings-agent-agy-more");
    expect(app.shows("id:settings-agent-agy-check-again")).toBe(true);
    expect(app.shows("id:settings-agent-agy-make-default")).toBe(false);
  });

  test("an AI with one model is sorted, noted and resumed on its row; one with more opens to them", async () => {
    const calls: Call[] = [];
    const app = await openAiAccounts(shell(calls, { view: providers() }));
    expect(app.shows("id:settings-agent-codex-open")).toBe(false);
    expect(app.shows("id:settings-agent-codex-line >> text:Signed in · Best for hard tasks")).toBe(true);

    await app.press("id:provider-agy-resume");
    await app.waitUntil(() => calls.some((call) => call.method === "settings.clearProviderExhaustion"));
    expect(calls.find((call) => call.method === "settings.clearProviderExhaustion")?.params).toEqual({ deviceId: "device-1", provider: "agy" });
    await app.waitFor("id:provider-agy-resume", { state: "gone" });

    await app.press("id:settings-agent-codex-more");
    await app.press("id:provider-codex-note");
    await app.type("id:provider-codex-note-input", "best for code");
    await app.press("id:provider-codex-note-save");
    await app.waitFor("id:settings-agent-codex-line >> text:Signed in · Best for hard tasks · best for code");
    await app.press("id:settings-agent-codex-more");
    await app.press("id:provider-codex-tier-fast");
    await app.waitFor("id:settings-agent-codex-line >> text:Signed in · Best for quick tasks · best for code");

    expect(app.shows("id:provider-claude:opus")).toBe(false);
    await app.press("id:settings-agent-claude-open");
    expect(app.shows("id:provider-claude >> text:Default model")).toBe(true);
    expect(app.shows("id:provider-claude:opus >> text:opus")).toBe(true);
    const before = saved(calls).length;
    await app.press("id:provider-claude:opus-enabled");
    await app.waitUntil(() => saved(calls).length === before + 1);
    expect(saved(calls).at(-1)?.params.configuration.overlays["claude:opus"]).toEqual({ enabled: false });
    await app.press("id:provider-claude:haiku-more");
    await app.press("id:provider-claude:haiku-make-default");
    await app.waitFor("id:provider-claude:haiku-default");
    expect(app.shows("id:settings-agent-claude-default")).toBe(true);
  });

  test("the missing AIs fold under their count; open, each offers only Install, and one Check again reads them all", async () => {
    const calls: Call[] = [];
    const app = await openAiAccounts(shell(calls, { view: providers() }));
    expect(app.shows("id:settings-agents-missing-open >> text:2 not installed")).toBe(true);
    expect(app.shows("id:settings-agent-grok")).toBe(false);
    await app.press("id:settings-agents-missing-open");
    expect(app.shows("id:settings-agent-grok-install >> text:Install")).toBe(true);
    // No page is known for dsh, so its row offers nothing; no row takes a command.
    expect(app.shows("id:settings-agent-dsh")).toBe(true);
    expect(app.shows("id:settings-agent-dsh-install")).toBe(false);
    expect(app.shows("id:settings-agent-grok-enabled")).toBe(false);
    await app.press("id:settings-agents-missing-check-again");
    await app.waitUntil(() => calls.filter((call) => call.method === "settings.device").length === 2);
    expect(calls.filter((call) => call.method === "settings.device")[1]?.params).toEqual({ checkAuth: true });
  });

  test("a default AI that is missing stays in sight, with Install", async () => {
    const brains = BRAINS.map((brain): BrainView => (brain.id === "codex" ? { id: "codex", present: false, outcome: "not-found" } : brain));
    const app = await openAiAccounts(shell([], { view: providers({ coordinator: "codex" }), brains }));
    expect(app.shows("id:settings-agent-codex-default")).toBe(true);
    expect(app.shows("id:settings-agent-codex-install")).toBe(true);
    expect(app.shows("id:settings-agent-codex-enabled")).toBe(false);
  });

  test("the owner's order lists the AIs that are on only while it applies, and moving saves at once", async () => {
    const calls: Call[] = [];
    const app = await openAiAccounts(shell(calls, { view: providers({ overlays: { claude: { enabled: false }, "claude:haiku": { enabled: false } } }) }));
    expect(app.accessibility("id:providers-order-auto")?.selected).toBe(true);
    expect(app.shows("id:provider-codex-up")).toBe(false);

    await app.press("id:providers-order-manual");
    await app.waitFor("text:3. Codex");
    expect(app.shows("text:1. Antigravity")).toBe(true);
    await app.press("id:provider-codex-up");
    await app.waitFor("text:2. Codex");
    expect(saved(calls).at(-1)?.params.configuration.overlays["codex"]).toEqual({ priority: 2 });

    await app.press("id:providers-order-auto");
    await app.waitFor("id:provider-codex-up", { state: "gone" });
    expect(saved(calls).at(-1)?.params.configuration.overlays).toEqual({ claude: { enabled: false }, "claude:haiku": { enabled: false } });
  });

  test("Pi has a row once it has a key's model, and its menu opens the keys", async () => {
    const view = providers();
    const key = model("pi:profile", "My DeepSeek", { brain: "pi", keyProfile: true, coordinator: "tools-off" });
    const app = await openAiAccounts(shell([], { view: { ...view, models: [...view.models, key] }, brains: [...BRAINS, ready("pi")] }), "id:settings-agent-pi-enabled");
    await app.press("id:settings-agent-pi-more");
    await app.press("id:settings-agent-pi-keys");
    await app.waitFor("id:settings-page-agents-pi");
  });

  test("a Host that answers no providers view shows the AIs without switches and no crash", async () => {
    const calls: Call[] = [];
    const app = await openAiAccounts(shell(calls, { view: null as unknown as ProvidersView }), "id:settings-agent-claude");
    await app.waitUntil(() => calls.some((call) => call.method === "settings.providers"));
    expect(app.shows("id:settings-agent-claude-enabled")).toBe(false);
    expect(app.shows("id:providers-order")).toBe(false);
  });
});
