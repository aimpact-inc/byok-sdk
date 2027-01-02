import type { ProviderStatus } from "../../../../src/custody/protocol.ts";
import {
  type ModelRouteChange,
  type ModelRouteDraft,
  applyModelRouteChange,
  createModelRouteDraft,
  modelRouteContext,
} from "../../../../src/keys/model-route.ts";
import { describe, expect, open, test, type App, type OpenOptions } from "nsh/test";
import type { CustodyChange } from "../../../../src/custody/protocol.ts";
import { refusalOf, storedProfile, submitModelRoute } from "../../../../src/keys/submit.ts";
import { createBridge, submitChange } from "../../bridge.ts";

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

/** App.tsx on Settings › Agents › Pi provider keys, reached from the keyboard as a person does. */
async function openKeys(options: OpenOptions): Promise<App> {
  const app = await open("../../../App.tsx", options);
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-agents");
  await app.press("id:settings-agents-pi");
  return app;
}

function makeStoredStatus(overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    profile_ref: "zai-main",
    display_name: "GLM Main",
    provider_kind: "zai",
    adapter: "openai_compatible",
    auth_mode: "bearer",
    base_url: "https://api.z.ai/api/coding/paas/v4",
    model: "glm-4.7",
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
        zaiToolStream: true,
        supportsStrictMode: true,
      },
    },
    capabilities: [],
    enabled: true,
    secret_configured: true,
    configuration_pending: false,
    profile_revision: "rev-1",
    profile_hash: "hash-1",
    created_at: "2026-11-24T00:00:00.000Z",
    updated_at: "2026-11-24T00:00:00.000Z",
    ...overrides,
  };
}

/** Adapter stand-ins for a started shell whose Host runs; `call` answers the bridge RPCs (the overview's reads: none). */
function runningShell(call: (method: string, params: unknown) => unknown) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": {
        started: true,
        alreadyStarted: false,
        state: { state: "running", pid: 1, activeWork: 0 },
      },
      "ByokShell.call": (method: string, params: any) => {
        if (method === "routine.list") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        return call(method, params);
      },
    },
  };
}

