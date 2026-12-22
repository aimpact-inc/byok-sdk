import { describe, expect, open, test, type App } from "nsh/test";

const ROUTINE_PROMPT = "List the contracts that end within 30 days.\nFor each, say who signs it and draft a \"renew?\" note.";
/** Words that must never reach the person: IDs, digests and schema terms. Error codes are caught as snake_case words. */
const TECHNICAL = ["local.creator", "com.aimpact", "sha256", "digest", "capability", "manifest", "schema", "toolset"];

async function launch(shown: string, options: { languages?: string[] } = {}): Promise<App> {
  const app = await open("./PluginsPanel.fixture.tsx", {
    platform: "macos", width: 1200, height: 1600, locale: "en-US",
    localeSettings: { languages: options.languages ?? ["en-US"] },
  });
  await app.press(`id:show-${shown}`);
  return app;
}

const called = (app: App, ...calls: string[]) => app.shows(`text:calls ${JSON.stringify(calls)}`);
const visible = (app: App) => app.texts().filter((text) => !text.startsWith("calls ")).join("\n");
const noTechnicalWords = (app: App) => {
  const text = visible(app).toLowerCase();
  for (const word of TECHNICAL) expect(text).not.toContain(word);
  expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
};

describe("Plugins install card (#3411)", () => {
  test("says each consequence in one plain sentence, shows the run's request as written, and folds the rest in Details", async () => {
    const app = await launch("install card");
    expect(app.shows("id:plugins-card >> text:Install Contract renewals?")).toBe(true);
    expect(app.shows("id:plugins-card >> text:Not from the official plugin list. No one has checked it.")).toBe(true);
    const sentences = [
      "It reads your data on contracts.example.com.",
      "It asks you each time before “Renew contract”.",
      "It needs you to sign in to contracts.example.com.",
      "It needs a key you enter: Contracts API key.",
    ];
    sentences.forEach((sentence, index) => {
      expect(app.shows(`id:plugins-card-consequence-${index} >> text:${sentence}`)).toBe(true);
    });
    expect(app.shows("id:plugins-card-consequence-4 >> text:/^It comes with a run, “Renewal check”, that stays off for now: .+\\.$/")).toBe(true);
    expect(app.texts()).toContain(ROUTINE_PROMPT);
    expect(app.accessibility("id:plugins-card-consequence-4-prompt")?.label).toBe("What the run asks");

    // Versions, the list of hosts, Skills and places in the app wait under Details.
    for (const id of ["plugins-card-version", "plugins-card-hosts", "plugins-card-skills", "plugins-card-slots"]) {
      expect(app.shows(`id:${id}`)).toBe(false);
    }
    expect(visible(app)).not.toContain("1.2.0");
    await app.press("id:plugins-card-details-toggle");
    expect(app.shows("id:plugins-card-version >> text:Version 1.2.0")).toBe(true);
    expect(app.shows("id:plugins-card-hosts >> text:Connects to contracts.example.com")).toBe(true);
    expect(app.shows("id:plugins-card-skills >> text:Skills: Summarize contract")).toBe(true);
    expect(app.shows("id:plugins-card-slots >> text:Shows in the app: Contract panel")).toBe(true);
    noTechnicalWords(app);
  });

  test("asks which Bots may use its tools, and Install and Cancel only call back", async () => {
    const app = await launch("install card");
    expect(app.accessibility("id:plugins-card-bot-b1")?.checked).toBe("true");
    expect(app.accessibility("id:plugins-card-bot-b2")?.checked).toBe("false");
    await app.press("id:plugins-card-bot-b2");
    await app.press("id:plugins-card-confirm");
    await app.press("id:plugins-card-cancel");
    expect(called(app, "bot b2 true", "approve", "cancel card")).toBe(true);
  });

  test("an update says only what changed, from the official list, with both versions under Details", async () => {
    const app = await launch("update card");
    expect(app.shows("id:plugins-card >> text:Update Team calendar?")).toBe(true);
    expect(app.shows("id:plugins-card >> text:What changes")).toBe(true);
    expect(app.shows("id:plugins-card >> text:From the official plugin list.")).toBe(true);
    expect(app.shows("id:plugins-card-consequence-0 >> text:It is now signed by someone else.")).toBe(true);
    expect(app.shows("id:plugins-card-consequence-1 >> text:It reads your data on calendar.example.com.")).toBe(true);
    expect(app.shows("id:plugins-card-consequence-2 >> text:It uses your existing sign-in to calendar.example.com.")).toBe(true);
    expect(app.shows("id:plugins-card-consequence-3 >> text:Something else it may do changed. Details lists it.")).toBe(true);
    // It has no tools a Bot calls, so it asks for no Bots.
    expect(app.shows("id:plugins-card-bots")).toBe(false);
    expect(app.accessibility("id:plugins-card-confirm")?.name).toBe("Update");
    await app.press("id:plugins-card-details-toggle");
    expect(app.shows("id:plugins-card-version >> text:Version 2.0.0 → 2.1.0")).toBe(true);
    expect(app.shows("id:plugins-card-hosts >> text:Connects to calendar.example.com and files.example.com")).toBe(true);
    noTechnicalWords(app);
  });

  test("a plugin that cannot be installed says why and cannot be approved", async () => {
    const app = await launch("blocked card");
    expect(app.shows("id:plugins-card-blocked >> text:It can’t be installed: it uses a name another plugin or the app already uses.")).toBe(true);
    expect(app.enabled("id:plugins-card-confirm")).toBe(false);
    expect(app.shows("id:plugins-card-bots")).toBe(false);
    noTechnicalWords(app);
  });

  test("turning a plugin back on shows its card; a plugin that only partly runs says so", async () => {
    const app = await launch("turn on card");
    expect(app.shows("id:plugins-card >> text:Turn on Meeting notes?")).toBe(true);
    expect(app.shows("id:plugins-card >> text:It doesn’t read your data or act for you.")).toBe(true);
    expect(app.shows("id:plugins-card >> text:Part of it can’t run on this computer. The rest works.")).toBe(true);
    expect(app.accessibility("id:plugins-card-confirm")?.name).toBe("Turn on");
  });

  test("a refusal while the card is open shows in the card, in plain words", async () => {
    const app = await launch("install not saved");
    expect(app.shows("id:plugins-card-error >> text:Couldn’t save this change, so nothing changed.")).toBe(true);
    expect(app.shows("id:plugins-error")).toBe(false);
    noTechnicalWords(app);
  });

  test("the card reads in Chinese too", async () => {
    const app = await launch("install card", { languages: ["zh-Hans"] });
    expect(app.shows("id:plugins-card >> text:要安装 Contract renewals 吗？")).toBe(true);
    expect(app.shows("id:plugins-card-consequence-0 >> text:它会读取你在 contracts.example.com 上的数据。")).toBe(true);
    expect(app.texts()).toContain(ROUTINE_PROMPT);
  });
});

