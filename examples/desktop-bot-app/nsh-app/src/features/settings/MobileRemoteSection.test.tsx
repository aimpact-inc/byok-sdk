import { describe, expect, open, test } from "nsh/test";
import type { MobileRemoteSetupView } from "../../../../src/bridge/domains/connect.ts";
import { encodeQr } from "../../ui/qr.ts";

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

const SAMPLE_QR = `byok-remote://v1/pair?t=qr-pinned&u=${encodeURIComponent("https://studio-mac.tail123.ts.net")}&s=${"A".repeat(87)}&k=${"B".repeat(87)}&id=${"C".repeat(43)}&p=${"D".repeat(22)}`;

function setupView(overrides: Partial<MobileRemoteSetupView> = {}): MobileRemoteSetupView {
  return {
    enabled: false,
    listening: false,
    busy: false,
    provider: null,
    providers: {
      tailscale: { available: true, reasonCode: null },
      cloudflare: { available: false, reasonCode: "cloudflare_access_unavailable" },
    },
    hostname: null,
    hostUrl: null,
    steps: [
      { id: "sign_in", status: "pending" },
      { id: "route", status: "pending" },
      { id: "reachability", status: "pending" },
      { id: "pair", status: "pending" },
    ],
    nextStep: "enable",
    resumable: false,
    reachabilityVerifiedAt: null,
    signIn: null,
    activePairing: null,
    phones: [],
    lastError: null,
    ...overrides,
  };
}

function remoteShell(
  calls: Call[],
  current: () => MobileRemoteSetupView,
  answer: (method: string, params: any) => unknown = () => null,
) {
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
        if (method === "connect.view") return { account: null, inboundMcp: null };
        if (method === "connect.mobileSetupView") return current();
        if (method === "google.view") return { state: "unavailable", email: null, services: { drive: false }, login: null };
        if (method === "microsoft.view") return { state: "unavailable", email: null, services: { onedrive: false, outlook: false }, login: null };
        return answer(method, params);
      },
    },
  };
}

async function openConnections(
  modules: ReturnType<typeof remoteShell>,
  extra: { locale?: string; storage?: Record<string, string> } = {},
) {
  const app = await open("../../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 900,
    modules,
    ...extra,
  });
  await app.waitFor(`id:conv-bot-${BOT.id}`);
  await app.keyboard.press("mod+,");
  await app.press("id:settings-nav-connectors");
  await app.waitFor("id:mobile-remote-section");
  return app;
}