describe("KeysScreen (#2461 Slice 2)", () => {
  test("loads stored providers, renders configuration_pending badge, and shows refusal on keys.list busy error", async () => {
    const stored = makeStoredStatus({
      profile_ref: "pending-key",
      display_name: "Pending Key Provider",
      secret_configured: false,
      configuration_pending: true,
    });

    const app = await openKeys({
      platform: "macos",
      width: 1200,
      height: 860,
      modules: runningShell((method: string) => {
        if (method === "keys.list") {
          return [stored];
        }
        if (method === "board.view") {
          return {
            bots: [],
            roles: [],
            models: [{ id: "zai-chat", label: "ZAI Chat", brain: "pi", mcpToolsets: true, skills: true, keyProfile: true }],
            groups: [], needsYou: 0, busy: false,
          };
        }
        return null;
      }),
    });

    await app.waitFor("id:keys-stored-pending-key");
    expect(app.shows("text:Pending Key Provider (pending-key)")).toBe(true);
    expect(app.shows("text:Unfinished key change: replace key")).toBe(true);
    expect(app.shows("text:ZAI Chat")).toBe(true);

    // Direct check that createBridge + refusalOf preserves typed error codes (while nsh/test
    // `modules` RPC wraps thrown mock errors across test/app boundary as ERR_NSH_HOST_ERROR).
    const busyBridge = createBridge(async () => {
      const err = new Error(
        "Cannot list provider keys while an app update or recovery action is running",
      ) as Error & { code: string };
      err.code = "PROVIDER_CONFIGURATION_BUSY";
      throw err;
    });
    let caughtBusy: unknown;
    try {
      await busyBridge.call("keys.list", undefined);
    } catch (error) {
      caughtBusy = error;
    }
    expect(refusalOf(caughtBusy)).toEqual({
      code: "PROVIDER_CONFIGURATION_BUSY",
      message: "Cannot list provider keys while an app update or recovery action is running",
    });

    const busyApp = await openKeys({
      platform: "macos",
      width: 1200,
      height: 860,
      modules: runningShell((method: string) => {
        if (method === "keys.list") {
          const err = new Error(
            "Cannot list provider keys while an app update or recovery action is running",
          ) as Error & { code: string };
          err.code = "PROVIDER_CONFIGURATION_BUSY";
          throw err;
        }
        throw Object.assign(new Error("Host exited"), { code: "host_exited" });
      }),
    });

    await busyApp.waitFor("id:keys-list-refusal");
    expect(busyApp.shows("id:keys-list-refusal >> text:API keys can’t be changed while the app updates or restores. Try again in a moment.")).toBe(true);
    expect(busyApp.texts().join(" ")).not.toContain("Cannot list provider keys while an app update or recovery action is running");
    expect(busyApp.shows("id:keys-models-refusal")).toBe(true);
  });

  test("submits new provider configure via keys.submit, clears secret before bridge call, shows receipt, and reloads list; a second account for the provider gets the next id", async () => {
    // Direct synchronous pre-bridge clearing check on shared submitModelRoute + createBridge.
    const ctx = modelRouteContext();
    const changes: ModelRouteChange[] = [
      { field: "profile_ref", value: "zai-direct" },
      { field: "display_name", value: "ZAI Direct" },
      { field: "provider_kind", value: "zai" },
      { field: "model", value: "glm-4.7", api: "openai-completions" },
      { field: "secret", value: { replace: "sk-direct-sync-secret" } },
    ];
    let currentDraft: ModelRouteDraft = changes.reduce(
      (acc, change) => applyModelRouteChange(acc, change, ctx),
      createModelRouteDraft(ctx),
    );
    let observedSecretAtInvoke: unknown = null;
    const directBridge = createBridge(async (method, params) => {
      observedSecretAtInvoke = currentDraft.secret;
      expect(method).toBe("keys.submit");
      expect(params).toMatchObject({
        op: "configure",
        secret: "sk-direct-sync-secret",
        configuration: { profile_ref: "zai-direct", provider_kind: "zai", model: "glm-4.7" },
      });
      return makeStoredStatus({ profile_ref: "zai-direct", display_name: "ZAI Direct" });
    });
    const directOutcome = await submitModelRoute(
      currentDraft,
      ctx,
      null,
      (change) => submitChange(change, directBridge),
      (cleared) => {
        currentDraft = cleared;
      },
    );
    expect(observedSecretAtInvoke).toBe("none");
    expect(currentDraft.secret).toBe("none");
    expect("receipt" in directOutcome).toBe(true);

    // End-to-end UI flow inside KeysScreen.
    const calls: { method: string; params: unknown }[] = [];
    let listCalls = 0;
    const savedStatus = makeStoredStatus({
      profile_ref: "zai",
      display_name: "Z.AI · glm-4.7",
      profile_revision: "rev-2",
    });

    // The handler reads the field as keys.submit arrives, before it answers, and never waits on the test: a
    // pending module answer holds the step that serves it, so a handler released only after a later step
    // returns can deadlock when that step is the one serving it (#2614).
    let app: App | undefined;
    let secretAtSubmit: string | null | undefined;
    app = await openKeys({
      platform: "macos",
      width: 1200,
      height: 860,
      modules: runningShell(async (method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "keys.list") {
          listCalls += 1;
          return listCalls === 1 ? [] : [savedStatus];
        }
        if (method === "keys.submit") {
          secretAtSubmit = app!.value("id:keys-field-secret");
          return savedStatus;
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.waitFor("text:No provider profiles stored");

    // Provider, model and key only: the id and Name come from the provider and model.
    expect(app.shows("id:keys-field-profile_ref")).toBe(false);
    await app.press("id:keys-field-provider_kind");
    await app.press("text:Z.AI");
    await app.waitFor("id:keys-field-model");
    await app.press("id:keys-field-model-select");
    await app.press("text:glm-4.7 (openai-completions)");
    expect(app.shows("id:keys-field-display_name")).toBe(false);
    expect(app.shows("id:keys-field-thinking_level >> text:Auto (Medium)")).toBe(true);

    const uiSecret = "sk-ui-configure-secret-99";
    await app.type("id:keys-field-secret", uiSecret);
    expect(app.value("id:keys-field-secret")).toBe(uiSecret);
    expect(app.enabled("id:keys-save-btn")).toBe(true);

    await app.press("id:keys-save-btn");
    // Serves keys.submit if it arrives after the press settled; a waitFor holds the app while it waits, so the
    // handler's field read would block until the waitFor timed out.
    await app.waitUntil(() => secretAtSubmit !== undefined);
    expect(secretAtSubmit).toBe("");
    await app.waitFor("id:keys-receipt");
    await app.waitFor("id:keys-stored-zai");

    expect(listCalls).toBe(2);
    const submitCalls = calls.filter((entry) => entry.method === "keys.submit");
    expect(submitCalls).toHaveLength(1);
    const payload = submitCalls[0]!.params as Extract<CustodyChange, { op: "configure" }>;
    expect(payload.op).toBe("configure");
    expect(payload.secret).toBe(uiSecret);
    expect(payload.configuration.profile_ref).toBe("zai");
    expect(payload.configuration.display_name).toBe("Z.AI · glm-4.7");
    expect(payload.configuration.provider_kind).toBe("zai");
    expect(payload.configuration.model).toBe("glm-4.7");
    expect(payload.configuration.pi_model?.thinkingLevel).toBe("medium");

    expect(app.shows("text:Saved Z.AI · glm-4.7")).toBe(true);
    expect(app.texts().join("\n").includes(uiSecret)).toBe(false);

    // The refreshed list holds `zai`, so a second Z.AI account never replaces the first.
    secretAtSubmit = undefined;
    await app.press("id:keys-field-provider_kind");
    await app.press("text:Z.AI");
    await app.waitFor("id:keys-field-model");
    await app.press("id:keys-field-model-select");
    await app.press("text:glm-4.7 (openai-completions)");
    await app.type("id:keys-field-secret", "sk-second-account");
    await app.press("id:keys-save-btn");
    await app.waitUntil(() => secretAtSubmit !== undefined);
    const second = calls.filter((entry) => entry.method === "keys.submit")[1]!.params as Extract<CustodyChange, { op: "configure" }>;
    expect(second.configuration.profile_ref).toBe("zai-2");
  });

  test("editing stored profile preserves keep + enabled, and shows a local refusal without resubmitting", async () => {
    const existing = makeStoredStatus({
      profile_ref: "zai-edit",
      display_name: "Original Name",
      enabled: false,
    });
    const submitPayloads: unknown[] = [];

    const app = await openKeys({
      platform: "macos",
      width: 1200,
      height: 860,
      modules: runningShell((method: string, params: unknown) => {
        if (method === "keys.list") {
          return [existing];
        }
        if (method === "keys.submit") {
          submitPayloads.push(params);
          const err = new Error("Keys catalog refused: profile locked") as Error & { code: string };
          err.code = "custody_timeout";
          throw err;
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.waitFor("id:keys-stored-zai-edit");
    await app.press("id:keys-stored-zai-edit");
    expect(app.shows("text:Edit Original Name")).toBe(true);

    await app.press("id:keys-advanced-toggle");
    await app.waitFor("id:keys-field-display_name");
    await app.clear("id:keys-field-display_name");
    await app.type("id:keys-field-display_name", "Renamed GLM");
    await app.press("id:keys-save-btn");

    await app.waitFor("id:keys-refusal");
    expect(submitPayloads).toHaveLength(1);
    const req = submitPayloads[0] as Extract<CustodyChange, { op: "configure" }>;
    expect(req.op).toBe("configure");
    expect(req.configuration.display_name).toBe("Renamed GLM");
    expect(req.configuration.enabled).toBe(false);
    expect("secret" in req).toBe(false);
    expect(app.shows("id:keys-refusal >> text:The app’s safe storage didn’t respond in time. Try again.")).toBe(true);
    expect(app.texts().join(" ")).not.toContain("Keys catalog refused: profile locked");

    // Also verify createBridge + submitModelRoute preserves typed error codes on refusal.
    const refusalBridge = createBridge(async () => {
      throw Object.assign(new Error("Keys catalog refused: profile locked"), {
        code: "custody_timeout",
      });
    });
    const ctx = modelRouteContext({ stored: storedProfile(existing) });
    const refusedOutcome = await submitModelRoute(
      createModelRouteDraft(ctx),
      ctx,
      existing,
      (change) => submitChange(change, refusalBridge),
      () => {},
    );
    expect(refusedOutcome).toEqual({
      refusal: { code: "custody_timeout", message: "Keys catalog refused: profile locked" },
    });
  });

  test("ReplaceKeyForm clears masked signal before keys.submit replace_secret and never echoes secret", async () => {
    const existing = makeStoredStatus({
      profile_ref: "zai-replace",
      display_name: "ZAI Replace",
    });
    const submitPayloads: unknown[] = [];
    // Read as keys.submit arrives, without waiting on the test (see the configure test above).
    let app: App | undefined;
    let secretAtSubmit: string | null | undefined;
    app = await openKeys({
      platform: "macos",
      width: 1200,
      height: 860,
      modules: runningShell(async (method: string, params: unknown) => {
        if (method === "keys.list") {
          return [existing];
        }
        if (method === "keys.submit") {
          submitPayloads.push(params);
          secretAtSubmit = app!.value("id:keys-replace-secret");
          return existing;
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.waitFor("id:keys-stored-zai-replace");
    await app.press("id:keys-stored-zai-replace");

    const nextKey = "sk-replaced-key-42";
    await app.type("id:keys-replace-secret", nextKey);
    expect(app.value("id:keys-replace-secret")).toBe(nextKey);

    await app.press("id:keys-replace-submit");
    await app.waitUntil(() => secretAtSubmit !== undefined);
    expect(secretAtSubmit).toBe("");
    await app.waitFor("id:keys-receipt");

    expect(submitPayloads).toEqual([
      {
        op: "replace_secret",
        profileRef: "zai-replace",
        secret: nextKey,
      },
    ]);
    expect(app.shows("text:Saved ZAI Replace")).toBe(true);
    expect(app.texts().join("\n").includes(nextKey)).toBe(false);
  });

  test("Remove provider asks first, opens on Keep, then removes the profile and its key through keys.submit (#2840)", async () => {
    const existing = makeStoredStatus({ profile_ref: "zai-old", display_name: "ZAI Old" });
    let stored: ProviderStatus[] = [existing];
    const submitPayloads: unknown[] = [];
    const app = await openKeys({
      platform: "macos",
      width: 1200,
      height: 860,
      modules: runningShell(async (method: string, params: unknown) => {
        if (method === "keys.list") return stored;
        if (method === "keys.submit") {
          submitPayloads.push(params);
          stored = [];
          return { profileRef: "zai-old", removed: true };
        }
        if (method === "board.view") return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        return null;
      }),
    });

    await app.waitFor("id:keys-stored-zai-old");
    // A new provider has nothing to remove.
    expect(app.shows("id:keys-remove-section")).toBe(false);
    await app.press("id:keys-stored-zai-old");
    await app.waitFor("id:keys-remove-btn");

    await app.press("id:keys-remove-btn");
    await app.waitFor("id:keys-remove-dialog");
    expect(app.shows("text:Remove ZAI Old?")).toBe(true);
    // Keep has the focus, so Return keeps the provider and sends nothing.
    await app.keyboard.press("enter");
    await app.waitFor("id:keys-remove-dialog", { state: "gone" });
    expect(submitPayloads).toEqual([]);

    await app.press("id:keys-remove-btn");
    await app.waitFor("id:keys-remove-confirm");
    await app.press("id:keys-remove-confirm");
    await app.waitUntil(() => submitPayloads.length === 1);
    expect(submitPayloads).toEqual([{ op: "remove", profileRef: "zai-old" }]);
    await app.waitFor("id:keys-stored-zai-old", { state: "gone" });
    await app.waitFor("id:keys-remove-dialog", { state: "gone" });
    expect(app.shows("id:keys-remove-section")).toBe(false);
    expect(app.shows("text:Removed ZAI Old")).toBe(true);
  });

  test("Windows KeysScreen inputs preserve CJK provider names cleanly", async () => {
    const app = await openKeys({
      platform: "windows",
      width: 1200,
      height: 860,
      modules: runningShell((method: string) => {
        if (method === "keys.list") {
          return [];
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.press("id:keys-field-provider_kind");
    await app.press("text:Z.AI");
    await app.press("id:keys-advanced-toggle");
    await app.waitFor("id:keys-field-display_name");
    await app.clear("id:keys-field-display_name");
    expect(app.value("id:keys-field-display_name")).toBe("");
    await app.type("id:keys-field-display_name", "中文配置名称");
    expect(app.value("id:keys-field-display_name")).toBe("中文配置名称");
    // Clearing while focused is an edit; leaving the empty input restores the provider default.
    await app.clear("id:keys-field-display_name");
    expect(app.value("id:keys-field-display_name")).toBe("");
    await app.keyboard.press("Tab");
    await app.waitUntil(() => app.value("id:keys-field-display_name") === "Z.AI");
  });

  test("at the 840 px minimum window width, the card header actions stay inside their header row", async () => {
    const app = await openKeys({
      platform: "linux",
      width: 840,
      height: 560,
      modules: runningShell((method: string) => {
        if (method === "keys.list") {
          return [];
        }
        if (method === "board.view") {
          return { bots: [RETURNING_BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
        }
        return null;
      }),
    });

    await app.waitFor("id:keys-new-btn");
    for (const [row, controls] of [
      ["id:keys-stored-header", ["id:keys-new-btn", "id:keys-reload-btn"]],
      ["id:keys-models-header", ["id:keys-models-refresh-btn"]],
    ] as const) {
      const header = app.layout(row)!;
      for (const control of controls) {
        const box = app.layout(control)!;
        expect(box.x + box.width <= header.x + header.width).toBe(true);
      }
    }
  });
});
