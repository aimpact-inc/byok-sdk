import { describe, expect, open, test } from "nsh/test";
import type { CliConnectorView } from "../../../../src/bridge/domains/cli-connectors.ts";
import type { MicrosoftView } from "../../../../src/bridge/domains/microsoft.ts";
import type { NotionView } from "../../../../src/bridge/domains/notion.ts";
import { READY } from "../conversation/genui/fixtures.ts";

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

const MS_NONE: MicrosoftView = { state: "none", email: null, services: { onedrive: false, outlook: false }, login: null };
const MS_CONNECTED: MicrosoftView = { state: "connected", email: "ann@outlook.com", services: { onedrive: true, outlook: false }, login: null };

interface Views {
  microsoft?: () => MicrosoftView;
  notion?: () => NotionView;
  feishu?: () => CliConnectorView;
  dingtalk?: () => CliConnectorView;
}

/** A started shell whose Host runs; `views` answers each connector's view, `answer` every other call. */
function connectorShell(calls: Call[], views: Views, answer: (method: string, params: any) => unknown = () => null) {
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
        if (method === "google.view") return { state: "unavailable", email: null, services: { drive: false }, login: null };
        if (method === "microsoft.view") return views.microsoft?.() ?? { ...MS_NONE, state: "unavailable" };
        if (method === "onedrive.view") return { folderUrl: "https://onedrive.live.com/?id=apps", saved: 0, lastSavedAt: null };
        if (method === "onedrive.saved") return [];
        if (method === "notion.view") return views.notion?.() ?? null;
        if (method === "feishu.view") return views.feishu?.() ?? null;
        if (method === "dingtalk.view") return views.dingtalk?.() ?? null;
        return answer(method, params);
      },
    },
  };
}

async function openConnections(modules: ReturnType<typeof connectorShell>, section: string) {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-connectors");
  await app.waitFor(`id:${section}`);
  return app;
}

const sent = (calls: Call[], prefix: string) => calls.filter((call) => call.method.startsWith(prefix) && !call.method.endsWith(".view"));

