import { describe, expect, open, test } from "nsh/test";
import type { BoardView } from "../../../../src/host/conversation/types.ts";
import type { BotView, CardItem, ConversationItem } from "../../../../src/host/conversation/view.ts";
import type { EffectsView } from "../../../../src/host/effects/types.ts";
import type { ThreadSummary } from "../../../../src/host/threads/project.ts";
import { artifactsOf, mainId, mainSummary } from "../threads/testkit.ts";

type Call = { method: string; params: any };

const BOT: BotView = {
  id: "w", name: "Writer", role: "Writes", persona: "Short.", model: "zai-chat", archived: false, state: "idle", pendingApprovals: 0,
  mainThreadId: mainId("w"),
};
function card(overrides: Partial<CardItem> = {}): CardItem {
  return {
    kind: "card", key: "kc1", id: "c1", folded: false, subject: { kind: "secret", name: "FX_KEY" }, undoability: "not-undoable", summary: "Your FX source needs its key",
    phase: "pending", expiresAt: Date.UTC(2026, 11, 6, 9, 0), ...overrides,
  };
}

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEElEQVR4nGP4z8DwHwQZYAAAoqUJ9+zO2X0AAAAASUVORK5CYII=";

const ON = { settings: { browser: true, desktop: true }, tools: { browser: "ready", desktop: "ready" } } as const;
const EMPTY_EFFECTS: EffectsView = { ...ON, browserSessions: {}, desktopSession: null, threadPreviews: {} };

interface Host {
  items: readonly ConversationItem[];
  summary: ThreadSummary;
  effects: EffectsView;
  answer?: (method: string, params: any) => unknown;
}

function board(host: Host, params: { botId: string | null; threadId: string | null }): BoardView {
  const base = { bots: [BOT], roles: [], models: [], groups: [], needsYou: 0, topicNeedsYou: [], providerLabels: [], busy: false, deviceName: "Studio Mac" };
  if (params.botId === null) return base;
  return {
    ...base,
    bot: { botId: BOT.id, groups: [{ status: host.summary.status, threads: [host.summary], total: 1 }], threadProviders: [] },
    thread: { botId: BOT.id, threadId: host.summary.id, thread: host.summary, items: host.items, artifacts: artifactsOf(host.items), cancellable: [], forwardTargets: [] },
  };
}

function shell(calls: Call[], host: Host) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") return board(host, params);
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "routine.list") return [];
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "activity.cards") return [];
        if (method === "effects.settings") return host.effects;
        if (method === "effects.shot") return { png: PNG, width: 2, height: 1 };
        return host.answer?.(method, params) ?? null;
      },
    },
  };
}

async function openBot(calls: Call[], host: Host) {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: shell(calls, host) });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.press(`id:conv-bot-${BOT.id}`);
  return app;
}

const sent = (calls: Call[], method: string) => calls.filter((call) => call.method === method).map((call) => call.params);
const reply: ConversationItem = { kind: "reply", key: "e2", text: "Shall I?", at: 1, folded: false, forwardable: false };