describe("Settings › Plugins (#3411)", () => {
  test("each installed plugin shows its name, state and what needs attention, never its ID or version", async () => {
    const app = await launch("list");
    expect(app.shows("id:plugin-local.creator.renewals >> text:Contract renewals")).toBe(true);
    expect(app.shows("id:plugin-local.creator.renewals-status >> text:On")).toBe(true);
    expect(app.shows("id:plugin-local.creator.renewals >> text:Used by Writer and Editor")).toBe(true);
    expect(app.shows("id:plugin-com.aimpact.calendar-official >> text:Official")).toBe(true);
    expect(app.shows("id:plugin-com.aimpact.calendar-status >> text:Partly on")).toBe(true);
    expect(app.shows("id:plugin-com.aimpact.calendar >> text:Needs you to sign in to its service")).toBe(true);
    expect(app.shows("id:plugin-local.creator.notes-status >> text:Off")).toBe(true);
    expect(app.shows("id:plugin-local.creator.broken-status >> text:Can’t be used")).toBe(true);
    expect(visible(app)).not.toContain("1.2.0");
    noTechnicalWords(app);
  });

  test("the actions follow the plugin's state and only call back", async () => {
    const app = await launch("list");
    // In use: Update and Turn off. Off: Turn on. Unavailable: Update. Every plugin can be removed.
    expect(app.shows("id:plugin-local.creator.renewals-on")).toBe(false);
    expect(app.shows("id:plugin-local.creator.notes-off")).toBe(false);
    expect(app.shows("id:plugin-local.creator.notes-update")).toBe(false);
    expect(app.shows("id:plugin-local.creator.broken-off")).toBe(false);
    expect(app.shows("id:plugin-local.creator.broken-on")).toBe(false);
    expect(app.accessibility("id:plugin-local.creator.renewals-off")?.label).toBe("Turn off Contract renewals");
    await app.press("id:plugin-local.creator.renewals-update");
    await app.press("id:plugin-local.creator.renewals-off");
    await app.press("id:plugin-local.creator.notes-on");
    await app.press("id:plugin-local.creator.broken-update");
    await app.press("id:plugin-local.creator.broken-remove");
    await app.press("id:plugins-install-folder");
    expect(called(
      app,
      "update local.creator.renewals", "off local.creator.renewals", "on local.creator.notes", "update local.creator.broken",
      "remove local.creator.broken", "install folder",
    )).toBe(true);
  });

  test("a plugin shipped with the app is offered once and says when it is installed", async () => {
    const app = await launch("empty");
    expect(app.shows("id:plugins-installed >> text:No plugins installed yet")).toBe(true);
    await app.press("id:plugin-shipped-team-calendar-install");
    expect(called(app, "install team-calendar")).toBe(true);
    await app.press("id:show-list");
    expect(app.shows("id:plugin-shipped-contract-renewals-install")).toBe(false);
    expect(app.shows("id:plugin-shipped-contract-renewals >> text:Installed")).toBe(true);
  });

  test("a write no one could confirm says so, can be checked again, and the service's answer shows as written", async () => {
    const app = await launch("list");
    const unknown = "id:plugin-write-0b6e1f3a-1111-4c55-8a51-1f1f1f1f1f1f";
    const sending = "id:plugin-write-0b6e1f3a-2222-4c55-8a51-1f1f1f1f1f1f";
    const answered = "id:plugin-write-0b6e1f3a-3333-4c55-8a51-1f1f1f1f1f1f";
    expect(app.shows(`${unknown} >> text:We couldn’t confirm whether “Renew Acme contract” finished. It won’t be sent again.`)).toBe(true);
    expect(app.shows(`${unknown} >> text:From Contract renewals`)).toBe(true);
    // A write still on its way has no action yet.
    expect(app.shows(`${sending}-check`)).toBe(false);
    expect(app.shows(`${sending}-dismiss`)).toBe(false);
    // An answered write only needs reading; it is never checked or sent again.
    expect(app.shows(`${answered}-check`)).toBe(false);
    expect(app.shows(`${answered}-answer >> text:Reminder sent to Dana at 09:14.`)).toBe(true);
    expect(app.shows(`${answered} >> text:From a removed plugin`)).toBe(true);
    await app.press(`${unknown}-check`);
    await app.press(`${answered}-dismiss`);
    expect(called(app, "check Renew Acme contract", "dismiss Send reminder")).toBe(true);
  });

  test("a turn-off that could not be saved tells the person it may come back after a restart", async () => {
    const app = await launch("off not saved");
    expect(app.accessibility("id:plugins-error")?.role).toBe("alert");
    expect(app.shows("id:plugins-error >> text:Couldn’t save this change. The plugin is off for now, but it may be back after the app restarts.")).toBe(true);
    await app.press("id:show-not a plugin");
    expect(app.shows("id:plugins-error >> text:This isn’t a plugin, or its files can’t be read.")).toBe(true);
    noTechnicalWords(app);
  });

  test("Remove asks whether to delete the plugin's keys and records too", async () => {
    const app = await launch("removing");
    expect(app.shows("id:plugins-remove-dialog >> text:Remove Contract renewals?")).toBe(true);
    expect(app.shows("id:plugins-remove-dialog >> text:Its tools, skills and places in the app go away. Your conversations stay.")).toBe(true);
    expect(app.accessibility("id:plugins-remove-data")?.checked).toBe("false");
    await app.press("id:plugins-remove-data");
    await app.press("id:plugins-remove-confirm");
    await app.press("id:plugins-remove-keep");
    expect(called(app, "delete data true", "confirm remove", "keep")).toBe(true);

    const ticked = await launch("removing with data");
    expect(ticked.accessibility("id:plugins-remove-data")?.checked).toBe("true");
    await ticked.press("id:show-keys kept");
    expect(ticked.shows("id:plugins-remove-error >> text:Couldn’t delete its keys, so the plugin is still installed.")).toBe(true);
    await ticked.press("id:show-keys deleted");
    expect(ticked.shows("id:plugins-remove-error >> text:Its keys were deleted, but the plugin couldn’t be removed. Try again.")).toBe(true);
  });

  test("two keys with the same name show their hosts, in the row and to a screen reader (#3419)", async () => {
    const app = await launch("same-name keys");
    const [stored, missing] = [`plugin-key-${"a".repeat(64)}`, `plugin-key-${"b".repeat(64)}`];
    expect(app.shows(`id:${stored} >> text:Contracts API key · contracts.example.com`)).toBe(true);
    expect(app.shows(`id:${missing} >> text:Contracts API key · archive.example.com`)).toBe(true);
    expect(app.accessibility(`id:${missing}-enter`)?.label).toBe("Enter Contracts API key · archive.example.com for Contract renewals");
    expect(app.accessibility(`id:${stored}-remove`)?.label).toBe("Remove Contracts API key · contracts.example.com from Contract renewals");
  });

  test("while an action runs its button is busy and every action waits", async () => {
    const app = await launch("updating");
    expect(app.accessibility("id:plugin-local.creator.renewals-update")?.busy).toBe(true);
    for (const id of ["plugin-local.creator.renewals-off", "plugin-local.creator.notes-on", "plugins-install-folder", "plugin-write-0b6e1f3a-1111-4c55-8a51-1f1f1f1f1f1f-check"]) {
      expect(app.enabled(`id:${id}`)).toBe(false);
    }
  });

  test("a damaged record says nothing can change, and every action is off", async () => {
    const app = await launch("damaged");
    expect(app.shows("id:plugins-damaged")).toBe(true);
    expect(app.enabled("id:plugins-install-folder")).toBe(false);
    expect(app.enabled("id:plugin-shipped-contract-renewals-install")).toBe(false);
  });

  test("a draft a conversation asked to install shows by its name, and Install or Update only call back (#3412)", async () => {
    const app = await launch("drafts");
    const forecast = "id:plugin-draft-6a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const renewals = "id:plugin-draft-7b2e3d4c-5f6a-4b7c-9d8e-0f1a2b3c4d5e";
    expect(app.shows("id:plugins-drafts >> text:From your conversations")).toBe(true);
    expect(app.shows(`${forecast} >> text:Sales forecast`)).toBe(true);
    expect(app.accessibility(`${forecast}-install`)?.label).toBe("Install Sales forecast");
    expect(app.shows(`${forecast}-update`)).toBe(false);
    // A newer version of an installed draft updates it, as the installed plugin's Update does.
    expect(app.accessibility(`${renewals}-update`)?.label).toBe("Update Contract renewals");
    expect(app.shows(`${renewals}-install`)).toBe(false);
    expect(visible(app)).not.toContain("0.1.0");
    noTechnicalWords(app);
    await app.press(`${forecast}-install`);
    await app.press(`${renewals}-update`);
    expect(called(app, "install draft Sales forecast", "update draft Contract renewals")).toBe(true);

    // No draft, no section.
    await app.press("id:show-list");
    expect(app.shows("id:plugins-drafts")).toBe(false);
  });

  test("while a draft's card opens its button is busy, and a draft whose place is taken says what to do", async () => {
    const app = await launch("installing draft");
    expect(app.accessibility("id:plugin-draft-6a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d-install")?.busy).toBe(true);
    expect(app.enabled("id:plugin-draft-7b2e3d4c-5f6a-4b7c-9d8e-0f1a2b3c4d5e-update")).toBe(false);
    await app.press("id:show-draft taken");
    expect(app.shows("id:plugins-error >> text:A different plugin is already installed in its place. Ask in your conversation to make this one as a separate plugin, then install it.")).toBe(true);
    noTechnicalWords(app);

    const chinese = await launch("draft taken", { languages: ["zh-Hans"] });
    expect(chinese.shows("id:plugins-drafts >> text:来自你的对话")).toBe(true);
    expect(chinese.shows("id:plugins-error >> text:已安装的另一个插件占用了它的位置。请在对话中把它做成一个单独的插件，然后再安装。")).toBe(true);
  });

  test("the first read shows as loading, and an Update with nothing new says it is up to date", async () => {
    const app = await launch("loading");
    expect(app.shows("text:Loading plugins…")).toBe(true);
    expect(app.enabled("id:plugins-install-folder")).toBe(false);
    await app.press("id:show-up to date");
    expect(app.shows("id:plugins-notice >> text:Contract renewals is up to date.")).toBe(true);
  });
});
