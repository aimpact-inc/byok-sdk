import { describe, expect, open, test } from "nsh/test";
import type { ConnectView, InboundMcpView } from "../../../../src/bridge/domains/connect.ts";
import type { UsageView } from "../../../../src/bridge/domains/usage.ts";
import type { PermissionRulesView, RunWithoutAsking } from "../../../../src/bridge/domains/permissions.ts";
import { indexedSettings } from "./settingsIndex.ts";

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
const KEY_ID = "0123456789abcdef0123456789abcdef";
const NOW = new Date().toISOString();

const PUBLIC_CONNECT: ConnectView = { account: null, inboundMcp: null };

function mcp(overrides: Partial<InboundMcpView> = {}): InboundMcpView {
  return {
    enabled: true,
    endpointUrl: "http://127.0.0.1:41234/mcp",
    stdio: { command: "/Applications/Bots.app/host", args: ["byok-inbound-mcp-stdio"], envVarName: "BYOK_INBOUND_MCP_KEY" },
    scopes: [
      { id: "market.read", label: "Read market data", description: "Quotes and charts", defaultSelected: true },
      { id: "analytics.run", label: "Run analyses", description: "Starts a Bot analysis" },
    ],
    keys: [],
    recentCallsCount: 0,
    ...overrides,
  };
}

function usage(overrides: Partial<UsageView> = {}): UsageView {
  return {
    brains: [
      {
        brainId: "claude",
        label: "Claude Code",
        fetchedAt: NOW,
        usage: {
          kind: "available",
          plan: "Max",
          rateLimited: false,
          windows: [
            { id: "five_hour", label: "5-hour window", usedRatio: 0.42, resetsAt: new Date(Date.now() + 2 * 3_600_000 - 60_000).toISOString() },
            { id: "seven_day", label: "Weekly", usedRatio: 0.18 },
          ],
        },
      },
      { brainId: "codex", label: "Codex", fetchedAt: NOW, usage: { kind: "reauth_required", reason: "not_authenticated" } },
      { brainId: "pi", label: "Pi", fetchedAt: NOW, usage: { kind: "unsupported", reason: "unsupported_auth_mode" } },
    ],
    productMeter: null,
    billingUrl: null,
    ...overrides,
  };
}

function permissions(overrides: Partial<PermissionRulesView> = {}): PermissionRulesView {
  return {
    revision: 0,
    productToolsets: [],
    tools: [
      { server: "byok-desktop-browser", tool: "agent_browser_open", family: "browser", toolsetId: "byok-desktop-browser", access: "write", defaultDecision: "allow", decision: "allow" },
      { server: "byok-desktop-browser", tool: "agent_browser_snapshot", family: "browser", toolsetId: "byok-desktop-browser", access: "read", defaultDecision: "allow", decision: "deny" },
      { server: "byok-desktop-computer", tool: "kill_app", family: "desktop", toolsetId: "byok-desktop-computer", access: "high-risk", defaultDecision: "allow", decision: "allow" },
    ],
    ...overrides,
  };
}

const EFFECTS = {
  settings: { browser: true, desktop: true },
  tools: { browser: "ready", desktop: "ready" },
  browserSessions: {},
  desktopSession: null,
  threadPreviews: {},
};

interface State {
  connect: () => ConnectView;
  usage?: () => UsageView;
  permissions?: () => PermissionRulesView;
  models?: readonly Record<string, unknown>[];
  answer?: (method: string, params: any) => unknown;
}

function shell(calls: Call[], state: State) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return { bots: [BOT], roles: [], models: state.models ?? [], groups: [], needsYou: 0, busy: false };
        if (method === "activity.cards") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "connect.view") return state.connect();
        if (method === "connect.mcpCallLog") return [];
        if (method === "google.view") return { state: "unavailable", email: null, services: { drive: false }, login: null };
        if (method === "usage.view") return (state.usage ?? usage)();
        if (method === "permissions.view") return (state.permissions ?? permissions)();
        if (method === "effects.settings") return EFFECTS;
        if (method === "shell.computerAccess") return { accessibility: true, screenRecording: true };
        return state.answer?.(method, params) ?? null;
      },
    },
  };
}