describe("Confirmation cards and external operations (#2714, #2856, ADR-058, DESIGN.md §26)", () => {
  test("a pending card says what it does in words; Decline has the focus; Confirm decides", async () => {
    const calls: Call[] = [];
    const host: Host = {
      items: [reply, card()], effects: EMPTY_EFFECTS,
      summary: mainSummary("w", { status: "needs_you", reason: { kind: "card", cardId: "c1", summary: "Pause the watch", undoability: "undoable" } }),
    };
    const app = await openBot(calls, host);
    await app.waitFor("id:conv-card-c1");
    expect(app.shows("text:Write a data key to your Worker")).toBe(true);
    expect(app.shows("id:conv-card-c1-subject >> text:FX_KEY")).toBe(true);
    expect(app.shows("id:conv-card-c1-note >> text:Your FX source needs its key")).toBe(true);
    expect(app.shows("text:! Waiting for your confirmation")).toBe(true);
    // Decline has the focus, so Return declines; Confirm takes a deliberate press.
    await app.keyboard.press("enter");
    await app.waitUntil(() => sent(calls, "thread.decideCard").length === 1);
    await app.press("id:conv-card-c1-confirm");
    await app.waitUntil(() => sent(calls, "thread.decideCard").length === 2);
    expect(sent(calls, "thread.decideCard")).toEqual([
      { cardId: "c1", decision: "rejected" },
      { cardId: "c1", decision: "confirmed" },
    ]);
  });

  test("a pending card is its title, subject and buttons: no undo line, no Bot-note label (owner 2026-12-11)", async () => {
    const pending: Host = {
      items: [reply, card({ undoability: "not-undoable" })], effects: EMPTY_EFFECTS,
      summary: mainSummary("w", { status: "needs_you", reason: { kind: "card", cardId: "c1", summary: "Pause the watch", undoability: "undoable" } }),
    };
    const app = await openBot([], pending);
    await app.waitFor("id:conv-card-c1");
    expect(app.shows("id:conv-card-c1-undo")).toBe(false);
    expect(app.shows("text:This can’t be undone.")).toBe(false);
  });

  test("a create_bot card shows the proposed Bot in plain words and Create confirms it (#3021)", async () => {
    const calls: Call[] = [];
    const subject = {
      kind: "bot", name: "Market Scout", role: "Watches US tech stocks", persona: "Brief, numbers first, flags big moves.",
      model: { id: "claude", label: "Claude Code" }, tools: [{ id: "web", label: "Web search" }, { id: "fx", label: "FX rates" }],
      skills: [], autonomy: "observe",
    } as const;
    const host: Host = {
      items: [reply, card({ subject, undoability: "undoable", summary: "Your scout for tech earnings" })], effects: EMPTY_EFFECTS,
      summary: mainSummary("w", { status: "needs_you", reason: { kind: "card", cardId: "c1", summary: "Your scout for tech earnings", undoability: "undoable" } }),
    };
    const app = await openBot(calls, host);
    await app.waitFor("id:conv-card-c1-bot");
    expect(app.shows("text:Create a Bot")).toBe(true);
    expect(app.shows("text:Market Scout")).toBe(true);
    expect(app.shows("text:Watches US tech stocks")).toBe(true);
    expect(app.shows("text:Brief, numbers first, flags big moves.")).toBe(true);
    for (const words of ["Claude Code", "Web search, FX rates", "None", "Off"]) {
      expect(app.shows(`id:conv-card-c1-bot >> text:${words}`)).toBe(true);
    }
    expect(app.shows("text:Create")).toBe(true);
    await app.press("id:conv-card-c1-confirm");
    await app.waitUntil(() => sent(calls, "thread.decideCard").length === 1);
    expect(sent(calls, "thread.decideCard")).toEqual([{ cardId: "c1", decision: "confirmed" }]);
  });

  test("a live-read card for a Creator preview says what it reads, from where, for how long, and which saved key it sends (#3410)", async () => {
    const calls: Call[] = [];
    const subject = {
      kind: "preview_read", plugin: "Contract renewals", reads: ["List renewals", "Get renewal"], host: "api.example.com",
      secret: "Renewals API key", minutes: 15,
    } as const;
    const host: Host = {
      items: [reply, card({ subject, summary: "Try the draft on real renewals" })], effects: EMPTY_EFFECTS,
      summary: mainSummary("w", { status: "needs_you", reason: { kind: "card", cardId: "c1", summary: "Try the draft on real renewals", undoability: "not-undoable" } }),
    };
    const app = await openBot(calls, host);
    await app.waitFor("id:conv-card-c1-preview-read");
    expect(app.shows("text:Read live data in a preview")).toBe(true);
    expect(app.shows("id:conv-card-c1-preview-read >> text:Let the “Contract renewals” preview read List renewals, Get renewal from api.example.com for 15 min.")).toBe(true);
    expect(app.shows("id:conv-card-c1-preview-read >> text:It sends your saved “Renewals API key”.")).toBe(true);
    // A standing rule never allows live reads: only this card's Confirm does.
    expect(app.shows("id:conv-card-c1-always")).toBe(false);
    await app.press("id:conv-card-c1-confirm");
    await app.waitUntil(() => sent(calls, "thread.decideCard").length === 1);
    expect(sent(calls, "thread.decideCard")).toEqual([{ cardId: "c1", decision: "confirmed" }]);
  });

  test("a refused decision shows an alert; Decline sends rejected", async () => {
    const calls: Call[] = [];
    const host: Host = {
      items: [reply, card()], effects: EMPTY_EFFECTS, summary: mainSummary("w", { status: "needs_you", reason: { kind: "card", cardId: "c1", summary: "Pause the watch", undoability: "undoable" } }),
      answer: (method) => {
        if (method === "thread.decideCard") throw Object.assign(new Error("card_expired: Card expired"), { code: "invalid_params" });
        return null;
      },
    };
    const app = await openBot(calls, host);
    await app.waitFor("id:conv-card-c1");
    await app.press("id:conv-card-c1-reject");
    await app.waitFor("id:conv-card-c1-error");
    expect(sent(calls, "thread.decideCard")).toEqual([{ cardId: "c1", decision: "rejected" }]);
    // The test harness drops a mocked error's code, so the refusal's words are checked in copy.test.ts.
    expect(app.shows("id:conv-card-c1-error")).toBe(true);
  });

  test("a running card offers Stop and its thread says what runs", async () => {
    const calls: Call[] = [];
    const running = card({ id: "c2", key: "kc2", phase: "running", deadlineAt: 9 });
    const host: Host = {
      items: [reply, running], effects: EMPTY_EFFECTS,
      summary: mainSummary("w", { status: "working", reason: { kind: "action", subject: "secret", target: "FX_KEY" } }),
    };
    const app = await openBot(calls, host);
    await app.waitFor("id:conv-card-c2");
    expect(app.shows("text:◐ Running")).toBe(true);
    expect(app.shows("id:conv-card-c2-confirm")).toBe(false);

    await app.keyboard.press("mod+alt+1");
    await app.waitFor(`id:thread-row-${mainId("w")}`);
    expect(app.accessibility(`id:thread-row-${mainId("w")}`)?.label).toBe("Main, Working · Running: writing FX_KEY");

    await app.press("id:conv-card-c2-stop");
    await app.waitUntil(() => sent(calls, "thread.cancelCard").length === 1);
    expect(sent(calls, "thread.cancelCard")).toEqual([{ cardId: "c2" }]);
  });

  test("Preview lists what the thread did in the browser and on the computer, newest first, with screenshots and the open sessions", async () => {
    const calls: Call[] = [];
    const thread = mainId("w");
    const host: Host = {
      items: [reply], summary: mainSummary("w"),
      effects: {
        ...ON,
        browserSessions: { w: { state: "ready", running: null, queued: [], queueReason: null } },
        desktopSession: { state: "ready", running: null, queued: [], queueReason: null },
        threadPreviews: {
          [thread]: [
            { id: "p1", kind: "browser", botId: "w", threadId: thread, turnId: "t1", tool: "agent_browser_open", target: "shop.example.com", ok: true, at: Date.UTC(2026, 11, 7, 9, 0), shot: "shot-1" },
            { id: "p2", kind: "desktop", botId: "w", threadId: thread, turnId: "t1", tool: "cua_click", target: "Notes", ok: false, at: Date.UTC(2026, 11, 7, 9, 1) },
          ],
        },
      },
      answer: (method) => {
        if (method === "effects.closeSession") host.effects = { ...host.effects, browserSessions: {} };
        return null;
      },
    };
    const app = await openBot(calls, host);
    await app.keyboard.press("mod+alt+3");
    await app.waitFor("id:effects-preview-p1");
    expect(app.shows("id:effects-preview-p1 >> text:In the browser on shop.example.com")).toBe(true);
    expect(app.shows("id:effects-preview-p2 >> text:In Notes")).toBe(true);
    expect(app.shows("id:effects-preview-p2-failed")).toBe(true);
    expect(app.layout("id:effects-preview-p2")!.y < app.layout("id:effects-preview-p1")!.y).toBe(true);
    await app.waitFor("id:effects-preview-p1-shot-image");
    expect(sent(calls, "effects.shot")).toEqual([{ id: "shot-1" }]);
    expect(app.accessibility("id:effects-preview-p1-shot-image")?.label).toBe("Screenshot: In the browser on shop.example.com");
    expect(app.shows("text:Open, keeps the last page for 10 minutes")).toBe(true);
    expect(app.shows("text:Open, remembers the last window for 10 minutes")).toBe(true);

    await app.press("id:effects-preview-browser-close");
    await app.waitUntil(() => sent(calls, "effects.closeSession").length === 1);
    expect(sent(calls, "effects.closeSession")).toEqual([{ botId: "w" }]);
  });

  test("Settings › What Bots can do: two switches, the programs' state with Try again, and the macOS permission list", async () => {
    const calls: Call[] = [];
    let access = { accessibility: false, screenRecording: false };
    const host: Host = {
      items: [], summary: mainSummary("w"),
      effects: {
        settings: { browser: true, desktop: true }, tools: { browser: "failed", desktop: "ready" },
        browserSessions: {}, desktopSession: { state: "ready", running: "c9", queued: ["c10"], queueReason: null }, threadPreviews: {},
      },
      answer: (method, params) => {
        if (method === "effects.retryInstall") {
          host.effects = { ...host.effects, tools: { ...host.effects.tools, [params.backend]: "ready" } };
          return host.effects;
        }
        if (method === "effects.setEnabled") {
          const settings = { ...host.effects.settings, [params.backend]: params.enabled };
          host.effects = { ...host.effects, settings, tools: { browser: settings.browser ? "ready" : "off", desktop: settings.desktop ? "ready" : "off" } };
          return host.effects;
        }
        if (method === "shell.computerAccess") return access;
        if (method === "shell.requestComputerAccess") {
          access = { ...access, [params.kind]: true };
          return access;
        }
        return null;
      },
    };
    const app = await openBot(calls, host);
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-nav-abilities");
    await app.press("id:settings-nav-abilities");
    await app.waitFor("id:settings-effects-browser");
    expect(app.shows("text:Let Bots use a browser")).toBe(true);
    expect(app.shows("text:Let Bots use apps on this computer")).toBe(true);
    // No program names or paths anywhere on the page.
    expect(app.shows("text:agent-browser")).toBe(false);
    expect(app.shows("text:Chrome for Testing")).toBe(false);

    // A failed download says so in plain words, and Try again installs again.
    expect(app.shows("id:settings-effects-browser-status >> text:Not ready")).toBe(true);
    await app.press("id:settings-effects-browser-status-retry");
    expect(sent(calls, "effects.retryInstall")).toEqual([{ backend: "browser" }]);
    await app.waitFor("id:settings-effects-browser-status >> text:Ready");

    // Computer use waits for Accessibility; Open Settings asks macOS, and the list follows what was allowed.
    await app.waitFor("id:settings-effects-access");
    expect(app.shows("id:settings-effects-desktop-status >> text:Needs Accessibility")).toBe(true);
    expect(app.shows("id:settings-effects-access-accessibility-needed")).toBe(true);
    await app.press("id:settings-effects-access-accessibility-open");
    await app.waitFor("id:settings-effects-access-accessibility-allowed");
    expect(sent(calls, "shell.requestComputerAccess")).toEqual([{ kind: "accessibility" }]);
    expect(app.shows("id:settings-effects-desktop-status >> text:Ready")).toBe(true);
    expect(app.shows("id:settings-effects-access-screenRecording-open")).toBe(true);

    // The switches: off hides the state; turning computer use on again goes straight to a permission it still lacks.
    await app.press("id:settings-effects-browser-switch");
    await app.waitUntil(() => sent(calls, "effects.setEnabled").length === 1);
    expect(sent(calls, "effects.setEnabled")).toEqual([{ backend: "browser", enabled: false }]);
    await app.waitUntil(() => !app.shows("id:settings-effects-browser-status"));
    access = { accessibility: false, screenRecording: false };
    await app.press("id:settings-effects-desktop-switch");
    await app.waitUntil(() => sent(calls, "effects.setEnabled").length === 2);
    await app.waitUntil(() => !app.shows("id:settings-effects-access"));
    await app.press("id:settings-effects-desktop-switch");
    await app.waitUntil(() => sent(calls, "effects.setEnabled").length === 3);
    expect(sent(calls, "effects.setEnabled").at(-1)).toEqual({ backend: "desktop", enabled: true });
    await app.waitUntil(() => sent(calls, "shell.requestComputerAccess").length === 2);
    expect(sent(calls, "shell.requestComputerAccess").at(-1)).toEqual({ kind: "accessibility" });

    expect(app.shows("text:Running an operation, 1 waiting")).toBe(true);
  });

  test("Preview explains a computer step without a screenshot and offers Screen Recording", async () => {
    const calls: Call[] = [];
    const thread = mainId("w");
    const host: Host = {
      items: [reply], summary: mainSummary("w"),
      effects: {
        ...EMPTY_EFFECTS,
        threadPreviews: {
          [thread]: [{ id: "p3", kind: "desktop", botId: "w", threadId: thread, turnId: "t1", tool: "cua_click", target: "TextEdit", ok: true, at: 1 }],
        },
      },
      answer: (method, params) => {
        if (method === "shell.computerAccess") return { accessibility: true, screenRecording: false };
        if (method === "shell.requestComputerAccess") return { accessibility: true, screenRecording: params.kind === "screenRecording" };
        return null;
      },
    };
    const app = await openBot(calls, host);
    await app.keyboard.press("mod+alt+3");
    await app.waitFor("id:effects-preview-p3-allow-screen");
    expect(app.shows("text:No screenshot")).toBe(true);
    await app.press("id:effects-preview-p3-allow-screen");
    await app.waitUntil(() => sent(calls, "shell.requestComputerAccess").length === 1);
    expect(sent(calls, "shell.requestComputerAccess")).toEqual([{ kind: "screenRecording" }]);
    await app.waitUntil(() => !app.shows("id:effects-preview-p3-no-shot"));
  });

  test("a webhook push watch card shows what it watches, without endpoint, disclaimer, window or a fabricated reading (ADR-063 O3)", async () => {
    const calls: Call[] = [];
    const pushCard = card({
      id: "cw1",
      key: "kcw1",
      summary: "Alert when a payout exceeds 1,000 USD",
      subject: {
        kind: "watch",
        action: "watch_create",
        watchId: "w-push",
        source: { label: "Stripe payout", unit: "USD" },
        config: {
          title: "Payout above 1000",
          source: { id: "stripe-hook", params: { account: "acct_1" } },
          condition: { op: "gt", value: 1000 },
          sustain: 1,
          cooldown: "1h",
        },
        preview: {
          pushPath: "/v1/push/stripe-hook",
          vendor: "stripe",
          usage: {
            checksPerDay: 0,
            hitsPerDayMax: 0,
            alarmsPerDay: 0,
            rowWritesPerDay: 0,
            durableObjectRequestsPerDay: 0,
            pushWatchCount: 1,
            share: { durableObjectRowWrites: 0, durableObjectRequests: 0 },
            warn: false,
          },
        },
      },
    });
    const host: Host = {
      items: [reply, pushCard],
      effects: EMPTY_EFFECTS,
      summary: mainSummary("w", { status: "needs_you", reason: { kind: "card", cardId: "c1", summary: "Pause the watch", undoability: "undoable" } }),
    };
    const app = await openBot(calls, host);
    await app.waitFor("id:conv-card-cw1-watch");
    expect(app.shows("text:Create a watch")).toBe(true);
    expect(app.shows("id:conv-card-cw1-watch >> text:Payout above 1000")).toBe(true);
    expect(app.shows("id:conv-card-cw1-watch >> text:Stripe payout (account acct_1)")).toBe(true);
    expect(app.shows("id:conv-card-cw1-watch >> text:Above 1,000 USD")).toBe(true);
    expect(app.shows("id:conv-card-cw1-watch >> text:On each push from the source")).toBe(true);
    expect(app.texts().join(" ")).not.toContain("/v1/push/stripe-hook");
    expect(app.shows("id:conv-card-cw1-watch >> text:When")).toBe(false);
  });

  test("an extension confirmation card renders structured sanitized fields without Always allow, and an unknown action cannot be confirmed (#3217)", async () => {
    const calls: Call[] = [];
    const extCard = card({
      id: "ce1",
      key: "kce1",
      summary: "Save weekly renewal summary rev 2 locally",
      undoability: "not-undoable",
      subject: {
        kind: "extension",
        extensionId: "example-renewals",
        action: "example-renewals/save_local_report",
        title: "Save renewal report locally",
        target: "r1-rev2-0123456789abcdef.md",
        report: { reportId: "r1", rev: 2 },
        fields: [
          { label: "Format", value: "markdown" },
          { label: "Destination", value: "Local exports" },
        ],
        risk: "medium",
        resultSummary: "Saved r1 rev 2 (r1-rev2-0123456789abcdef.md)",
      },
    });
    const unknownCard = card({
      id: "cu1",
      key: "kcu1",
      summary: "Legacy action",
      undoability: "unknown",
      subject: {
        kind: "unknown",
        action: "removed-ext/legacy_write",
      },
    });
    const host: Host = {
      items: [reply, extCard, unknownCard],
      effects: EMPTY_EFFECTS,
      summary: mainSummary("w", { status: "needs_you", reason: { kind: "card", cardId: "ce1", summary: "Save weekly renewal summary", undoability: "not-undoable" } }),
    };
    const app = await openBot(calls, host);
    await app.waitFor("id:conv-card-ce1-extension");
    expect(app.shows("id:conv-card-ce1 >> text:Save renewal report locally")).toBe(true);
    expect(app.shows("id:conv-card-ce1-extension >> text:r1-rev2-0123456789abcdef.md")).toBe(true);
    expect(app.shows("id:conv-card-ce1-extension >> text:r1 · rev 2")).toBe(true);
    expect(app.shows("id:conv-card-ce1-extension >> text:Medium")).toBe(true);
    expect(app.shows("id:conv-card-ce1-extension >> text:markdown")).toBe(true);
    expect(app.shows("id:conv-card-ce1-extension >> text:Saved r1 rev 2 (r1-rev2-0123456789abcdef.md)")).toBe(true);
    // Extension cards hide "Always allow" by default and allow single-use Confirm / Decline.
    expect(app.shows("id:conv-card-ce1-always")).toBe(false);
    expect(app.shows("id:conv-card-ce1-confirm")).toBe(true);
    expect(app.shows("id:conv-card-ce1-reject")).toBe(true);

    // Unknown actions render non-confirmable notice with zero raw draft and no Confirm or Always allow button.
    await app.waitFor("id:conv-card-cu1-unknown");
    expect(app.shows("id:conv-card-cu1 >> text:Unsupported action (removed-ext/legacy_write)")).toBe(true);
    expect(app.shows("id:conv-card-cu1-confirm")).toBe(false);
    expect(app.shows("id:conv-card-cu1-always")).toBe(false);
    expect(app.shows("id:conv-card-cu1-reject")).toBe(true);

    await app.press("id:conv-card-ce1-confirm");
    await app.waitUntil(() => sent(calls, "thread.decideCard").length === 1);
    expect(sent(calls, "thread.decideCard")).toEqual([{ cardId: "ce1", decision: "confirmed" }]);
  });
});
