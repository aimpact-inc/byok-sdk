import { describe, expect, open, test, type App } from "nsh/test";
import { mainThread } from "../../threads/testkit.ts";
import { READY } from "./fixtures.ts";

type Call = { method: string; params: any };

const BOT = {
  id: "w", name: "Captain", role: "Plans", persona: "Short.", model: "claude", archived: false, state: "idle",
  pendingApprovals: 0, mainThreadId: "main:w",
};
const NOW = Date.now();
const ITEMS = [{ ...READY.item, folded: false }];

interface Connected {
  drive?: boolean;
  onedrive?: boolean;
  notion?: boolean;
  feishu?: boolean;
  dingtalk?: boolean;
}

/** Copies the Host already holds when the report opens (for example saved by the Bot's switch), by service. */
type Held = { notion?: boolean; feishu?: boolean };

/** A started shell whose Host runs, with one report in the Bot's main thread and the given services connected. */
function saveShell(calls: Call[], connected: Connected, held: Held) {
  const rev = READY.read!.rev;
  const notionPage = { artifactKey: READY.item.key, kind: "report", pageId: "p1", url: "https://www.notion.so/p1", rev, savedAt: NOW };
  const feishuDoc = { url: "https://acme.feishu.cn/docx/d1", rev };
  const oauth = (on: boolean | undefined, services: Record<string, boolean>) =>
    on ? { state: "connected", email: "ann@example.com", services, login: null } : { state: "none", email: null, services, login: null };
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list") return [];
        if (method === "board.view") {
          const base = { bots: [BOT], roles: [], models: [], groups: [], needsYou: 0, busy: false };
          return params?.botId ? { ...base, ...mainThread(params.botId, ITEMS as never) } : base;
        }
        if (method === "activity.cards" || method === "routine.list" || method === "drive.pending" || method === "onedrive.pending") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
        if (method === "thread.report") return READY.read;
        if (method === "google.view") return oauth(connected.drive, { drive: true });
        if (method === "microsoft.view") return oauth(connected.onedrive, { onedrive: true, outlook: false });
        if (method === "drive.saved" || method === "onedrive.saved") return [];
        if (method === "notion.view") return { state: connected.notion ? "connected" : "none" };
        if (method === "feishu.view") return { state: connected.feishu ? "connected" : "none" };
        if (method === "dingtalk.view") return { state: connected.dingtalk ? "connected" : "none" };
        if (method === "notion.saved") return held.notion ? [notionPage] : [];
        if (method === "feishu.saved") return held.feishu ? feishuDoc : null;
        if (method === "notion.save") {
          held.notion = true;
          return notionPage;
        }
        if (method === "feishu.save") {
          held.feishu = true;
          return feishuDoc;
        }
        if (method === "onedrive.save") {
          return { key: params.target.key, kind: params.target.kind, rev: params.target.rev, url: "https://onedrive.live.com/?id=f1", savedAt: NOW };
        }
        return null;
      },
    },
  };
}

async function openReport(connected: Connected, calls: Call[], held: Held = {}): Promise<App> {
  const app = await open("../../../../App.tsx", { platform: "macos", width: 1440, height: 900, modules: saveShell(calls, connected, held) });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.press(`id:conv-bot-${BOT.id}`);
  await app.press(`id:report-${READY.item.key}-open`);
  await app.waitFor("id:report-print");
  return app;
}

const saves = (calls: Call[]) => calls.filter((call) => call.method.endsWith(".save"));

describe("a report's 存到… menu (#3062)", () => {
  test("lists only the connected services, each with its name; Notion saves the report as a page and then shows a check", async () => {
    const calls: Call[] = [];
    const app = await openReport({ drive: true, notion: true, feishu: true }, calls);
    await app.press("id:report-save");
    await app.waitFor("id:report-save-notion");
    expect(app.shows("id:report-save-google_drive")).toBe(true);
    expect(app.shows("id:report-save-feishu")).toBe(true);
    expect(app.shows("id:report-save-onedrive")).toBe(false);
    expect(app.shows("id:report-save-dingtalk")).toBe(false);
    await app.press("id:report-save-notion");
    await app.waitUntil(() => saves(calls).length === 1);
    expect(saves(calls)[0]).toEqual({ method: "notion.save", params: { botId: BOT.id, artifactKey: READY.item.key, kind: "report" } });
    await app.press("id:report-save");
    await app.waitFor("id:report-save-notion-open");
  });

  test("飞书 gets the report as a Markdown document under its title", async () => {
    const calls: Call[] = [];
    const app = await openReport({ feishu: true }, calls);
    await app.press("id:report-save");
    await app.press("id:report-save-feishu");
    await app.waitUntil(() => saves(calls).length === 1);
    const save = saves(calls)[0]!;
    expect(save.method).toBe("feishu.save");
    expect(save.params).toMatchObject({ artifactId: `${BOT.id}/${READY.item.key}`, format: "markdown", title: "Harbourline results review" });
    expect(save.params.content.length).toBeGreaterThan(0);
    await app.press("id:report-save");
    await app.waitFor("id:report-save-feishu-open");
  });

  test("a copy the Host saved by itself shows its check when the report opens", async () => {
    const calls: Call[] = [];
    const app = await openReport({ notion: true, feishu: true }, calls, { notion: true, feishu: true });
    await app.press("id:report-save");
    await app.waitFor("id:report-save-notion-open");
    await app.waitFor("id:report-save-feishu-open");
    expect(saves(calls)).toEqual([]);
  });

  test("the Data tab offers the tables to Google Drive and OneDrive only", async () => {
    const calls: Call[] = [];
    const app = await openReport({ drive: true, onedrive: true, notion: true }, calls);
    await app.press("id:widget-inspector-details >> role:tab[Data]");
    await app.press("id:report-save");
    await app.waitFor("id:report-save-onedrive");
    expect(app.shows("id:report-save-notion")).toBe(false);
    await app.press("id:report-save-onedrive");
    await app.waitUntil(() => saves(calls).length === 1);
    expect(saves(calls)[0]!.params.target).toMatchObject({ kind: "report_table", key: READY.item.key, rev: READY.read!.rev });
  });

  test("no button while no service is connected", async () => {
    const calls: Call[] = [];
    const app = await openReport({}, calls);
    expect(app.shows("id:report-save")).toBe(false);
  });
});