async function openSettingsPage(modules: ReturnType<typeof shell>, page?: string) {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.keyboard.press("mod+,");
  await app.waitFor("id:settings-nav-agents");
  if (page !== undefined) {
    // The product account lives on the Connections page, the MCP server for other apps in Advanced › Use from other apps.
    const nav = page === "connect" ? "connectors" : page;
    await app.waitFor(`id:settings-nav-${nav}`);
    await app.press(`id:settings-nav-${nav}`);
    await app.waitFor(page === "agents" ? "id:settings-page-agents" : `id:${page === "apps" ? "connect" : page}-page`);
  }
  return app;
}

const sent = (calls: Call[], prefix: string) =>
  calls.filter((call) =>
    call.method.startsWith(prefix)
    && !call.method.endsWith(".view")
    && call.method !== "connect.mcpCallLog"
    && call.method !== "connect.mobileSetupView"
    && call.method !== "permissions.runWithoutAsking",
  );

describe("Settings › Connect apps, Usage, Permissions (ADR-065 Slice 4, #2692)", () => {
  test("every setting the settings search lists is a row or a section on its page", async () => {
    const answers: Record<string, unknown> = {
      "settings.get": { dreaming: { models: [] }, nextPrompt: { enabled: true } },
      "settings.providers": { deviceId: "device-1", configuration: {}, models: [], exhausted: [] },
      "permissions.runWithoutAsking": "off" satisfies RunWithoutAsking,
    };
    const app = await openSettingsPage(shell([], { connect: () => PUBLIC_CONNECT, answer: (method) => answers[method] }));
    for (const { page, label } of indexedSettings()) {
      await app.press(`id:settings-nav-${page}`);
      await app.waitFor(`id:settings-section >> text:${label}`);
    }
  });

  test("a build with no product account and no inbound MCP shows no Connect apps section and no built-in tools", async () => {
    const calls: Call[] = [];
    const app = await openSettingsPage(
      shell(calls, { connect: () => PUBLIC_CONNECT, answer: (method) => (method === "notion.view" ? { state: "none" } : null) }),
    );
    await app.waitUntil(() => calls.some((call) => call.method === "connect.view"));
    await app.press("id:settings-nav-connectors");
    await app.waitFor("id:settings-page-connectors");
    expect(app.shows("id:connect-account")).toBe(false);
    expect(app.shows("id:settings-nav-apps")).toBe(false);
    await app.press("id:settings-nav-abilities");
    await app.waitFor("id:abilities-browser");
    expect(app.shows("id:permissions-product")).toBe(false);
  });

  test("Always approved lists the owner's standing rules and removes one (ADR-0084)", async () => {
    const calls: Call[] = [];
    let rules = [{ id: "rule-1", botId: null, action: "github.comment", createdAt: Date.now() }];
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => PUBLIC_CONNECT,
        answer: (method, params) => {
          if (method === "rules.list") return rules;
          if (method === "rules.remove") {
            rules = rules.filter((rule) => rule.id !== params.id);
            return null;
          }
          return method === "notion.view" ? { state: "none" } : null;
        },
      }),
    );
    await app.press("id:settings-nav-abilities");
    await app.waitFor("id:standing-rule-rule-1");
    expect(app.accessibility("id:standing-rule-rule-1-remove")?.label).toBe("Remove github.comment");
    expect(app.shows("id:standing-rule-rule-1 >> text:Every Bot")).toBe(true);
    await app.press("id:standing-rule-rule-1-remove");
    await app.waitUntil(() => !app.shows("id:standing-rules"));
    expect(calls.filter((call) => call.method === "rules.remove").map((call) => call.params)).toEqual([{ id: "rule-1" }]);
  });

  test("a failed Connect read keeps the section with its Retry", async () => {
    const calls: Call[] = [];
    let fail = true;
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => {
          if (fail) throw Object.assign(new Error("Host busy"), { code: "method_failed" });
          return { account: null, inboundMcp: mcp() };
        },
      }),
    );
    await app.press("id:settings-nav-connectors");
    await app.waitFor("id:connect-retry");
    expect(app.shows("id:settings-nav-apps")).toBe(false);
    fail = false;
    await app.press("id:connect-retry");
    await app.waitFor("id:settings-nav-apps");
    await app.press("id:settings-nav-apps");
    await app.waitFor("id:connect-mcp");
  });

  test("sign-in shows the code, the checked link and its QR code, and Cancel names the session", async () => {
    const calls: Call[] = [];
    let current: ConnectView = { account: { label: "Acme", status: { state: "disconnected" } }, inboundMcp: null };
    const authorizing: ConnectView = {
      account: {
        label: "Acme",
        status: {
          state: "authorizing",
          sessionId: "s-1",
          userCode: "WDJB-MJHT",
          verificationUrl: "https://acme.example/device",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        },
      },
      inboundMcp: null,
    };
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => current,
        answer: (method) => {
          if (method === "connect.accountStart") {
            current = authorizing;
            return current.account;
          }
          if (method === "connect.accountCancel") {
            current = { account: { label: "Acme", status: { state: "disconnected" } }, inboundMcp: null };
            return current.account;
          }
          return null;
        },
      }),
      "connect",
    );
    await app.waitFor("id:connect-account-disconnected");
    expect(app.shows("id:connect-mcp")).toBe(false);
    await app.press("id:connect-account-sign-in");
    await app.waitFor("id:connect-account-authorizing");
    expect(app.shows("text:WDJB-MJHT")).toBe(true);
    expect(app.shows("text:https://acme.example/device")).toBe(false);
    expect(app.accessibility("id:connect-auth-qr")?.label).toBe("Sign-in link as a QR code");
    await app.press("id:connect-auth-cancel");
    await app.waitFor("id:connect-account-disconnected");
    expect(sent(calls, "connect.")).toEqual([
      { method: "connect.accountStart", params: null },
      { method: "connect.accountCancel", params: { sessionId: "s-1" } },
    ]);
  });

  test("a connected account shows its relay state, and Sign out asks first", async () => {
    const calls: Call[] = [];
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => ({
          account: { label: "Acme", status: { state: "connected", accountLabel: "me@acme", pairedAt: NOW, relayState: "reconnecting" } },
          inboundMcp: null,
        }),
      }),
      "connect",
    );
    await app.waitFor("id:connect-account-relay >> text:Reconnecting");
    expect(app.shows("text:/^me@acme · Connected since /")).toBe(true);
    app.onDialog(() => "Cancel");
    await app.press("id:connect-account-more");
    await app.press("id:connect-account-sign-out");
    expect(sent(calls, "connect.")).toEqual([]);
    app.onDialog(() => "Sign out");
    await app.press("id:connect-account-more");
    await app.press("id:connect-account-sign-out");
    await app.waitUntil(() => sent(calls, "connect.").length === 1);
    expect(sent(calls, "connect.")).toEqual([{ method: "connect.accountUnpair", params: null }]);
  });

  test("a new key shows once with its default scope, and revoking asks first", async () => {
    const calls: Call[] = [];
    let current = mcp();
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => ({ account: null, inboundMcp: current }),
        answer: (method, params) => {
          if (method === "connect.mcpCreateKey") {
            const key = { keyId: KEY_ID, name: params.name, scopes: params.scopes, createdAt: Date.now(), lastUsedAt: null, revokedAt: null };
            current = mcp({ keys: [key] });
            return { key, secretOnce: `byok_mcp_${KEY_ID}.secret-shown-once` };
          }
          if (method === "connect.mcpRevokeKey") {
            current = mcp({ keys: [{ ...current.keys[0]!, revokedAt: Date.now() }] });
            return current;
          }
          return null;
        },
      }),
      "apps",
    );
    await app.waitFor("id:connect-mcp");
    expect(app.shows("id:connect-account")).toBe(false);
    expect(app.shows("text:/^\\/Applications\\/Bots\\.app\\/host byok-inbound-mcp-stdio$/")).toBe(true);
    expect(app.shows("id:connect-keys-none")).toBe(true);

    await app.press("id:connect-key-new");
    await app.waitFor("id:connect-key-dialog");
    expect(app.accessibility("id:connect-key-scope-market.read")?.checked).toBe("true");
    expect(app.accessibility("id:connect-key-create")?.disabled).toBe(true);
    await app.type("id:connect-key-name", "My editor");
    await app.press("id:connect-key-create");
    await app.waitFor("id:connect-key-secret");
    expect(app.shows(`text:byok_mcp_${KEY_ID}.secret-shown-once`)).toBe(true);
    await app.press("id:connect-key-done");
    await app.waitUntil(() => !app.shows("id:connect-key-dialog"));
    expect(app.shows(`text:byok_mcp_${KEY_ID}.secret-shown-once`)).toBe(false);
    await app.waitFor(`id:connect-key-${KEY_ID}`);

    app.onDialog(() => "Revoke");
    await app.press(`id:connect-key-revoke-${KEY_ID}`);
    await app.waitUntil(() => app.shows(`id:connect-key-${KEY_ID} >> text:Revoked`));
    expect(sent(calls, "connect.")).toEqual([
      { method: "connect.mcpCreateKey", params: { name: "My editor", scopes: ["market.read"] } },
      { method: "connect.mcpRevokeKey", params: { keyId: KEY_ID } },
    ]);
  });

  test("AI accounts shows each AI's plan and quota in its own row, named in the app's language", async () => {
    const calls: Call[] = [];
    const brains = [
      { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true },
      { id: "codex", present: true, outcome: "available", version: "0.140.0", verdict: "allow", authPresent: false },
    ];
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => PUBLIC_CONNECT,
        answer: (method) => (method === "settings.device" ? { brains } : null),
      }),
      "agents",
    );
    await app.waitFor("id:usage-brain-claude");
    expect(app.shows("id:settings-agent-claude-plan")).toBe(true);
    expect(app.shows("text:Max")).toBe(true);
    // The window is named by its length in the app's language, never the AI's own English label.
    expect(app.shows("id:usage-window-claude-five_hour >> text:5-hour limit")).toBe(true);
    expect(app.shows("id:usage-window-claude-five_hour >> text:/^resets in 1h \\d+m$/")).toBe(true);
    // Side by side: the weekly window sits beside the 5-hour one, each with its share used.
    expect(app.shows("id:usage-window-claude-five_hour >> text:42%")).toBe(true);
    expect(app.shows("id:usage-window-claude-seven_day >> text:Weekly limit")).toBe(true);
    expect(app.shows("id:usage-window-claude-seven_day >> text:18%")).toBe(true);
    const fiveHour = app.layout("id:usage-window-claude-five_hour")!;
    const weekly = app.layout("id:usage-window-claude-seven_day")!;
    expect(weekly.y).toBe(fiveHour.y);
    expect(weekly.x).toBeGreaterThan(fiveHour.x);
    // A signed-out AI shows no quota, only what to do.
    expect(app.shows("id:usage-brain-codex")).toBe(false);
    expect(app.shows("id:usage-product")).toBe(false);
  });

  test("the sidebar's usage line names the fullest AIs and opens a compact list that leads to AI accounts", async () => {
    const calls: Call[] = [];
    const fresh = usage({
      brains: [
        ...usage().brains,
        {
          brainId: "codex-2",
          label: "ChatGPT",
          fetchedAt: NOW,
          usage: { kind: "available", plan: "Pro", rateLimited: false, windows: [{ id: "week", label: "Week", usedRatio: 0.82 }] },
        },
      ],
    });
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: shell(calls, {
        connect: () => PUBLIC_CONNECT,
        usage: () => fresh,
        answer: (method) => (method === "usage.refresh" ? fresh : null),
      }),
    });
    await app.waitFor("id:usage-chip");
    // The fullest first, one line each; the one near its limit is said in words too, never by colour alone.
    expect(app.shows("id:usage-chip-codex-2 >> text:82%")).toBe(true);
    expect(app.shows("id:usage-chip-codex-2 >> text:ChatGPT")).toBe(true);
    expect(app.shows("id:usage-chip-claude >> text:42%")).toBe(true);
    expect(app.shows("id:usage-chip-claude >> text:Claude Code")).toBe(true);
    expect(app.layout("id:usage-chip-codex-2")!.y < app.layout("id:usage-chip-claude")!.y).toBe(true);
    expect(calls.filter((call) => call.method === "usage.view")).toHaveLength(1);

    await app.press("id:usage-chip");
    await app.waitFor("id:usage-popover-claude");
    expect(app.accessibility("id:usage-popover-claude")?.label).toMatch(/^Claude Code, 42%, resets in 1h 5\dm$/);
    expect(app.shows("id:usage-popover-claude >> text:· Max")).toBe(true);
    expect(app.shows("id:usage-popover-codex-signed-out")).toBe(true);
    expect(app.accessibility("id:usage-popover-pi")?.label).toBe("Pi, —");
    expect(app.shows("id:usage-popover-add-account >> text:Add another account")).toBe(true);

    await app.press("id:usage-popover-refresh");
    await app.waitUntil(() => calls.some((call) => call.method === "usage.refresh"));
    expect(calls.find((call) => call.method === "usage.refresh")?.params).toEqual({ target: "all" });

    // Each AI leads to AI accounts, where its quota and sign-in are.
    await app.press("id:usage-popover-codex");
    await app.waitFor("id:settings-page-agents");
    // Adding an account starts on AI accounts, where the person picks which AI.
    await app.press("id:settings-back");
    await app.press("id:usage-chip");
    await app.press("id:usage-popover-add-account");
    await app.waitFor("id:settings-page-agents");
  });

  test("moving between other pages reads no quota; entering AI accounts reads it once", async () => {
    const calls: Call[] = [];
    const app = await openSettingsPage(shell(calls, { connect: () => PUBLIC_CONNECT }));
    await app.waitUntil(() => calls.some((call) => call.method === "usage.view"));
    const reads = () => calls.filter((call) => call.method === "usage.view").length;
    const before = reads();
    for (const page of ["connectors", "abilities", "general"]) {
      await app.press(`id:settings-nav-${page}`);
      await app.waitFor(`id:settings-nav-${page}`);
    }
    await app.wait(50);
    expect(reads()).toBe(before);
    await app.press("id:settings-nav-agents");
    await app.waitUntil(() => reads() === before + 1);
    await app.press("id:settings-nav-general");
    await app.wait(50);
    expect(reads()).toBe(before + 1);
  });

  test("without any AI to report, the sidebar shows no usage line", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: shell(calls, { connect: () => PUBLIC_CONNECT, usage: () => usage({ brains: [] }) }),
    });
    await app.waitFor(`id:conv-bot-${BOT.id}`);
    await app.waitUntil(() => calls.some((call) => call.method === "usage.view"));
    expect(app.shows("id:usage-chip")).toBe(false);
  });

  test("a product meter shows its rows and the billing link", async () => {
    const calls: Call[] = [];
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => PUBLIC_CONNECT,
        usage: () => usage({
          productMeter: {
            status: "available",
            title: "Acme plan",
            planLabel: "Pro",
            fetchedAt: NOW,
            rows: [
              { label: "Credits", used: 120, pending: 5, limit: 1000, unit: "credits", reset: null },
              { label: "Reports", used: 3, pending: 0, limit: null, unit: "reports", reset: null },
            ],
          },
          billingUrl: "https://acme.example/billing",
        }),
      }),
      "agents",
    );
    await app.waitFor("id:usage-product");
    expect(app.shows("text:Acme plan")).toBe(true);
    expect(app.shows("id:usage-meter-Credits >> text:120 of 1,000 credits · 5 credits pending")).toBe(true);
    expect(app.shows("id:usage-meter-Reports >> text:3 reports")).toBe(true);
    expect(app.shows("id:usage-billing")).toBe(true);
  });

  test("a paired build lists its locked built-in tools and no separate web rules", async () => {
    const calls: Call[] = [];
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => ({ account: { label: "Acme", status: { state: "connected", pairedAt: NOW, relayState: "connected" } }, inboundMcp: null }),
        permissions: () => permissions({
          productToolsets: [{
            id: "acme-market", label: "Market data", source: "product", locked: true, readOnly: true, attachment: "all_bots",
            servers: [{ name: "market", transport: "stdio", approveTools: ["quote"] }],
          }],
        }),
      }),
      "abilities",
    );
    await app.waitFor("id:permissions-product-acme-market");
    expect(app.shows("id:permissions-product-acme-market >> text:Locked")).toBe(true);
    expect(app.shows("id:abilities-always")).toBe(false);
    expect(app.shows("text:From the Acme website")).toBe(false);
    expect(sent(calls, "permissions.")).toEqual([]);
  });

  test("each tool's allow / ask / deny: plain names, the default shown when changed, and the default clears the override (#2856)", async () => {
    const calls: Call[] = [];
    let current = permissions();
    const app = await openSettingsPage(
      shell(calls, {
        connect: () => PUBLIC_CONNECT,
        permissions: () => current,
        answer: (method, params) => {
          if (method === "permissions.setToolDecision") {
            const tools = (current.tools ?? []).map((row) =>
              row.server === params.server && row.tool === params.tool ? { ...row, decision: params.decision ?? row.defaultDecision } : row,
            );
            current = permissions({ ...current, revision: current.revision + 1, tools });
            return { ok: true, view: current };
          }
          return null;
        },
      }),
      "abilities",
    );
    // One choice per kind of action: the browser's "Changes things" (open) and "Only looks" (snapshot), the computer's "Risky".
    await app.waitFor("id:permissions-tools-browser-write");
    expect(app.shows("id:permissions-tools-browser-write >> text:Open a web page")).toBe(true);
    expect(app.shows("id:permissions-tools-desktop-high-risk >> text:Risky")).toBe(true);
    expect(app.shows("text:agent_browser_open")).toBe(false);
    expect(app.accessibility("id:permissions-tools-browser-read-deny")?.selected).toBe(true);

    // A group's choice writes each of its tools that differs.
    await app.press("id:permissions-tools-browser-write-ask");
    await app.waitUntil(() => sent(calls, "permissions.").length === 1);
    await app.waitUntil(() => app.accessibility("id:permissions-tools-browser-write-ask")?.selected === true);
    // Set one by one shows each tool with its default when changed; picking the default clears the override.
    await app.press("id:permissions-tools-browser-read-each");
    await app.waitFor("text:Default: Allow");
    await app.press("id:permissions-tool-byok-desktop-browser-agent_browser_snapshot-decision");
    await app.press("role:option[Allow]");
    await app.waitUntil(() => sent(calls, "permissions.").length === 2);
    expect(sent(calls, "permissions.")).toEqual([
      { method: "permissions.setToolDecision", params: { expectedRevision: 0, server: "byok-desktop-browser", tool: "agent_browser_open", decision: "ask" } },
      { method: "permissions.setToolDecision", params: { expectedRevision: 1, server: "byok-desktop-browser", tool: "agent_browser_snapshot", decision: null } },
    ]);
  });

  /** A Host that keeps the owner's answer about Bots that work without asking; `fails` refuses to save while it is true. */
  function consentHost(calls: Call[], first: RunWithoutAsking, fails: () => boolean = () => false) {
    let current = first;
    return shell(calls, {
      connect: () => PUBLIC_CONNECT,
      models: [{ id: "claude", label: "Claude Code" }, { id: "agy", label: "Antigravity", onlyWithoutAsking: true }],
      answer: (method, params) => {
        if (method === "permissions.runWithoutAsking") return current;
        if (method !== "permissions.setRunWithoutAsking") return null;
        if (fails()) throw new Error("Disk full");
        current = params.enabled ? "on" : "off";
        return current;
      },
    });
  }
  const answers = (calls: Call[]) => sent(calls, "permissions.setRunWithoutAsking").map((call) => call.params);

  test("letting Bots work without asking needs a yes in a dialog, and turning it off is one step", async () => {
    const calls: Call[] = [];
    let failing = true;
    const app = await openSettingsPage(consentHost(calls, "off", () => failing), "abilities");
    await app.waitFor("id:abilities-alone-switch");
    await app.press("id:abilities-alone-switch");
    await app.waitFor("id:abilities-alone-dialog");
    // It names the AIs that wait for the yes, and no other, and no longer exempts Pi (#3559).
    expect(app.texts().filter((text) => text.endsWith("can’t take tasks while this is off."))).toEqual(["Antigravity can’t take tasks while this is off."]);
    expect(app.texts().some((text) => text.includes("doesn’t follow this setting yet"))).toBe(false);
    expect(answers(calls)).toEqual([]);

    // A yes that was not saved says so and changes nothing.
    await app.press("id:abilities-alone-dialog-yes");
    await app.waitFor("id:abilities-alone-dialog-error");
    await app.press("id:abilities-alone-dialog-no");
    await app.waitFor("id:abilities-alone-dialog", { state: "gone" });
    expect(app.accessibility("id:abilities-alone-switch")?.checked).toBe("false");
    failing = false;
    await app.press("id:abilities-alone-switch");
    await app.waitFor("id:abilities-alone-dialog");
    await app.press("id:abilities-alone-dialog-yes");
    await app.waitFor("id:abilities-alone-dialog", { state: "gone" });
    expect(app.accessibility("id:abilities-alone-switch")?.checked).toBe("true");

    await app.press("id:abilities-alone-switch");
    await app.waitUntil(() => app.accessibility("id:abilities-alone-switch")?.checked === "false");
    expect(app.shows("id:abilities-alone-dialog")).toBe(false);
    expect(answers(calls)).toEqual([{ enabled: true }, { enabled: true }, { enabled: false }]);
  });

  const START = "../../../App.tsx";
  const MAC = { platform: "macos", width: 1280, height: 900 } as const;

  test("an owner who was not asked yet is asked once at start: Turn on stores on, and Not now, Escape and the close button store off", async () => {
    for (const answer of ["yes", "no", "escape", "close"]) {
      const calls: Call[] = [];
      const options = { ...MAC, modules: consentHost(calls, "unasked") };
      const app = await open(START, options);
      await app.waitFor("id:start-alone-dialog");
      if (answer === "escape") await app.keyboard.press("escape");
      else await app.press(`id:start-alone-dialog-${answer}`);
      await app.waitFor("id:start-alone-dialog", { state: "gone" });
      await app.waitUntil(() => answers(calls).length === 1);
      expect(answers(calls)).toEqual([{ enabled: answer === "yes" }]);
      if (answer !== "yes" && answer !== "no") continue;

      const reads = () => calls.filter((call) => call.method === "permissions.runWithoutAsking").length;
      const before = reads();
      const reopened = await open(START, options);
      await reopened.waitFor(`id:conv-bot-${BOT.id}`);
      await reopened.waitUntil(() => reads() > before);
      await reopened.wait(50);
      expect(reopened.shows("id:start-alone-dialog")).toBe(false);
    }
  });

  test("the question at start stays away from a stopped Host, an update that installs and a quit, and stores nothing then", async () => {
    const stopped: Call[] = [];
    const host = { state: "stopped", pid: 1, reason: "Host crashed", storeRefused: false };
    const adapter = consentHost(stopped, "unasked")["byok-nsh-adapter"];
    const recovery = await open(START, {
      ...MAC,
      modules: {
        "byok-nsh-adapter": {
          ...adapter,
          "ByokShell.start": { started: true, alreadyStarted: false, state: host },
          "ByokShell.call": (method: string, params: any) =>
            method === "shell.state" ? { host, restore: null, restoreError: null } : adapter["ByokShell.call"](method, params),
        },
      },
    });
    await recovery.waitFor("id:recovery-actions");
    expect(recovery.shows("id:start-alone-dialog")).toBe(false);

    const installing: Call[] = [];
    const update = await open("./updateInstalling.fixture.tsx", { ...MAC, modules: consentHost(installing, "unasked") });
    await update.waitFor(`id:conv-bot-${BOT.id}`);
    await update.waitUntil(() => installing.some((call) => call.method === "permissions.runWithoutAsking"));
    await update.wait(50);
    expect(update.shows("id:start-alone-dialog")).toBe(false);

    const quitting: Call[] = [];
    const quit = await open(START, { ...MAC, modules: consentHost(quitting, "unasked") });
    await quit.waitFor("id:start-alone-dialog");
    await quit.quitRequest();
    await quit.waitFor("id:start-alone-dialog", { state: "gone" });

    expect([stopped, installing, quitting].flatMap(answers)).toEqual([]);
  });
});
