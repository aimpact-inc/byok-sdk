import { describe, expect, open, test } from "nsh/test";
import type { ProviderConfiguration, ProviderModelView, ProvidersView } from "../../../../src/bridge/domains/settings.ts";
import { moveWorker, orderedWorkers, ownerOrdered, withCoordinator, withOrdering, withOverlay } from "./ProvidersSection.tsx";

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

function model(id: string, label: string, overrides: Partial<ProviderModelView> = {}, priority?: number): ProviderModelView {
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
      ...(priority === undefined ? {} : { priority }),
    },
    ...overrides,
  };
}

function providers(configuration: ProviderConfiguration = {}): ProvidersView {
  const rank = (id: string) => configuration.overlays?.[id]?.priority;
  return {
    deviceId: "device-1",
    configuration,
    models: [
      model("claude:opus", "Claude Opus", { coordinator: { mode: "native" } as any, logicalModelId: "opus" }, rank("claude:opus")),
      model("codex:gpt", "Codex", {
        quota: { kind: "available", readAt: 1, windows: [{ usedRatio: 0.4 }] },
      }, rank("codex:gpt")),
      model("agy:neon", "Antigravity", {
        exhausted: { deviceId: "device-1", provider: "agy:neon", until: Date.parse("2026-12-08T09:00:00Z"), turnId: "t-1" },
      }, rank("agy:neon")),
    ],
    exhausted: [],
  };
}