describe("Settings › Connections › Microsoft 365, Notion, 飞书, 钉钉", () => {
  test("Microsoft 365: Connect asks for OneDrive; connected, the row names the account and its services, and Add Outlook asks again", async () => {
    const calls: Call[] = [];
    let current = MS_NONE;
    const app = await openConnections(
      connectorShell(calls, { microsoft: () => current }, (method, params) => {
        if (method === "microsoft.connect") {
          current = { ...MS_CONNECTED, services: { onedrive: true, outlook: params.services.includes("outlook") } };
          return current;
        }
        if (method === "onedrive.pending") return [];
        return null;
      }),
      "microsoft-section",
    );
    expect(app.shows("id:microsoft-connect-phone")).toBe(true);
    await app.press("id:microsoft-connect");
    await app.waitFor("id:microsoft-state");
    expect(app.accessibility("id:microsoft-account")?.name).toBe("ann@outlook.com · OneDrive");
    await app.press("id:microsoft-more");
    await app.press("id:microsoft-add-outlook");
    await app.waitFor("text:ann@outlook.com · OneDrive · Outlook");
    expect(sent(calls, "microsoft.")).toEqual([
      { method: "microsoft.connect", params: { mode: "browser", services: ["onedrive"] } },
      { method: "microsoft.connect", params: { mode: "browser", services: ["onedrive", "outlook"] } },
    ]);
  });

  test("a Bot's OneDrive switch on: each report the Host lists as pending is saved there as a PDF by itself, at its rev", async () => {
    const calls: Call[] = [];
    let pending = [{ botId: BOT.id, key: "r1" }];
    await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 900,
      modules: connectorShell(calls, { microsoft: () => MS_CONNECTED }, (method, params) => {
        if (method === "onedrive.pending") return pending;
        if (method === "thread.report") return READY.read;
        if (method === "onedrive.save") {
          pending = [];
          return { key: params.target.key, kind: params.target.kind, rev: params.target.rev, url: "https://onedrive.live.com/?id=f1", savedAt: 1 };
        }
        return null;
      }),
    }).then((app) => app.waitUntil(() => calls.some((call) => call.method === "onedrive.save"), { timeout: 4000 }));
    const save = calls.find((call) => call.method === "onedrive.save")!;
    expect(save.params.botId).toBe(BOT.id);
    expect(save.params.target).toMatchObject({ kind: "report_pdf", key: "r1", rev: READY.read!.rev, title: "Harbourline results review" });
  });

  test("Microsoft 365 is hidden when the build ships no Microsoft client", async () => {
    const calls: Call[] = [];
    const app = await openConnections(connectorShell(calls, { notion: () => ({ state: "none" }) }), "notion-section");
    expect(app.shows("id:microsoft-section")).toBe(false);
  });

  test("Notion: Connect opens Notion's page, the row waits with Cancel, and connected it shows Disconnect in ⋯", async () => {
    const calls: Call[] = [];
    let current: NotionView = { state: "none" };
    const app = await openConnections(
      connectorShell(calls, { notion: () => current }, (method) => {
        if (method === "notion.connect") {
          current = { state: "signing_in" };
          return current;
        }
        if (method === "notion.cancel") {
          current = { state: "connected" };
          return current;
        }
        return null;
      }),
      "notion-section",
    );
    await app.press("id:notion-connect");
    await app.waitFor("id:notion-signin-browser");
    expect(app.shows("id:notion-connect")).toBe(false);
    await app.press("id:notion-signin-cancel");
    await app.waitFor("id:notion-state");
    await app.press("id:notion-more");
    await app.waitFor("id:notion-disconnect");
    expect(sent(calls, "notion.").map((call) => call.method)).toEqual(["notion.connect", "notion.cancel"]);
    expect(sent(calls, "notion.connect")[0]!.params).toEqual({ locale: "en" });
  });

  test("飞书: Connect shows step 1 of 2 with its code and a QR code", async () => {
    const calls: Call[] = [];
    let current: CliConnectorView = { state: "none" };
    const app = await openConnections(
      connectorShell(calls, { feishu: () => current }, (method) => {
        if (method === "feishu.connect") {
          current = {
            state: "signing_in",
            auth: { state: "challenge", step: "create_app", mode: "device-code", verificationUrl: "https://open.feishu.cn/page/cli?user_code=CREATE-APP", userCode: "CREATE-APP" },
          };
          return current;
        }
        return null;
      }),
      "feishu-section",
    );
    await app.press("id:feishu-connect");
    await app.waitFor("id:feishu-signin-code");
    expect(app.shows("text:CREATE-APP")).toBe(true);
    expect(app.shows("id:feishu-signin-qr")).toBe(true);
    expect(app.shows("text:Step 1 of 2: create the app")).toBe(true);
    expect(sent(calls, "feishu.")).toEqual([{ method: "feishu.connect", params: { mode: "device-code" } }]);
  });

  test("钉钉 and 飞书: a company that has not turned on CLI access waits for its admin with dual guidance and Retry (#3223)", async () => {
    const calls: Call[] = [];
    const app = await openConnections(
      connectorShell(calls, {
        feishu: () => ({ state: "needs_admin" }),
        dingtalk: () => ({ state: "needs_admin" }),
      }),
      "dingtalk-section",
    );
    await app.waitFor("id:dingtalk-state");
    expect(app.shows("id:dingtalk-state >> text:Waiting for your admin")).toBe(true);
    expect(app.shows("id:dingtalk-needs-admin-guidance")).toBe(true);
    expect(app.shows("id:dingtalk-needs-admin-personal >> text:Create your own free personal organization (no business license needed — you are super-admin automatically) and scan with that org to use it right away.")).toBe(true);
    expect(app.shows("id:dingtalk-needs-admin-company >> text:Ask your organization admin to enable access in open-dev.dingtalk.com → CLI Access Management, then retry.")).toBe(true);
    expect(app.shows("id:feishu-needs-admin-guidance")).toBe(true);
    expect(app.shows("id:feishu-needs-admin-company >> text:Ask your organization admin to approve access in Feishu Admin Console → App Permission Review, then retry.")).toBe(true);
    await app.press("id:dingtalk-retry");
    await app.waitUntil(() => calls.some((call) => call.method === "dingtalk.connect"));
    expect(sent(calls, "dingtalk.")).toEqual([{ method: "dingtalk.connect", params: { mode: "device-code" } }]);
  });
});
