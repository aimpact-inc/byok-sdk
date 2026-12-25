import { describe, expect, open, test, type App } from "nsh/test";
import { skillsTranslations } from "./skillsLabels.ts";

const LONG = "long".repeat(32);
const en = skillsTranslations.en;

async function launch(shown: string, options: { width?: number; languages?: string[] } = {}): Promise<App> {
  const app = await open("./SkillsPanel.fixture.tsx", {
    platform: "macos", width: options.width ?? 1200, height: 1400, locale: "en-US",
    localeSettings: { languages: options.languages ?? ["en-US"] },
  });
  await app.press(`id:show-${shown}`);
  return app;
}

const called = (app: App, ...calls: string[]) => app.shows(`text:calls ${JSON.stringify(calls)}`);

describe("SkillsPanel (#2562 S3, #2700)", () => {
  test("a row is the skill's name, its Bots and its status: no path, version, hash or check text (owner 2026-12-11)", async () => {
    const app = await launch("folders");
    expect(app.shows("id:skill-notes >> text:notes")).toBe(true);
    expect(app.shows("id:skill-notes >> text:/^\\/skills\\/notes$/")).toBe(false);
    expect(app.shows("id:skill-notes-status >> text:✓")).toBe(true);
    expect(app.shows("id:skill-notes-status >> text:Found")).toBe(true);
    expect(app.shows("id:skill-notes >> text:Used by no Bot yet")).toBe(true);
    expect(app.shows("id:skill-notes-details")).toBe(false);

    expect(app.shows("id:skill-review-status >> text:▲")).toBe(true);
    expect(app.shows("id:skill-review-status >> text:Folder missing")).toBe(true);
    expect(app.shows("id:skill-review >> text:path_not_found: no such folder")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("sha256:");
  });

  test("an empty library says so, and a skill that cannot be used shows in the library with its own status", async () => {
    const app = await launch("empty");
    expect(app.shows(`id:skills-library >> text:${en["skills.empty"]}`)).toBe(true);

    await app.press("id:show-unusable skill");
    expect(app.shows(`text:${en["skills.empty"]}`)).toBe(false);
    expect(app.shows("id:skill-tables-status >> text:✕")).toBe(true);
    expect(app.shows("id:skill-tables-status >> text:Can’t be used")).toBe(true);
    expect(app.shows("id:skill-tables >> text:frontmatter_invalid: bad SKILL.md")).toBe(false);
  });

  test("the status glyphs colour only the skills that cannot be used", async () => {
    const app = await launch("unusable skill");
    expect(app.accessibility("id:skill-notes-status")?.label).toContain("Found");
    expect(app.accessibility("id:skill-tables-status")?.label).toContain("Can’t be used");
    await app.press("id:show-folders");
    expect(app.accessibility("id:skill-review-status")?.label).toContain("Folder missing");
  });

  test("the first read shows as loading, and its failure leaves only Reload", async () => {
    const app = await launch("loading");
    expect(app.shows("text:Loading skills…")).toBe(true);
    expect(app.enabled("id:skills-reload")).toBe(false);
    expect(app.enabled("id:skills-add")).toBe(false);

    await app.press("id:show-first read failed");
    expect(app.shows("text:Loading skills…")).toBe(false);
    expect(app.shows("id:skills-error >> text:The operation failed.")).toBe(true);
    expect(app.enabled("id:skills-add")).toBe(false);
    await app.press("id:skills-reload");
    expect(called(app, "reload")).toBe(true);
  });

  test("Add folder only calls back", async () => {
    const app = await launch("folders");
    await app.press("id:skills-add");
    expect(called(app, "add")).toBe(true);
  });

  test("Locate shows only on a skill that no longer verifies, names its skill, and calls back (#2704)", async () => {
    const app = await launch("folders");
    expect(app.shows("id:skill-notes-locate")).toBe(false);
    expect(app.accessibility("id:skill-review-locate")?.label).toBe("Locate the folder of review");
    await app.press("id:skill-review-locate");
    expect(called(app, "locate review")).toBe(true);
    await app.press("id:show-broken kinds");
    // An invalid folder can be pointed elsewhere too.
    expect(app.shows("id:skill-review-locate")).toBe(true);
    expect(app.shows("id:skill-tables-locate")).toBe(true);
    await app.press("id:show-locating");
    expect(app.enabled("id:skill-review-locate")).toBe(false);
    expect(app.enabled("id:skills-add")).toBe(false);
    expect(app.enabled("id:skill-review-remove")).toBe(false);
  });

  test("a skill's row names the Bots that use it", async () => {
    const app = await launch("folders");
    const usage = "Used by Writer, Editor";
    expect(app.shows(`id:skill-review >> text:${usage}`)).toBe(true);
  });

  test("the running action's button is busy, and every action is disabled", async () => {
    const app = await launch("folders");
    const cases = [["adding", "skills-add"], ["reloading", "skills-reload"]] as const;
    for (const [shown, running] of cases) {
      await app.press(`id:show-${shown}`);
      for (const id of ["skills-add", "skills-reload"]) {
        expect(app.enabled(`id:${id}`)).toBe(false);
        expect(app.accessibility(`id:${id}`)?.busy).toBe(id === running);
      }
    }
  });

  test("an error text or a refusal shows above the library", async () => {
    const app = await launch("folders");
    const cases = [
      ["error", "The operation failed."],
      ["in use", "Writer, Editor still use this skill."],
      ["conflict", en["skills.refusal.skill_library_revision_conflict"]],
      ["failed check", "The skill didn’t pass the check."],
    ] as const;
    for (const [shown, text] of cases) {
      await app.press(`id:show-${shown}`);
      expect(app.accessibility("id:skills-error")?.role).toBe("alert");
      expect(app.shows(`id:skills-error >> text:${text}`)).toBe(true);
      expect(app.shows("id:skill-notes")).toBe(true);
      expect(app.enabled("id:skills-reload")).toBe(true);
    }
  });

  test("one line names the AIs that can't use Bot skills, whatever their names, and none that can", async () => {
    const app = await launch("loading");
    expect(app.shows("text:Claude Code can’t use these skills yet.")).toBe(true);
    expect(app.shows("text:Other agent")).toBe(false);
  });

  test("Remove names the row's entry, and the dialog shows the entry it was opened with, not the later row", async () => {
    const app = await launch("folders");
    await app.press("id:skill-review-remove");
    expect(called(app, "remove review")).toBe(true);

    await app.press("id:show-removing changed entry");
    await app.waitFor("id:skills-remove-dialog");
    expect(app.shows("id:skills-remove-entry >> text:review")).toBe(true);
    expect(app.shows("id:skills-remove-entry-status >> text:Folder missing")).toBe(true);
    expect(app.shows("id:skills-remove-entry-status >> text:Can’t be used")).toBe(false);
    expect(app.shows("id:skill-review-status >> text:Can’t be used")).toBe(true);
    // The dialog shows the entry alone: no Remove and no Technical details of its own.
    expect(app.shows("id:skills-remove-entry-remove")).toBe(false);
    expect(app.shows("id:skills-remove-entry-details")).toBe(false);
    await app.press("id:skills-remove-keep");
    await app.press("id:skills-remove-confirm");
    expect(called(app, "remove review", "keep", "confirm remove")).toBe(true);
  });

  test("an add draft names the picked folder, not its path, and Add folder waits for it", async () => {
    const app = await launch("add draft");
    expect(app.shows("id:skills-add-draft >> text:Folder “new”")).toBe(true);
    expect(app.shows("id:skills-add-draft >> text:/^\\/skills\\/new$/")).toBe(false);
    expect(app.value("id:skills-add-id")).toBe("new");
    expect(app.enabled("id:skills-add")).toBe(false);
    await app.press("id:skills-add-confirm");
    await app.press("id:skills-add-cancel");
    expect(called(app, "confirm add", "cancel add")).toBe(true);
  });

  test("long ids and messages stay inside the page", async () => {
    const app = await launch("long", { width: 560 });
    const right = (selector: string) => {
      const box = app.layout(selector);
      expect(box === null).toBe(false);
      return box!.x + box!.width;
    };
    const edge = right("id:settings-skills-card");
    expect(edge).toBeLessThanOrEqual(560);
    const row = `id:skill-${LONG}`;
    for (const selector of [
      `${row} >> text:${LONG}`,
      `${row}-status`,
      "id:skills-error",
    ]) {
      expect(right(selector)).toBeLessThanOrEqual(edge);
    }
  });

  test("the Chinese labels show, and each language has the same arguments", async () => {
    const app = await launch("folders", { languages: ["zh-Hans"] });
    expect(app.shows("text:添加文件夹…")).toBe(true);
    await app.setLocaleSettings({ languages: ["zh-Hant"] });
    await app.waitFor("text:新增資料夾…");

    const argumentsIn = (text: string) => [...text.matchAll(/%\{([^}]+)\}/g)].map((match) => match[1]).sort();
    const { en: english, ...others } = skillsTranslations;
    for (const labels of Object.values(others)) {
      for (const [key, text] of Object.entries(labels)) {
        expect(argumentsIn(text)).toEqual(argumentsIn(english[key as keyof typeof english]));
      }
    }
  });
});