function shell(calls: Call[], state: { view: ProvidersView }) {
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
        if (method === "settings.providers") return state.view;
        if (method === "settings.setProviders") {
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

async function openAiAccounts(modules: ReturnType<typeof shell>, ready = "id:providers-section") {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-agents");
  await app.waitFor(ready);
  return app;
}

describe("AI accounts › who does the work (ADR-064 D3–D6, #2856 W7)", () => {
  test("the order rewrites every rank, and an emptied note is dropped", () => {
    const view = providers();
    expect(orderedWorkers(view).map((row) => row.label)).toEqual(["Antigravity", "Claude Opus", "Codex"]);
    const moved = moveWorker(view, "codex:gpt", -1);
    expect(moved.overlays).toEqual({ "agy:neon": { priority: 1 }, "codex:gpt": { priority: 2 }, "claude:opus": { priority: 3 } });
    expect(moveWorker(view, "agy:neon", -1)).toBe(view.configuration);
    const noted = withOverlay(providers({ overlays: { "codex:gpt": { note: "good at code", priority: 2 } } }), "codex:gpt", { note: "  " });
    expect(noted.overlays?.["codex:gpt"]).toEqual({ priority: 2 });
  });

  test("Automatic drops every rank and keeps the rest; ordering ranks them as they show", () => {
    const ranked = providers({ coordinator: "claude:opus", overlays: { "codex:gpt": { priority: 1, note: "code" }, "agy:neon": { priority: 2 } } });
    expect(ownerOrdered(ranked)).toBe(true);
    expect(withOrdering(ranked, false)).toEqual({ coordinator: "claude:opus", overlays: { "codex:gpt": { note: "code" } } });
    const plain = providers();
    expect(ownerOrdered(plain)).toBe(false);
    expect(withOrdering(plain, true).overlays).toEqual({ "agy:neon": { priority: 1 }, "claude:opus": { priority: 2 }, "codex:gpt": { priority: 3 } });
  });

  test("Automatic lists the AIs without ranks; I'll order them ranks them and offers moving", async () => {
    const calls: Call[] = [];
    const state = { view: providers() };
    const app = await openAiAccounts(shell(calls, state));
    const saved = () => calls.filter((call) => call.method === "settings.setProviders");
    expect(app.accessibility("id:providers-order-auto")?.selected).toBe(true);
    expect(app.shows("text:Antigravity")).toBe(true);
    expect(app.shows("text:1. Antigravity")).toBe(false);
    expect(app.shows("id:provider-codex:gpt-up")).toBe(false);

    await app.press("id:providers-order-manual");
    await app.waitFor("text:1. Antigravity");
    expect(saved()).toHaveLength(1);
    expect(app.shows("id:provider-codex:gpt-up")).toBe(true);

    await app.press("id:providers-order-auto");
    await app.waitUntil(() => saved().length === 2);
    expect(saved()[1]?.params.configuration.overlays).toEqual({});
    await app.waitFor("id:provider-codex:gpt-up", { state: "gone" });
  });

  test("lists the AIs in order with plain words, and moving, switching off, sorting and resuming save at once", async () => {
    const calls: Call[] = [];
    const state = { view: providers({ overlays: { "agy:neon": { priority: 1 }, "claude:opus": { priority: 2 }, "codex:gpt": { priority: 3 } } }) };
    const app = await openAiAccounts(shell(calls, state));

    expect(app.shows("text:1. Antigravity")).toBe(true);
    expect(app.shows("text:3. Codex")).toBe(true);
    expect(app.shows("text:Best for hard tasks · 40% of its allowance used")).toBe(true);
    expect(app.shows("text:Each Bot's own AI")).toBe(true);
    expect(app.shows("text:codex:gpt")).toBe(false);

    await app.press("id:provider-codex:gpt-up");
    await app.waitFor("text:2. Codex");
    const saved = calls.filter((call) => call.method === "settings.setProviders");
    expect(saved.at(-1)?.params.configuration.overlays["codex:gpt"]).toEqual({ priority: 2 });

    await app.press("id:provider-codex:gpt-enabled");
    await app.waitUntil(() => calls.filter((call) => call.method === "settings.setProviders").length === 2);
    expect(calls.filter((call) => call.method === "settings.setProviders").at(-1)?.params.configuration.overlays["codex:gpt"]).toEqual({
      priority: 2,
      enabled: false,
    });

    await app.press("id:provider-agy:neon-resume");
    await app.waitUntil(() => calls.some((call) => call.method === "settings.clearProviderExhaustion"));
    expect(calls.find((call) => call.method === "settings.clearProviderExhaustion")?.params).toEqual({ deviceId: "device-1", provider: "agy:neon" });
    await app.waitUntil(() => !app.shows("id:provider-agy:neon-resume"));

    await app.press("id:provider-codex:gpt-more");
    await app.press("id:provider-codex:gpt-note");
    await app.type("id:provider-codex:gpt-note-input", "best for code");
    await app.press("id:provider-codex:gpt-note-save");
    await app.waitUntil(() => calls.filter((call) => call.method === "settings.setProviders").length === 3);
    expect(calls.filter((call) => call.method === "settings.setProviders").at(-1)?.params.configuration.overlays["codex:gpt"].note).toBe("best for code");

    // What an AI is good at is in its ⋯ menu, in plain words.
    await app.press("id:provider-codex:gpt-more");
    await app.press("id:provider-codex:gpt-tier-fast");
    await app.waitUntil(() => calls.filter((call) => call.method === "settings.setProviders").length === 4);
    expect(calls.filter((call) => call.method === "settings.setProviders").at(-1)?.params.configuration.overlays["codex:gpt"].tier).toBe("fast");
  });

  test("the AI you talk with follows each Bot until one is picked, and each Bot's own AI clears the pick (#2995)", async () => {
    expect(withCoordinator({ coordinator: "claude:opus", overlays: {} }, "")).toEqual({ overlays: {} });
    expect(withCoordinator({}, "claude:opus")).toEqual({ coordinator: "claude:opus" });

    const calls: Call[] = [];
    const state = { view: providers() };
    const app = await openAiAccounts(shell(calls, state));
    const saved = () => calls.filter((call) => call.method === "settings.setProviders");
    expect(app.shows("id:providers-coordinator-select >> text:Each Bot's own AI")).toBe(true);

    // The models that can talk sit under their agent (#2992); the trigger names both.
    await app.press("id:providers-coordinator-select");
    expect(app.shows("text:Claude Code")).toBe(true);
    await app.press("role:option[opus]");
    await app.waitUntil(() => saved().length === 1);
    expect(saved()[0]?.params.configuration.coordinator).toBe("claude:opus");
    await app.waitFor("text:Claude Code › opus");

    await app.press("id:providers-coordinator-select");
    await app.press("role:option[Each Bot's own AI]");
    await app.waitUntil(() => saved().length === 2);
    expect(Object.hasOwn(saved()[1]!.params.configuration, "coordinator")).toBe(false);
    await app.waitFor("id:providers-coordinator-select >> text:Each Bot's own AI");
  });

  test("a Host that answers no providers view shows no section body and no crash", async () => {
    const calls: Call[] = [];
    const state = { view: null as unknown as ProvidersView };
    const app = await openAiAccounts(shell(calls, state), "id:settings-page-agents");
    await app.waitUntil(() => calls.some((call) => call.method === "settings.providers"));
    expect(app.shows("id:providers-coordinator")).toBe(false);
  });
});