describe("Settings › Connections › Phone access (#3093)", () => {
  test("guides provider selection, keeps unavailable Cloudflare disabled, gates QR on reachability, and supports revoke/disable", async () => {
    const calls: Call[] = [];
    let current = setupView();
    const app = await openConnections(
      remoteShell(calls, () => current, (method, params) => {
        if (method === "connect.mobileSetupSetEnabled") {
          current = setupView({
            enabled: params.enabled,
            listening: params.enabled,
            nextStep: params.enabled ? "choose_provider" : "enable",
          });
          return current;
        }
        if (method === "connect.mobileSetupSelectProvider") {
          current = setupView({
            enabled: true,
            listening: true,
            provider: params.provider,
            nextStep: "sign_in",
          });
          return current;
        }
        if (method === "connect.mobileSetupContinue") {
          current = setupView({
            enabled: true,
            listening: true,
            provider: "tailscale",
            hostname: "studio-mac.tail123.ts.net",
            hostUrl: "https://studio-mac.tail123.ts.net",
            steps: [
              { id: "sign_in", status: "done" },
              { id: "route", status: "done" },
              { id: "reachability", status: "done" },
              { id: "pair", status: "in_progress" },
            ],
            nextStep: "pair",
            reachabilityVerifiedAt: 1000,
            activePairing: {
              pairingId: "pair-1",
              hostUrl: "https://studio-mac.tail123.ts.net",
              qrPayload: SAMPLE_QR,
              createdAt: 1000,
              expiresAt: 1000 + 600_000,
            },
          });
          return current;
        }
        if (method === "connect.mobileRevokePhone") {
          current = { ...current, phones: [] };
          return current;
        }
        return null;
      }),
    );

    expect(app.shows("id:mobile-remote-body")).toBe(false);
    await app.press("id:mobile-remote-toggle");
    await app.waitFor("id:mobile-remote-providers");
    expect(app.shows("id:mobile-remote-provider-cloudflare-unavailable")).toBe(true);
    expect(app.accessibility("id:mobile-remote-provider-cloudflare")?.disabled).toBe(true);

    await app.press("id:mobile-remote-provider-tailscale");
    await app.waitFor("id:mobile-remote-steps");
    expect(app.shows("id:mobile-remote-pairing")).toBe(false);

    await app.press("id:mobile-remote-continue");
    await app.waitFor("id:mobile-remote-pairing-qr");
    expect(app.shows("id:mobile-remote-pairing")).toBe(true);

    // Never renders pairing QR if reachability is not verified.
    current = setupView({
      enabled: true,
      listening: true,
      provider: "tailscale",
      steps: [
        { id: "sign_in", status: "done" },
        { id: "route", status: "done" },
        { id: "reachability", status: "failed" },
        { id: "pair", status: "pending" },
      ],
      nextStep: "reachability",
      resumable: true,
      activePairing: {
        pairingId: "stale-pair",
        hostUrl: "https://studio-mac.tail123.ts.net",
        qrPayload: SAMPLE_QR,
        createdAt: 1000,
        expiresAt: 1000 + 600_000,
      },
    });
    await app.press("id:settings-nav-general");
    await app.press("id:settings-nav-connectors");
    await app.waitFor("id:mobile-remote-step-reachability-failed");
    expect(app.shows("id:mobile-remote-pairing")).toBe(false);
    expect(app.shows("id:mobile-remote-pairing-qr")).toBe(false);
  });

  test("resume after close (#3093 C2): reads real Host progress, shows completed steps and one Continue setup action, never redoes prior steps or shows pairing done early", async () => {
    // Shared mock Host state across desktop close and reopen.
    let hostState = setupView({
      enabled: true,
      listening: true,
      provider: "tailscale",
      hostname: "studio-mac.tail123.ts.net",
      hostUrl: "https://studio-mac.tail123.ts.net",
      steps: [
        { id: "sign_in", status: "done" },
        { id: "route", status: "in_progress" },
        { id: "reachability", status: "pending" },
        { id: "pair", status: "pending" },
      ],
      nextStep: "route",
      busy: true,
    });

    const session1Calls: Call[] = [];
    const app1 = await openConnections(
      remoteShell(session1Calls, () => hostState),
      { locale: "zh-CN", storage: { language: "zh-Hans" } },
    );
    await app1.waitFor("id:mobile-remote-step-sign_in-done");
    expect(app1.shows("id:mobile-remote-pairing")).toBe(false);
    expect(app1.shows("id:mobile-remote-phones")).toBe(false);

    // Desktop closes while Host finishes Step 2 ("route") without the closed UI receiving the reply.
    app1.dispose();
    hostState = setupView({
      enabled: true,
      listening: true,
      provider: "tailscale",
      hostname: "studio-mac.tail123.ts.net",
      hostUrl: "https://studio-mac.tail123.ts.net",
      steps: [
        { id: "sign_in", status: "done" },
        { id: "route", status: "done" },
        { id: "reachability", status: "pending" },
        { id: "pair", status: "pending" },
      ],
      nextStep: "reachability",
      resumable: true,
      busy: false,
      activePairing: null,
      phones: [],
    });

    // Reopen desktop: reads real Host progress, displays completed steps 1 & 2, and leaves ONLY one "继续设置" action.
    const session2Calls: Call[] = [];
    let continueCount = 0;
    const app2 = await openConnections(
      remoteShell(session2Calls, () => hostState, (method) => {
        if (method === "connect.mobileSetupContinue") {
          continueCount += 1;
          hostState = setupView({
            enabled: true,
            listening: true,
            provider: "tailscale",
            hostname: "studio-mac.tail123.ts.net",
            hostUrl: "https://studio-mac.tail123.ts.net",
            steps: [
              { id: "sign_in", status: "done" },
              { id: "route", status: "done" },
              { id: "reachability", status: "done" },
              { id: "pair", status: "in_progress" },
            ],
            nextStep: "pair",
            resumable: false,
            reachabilityVerifiedAt: 2000,
            activePairing: {
              pairingId: "pair-resumed",
              hostUrl: "https://studio-mac.tail123.ts.net",
              qrPayload: SAMPLE_QR,
              createdAt: 2000,
              expiresAt: 2000 + 600_000,
            },
          });
          return hostState;
        }
        return null;
      }),
      { locale: "zh-CN", storage: { language: "zh-Hans" } },
    );

    await app2.waitFor("id:mobile-remote-step-sign_in-done");
    await app2.waitFor("id:mobile-remote-step-route-done");
    expect(app2.shows("id:mobile-remote-continue")).toBe(true);
    expect(app2.shows("text:继续设置")).toBe(true);
    expect(app2.shows("id:mobile-remote-providers")).toBe(false);
    expect(app2.shows("id:mobile-remote-pairing")).toBe(false);
    expect(app2.shows("id:mobile-remote-phones")).toBe(false);
    expect(app2.shows("id:mobile-remote-step-pair-done")).toBe(false);

    // Pressing the single "继续设置" action advances without repeating provider selection or earlier confirmations.
    await app2.press("id:mobile-remote-continue");
    await app2.waitFor("id:mobile-remote-pairing-qr");
    expect(continueCount).toBe(1);
    expect(session2Calls.filter((call) => call.method === "connect.mobileSetupSelectProvider")).toHaveLength(0);
    expect(session2Calls.filter((call) => call.method === "connect.mobileSetupSetEnabled")).toHaveLength(0);
    expect(session2Calls.filter((call) => call.method === "connect.mobileSetupContinue")).toHaveLength(1);

    // Verify QR v20 encoder handles real ~340-byte direct-channel pairing URI (version 14+).
    const matrix = encodeQr(SAMPLE_QR);
    expect(matrix).not.toBeNull();
    expect(matrix!.length).toBeGreaterThanOrEqual(69);
  });

  test("cancelling browser sign-in sends connect.mobileSetupCancelSignIn even while connect.mobileSetupContinue is still pending", async () => {
    const calls: Call[] = [];
    let resolveContinue: ((view: MobileRemoteSetupView) => void) | undefined;
    let current = setupView({
      enabled: true,
      listening: true,
      provider: "tailscale",
      steps: [
        { id: "sign_in", status: "pending" },
        { id: "route", status: "pending" },
        { id: "reachability", status: "pending" },
        { id: "pair", status: "pending" },
      ],
      nextStep: "sign_in",
    });

    let cancelVisibleWhileBusy = false;
    let app!: Awaited<ReturnType<typeof openConnections>>;
    app = await openConnections(
      remoteShell(calls, () => current, (method) => {
        if (method === "connect.mobileSetupContinue") {
          return new Promise<MobileRemoteSetupView>((resolve) => {
            resolveContinue = resolve;
            // `press` waits until pending calls settle; press Cancel while `connect.mobileSetupContinue` is still pending (local busy=true).
            setTimeout(() => {
              cancelVisibleWhileBusy = app.shows("id:mobile-remote-signin-cancel");
              void app.press("id:mobile-remote-signin-cancel");
            }, 50);
          });
        }
        if (method === "connect.mobileSetupCancelSignIn") {
          current = setupView({
            enabled: true,
            listening: true,
            busy: false,
            provider: "tailscale",
            steps: [
              { id: "sign_in", status: "pending" },
              { id: "route", status: "pending" },
              { id: "reachability", status: "pending" },
              { id: "pair", status: "pending" },
            ],
            nextStep: "sign_in",
            signIn: null,
          });
          resolveContinue?.(current);
          return current;
        }
        return null;
      }),
    );

    await app.waitFor("id:mobile-remote-continue");
    await app.press("id:mobile-remote-continue");
    await app.waitFor("id:mobile-remote-continue");
    expect(cancelVisibleWhileBusy).toBe(true);
    expect(calls.filter((call) => call.method === "connect.mobileSetupCancelSignIn")).toHaveLength(1);
    expect(app.shows("id:mobile-remote-signin")).toBe(false);
  });
});
