/**
 * Plugin tool results in the conversation (`chat.toolview`, #3406), drawn from the pilots' own tool fixtures (each
 * pilot's `fixtures/tools` files), the same files the Host's slot tests read.
 */
import { describe, expect, open, test, type App } from "nsh/test";
import { registerDevUiPlugin } from "./dev-assembly.tsx";
import { EQUITY, RENEWALS } from "./toolview.fixture.tsx";

registerDevUiPlugin();

const NOT_DRAWN = "✕ This block could not be drawn.";
const PILOT_KEYS = [...RENEWALS, ...EQUITY].map((_, index) => `v${index + 1}`);
const textOf = (result: (typeof RENEWALS)[number]) => result.content.map((each) => each.text).join("\n");

async function launch(): Promise<App> {
  return open("./toolview.fixture.tsx", {
    platform: "macos",
    width: 1200,
    height: 4000,
    locale: "en-US",
    modules: { "byok-nsh-adapter": { "ByokShell.call": () => null } },
  });
}

describe("plugin tool results in the conversation (#3406)", () => {
  test("each pilot's fixture result draws as its plugin's card", async () => {
    const app = await launch();
    await app.press("id:show-pilots");
    for (const key of PILOT_KEYS) {
      await app.waitFor(`id:a2ui-${key}-leaf-source`);
      expect(app.shows(`id:a2ui-${key}-leaf-fallback`)).toBe(false);
      expect(app.shows(`id:toolview-${key}-text`)).toBe(false);
    }
    // contract-renewals draws StructuredDetails; the local equity pilot draws MetricCards.
    expect(app.shows("id:toolview-v1 >> text:Contracts due for renewal")).toBe(true);
    expect(app.shows("id:toolview-v3 >> text:DEMO-01")).toBe(true);
    expect(app.shows(`id:toolview-v${RENEWALS.length + 1} >> text:每股内在价值`)).toBe(true);
    expect(app.shows(`id:toolview-v${RENEWALS.length + 1} >> text:¥1,751.04`)).toBe(true);
  });

  test("a result that cannot be drawn shows its notice and its text, and only that card", async () => {
    const app = await launch();
    await app.press("id:show-neighbours");
    await app.waitFor("id:a2ui-v13-leaf-fallback");
    // The Host refused v12: no card, the plugin's name, the notice and the result's text.
    expect(app.shows(`id:toolview-v12-refused >> text:${NOT_DRAWN}`)).toBe(true);
    expect(app.shows("id:toolview-v12-refused >> text:Contract renewals")).toBe(true);
    expect(app.shows(`id:toolview-v12-text >> text:${textOf(RENEWALS[0]!)}`)).toBe(true);
    // The card of v13 cannot draw its leaf: its notice, then the result's text, inside the card.
    expect(app.shows(`id:a2ui-v13-leaf-fallback >> text:${NOT_DRAWN}`)).toBe(true);
    expect(app.shows(`id:toolview-v13-text >> text:${textOf(RENEWALS[0]!)}`)).toBe(true);
    // The cards around them draw.
    expect(app.shows("id:a2ui-v11-leaf-source")).toBe(true);
    expect(app.shows("id:a2ui-v14-leaf-source")).toBe(true);
    expect(app.shows("id:toolview-v11-text")).toBe(false);
    expect(app.shows("id:toolview-v14-text")).toBe(false);
  });

  test("once the plugins are gone the same results read as text under each plugin's name", async () => {
    const app = await launch();
    await app.press("id:show-uninstalled");
    for (const [index, result] of [...RENEWALS, ...EQUITY].entries()) {
      const key = PILOT_KEYS[index]!;
      await app.waitFor(`id:toolview-${key}-plain`);
      expect(app.shows(`id:toolview-${key}-text`)).toBe(true);
      // A selector's `text:` does not take every character a result can hold; the screen's texts do.
      expect(app.texts()).toContain(textOf(result));
      expect(app.shows(`id:a2ui-${key}-leaf`)).toBe(false);
      expect(app.shows(`id:a2ui-${key}-leaf-fallback`)).toBe(false);
    }
    expect(app.shows("id:toolview-v1-plain >> text:Contract renewals")).toBe(true);
    expect(app.shows(`id:toolview-v${RENEWALS.length + 1}-plain >> text:A股财报核验与估值工作台`)).toBe(true);
  });
});
