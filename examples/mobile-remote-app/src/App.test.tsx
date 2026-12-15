import { afterEach, describe, expect, open, test, type App } from "nsh/test";
import { createMockHost } from "./testing/mock-host.ts";

let currentApp: App | null = null;

afterEach(async () => {
  if (currentApp) {
    await currentApp.fake("byok-keychain", "reset").catch(() => {});
    currentApp = null;
  }
});

async function openPairedMockApp(
  mockHost: Awaited<ReturnType<typeof createMockHost>>,
  options: { tab?: "asks" | "bots" | "host"; colorScheme?: "light" | "dark" } = {},
): Promise<App> {
  const qr = await mockHost.qrPayload();
  const app = await open("./testing/MockHostApp.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    safeArea: { top: 47, bottom: 34 },
    colorScheme: options.colorScheme ?? "light",
    network: mockHost.networkRoutes(),
    ...(options.tab ? { storage: { "mobile.selectedTab": options.tab } } : {}),
  });
  currentApp = app;
  await app.fake("byok-keychain", "useMemory");
  await app.waitFor("id:pair-screen");
  await app.type("id:pair-code-input", qr);
  await app.press("id:pair-submit-btn");
  if (options.tab === "bots") {
    await app.waitFor("id:bots-list");
  } else if (options.tab === "host") {
    await app.waitFor("id:paired-host-card");
  } else {
    await app.waitFor("id:asks-pending-list");
  }
  return app;
}

