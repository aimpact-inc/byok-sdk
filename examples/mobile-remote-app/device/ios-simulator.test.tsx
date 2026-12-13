import { describe, expect, open, test, type App } from "nsh/test";
import { createMockHost, type MockHostController } from "../src/testing/mock-host.ts";

const SHOTS_DIR = ".nsh/sim-shots";

async function ensurePaired(
  app: App,
  mockHost: MockHostController,
  readySelector: string,
): Promise<void> {
  await app.waitUntil(
    () => app.shows("id:pair-screen") || app.shows(readySelector),
    { timeout: 15_000 },
  );
  if (app.shows("id:pair-screen")) {
    const qr = await mockHost.qrPayload();
    await app.paste("id:pair-code-input", { text: qr });
    await app.press("id:pair-submit-btn");
  }
  await app.waitFor(readySelector, { timeout: 15_000 });
}

/**
 * Real iOS simulator visual & shell verification (`nsh test device/ios-simulator.test.tsx --target ios`).
 * Runs with native iOS Keychain (`byok-keychain`) and `nsh/test` network stubs for the mock Host.
 * Not executed headless (`app.screenshot` requires `--target`).
 */
describe("BYOK Mobile Remote iOS simulator visual & shell check", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`renders pair, asks, ask detail, bots, thread, report, and host screens in ${scheme} mode`, async () => {
      const mockHost = await createMockHost();

      // 1. Unpaired screen + pairing flow.
      const app = await open("../src/testing/MockHostApp.tsx", {
        platform: "ios",
        colorScheme: scheme,
        network: mockHost.networkRoutes(),
      });
      await app.waitUntil(
        () => app.shows("id:pair-screen") || app.shows("id:asks-pending-list"),
        { timeout: 15_000 },
      );
      if (app.shows("id:pair-screen")) {
        await app.screenshot(`${SHOTS_DIR}/01-pair-${scheme}.png`);
        const qr = await mockHost.qrPayload();
        await app.paste("id:pair-code-input", { text: qr });
        await app.press("id:pair-submit-btn");
      }
      await app.waitFor("id:asks-pending-list", { timeout: 15_000 });
      await app.screenshot(`${SHOTS_DIR}/02-asks-${scheme}.png`);

      // 2. Push Ask detail & back.
      await app.press("id:ask-row-approval:task-1:appr-1");
      await app.waitFor("id:ask-approve-btn", { timeout: 15_000 });
      await app.screenshot(`${SHOTS_DIR}/03-ask-detail-${scheme}.png`);
      await app.back();
      await app.waitFor("id:asks-pending-list", { timeout: 15_000 });

      // 3. Bots, Thread, and Report screens (opening Bots tab via Storage per NSH TabBar test note).
      const botsApp = await open("../src/testing/MockHostApp.tsx", {
        platform: "ios",
        colorScheme: scheme,
        network: mockHost.networkRoutes(),
        storage: { "mobile.selectedTab": "bots" },
      });
      await ensurePaired(botsApp, mockHost, "id:bots-list");
      await botsApp.screenshot(`${SHOTS_DIR}/04-bots-${scheme}.png`);

      await botsApp.press("id:bot-row-bot-alpha");
      await botsApp.waitFor("id:thread-screen", { timeout: 15_000 });
      await botsApp.screenshot(`${SHOTS_DIR}/05-thread-${scheme}.png`);

      await botsApp.press("id:open-report-r1");
      await botsApp.waitFor("id:report-summary-card", { timeout: 15_000 });
      expect(botsApp.shows("Revision 7")).toBe(true);
      await botsApp.screenshot(`${SHOTS_DIR}/06-report-${scheme}.png`);

      // 4. Host screen + Unpair cleanup so next scheme starts unpaired cleanly.
      const hostApp = await open("../src/testing/MockHostApp.tsx", {
        platform: "ios",
        colorScheme: scheme,
        network: mockHost.networkRoutes(),
        storage: { "mobile.selectedTab": "host" },
      });
      await ensurePaired(hostApp, mockHost, "id:paired-host-card");
      await hostApp.screenshot(`${SHOTS_DIR}/07-host-${scheme}.png`);

      await hostApp.press("id:host-unpair-btn");
      await hostApp.waitFor("id:unpair-dialog", { timeout: 15_000 });
      await hostApp.press("id:unpair-confirm-btn");
      await hostApp.waitFor("id:pair-screen", { timeout: 15_000 });
    }, 90_000);
  }
});
