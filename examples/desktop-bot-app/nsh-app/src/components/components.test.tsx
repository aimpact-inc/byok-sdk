import { describe, expect, open, test, type App } from "nsh/test";
import nshConfig from "../../nsh.json";
import trayIcon from "../../assets/tray/tray.png";
import brand from "../../../brand.config.ts";
import type { BoardView } from "../../../src/host/conversation/types.ts";
import type { BotView, ConversationItem } from "../../../src/host/conversation/view.ts";
import type { GroupSummary, GroupView, TopicSummary, TopicView } from "../../../src/host/groups/view.ts";
import type { ThreadSummary } from "../../../src/host/threads/project.ts";
import { artifactsOf, mainId, mainSummary } from "../features/threads/testkit.ts";
import { botAvatar, validateBrandAvatars } from "./bot-avatar.tsx";
import { serifClass } from "../ui/fonts.ts";

const tailwindFonts = nshConfig.tailwind.fontFamily as Record<string, string | undefined>;
const CONFIGURED_UI_HANS = tailwindFonts["ui-hans"]!;
const CONFIGURED_UI_HANT = tailwindFonts["ui-hant"]!;

describe("app components on the kit", () => {
  test("the Host status pairs a glyph in the state's tone with muted words", async () => {
    const app = await open("./components.fixture.tsx", { platform: "macos", width: 1000, height: 600, colorScheme: "light" });
    const cases = [
      ["id:host-starting", "◐", "Starting"],
      ["id:host-running", "●", "Running (2 active)"],
      ["id:host-idle", "●", "Running"],
      ["id:host-restarting", "↻", "Restarting (2s)"],
      ["id:host-stopped", "■", "Stopped"],
      ["id:host-failed", "▲", "Failed"],
      ["id:host-offline", "■", "Offline"],
    ] as const;
    for (const [selector, glyph, label] of cases) {
      expect(app.shows(`${selector} >> text:${glyph}`)).toBe(true);
      expect(app.shows(`${selector} >> text:${label}`)).toBe(true);
      expect(app.accessibility(selector)?.label).toBe(label);
    }
    // A quiet line, no pill: running's glyph takes the success tone and failed's the destructive one; the words stay muted.
    expect(app.viewStyle("id:host-running")?.backgroundColor ?? null).toBeNull();
    expect(app.spanStyle("id:host-running >> text:●").color).not.toBe(app.spanStyle("id:host-failed >> text:▲").color);
    expect(app.spanStyle("id:host-running >> text:Running (2 active)").color).toBe(app.spanStyle("id:host-failed >> text:Failed").color);
  });

  test("inert Markdown has no image and no link to press, and Progress is a labelled progress bar with its value in words", async () => {
    const app = await open("./components.fixture.tsx", { platform: "macos", width: 1000, height: 900, colorScheme: "light" });
    expect(app.texts().join("\n")).toContain("Raw <b>tag</b>");
    expect(app.texts()).toContain("Chart chart alt here");
    await expect(app.press("id:inert-markdown >> text:docs")).rejects.toMatchObject({ code: "ERR_NSH_TEST_NOT_FOUND" });
    expect(app.openedUrls()).toEqual([]);
    expect(app.accessibility("id:determinate")?.role).toBe("progressbar");
    expect(app.accessibility("id:determinate")?.label).toBe("Upload");
    expect(app.accessibility("id:determinate")?.value).toBe("40%");
    expect(app.accessibility("id:indeterminate")?.role).toBe("progressbar");
    expect(app.accessibility("id:indeterminate")?.label).toBe("Connect");
    expect(app.accessibility("id:indeterminate")?.value).toBe("Waiting");
  });

  test("the user bubble is the clay-tinted bubble-user surface, the Bot's the muted one, and LinkText uses the link token", async () => {
    const app = await open("./components.fixture.tsx", { platform: "macos", width: 1000, height: 600, colorScheme: "dark" });
    const tokens = JSON.parse(app.texts().find((text) => text.startsWith('{"bubbleUser"'))!) as Record<string, string>;
    expect(app.viewStyle("id:user-bubble")?.backgroundColor).toBe(tokens.bubbleUser);
    expect(app.spanStyle("id:user-bubble >> text:User message").color).toBe(tokens.bubbleUserForeground);
    expect(app.viewStyle("id:bot-bubble")?.backgroundColor).toBe(tokens.muted);
    expect(app.spanStyle("id:link-text >> text:Docs").color).toBe(tokens.link);
  });

  test("sets plain Markdown in the root's UI type for the app language, its Chinese sans after Geist, on every OS (uiFont)", async () => {
    for (const platform of ["windows", "macos"] as const) {
      const app = await open("./components.fixture.tsx", { platform, width: 1000, height: 600, colorScheme: "light" });
      expect(app.spanStyle("id:cjk-markdown >> text:中文测试").fontFamily).toBe(CONFIGURED_UI_HANS);

      await app.setLocaleSettings({ languages: ["zh-HK"] });
      expect(app.spanStyle("id:cjk-markdown >> text:中文测试").fontFamily).toBe(CONFIGURED_UI_HANT);

      await app.setLocaleSettings({ languages: ["zh-CN"] });
      expect(app.spanStyle("id:cjk-markdown >> text:中文测试").fontFamily).toBe(CONFIGURED_UI_HANS);
    }
  });

  test("sets the Bot's replies in the UI sans at the reading size, never the serif (owner 2026-12-12)", async () => {
    for (const platform of ["windows", "macos"] as const) {
      const app = await open("./components.fixture.tsx", { platform, width: 1000, height: 600, colorScheme: "light" });
      const style = app.spanStyle("id:reading-markdown >> text:回复正文");
      expect(style.fontFamily).toBe(CONFIGURED_UI_HANS);
      expect(style.fontSize).toBe(15);

      await app.setLocaleSettings({ languages: ["zh-HK"] });
      expect(app.spanStyle("id:reading-markdown >> text:回复正文").fontFamily).toBe(CONFIGURED_UI_HANT);
    }

    expect(serifClass(null)).toBe("");
    expect(serifClass(["Source Serif 4"] as never)).toBe("font-serif");
  });

  test("botAvatar resolves brand avatars by preset, falls back to initials, and startup rejects unknown preset keys (#2983)", async () => {
    const roles = [{ id: "writer" }, { id: "researcher" }] as const;
    expect(() => validateBrandAvatars(roles, undefined)).not.toThrow();
    expect(() => validateBrandAvatars(roles, {})).not.toThrow();
    expect(() => validateBrandAvatars(roles, { writer: trayIcon })).not.toThrow();
    expect(() => validateBrandAvatars(roles, { missing: trayIcon })).toThrow(/Unknown role preset: missing/);

    expect(botAvatar({ name: "Writer", preset: "writer" }, { writer: trayIcon })).toEqual({ name: "Writer", src: trayIcon });
    expect(botAvatar({ name: "Chief Editor", preset: "writer" }, { writer: trayIcon })).toEqual({ name: "Chief Editor", src: trayIcon });
    expect(botAvatar({ name: "Researcher", preset: "researcher" }, { writer: trayIcon })).toEqual({ name: "Researcher" });
    expect(botAvatar({ name: "Custom Helper" }, { writer: trayIcon })).toEqual({ name: "Custom Helper" });
    expect(botAvatar({ name: "Writer", preset: "writer" }, undefined)).toEqual({ name: "Writer" });
    expect(botAvatar({ name: "Proto", preset: "toString" }, { writer: trayIcon })).toEqual({ name: "Proto" });

    // An unknown preset key in brand/ui.ts avatars fails startup before the first frame.
    await expect(
      open("./invalidBrandAvatars.fixture.tsx", { platform: "macos", width: 800, height: 600 }),
    ).rejects.toThrow(/Unknown role preset: unknown-preset/);
  });

  test("every Bot surface shows the brand avatar for preset Bots before and after rename and restart, and falls back to initials (#2983)", async () => {
    const FIRST_ROLE_ID = brand.roles[0]!.id;
    const UNMAPPED_ROLE_ID = brand.roles[1]?.id ?? `${FIRST_ROLE_ID}-unmapped`;
    const MODELS = [{ id: "claude", label: "Claude Code", runtime: "claude", mcpToolsets: true, skills: true, keyProfile: false, resources: true }];
    let writerBot: BotView = {
      id: "w",
      name: "Writer",
      role: "Writes",
      persona: "Short.",
      model: "claude",
      preset: FIRST_ROLE_ID,
      archived: false,
      state: "idle",
      pendingApprovals: 0,
      mainThreadId: mainId("w"),
    };
    const customBot: BotView = {
      id: "c",
      name: "Custom Helper",
      role: "Helps",
      persona: "Direct.",
      model: "claude",
      archived: false,
      state: "idle",
      pendingApprovals: 0,
      mainThreadId: mainId("c"),
    };
    const researcherBot: BotView = {
      id: "r",
      name: "Research Lead",
      role: "Researches",
      persona: "Thorough.",
      model: "claude",
      preset: UNMAPPED_ROLE_ID,
      archived: false,
      state: "idle",
      pendingApprovals: 0,
      mainThreadId: mainId("r"),
    };
    const THREAD_W: ThreadSummary = {
      id: "delegation:dw",
      botId: "w",
      origin: "delegation",
      title: "Draft memo",
      from: "c",
      state: "open",
      status: "working",
      approvals: [],
      at: 3,
    };
    const THREAD_C: ThreadSummary = {
      id: "delegation:dc",
      botId: "c",
      origin: "delegation",
      title: "Review checklist",
      from: "w",
      state: "open",
      status: "working",
      approvals: [],
      at: 2,
    };
    const GROUP: GroupSummary = { id: "group-1", name: "Hive", announcement: "", topics: 1, at: Date.now(), unread: false };
    const TOPIC: TopicSummary = {
      id: "topic-1", title: "Launch", tags: [], pinned: false, archived: false, created: Date.now() - 30_000, at: Date.now() - 5_000,
      latest: { from: "r", text: "Sources verified." }, bots: ["w", "c", "r"], status: "ready_for_review", budget: null, replies: 3, unread: false, toMain: false,
    };
    const calls: { method: string; params: any }[] = [];

    const makeModules = () => ({
      "byok-nsh-adapter": {
        "ByokShell.start": { started: true, alreadyStarted: false, state: { state: "running", pid: 1, activeWork: 0 } },
        "ByokShell.call": (method: string, params: any) => {
          calls.push({ method, params });
          if (method === "keys.list" || method === "activity.cards" || method === "routine.list") return [];
          if (method === "connect.view") return { account: null, inboundMcp: null };
          if (method === "group.list") return [GROUP];
          if (method === "group.view") {
            const view: GroupView = { group: GROUP, topics: [TOPIC], bots: [], mainBotId: "w" };
            return view;
          }
          if (method === "group.topic") {
            const view: TopicView = {
              topic: { ...TOPIC, groupId: GROUP.id, groupName: GROUP.name },
              items: [
                { kind: "reply", id: "m-w", botId: "w", text: "Draft is ready.", at: Date.now() - 20_000 },
                { kind: "reply", id: "m-c", botId: "c", text: "Checking now.", at: Date.now() - 10_000 },
                { kind: "reply", id: "m-r", botId: "r", text: "Sources verified.", at: Date.now() - 5_000 },
              ],
              workers: [],
              mainBotId: "w",
              decisions: [],
              lastSeenAt: null,
            };
            return view;
          }
          if (method === "bot.save") {
            if (params.id === writerBot.id) {
              // Matches HostStore.saveBot: omitting preset preserves the stored preset across renames.
              writerBot = {
                ...writerBot,
                name: params.name,
                role: params.role,
                persona: params.persona,
                model: params.model,
                ...(params.preset === undefined ? {} : { preset: params.preset }),
              };
            }
            return null;
          }
          if (method === "board.view") {
            const bots = [writerBot, customBot, researcherBot];
            const base: BoardView = {
              bots,
              roles: brand.roles,
              models: MODELS,
              groups: [{ status: "working", threads: [THREAD_W, THREAD_C], total: 2 }],
              needsYou: 0,
              topicNeedsYou: [],
              busy: false,
              deviceName: "Studio Mac",
            };
            if (params?.botId === null || params?.botId === undefined) return base;
            const thread = mainSummary(params.botId);
            const items: readonly ConversationItem[] = params.botId === "c"
              ? [
                  { kind: "threads", key: "sc", folded: false, threads: [THREAD_W, THREAD_C] },
                ]
              : [];
            return {
              ...base,
              bot: { botId: params.botId, groups: [{ status: "idle", threads: [thread], total: 1 }] },
              thread: { botId: params.botId, threadId: thread.id, thread, items, artifacts: artifactsOf(items), cancellable: [], forwardTargets: [] },
            };
          }
          if (method === "bot.library") return { botId: params?.botId, threads: [] };
          if (method === "bot.memory") return { resident: null, notes: null, lastDream: null, nextDream: null };
          if (method === "bot.autonomy") return { autonomy: "observe", suggested: [] };
          if (method === "settings.device") {
            return {
              paired: true, deviceId: "dev-1", lifecycle: { phase: "running", connection: "open" },
              activeTaskCount: 0, pendingTerminalCommits: 0,
              runtimes: [{ id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true }],
              clockSkew: { status: "unknown", reason: "not-observed" },
              doctor: { generatedAt: "2026-12-01T00:00:00.000Z", worst: "pass", checks: [] },
            };
          }
          return null;
        },
      },
    });

    /** Checks all 5 Bot surfaces: sidebar, board thread rows, delegation thread cards, Inspector Library, group topic replies. */
    async function assertSurfaces(
      app: App,
      options: { writerInitials: string; writerHasImage: boolean },
    ): Promise<void> {
      const expectAvatar = async (selector: string, initials: string, hasImage: boolean) => {
        await app.waitFor(selector);
        expect(app.layout(selector)?.width).toBeGreaterThan(0);
        if (hasImage) {
          await app.waitUntil(() => !app.shows(`${selector} >> text:${initials}`));
        } else {
          expect(app.shows(`${selector} >> text:${initials}`)).toBe(true);
        }
      };

      // 1. The overview's thread rows in the right panel (`ThreadList` with `withBot`)
      await app.waitFor("id:board-section");
      await app.keyboard.press("mod+alt+1");
      await app.waitFor("id:inspector-overview");
      await expectAvatar(`id:thread-row-${THREAD_W.id}-avatar`, options.writerInitials, options.writerHasImage);
      await expectAvatar(`id:thread-row-${THREAD_C.id}-avatar`, "CH", false);

      // 2. ShellSidebar rows
      await expectAvatar("id:conv-bot-w-avatar", options.writerInitials, options.writerHasImage);
      await expectAvatar("id:conv-bot-c-avatar", "CH", false);
      await expectAvatar("id:conv-bot-r-avatar", "RL", false);

      // 3. A group topic's replies
      await app.waitFor("id:group-row-group-1");
      await app.press("id:group-row-group-1");
      await app.press("id:topic-row-topic-1");
      await app.waitFor("id:topic-section");
      await expectAvatar("id:topic-run-m-w-avatar", options.writerInitials, options.writerHasImage);
      await expectAvatar("id:topic-run-m-c-avatar", "CH", false);
      await expectAvatar("id:topic-run-m-r-avatar", "RL", false);

      // 4. Task references in the transcript: another Bot's task leads with its avatar, the Bot's own task has none.
      await app.press("id:conv-bot-c");
      await app.waitFor("id:conv-row-sc-0");
      await expectAvatar("id:conv-row-sc-0-avatar", options.writerInitials, options.writerHasImage);
      expect(app.shows("id:conv-row-sc-1-avatar")).toBe(false);

      // 5. Inspector Library tab
      await app.keyboard.press("mod+alt+2");
      await app.waitFor(`id:inspector-library-tab >> text:${customBot.name}`);
      await expectAvatar("id:inspector-library-avatar", "CH", false);
      await app.press("id:conv-bot-w");
      await app.waitFor(`id:inspector-library-tab >> text:${writerBot.name}`);
      await expectAvatar("id:inspector-library-avatar", options.writerInitials, options.writerHasImage);
    }

    // With brand/ui.ts avatars configured: Writer shows its image on every surface, Custom & unmapped Researcher fall back to initials.
    const branded = await open("./brandAvatars.fixture.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: makeModules(),
    });
    await assertSurfaces(branded, { writerInitials: "WR", writerHasImage: true });

    // Rename Writer -> Chief Editor in BotSettingsPane: bot.save omits preset so the Host keeps preset: "writer".
    await branded.press("id:inspector-edit-bot");
    await branded.waitFor("id:bot-settings");
    await branded.clear("id:bot-settings-name");
    await branded.type("id:bot-settings-name", "Chief Editor");
    await branded.press("id:inspector-tab-settings-close");
    await branded.waitUntil(() => calls.some((call) => call.method === "bot.save"));
    const renameParams = calls.filter((call) => call.method === "bot.save").at(-1)!.params;
    expect(renameParams).toMatchObject({ id: "w", name: "Chief Editor" });
    expect("preset" in renameParams).toBe(false);
    expect(writerBot.preset).toBe(FIRST_ROLE_ID);

    // Immediately after rename (before restart): returning to All reloads board.view and every surface keeps the brand picture.
    await branded.press("id:shell-all");
    await branded.waitFor("id:conv-bot-w >> text:Chief Editor");
    await assertSurfaces(branded, { writerInitials: "CE", writerHasImage: true });

    // Reopen fresh app instance (restart): Chief Editor still shows the brand picture on every surface, not "CE" initials.
    const restarted = await open("./brandAvatars.fixture.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: makeModules(),
    });
    await assertSurfaces(restarted, { writerInitials: "CE", writerHasImage: true });

    // Failing the exact bundled brand asset URL proves all 5 surfaces bound that ImageAsset and fall back to "CE" initials.
    await restarted.failImages(trayIcon.url);
    await restarted.press("id:shell-all");
    await assertSurfaces(restarted, { writerInitials: "CE", writerHasImage: false });

    // Unbranded avatar configuration (brand/ui.ts omits avatars): even a Bot with a brand preset falls back to initials on every surface.
    const defaultBrand = await open("./brandAvatarsNone.fixture.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: makeModules(),
    });
    await assertSurfaces(defaultBrand, { writerInitials: "CE", writerHasImage: false });
  });
});