describe("BYOK Mobile Remote end-to-end acceptance (hardened QuickJS + mock Host)", () => {
  test("D7 case (a): desktop answers Ask while backgrounded -> foreground refresh disables stale card before input (0 approve calls)", async () => {
    const mockHost = await createMockHost();
    const app = await openPairedMockApp(mockHost);

    // Open the pending approval detail; Approve starts enabled.
    await app.press("id:ask-row-approval:task-1:appr-1");
    await app.waitFor("id:ask-approve-btn");
    expect(app.enabled("id:ask-approve-btn")).toBe(true);

    const openCountBefore = app.requests().filter((r) => r.url.endsWith("/_test/ws/open")).length;

    // Move to background; desktop approves while phone is suspended; delay Host read on resume.
    await app.setLifecycle("background");
    mockHost.desktopResolveApproval("task-1", "appr-1", "approved");
    mockHost.setMethodDelay("activity.cards", 1500);

    // Return to foreground: fresh handshake opens, card is immediately locked during sync.
    await app.setLifecycle("active");
    await app.waitFor("id:reconciling-banner");
    expect(app.enabled("id:ask-approve-btn")).toBe(false);
    await expect(app.press("id:ask-approve-btn")).rejects.toMatchObject({
      code: "ERR_NSH_TEST_DISABLED",
    });

    // Once Host authoritative state arrives, card shows Approved and action buttons disappear.
    await app.waitFor("text:Approved", { timeout: 5000 });
    expect(app.shows("id:ask-approve-btn")).toBe(false);
    expect(app.shows("id:ask-reject-btn")).toBe(false);

    // Counted request proof: 0 activity.approve calls, and fresh socket reconnect occurred.
    expect(mockHost.rpcCount("activity.approve")).toBe(0);
    const openCountAfter = app.requests().filter((r) => r.url.endsWith("/_test/ws/open")).length;
    expect(openCountAfter).toBe(openCountBefore + 1);
  });

  test("D7 case (b1): connection drops after Approve before Host gets it -> no optimistic completion, no auto-resend (1 approve call)", async () => {
    const mockHost = await createMockHost();
    const app = await openPairedMockApp(mockHost);

    await app.press("id:ask-row-approval:task-1:appr-1");
    await app.waitFor("id:ask-approve-btn");

    // Drop the connection before Host commits or replies.
    mockHost.dropNextRpc({ method: "activity.approve", commitFirst: false });
    await app.press("id:ask-approve-btn");

    // Must NOT optimistically mark Approved; must disable buttons and show unconfirmed notice.
    await app.waitFor("id:ask-unconfirmed-alert");
    expect(app.shows("text:Approved")).toBe(false);
    expect(app.enabled("id:ask-approve-btn")).toBe(false);
    expect(mockHost.rpcCount("activity.approve")).toBe(1);

    // Background -> active reconciles from Host without auto-resending.
    await app.setLifecycle("background");
    await app.setLifecycle("active");
    await app.waitUntil(() => app.enabled("id:ask-approve-btn"), { timeout: 5000 });

    // Host still has it pending, so card stays marked "Not confirmed by Host" and request count stays 1.
    expect(app.shows("id:ask-unconfirmed-alert")).toBe(true);
    expect(app.shows("text:Approved")).toBe(false);
    expect(mockHost.rpcCount("activity.approve")).toBe(1);
  });

  test("D7 case (b2): connection drops after Approve committed on Host -> no optimistic completion, reconciles to Approved without resend (1 approve call)", async () => {
    const mockHost = await createMockHost();
    const app = await openPairedMockApp(mockHost);

    await app.press("id:ask-row-approval:task-1:appr-1");
    await app.waitFor("id:ask-approve-btn");

    // Host commits approval, then drops socket before reply arrives.
    mockHost.dropNextRpc({ method: "activity.approve", commitFirst: true });
    await app.press("id:ask-approve-btn");

    await app.waitFor("id:ask-unconfirmed-alert");
    expect(app.shows("text:Approved")).toBe(false);
    expect(app.enabled("id:ask-approve-btn")).toBe(false);
    expect(mockHost.rpcCount("activity.approve")).toBe(1);

    // Foreground reconciliation reads authoritative Host state -> Approved, still exactly 1 call.
    await app.setLifecycle("background");
    await app.setLifecycle("active");
    await app.waitFor("text:Approved", { timeout: 5000 });
    expect(app.shows("id:ask-approve-btn")).toBe(false);
    expect(app.shows("id:ask-unconfirmed-alert")).toBe(false);
    expect(mockHost.rpcCount("activity.approve")).toBe(1);
  });

  test("pairing link from the system names its Host and pairs only after the user confirms", async () => {
    const pairRequests = (app: App) => app.requests().filter((r) => r.url.endsWith("/remote/v1/pair")).length;
    const openWithLink = async (mockHost: Awaited<ReturnType<typeof createMockHost>>, tab?: "host") => {
      const app = await open("./testing/MockHostApp.tsx", {
        platform: "ios",
        width: 390,
        height: 844,
        network: mockHost.networkRoutes(),
        urlScheme: await mockHost.qrPayload(),
        ...(tab ? { storage: { "mobile.selectedTab": tab } } : {}),
      });
      currentApp = app;
      await app.fake("byok-keychain", "useMemory");
      await app.waitFor("id:pair-link-confirm");
      expect(app.shows("text:mock-host.invalid")).toBe(true);
      expect(pairRequests(app)).toBe(0);
      return app;
    };

    const declinedHost = await createMockHost();
    const declined = await openWithLink(declinedHost, "host");
    await declined.press("id:pair-link-cancel-btn");
    await declined.waitUntil(() => !declined.shows("id:pair-link-confirm"));
    expect(declined.shows("id:pair-screen")).toBe(true);
    expect(pairRequests(declined)).toBe(0);

    // A cancelled link stays discarded when the pair screen comes back after a later Unpair.
    await declined.type("id:pair-code-input", await declinedHost.qrPayload());
    await declined.press("id:pair-submit-btn");
    await declined.waitFor("id:paired-host-card");
    await declined.press("id:host-unpair-btn");
    await declined.waitFor("id:unpair-dialog");
    await declined.press("id:unpair-confirm-btn");
    await declined.waitFor("id:pair-screen");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(declined.shows("id:pair-link-confirm")).toBe(false);
    await declined.fake("byok-keychain", "reset");

    const mockHost = await createMockHost();
    const app = await openWithLink(mockHost);
    await app.press("id:pair-link-confirm-btn");
    await app.waitFor("id:asks-pending-list");
    expect(pairRequests(app)).toBe(1);
    expect(mockHost.registeredPhoneIds().length).toBe(1);
  });

  test("revocation forget rule in UI: edge 401/403 keeps pairing and prompts tunnel check; Host-signed revocation and Unpair clear it", async () => {
    const mockHost = await createMockHost();
    const app = await openPairedMockApp(mockHost);

    // Edge 401 during foreground resume keeps pairing and surfaces "Check tunnel access".
    mockHost.setEdgeAuthStatus(401);
    await app.setLifecycle("background");
    await app.setLifecycle("active");
    await app.waitFor("id:edge-blocked-banner");
    expect(app.shows("id:pair-screen")).toBe(false);

    // Edge 403 also preserves pairing.
    mockHost.setEdgeAuthStatus(403);
    await app.press("id:retry-connection-btn");
    await app.waitFor("id:edge-blocked-banner");
    expect(app.shows("id:pair-screen")).toBe(false);

    // Restoring tunnel access reconnects with the preserved Keychain pairing.
    mockHost.setEdgeAuthStatus(null);
    await app.press("id:retry-connection-btn");
    await app.waitFor("id:asks-pending-list");

    // Host-authenticated revocation deletes Keychain pairing and returns to Pair screen with badge.
    expect(mockHost.registeredPhoneIds().length).toBe(1);
    await mockHost.revokeAllPhones();
    await app.setLifecycle("background");
    await app.setLifecycle("active");
    await app.waitFor("id:revoked-badge", { timeout: 5000 });
    expect(app.shows("id:pair-screen")).toBe(true);

    // Explicit Unpair also clears Keychain and returns to Pair screen.
    const mockHost2 = await createMockHost();
    const hostApp = await openPairedMockApp(mockHost2, { tab: "host" });
    await hostApp.press("id:host-unpair-btn");
    await hostApp.waitFor("id:unpair-dialog");
    await hostApp.press("id:unpair-confirm-btn");
    await hostApp.waitFor("id:pair-screen");
    await hostApp.fake("byok-keychain", "reset");
  });

  test("Bots, Thread view (send, live draft, cancel, report summary, inline Ask & confirmation card), back nav, and pull-to-refresh", async () => {
    const mockHost = await createMockHost();
    const app = await openPairedMockApp(mockHost, { tab: "bots" });

    expect(app.shows("Desk Analyst")).toBe(true);
    expect(app.shows("Kito Mac Studio")).toBe(true);

    // Push thread view; markViewed is called for unread thread.
    await app.press("id:bot-row-bot-alpha");
    await app.waitFor("id:thread-screen");
    await app.waitUntil(() => mockHost.rpcCount("thread.markViewed") === 1);

    // Open report summary -> renders ONLY PhoneReportRead (rev, summary counts, asOf, items[].ref).
    await app.press("id:open-report-r1");
    await app.waitFor("id:report-summary-card");
    expect(app.shows("Revision 7")).toBe(true);
    expect(app.shows("As of 2026-12-12")).toBe(true);
    expect(app.shows("2 of 3 blocks ready, 1 degraded")).toBe(true);
    expect(app.shows("macro_summary@a1b2c3")).toBe(true);
    expect(app.shows("positions_table@d4e5f6")).toBe(true);
    expect(app.shows("risk_flags@789abc")).toBe(true);

    // Back pops ReportScreen back to ThreadScreen.
    await app.back();
    await app.waitFor("id:thread-screen");

    // Answer inline Ask question via thread.act (Ask-only).
    await app.press("id:thread-q-send-qq1");
    await app.waitFor("text:Answered");
    expect(mockHost.rpcCount("thread.act")).toBe(1);

    // Confirm inline confirmation card via thread.decideCard.
    await app.press("id:thread-confirm-card-1");
    await app.waitFor("text:succeeded");
    expect(mockHost.rpcCount("thread.decideCard")).toBe(1);

    // Send a turn, see live streaming draft, then cancel it.
    await app.type("id:thread-composer-input", "Check NVDA");
    await app.press("id:thread-send-btn");
    await app.waitFor("id:live-draft-text");
    expect(app.shows("Streaming: Check NVDA")).toBe(true);
    expect(mockHost.rpcCount("thread.send")).toBe(1);

    await app.press("id:thread-stop-btn");
    await app.waitUntil(() => mockHost.rpcCount("thread.cancel") === 1);
    expect(app.shows("text:cancelled")).toBe(true);

    // Pull-to-refresh on Bots list triggers fresh board.view.
    await app.back();
    await app.waitFor("id:bots-list");
    const boardCountBefore = mockHost.rpcCount("board.view");
    await app.drag("id:bots-scroll", { x: 0, y: 240 });
    await app.waitUntil(() => mockHost.rpcCount("board.view") > boardCountBefore);
  });

  test("declining card from AsksScreen never fabricates Confirmed; mid-reconcile changed event and failed sync recover cleanly", async () => {
    const mockHost = await createMockHost();
    const app = await openPairedMockApp(mockHost);

    // 1. Open confirmation card from AsksScreen (activeThread initially null) and decline it.
    await app.press("id:ask-row-card:card-1");
    await app.waitFor("id:card-decline-btn");
    await app.press("id:card-decline-btn");
    await app.waitFor("text:Declined", { timeout: 5000 });
    expect(app.shows("text:Confirmed")).toBe(false);
    await app.back();
    await app.waitFor("id:asks-pending-list");

    // 2. Mid-reconciliation `changed` event between activity.cards and board.view forces a fresh pass
    //    before unlocking buttons, so desktop rejecting appr-1 mid-sync never leaves stale Approve enabled.
    await app.press("id:ask-row-approval:task-1:appr-1");
    await app.waitFor("id:ask-approve-btn");
    await app.setLifecycle("background");
    mockHost.injectChangedBeforeNextReply("board.view", () => {
      mockHost.desktopResolveApproval("task-1", "appr-1", "rejected");
    });
    await app.setLifecycle("active");
    await app.waitFor("text:Rejected", { timeout: 5000 });
    expect(app.shows("text:Approved")).toBe(false);
    expect(app.shows("id:ask-approve-btn")).toBe(false);
    expect(mockHost.rpcCount("activity.approve")).toBe(0);

    // 3. Failed RPC during foreground reconciliation exits "reconciling" into "disconnected" with Reconnect.
    await app.setLifecycle("background");
    mockHost.failNextRpc("status", "Temporary Host error");
    await app.setLifecycle("active");
    await app.waitFor("id:reconnect-banner-btn", { timeout: 5000 });
    expect(app.shows("id:reconciling-banner")).toBe(false);

    // Pressing Reconnect recovers cleanly to ready state.
    await app.press("id:reconnect-banner-btn");
    await app.waitUntil(() => !app.shows("id:reconnect-banner-btn"), { timeout: 5000 });
  });
});
