import { signal } from "nsh";
import { describe, expect, open, test } from "nsh/test";
import type { DriveView } from "../../../../src/bridge/domains/drive.ts";
import type { GoogleView } from "../../../../src/bridge/domains/google.ts";
import { READY } from "../conversation/genui/fixtures.ts";
import { autoSaveReports } from "../conversation/genui/reports.ts";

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

const NONE: GoogleView = { state: "none", email: null, services: { drive: false }, login: null };
const CONNECTED: GoogleView = { state: "connected", email: "ann@example.com", services: { drive: true }, login: null };
const DRIVE: DriveView = { folderUrl: "https://drive.google.com/drive/folders/f1", saved: 2, lastSavedAt: Date.UTC(2026, 11, 11, 9) };

/** A started shell whose Host runs; `current` answers `google.view`, `answer` every other Google or Drive call. */
function googleShell(calls: Call[], current: () => GoogleView, answer: (method: string, params: any) => unknown = () => null) {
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
        if (method === "google.view") return current();
        if (method === "drive.view") return DRIVE;
        if (method === "drive.saved") return [];
        if (method === "drive.pending") return answer(method, params) ?? [];
        return answer(method, params);
      },
    },
  };
}

async function openConnections(modules: ReturnType<typeof googleShell>) {
  const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-connectors");
  await app.waitFor("id:drive-section");
  return app;
}

const sent = (calls: Call[]) => calls.filter((call) => call.method.startsWith("google.") && call.method !== "google.view");

describe("Settings › Connections › Google Drive (ADR-0075)", () => {
  test("Connect signs in on Google's page; connected, the row shows the account", async () => {
    const calls: Call[] = [];
    let current = NONE;
    const app = await openConnections(
      googleShell(calls, () => current, (method) => {
        if (method === "google.connect") {
          current = CONNECTED;
          return current;
        }
        return null;
      }),
    );
    await app.press("id:drive-connect");
    await app.waitFor("id:drive-state");
    expect(sent(calls)).toEqual([{ method: "google.connect", params: { mode: "browser", services: ["drive"] } }]);
    expect(app.accessibility("id:drive-account")?.name).toBe("ann@example.com");
    expect(app.shows("id:drive-connect")).toBe(false);
  });

  test("Sign in with phone shows Google's code and a QR code, and Cancel stops the sign-in", async () => {
    const calls: Call[] = [];
    let current = NONE;
    const app = await openConnections(
      googleShell(calls, () => current, (method) => {
        if (method === "google.connect") {
          current = { ...NONE, state: "signing_in", login: { mode: "device-code", verificationUrl: "https://www.google.com/device", userCode: "QXZ-MLP-TRW" } };
          return current;
        }
        if (method === "google.cancel") {
          current = NONE;
          return current;
        }
        return null;
      }),
    );
    await app.press("id:drive-connect-phone");
    await app.waitFor("id:drive-signin-code");
    expect(app.shows("text:QXZ-MLP-TRW")).toBe(true);
    expect(app.shows("id:drive-signin-qr")).toBe(true);
    expect(app.shows("id:drive-connect")).toBe(false);
    await app.press("id:drive-signin-device-cancel");
    await app.waitFor("id:drive-connect");
    expect(sent(calls).map((call) => call.method)).toEqual(["google.connect", "google.cancel"]);
    expect(sent(calls)[0]!.params).toEqual({ mode: "device-code", services: ["drive"] });
  });

  test("an expired sign-in asks to sign in again, and a refused connect says why under the row", async () => {
    const calls: Call[] = [];
    const app = await openConnections(
      googleShell(calls, () => ({ ...CONNECTED, state: "expired" }), (method) => {
        if (method === "google.connect") throw Object.assign(new Error("Google said no"), { code: "upstream_failed" });
        return null;
      }),
    );
    await app.press("id:drive-connect >> text:Sign in again");
    await app.waitFor("id:drive-error");
    expect(app.shows("id:drive-error >> text:Google said no")).toBe(true);
  });

  test("a Bot's switch on: each report the Host lists as pending is saved as a PDF by itself, at its rev", async () => {
    const calls: Call[] = [];
    let pending = [{ botId: BOT.id, key: "r1" }];
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 900,
      modules: googleShell(calls, () => CONNECTED, (method, params) => {
        if (method === "drive.pending") return pending;
        if (method === "thread.report") return READY.read;
        if (method === "drive.save") {
          pending = [];
          return { key: params.target.key, kind: params.target.kind, url: "https://drive.google.com/file/d/f1/view", savedAt: 1 };
        }
        return null;
      }),
    });
    await app.waitUntil(() => calls.some((call) => call.method === "drive.save"), { timeout: 4000 });
    const save = calls.find((call) => call.method === "drive.save")!;
    expect(calls.find((call) => call.method === "thread.report")!.params).toEqual({ botId: BOT.id, itemKey: "r1" });
    expect(save.params.botId).toBe(BOT.id);
    expect(save.params.target).toMatchObject({ kind: "report_pdf", key: "r1", rev: READY.read.rev, title: "Harbourline results review" });
    expect(save.params.target.html).toContain("Harbourline results review");
  });

  test("queues a rerun when a state hint arrives while a Drive PDF save is in flight", async () => {
    const tick = signal(0);
    const connected = signal(true);
    let pending = [{ botId: BOT.id, key: "r1" }];
    const saved: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      autoSaveReports({
        service: "Google Drive",
        tick: () => tick(),
        connected: () => connected(),
        pending: async () => [...pending],
        saveReport: async (_botId: string, key: string) => {
          saved.push(key);
          if (key === "r1") {
            resolve();
            await new Promise<void>((done) => {
              releaseFirst = done;
            });
          } else {
            pending = [];
          }
        },
      });
    });
    await firstEntered;
    // A new report arrives while r1 is still saving; its hint must schedule a rerun after the active batch completes.
    pending = [{ botId: BOT.id, key: "r2" }];
    tick.update((n) => n + 1);
    releaseFirst();
    const deadline = Date.now() + 2000;
    while (saved.length < 2 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 10));
    expect(saved).toEqual(["r1", "r2"]);
  });
});
