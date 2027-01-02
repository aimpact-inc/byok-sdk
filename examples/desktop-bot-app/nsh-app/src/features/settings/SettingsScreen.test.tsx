import { describe, expect, open, test } from "nsh/test";
import brand, { rolePreset } from "../../../../brand.config.ts";
import type { ToolsetRegistryView } from "../../../../src/bridge/domains/settings.ts";
import type { DeviceView, DreamingSetting, BrainView } from "../../../../src/host/settings/types.ts";
import {
  brainStatus,
  brainStatusMeta,
  brainStatusNeedsAttention,

} from "./runtimeStatus.ts";
import { skillsTranslations } from "./skillsLabels.ts";
import { shelfColumns } from "./ToolsCatalog.tsx";
import { lookup } from "../../i18n.ts";
import { AUTO_UPDATE_FIRST_MS, IDLE_INSTALL_MS } from "../../store.ts";

const FIRST_ROLE = brand.roles[0]!;
const FIRST_PRESET_HANS = rolePreset(FIRST_ROLE.id, "zh-Hans");

const SNAPSHOT_AT = "2026-12-01T08:30:00.000Z";
const ASIDE_AT = "2026-11-30T18:00:00.000Z";

type Call = { method: string; params: any };

// Two Pi keys profiles: the Dreaming list shows them as Pi's models, under Pi (#2992).
const MODELS = [
  { id: "m1", label: "Model One", brain: "pi", keyProfile: true },
  { id: "m2", label: "Model Two", brain: "pi", keyProfile: true },
];
const RETURNING_BOT = {
  id: "bot-1",
  name: "Writer",
  role: "Writes",
  persona: "Short.",
  model: "m1",
  archived: false,
  state: "idle",
  pendingApprovals: 0,
  mainThreadId: "main:bot-1",
};

const DEVICE: DeviceView = {
  paired: true,
  deviceId: "dev-1",
  lifecycle: { phase: "running", connection: "open" },
  activeTaskCount: 2,
  pendingTerminalCommits: 0,
  brains: [
    { id: "pi", present: true, outcome: "available", version: "1.3.0", verdict: "allow" },
    { id: "codex", present: false, outcome: "not-found", reason: "not on PATH" },
  ],
  clockSkew: { status: "unknown", reason: "not-observed" },
  doctor: {
    generatedAt: "2026-11-26T00:00:00.000Z",
    worst: "warn",
    checks: [
      { id: "brains", status: "warn", summary: "codex not found" },
      { id: "config", status: "pass", summary: "ok" },
    ],
  },
};

/**
 * A started shell with the Host `running`; `dreaming` answers `settings.get`, `save` the `settings.setDreaming` call.
 */
function settingsShell(
  calls: Call[],
  options: {
    device?: (params: any) => DeviceView | Promise<DeviceView>;
    dreaming?: () => DreamingSetting;
    save?: (setting: DreamingSetting) => unknown;
    /** Answers `agents.*`; without it the Host has no agents domain (null), so no AI offers Sign in. */
    agents?: (method: string, params: any) => unknown;
    /** 飞书 / 钉钉 connected on this device; the rest answer `none`. */
    cli?: readonly string[];
    /** Answers `wechat.*`; without it WeChat is not signed in. */
    wechat?: (method: string) => unknown;
    /** Answers `dingtalkRobot.*`; without it the build configures no DingTalk brand source (`unavailable`). */
    dingtalkRobot?: (method: string) => unknown;
    /** Answers `wecomRobot.*`; without it WeCom is not signed in. */
    wecomRobot?: (method: string) => unknown;
    /** Answers `feishu.view` / `dingtalk.view` overrides (e.g. `needs_admin`). */
    cliViews?: Readonly<Record<string, unknown>>;
    /** Answers `imPush.*`; without it push routing starts off. */
    imPush?: (method: string, params: any) => unknown;
    /** `settings.setNextPrompt` fails as a full disk would. */
    nextPromptFails?: boolean;
    /** Answers `ByokShell.setKeepAwake`; without it the shell stores the choice. */
    setKeepAwake?: (enabled: boolean) => boolean;
  } = {},
) {
  let defaultImPush: {
    activeRoute: { id: string; channel: string; optedInAt: number } | null;
    unknownDeliveries: unknown[];
  } = { activeRoute: null, unknownDeliveries: [] };
  return {
    "byok-nsh-adapter": {
      "ByokShell.start": {
        started: true,
        alreadyStarted: false,
        state: { state: "running", pid: 1, activeWork: 0 },
      },
      "ByokShell.keepAwake": true,
      "ByokShell.setKeepAwake": options.setKeepAwake ?? ((enabled: boolean) => enabled),
      "ByokShell.call": (method: string, params: any) => {
        calls.push({ method, params });
        if (method === "keys.list" || method === "routine.list") return [];
        if (method === "bot.library") return { botId: params?.botId, threads: [] };
        if (method === "board.view") return { bots: [RETURNING_BOT], roles: [FIRST_ROLE], models: MODELS, groups: [], needsYou: 0, busy: false, deviceName: "Studio Mac" };
        if (method === "settings.device") return options.device ? options.device(params) : DEVICE;
        if (method === "settings.get") return { dreaming: (options.dreaming ?? (() => ({ models: ["m1"] })))(), nextPrompt: { enabled: true } };
        if (method === "settings.setDreaming") return options.save?.(params) ?? { dreaming: params, nextPrompt: { enabled: true } };
        if (method === "settings.setNextPrompt") {
          if (options.nextPromptFails) throw Object.assign(new Error("disk full"), { code: "method_failed" });
          return { dreaming: { models: ["m1"] }, nextPrompt: params };
        }
        if (method === "settings.loginItem") return { supported: true, enabled: false };
        if (method === "settings.toolsets") return { revision: "revision-1", toolsets: [] };
        if (method === "settings.skills") return { revision: "skills-1", skills: [] };
        if (method.startsWith("agents.")) return options.agents?.(method, params) ?? null;
        if (method.startsWith("wechat.")) return options.wechat?.(method) ?? { state: "none" };
        if (method.startsWith("dingtalkRobot.")) return options.dingtalkRobot?.(method) ?? { state: "unavailable" };
        if (method.startsWith("wecomRobot.")) return options.wecomRobot?.(method) ?? { state: "none" };
        if (method.startsWith("imPush.")) {
          if (options.imPush) return options.imPush(method, params);
          if (method === "imPush.enable") {
            defaultImPush = {
              ...defaultImPush,
              activeRoute: { id: `push_${params.channel}`, channel: params.channel, optedInAt: 1 },
            };
          } else if (method === "imPush.revoke") {
            defaultImPush = { ...defaultImPush, activeRoute: null };
          }
          return defaultImPush;
        }
        if (method === "feishu.view" || method === "dingtalk.view") {
          const id = method.split(".")[0]!;
          if (options.cliViews && Object.hasOwn(options.cliViews, id)) return options.cliViews[id];
          return { state: options.cli?.includes(id) ? "connected" : "none" };
        }
        return null;
      },
    },
  };
}

/** `agents.view` as the Host answers it: each AI it can sign in to, with its own account and that account's sign-in. */
function agentsView(signIns: Record<string, any> = {}, others: Record<string, { accounts?: any[]; adding?: any }> = {}) {
  return {
    brains: ["claude", "codex", "agy"].map((brain) => ({
      brain,
      multiple: others[brain] !== undefined,
      accounts: [{ accountId: null, label: "", paused: false, signIn: signIns[brain] ?? null }, ...(others[brain]?.accounts ?? [])],
      adding: others[brain]?.adding ?? null,
    })),
  };
}

const count = (calls: Call[], method: string) => calls.filter((call) => call.method === method).length;

describe("SettingsScreen (#2461 Slice 5)", () => {
  test("changes language in place, saves it, and returns to the system's preferred language", async () => {
    const calls: Call[] = [];
    let starts = 0;
    const options = {
      platform: "macos" as const,
      width: 840,
      height: 700,
      locale: "en-US",
      localeSettings: { languages: ["fr-FR", "zh-TW", "en-US"] },
      storage: { language: "en" },
      modules: {
        "byok-nsh-adapter": {
          ...settingsShell(calls)["byok-nsh-adapter"],
          "ByokShell.start": () => {
            starts += 1;
            return { state: { state: "running", pid: 1, activeWork: 1234 } };
          },
        },
      },
    };
    const app = await open("../../../App.tsx", options);
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-language");
    await app.waitUntil(() => calls.some((call) => call.method === "settings.get"));
    const reads = calls.slice();

    await app.press("id:settings-language");
    await app.press(`text:${lookup("language.name", { locale: "zh-Hans" })}`);
    await app.waitFor("text:通用");
    expect(app.shows("text:设备和诊断")).toBe(true);
    expect(app.shows("text:运行中（1,234 个活动任务）")).toBe(true);
    expect(app.storage().language).toBe("zh-Hans");

    await app.press("id:settings-language");
    await app.press(`text:${lookup("language.name", { locale: "zh-Hant" })}`);
    await app.waitFor("text:一般");
    expect(app.shows("text:裝置和診斷")).toBe(true);
    expect(app.storage().language).toBe("zh-Hant");

    await app.press("id:settings-language");
    await app.press("text:跟隨系統");
    await app.waitFor("text:跟隨系統");
    expect(app.shows("text:一般")).toBe(true);
    expect(app.storage().language).toBe("system");
    await app.setLocaleSettings({ languages: ["en-GB", "zh-TW"] });
    await app.waitFor("text:General");
    expect(calls).toEqual(reads);
    expect(starts).toBe(1);

    const reopened = await open("../../../App.tsx", { ...options, storage: { language: "zh-Hans" } });
    await reopened.keyboard.press("mod+,");
    await reopened.waitFor("text:通用");
    await reopened.press("id:settings-back");
    await reopened.waitFor("text:Writer");
    expect(reopened.shows("text:Writes")).toBe(true);
    await reopened.press("id:conv-new-bot");
    await reopened.waitFor("text:新建 Bot");
    await reopened.press("id:conv-profile-start");
    await reopened.press(`label:${FIRST_PRESET_HANS.label}`);
    expect(reopened.value("id:conv-profile-role")).toBe(FIRST_PRESET_HANS.role);
    expect(reopened.value("id:conv-profile-persona")).toBe(FIRST_PRESET_HANS.persona);
  });

  test("loads the stored price colors and saves the user's choice", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      storage: { priceConvention: "red_up" },
      modules: settingsShell(calls),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("text:Red up, green down");
    await app.press("id:settings-price-convention");
    await app.press("text:Follow language");
    await app.waitUntil(() => app.storage().priceConvention === "system");
  });

  test("notifications: sound on and keep-reminding off to start; both are kept, and turning notifications off disables them", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1400,
      storage: { "notify-prefs": JSON.stringify({ enabled: true, quiet: null }) },
      modules: settingsShell(calls),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-notify-insist");
    expect(app.accessibility("id:settings-notify-sound")?.checked).toBe("true");
    expect(app.accessibility("id:settings-notify-insist")?.checked).toBe("false");

    await app.press("id:settings-notify-sound");
    await app.press("id:settings-notify-insist");
    await app.waitUntil(() => JSON.parse(app.storage()["notify-prefs"] ?? "{}").insist === true);
    expect(JSON.parse(app.storage()["notify-prefs"]!)).toEqual({
      enabled: true, done: false, sound: false, insist: true, quiet: null, phone: { on: false, channel: null, done: false },
    });

    await app.press("id:settings-notify");
    await app.waitUntil(() => app.accessibility("id:settings-notify-sound")?.disabled === true);
    expect(app.accessibility("id:settings-notify-insist")?.disabled).toBe(true);
  });

  test("keeping the computer awake is a switch the shell stores; a failed save puts it back and says so", async () => {
    const saves: boolean[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1400,
      modules: settingsShell([], {
        setKeepAwake: (enabled) => {
          saves.push(enabled);
          if (enabled) throw Object.assign(new Error("disk full"), { code: "keep_awake_store_failed" });
          return enabled;
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.waitUntil(() => app.accessibility("id:settings-keep-awake")?.checked === "true");

    await app.press("id:settings-keep-awake");
    await app.waitUntil(() => app.accessibility("id:settings-keep-awake")?.checked === "false");
    expect(app.shows("id:settings-keep-awake-error")).toBe(false);

    await app.press("id:settings-keep-awake");
    await app.waitFor("id:settings-keep-awake-error");
    expect(app.accessibility("id:settings-keep-awake")?.checked).toBe("false");
    expect(saves).toEqual([false, true]);
  });

  test("the settings search finds a setting by name, opens its page and scrolls to its row", async () => {
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 500, modules: settingsShell([]) });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-keep-awake");
    const label = lookup("settings.keepAwake", { locale: "en" });
    const middle = () => app.layout("id:settings-keep-awake")!.y;
    expect(middle()).toBeGreaterThan(500);

    await app.press("id:settings-nav-updates");
    await app.type("id:settings-search", "AWAKE");
    await app.waitFor(`id:settings-found-${label}`);
    // Only its page shows, though the page's own name does not match.
    expect(app.shows("id:settings-nav-general")).toBe(true);
    expect(app.shows("id:settings-nav-agents")).toBe(false);

    await app.press(`id:settings-found-${label}`);
    await app.waitFor("id:settings-keep-awake");
    await app.waitUntil(() => middle() > 0 && middle() < 500);
  });

  test("phone push: a connected 飞书 can be picked, unconfigured 钉钉 robot is hidden even when dws CLI is connected, and Host imPush route toggles (#3062, #3223)", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1400,
      modules: settingsShell(calls, { cli: ["feishu", "dingtalk"] }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-notify-phone-feishu");
    expect(app.accessibility("id:settings-notify-phone")?.checked).toBe("false");
    expect(app.accessibility("id:settings-notify-phone-done")?.disabled).toBe(true);
    expect(app.shows("id:settings-notify-phone-feishu-connect")).toBe(false);
    // DingTalk row stays hidden when brand registration source is absent (`unavailable`), even though `dws` CLI is connected.
    expect(app.shows("id:settings-notify-phone-dingtalk")).toBe(false);
    expect(app.shows("id:dingtalk-robot-connect")).toBe(false);

    await app.press("id:settings-notify-phone");
    await app.waitUntil(() => JSON.parse(app.storage()["notify-prefs"] ?? "{}").phone?.on === true);
    expect(app.accessibility("id:settings-notify-phone-feishu")?.checked).toBe("true");
    expect(calls.some((call) => call.method === "imPush.enable" && call.params?.channel === "feishu")).toBe(true);
    await app.press("id:settings-notify-phone-done");
    await app.waitUntil(() => JSON.parse(app.storage()["notify-prefs"]!).phone.done === true);
    expect(JSON.parse(app.storage()["notify-prefs"]!).phone).toEqual({ on: true, channel: "feishu", done: true });

    await app.press("id:settings-notify-phone");
    await app.waitUntil(() => JSON.parse(app.storage()["notify-prefs"] ?? "{}").phone?.on === false);
    expect(calls.some((call) => call.method === "imPush.revoke")).toBe(true);
  });

  test("phone push: brand-configured DingTalk robot registers via inline QR, shows unverified/waiting_hello, and enables dingtalk_robot route when connected (#3223)", async () => {
    const calls: Call[] = [];
    let view: any = { state: "none" };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell(calls, {
        dingtalkRobot: (method) => {
          if (method === "dingtalkRobot.connect") {
            view = { state: "signing_in", auth: { state: "challenge", verificationUrl: "https://login.dingtalk.com/app-reg?code=DT-1", userCode: "DT-1" } };
          }
          if (method === "dingtalkRobot.cancel") view = { state: "none" };
          return view;
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:dingtalk-robot-connect");
    expect(app.accessibility("id:settings-notify-phone-dingtalk")?.disabled).toBe(true);
    await app.press("id:dingtalk-robot-connect");
    await app.waitFor("id:dingtalk-robot-signin-qr");
    expect(app.shows("id:dingtalk-robot-signin-code")).toBe(true);
    await app.press("id:dingtalk-robot-signin-cancel");
    await app.waitFor("id:dingtalk-robot-connect");

    const unverified = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell([], { dingtalkRobot: () => ({ state: "unverified" }) }),
    });
    await unverified.keyboard.press("mod+,");
    await unverified.waitFor("id:dingtalk-robot-unverified");
    expect(unverified.shows("id:dingtalk-robot-retry")).toBe(true);
    expect(unverified.accessibility("id:settings-notify-phone")?.disabled).toBe(true);

    const waiting = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell([], { dingtalkRobot: () => ({ state: "waiting_hello" }) }),
    });
    await waiting.keyboard.press("mod+,");
    await waiting.waitFor("id:dingtalk-robot-waiting-hello");
    expect(waiting.accessibility("id:settings-notify-phone")?.disabled).toBe(true);

    const readyCalls: Call[] = [];
    const ready = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell(readyCalls, { dingtalkRobot: () => ({ state: "connected" }) }),
    });
    await ready.keyboard.press("mod+,");
    await ready.waitFor("id:dingtalk-robot-more");
    expect(ready.shows("id:dingtalk-robot-waiting-hello")).toBe(false);
    await ready.press("id:settings-notify-phone");
    await ready.waitUntil(() => JSON.parse(ready.storage()["notify-prefs"] ?? "{}").phone?.channel === "dingtalk");
    expect(readyCalls.some((call) => call.method === "imPush.enable" && call.params?.channel === "dingtalk_robot")).toBe(true);
  });

  test("phone push: WeCom intelligent robot signs in via inline QR, shows unverified/waiting_hello/used_elsewhere, and enables wecom_robot route when connected (#3223)", async () => {
    const calls: Call[] = [];
    let view: any = { state: "none" };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell(calls, {
        wecomRobot: (method) => {
          if (method === "wecomRobot.connect") {
            view = {
              state: "signing_in",
              auth: {
                state: "challenge",
                qrUrl: "https://work.weixin.qq.com/ai/qc/scan?scode=s1",
                pageUrl: "https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=s1",
              },
            };
          }
          if (method === "wecomRobot.cancel") view = { state: "none" };
          return view;
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:wecom-robot-connect");
    expect(app.accessibility("id:settings-notify-phone-wecom")?.disabled).toBe(true);
    await app.press("id:wecom-robot-connect");
    await app.waitFor("id:wecom-robot-signin-qr");
    expect(app.shows("id:wecom-robot-signin-open")).toBe(true);
    await app.press("id:wecom-robot-signin-cancel");
    await app.waitFor("id:wecom-robot-connect");

    const unverified = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell([], { wecomRobot: () => ({ state: "unverified" }) }),
    });
    await unverified.keyboard.press("mod+,");
    await unverified.waitFor("id:wecom-robot-unverified");
    expect(unverified.shows("id:wecom-robot-retry")).toBe(true);
    expect(unverified.accessibility("id:settings-notify-phone")?.disabled).toBe(true);

    const waiting = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell([], { wecomRobot: () => ({ state: "waiting_hello" }) }),
    });
    await waiting.keyboard.press("mod+,");
    await waiting.waitFor("id:wecom-robot-waiting-hello");
    expect(waiting.accessibility("id:settings-notify-phone")?.disabled).toBe(true);

    const usedElsewhereCalls: Call[] = [];
    const usedElsewhere = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      locale: "en-US",
      modules: settingsShell(usedElsewhereCalls, { wecomRobot: () => ({ state: "used_elsewhere" }) }),
    });
    await usedElsewhere.keyboard.press("mod+,");
    await usedElsewhere.waitFor("id:wecom-robot-used-elsewhere");
    expect(usedElsewhere.shows("id:wecom-robot-used-elsewhere-notice")).toBe(true);
    expect(usedElsewhere.shows("id:wecom-robot-reconnect")).toBe(true);
    expect(usedElsewhere.accessibility("id:settings-notify-phone")?.disabled).toBe(true);
    await usedElsewhere.press("id:wecom-robot-reconnect");
    await usedElsewhere.waitUntil(() => usedElsewhereCalls.some((call) => call.method === "wecomRobot.probe"));

    const readyCalls: Call[] = [];
    const ready = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell(readyCalls, { wecomRobot: () => ({ state: "connected" }) }),
    });
    await ready.keyboard.press("mod+,");
    await ready.waitFor("id:wecom-robot-more");
    expect(ready.shows("id:wecom-robot-waiting-hello")).toBe(false);
    await ready.press("id:settings-notify-phone");
    await ready.waitUntil(() => JSON.parse(ready.storage()["notify-prefs"] ?? "{}").phone?.channel === "wecom");
    expect(readyCalls.some((call) => call.method === "imPush.enable" && call.params?.channel === "wecom_robot")).toBe(true);
  });

  test("unified 3-vendor needs_admin dual guidance renders personal-org and exact admin-portal hints in en, zh-Hans, and zh-Hant (#3223)", async () => {
    const cases = [
      {
        locale: "en-US",
        storageLang: "en" as const,
        personalKeyPhrase: "free personal organization",
        feishuKeyPhrase: "Feishu Admin Console → App Permission Review",
        dingtalkKeyPhrase: "open-dev.dingtalk.com → CLI Access Management",
        wecomKeyPhrase: "WeCom Admin Console → Smart Robot → Permission Management",
      },
      {
        locale: "zh-CN",
        storageLang: "zh-Hans" as const,
        personalKeyPhrase: "免营业执照认证",
        feishuKeyPhrase: "飞书管理后台「应用权限审核」",
        dingtalkKeyPhrase: "open-dev.dingtalk.com「CLI 访问管理」",
        wecomKeyPhrase: "企业微信管理后台「智能机器人 → 权限管理」",
      },
      {
        locale: "zh-TW",
        storageLang: "zh-Hant" as const,
        personalKeyPhrase: "免營業執照認證",
        feishuKeyPhrase: "飛書管理後台「應用程式權限審核」",
        dingtalkKeyPhrase: "open-dev.dingtalk.com「CLI 存取管理」",
        wecomKeyPhrase: "企業微信管理後台「智能機器人 → 權限管理」",
      },
    ] as const;

    for (const c of cases) {
      const personal = lookup("im.needsAdmin.personalBody", { locale: c.storageLang });
      const feishuPortal = lookup("im.needsAdmin.companyHint.feishu", { locale: c.storageLang });
      const dingtalkPortal = lookup("im.needsAdmin.companyHint.dingtalk", { locale: c.storageLang });
      const wecomPortal = lookup("im.needsAdmin.companyHint.wecom", { locale: c.storageLang });
      expect(personal.includes(c.personalKeyPhrase)).toBe(true);
      expect(feishuPortal.includes(c.feishuKeyPhrase)).toBe(true);
      expect(dingtalkPortal.includes(c.dingtalkKeyPhrase)).toBe(true);
      expect(wecomPortal.includes(c.wecomKeyPhrase)).toBe(true);

      const app = await open("../../../App.tsx", {
        platform: "macos",
        width: 1280,
        height: 2200,
        locale: c.locale,
        storage: { language: c.storageLang },
        modules: settingsShell([], {
          cliViews: { feishu: { state: "needs_admin" } },
          dingtalkRobot: () => ({ state: "needs_admin" }),
          wecomRobot: () => ({ state: "needs_admin" }),
        }),
      });
      await app.keyboard.press("mod+,");
      await app.waitFor("id:feishu-push-needs-admin-guidance");
      await app.waitFor("id:dingtalk-robot-needs-admin-guidance");
      await app.waitFor("id:wecom-robot-needs-admin-guidance");

      expect(app.shows(`id:feishu-push-needs-admin-personal >> text:${personal}`)).toBe(true);
      expect(app.shows(`id:feishu-push-needs-admin-company >> text:${feishuPortal}`)).toBe(true);
      expect(app.shows(`id:dingtalk-robot-needs-admin-personal >> text:${personal}`)).toBe(true);
      expect(app.shows(`id:dingtalk-robot-needs-admin-company >> text:${dingtalkPortal}`)).toBe(true);
      expect(app.shows(`id:wecom-robot-needs-admin-personal >> text:${personal}`)).toBe(true);
      expect(app.shows(`id:wecom-robot-needs-admin-company >> text:${wecomPortal}`)).toBe(true);
    }
  });

  test("phone push: stale notify-prefs cannot show ON without an active Host route, and unknown deliveries offer Resend (#3223 R1/R3)", async () => {
    const calls: Call[] = [];
    let state: any = {
      activeRoute: null,
      unknownDeliveries: [
        {
          deliveryId: "done:t1:10",
          channel: "feishu",
          routeId: "push_old",
          state: "unknown",
          attempts: 1,
          code: "send_timeout",
          createdAt: Date.UTC(2026, 11, 15, 10, 0),
          updatedAt: Date.UTC(2026, 11, 15, 10, 0),
        },
      ],
    };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      locale: "en-US",
      storage: {
        "notify-prefs": JSON.stringify({
          enabled: true,
          sound: true,
          insist: false,
          quiet: null,
          phone: { on: true, channel: "feishu", done: true },
        }),
      },
      modules: settingsShell(calls, {
        cli: ["feishu"],
        imPush: (method, params) => {
          if (method === "imPush.enable") {
            state = { ...state, activeRoute: { id: "push_new", channel: params.channel, optedInAt: 2 } };
            return state;
          }
          if (method === "imPush.resend") {
            state = { ...state, unknownDeliveries: [] };
            return { deliveryId: `${params.deliveryId}:resend:1`, state: "accepted", attempts: 1, platformMessageId: "om_1" };
          }
          return state;
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-notify-phone-unknown");
    // Host `activeRoute` is null -> switch truthfully shows OFF despite stale `notify-prefs.phone.on === true` (R1).
    expect(app.accessibility("id:settings-notify-phone")?.checked).toBe("false");
    expect(app.accessibility("id:settings-notify-phone-done")?.disabled).toBe(true);
    expect(app.shows("id:settings-notify-phone-unknown >> text:Possibly not delivered")).toBe(true);

    // Owner explicitly re-enables push route, then triggers manual resend for the `unknown` delivery (R3).
    await app.press("id:settings-notify-phone");
    await app.waitUntil(() => app.accessibility("id:settings-notify-phone")?.checked === "true");
    await app.press("id:settings-notify-phone-resend-done:t1:10");
    await app.waitFor("id:settings-notify-phone-unknown", { state: "gone" });
    expect(calls.some((call) => call.method === "imPush.resend" && call.params?.deliveryId === "done:t1:10")).toBe(true);
  });

  test("phone push: WeChat signs in with a QR code, waits for the owner's first message, then can be picked (#3062)", async () => {
    const calls: Call[] = [];
    let view: any = { state: "none" };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell(calls, {
        wechat: (method) => {
          if (method === "wechat.connect") view = { state: "signing_in", auth: { state: "challenge", qrUrl: "https://liteapp.weixin.qq.com/q/abc" } };
          if (method === "wechat.cancel") view = { state: "none" };
          return view;
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:wechat-connect");
    expect(app.shows("id:wechat-trial")).toBe(true);
    expect(app.accessibility("id:settings-notify-phone-wechat")?.disabled).toBe(true);
    await app.press("id:wechat-connect");
    await app.waitFor("id:wechat-signin-qr");
    expect(app.shows("id:wechat-connect")).toBe(false);
    await app.press("id:wechat-signin-cancel");
    await app.waitFor("id:wechat-connect");
    expect(calls.filter((call) => call.method.startsWith("wechat.") && call.method !== "wechat.view").map((call) => call.method))
      .toEqual(["wechat.connect", "wechat.cancel"]);
  });

  test("phone push: a signed-in WeChat asks for a first message, and once connected it is picked by the switch (#3062)", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell(calls, { wechat: () => ({ state: "waiting_hello" }) }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:wechat-waiting-hello");
    expect(app.accessibility("id:settings-notify-phone")?.disabled).toBe(true);
    expect(app.shows("id:wechat-more")).toBe(true);

    const ready = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 1600,
      modules: settingsShell([], { wechat: () => ({ state: "connected" }) }),
    });
    await ready.keyboard.press("mod+,");
    await ready.waitFor("id:wechat-more");
    expect(ready.shows("id:wechat-waiting-hello")).toBe(false);
    await ready.press("id:settings-notify-phone");
    await ready.waitUntil(() => JSON.parse(ready.storage()["notify-prefs"] ?? "{}").phone?.channel === "wechat");
  });

  // Headless runs cannot send a Host state hint (a module stub gets the app's listener as data), so no test drives one;
  // the reads' source is the Host readiness and the Refresh count only.
  test("each page reads only what it shows, on entry, and Device shows the device facts", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: settingsShell(calls) });
    await app.waitUntil(() => count(calls, "board.view") === 1);
    expect(count(calls, "settings.device")).toBe(0);
    expect(count(calls, "settings.get")).toBe(0);

    await app.keyboard.press("mod+,");
    await app.waitUntil(() => count(calls, "settings.get") === 1);
    expect(count(calls, "settings.device")).toBe(0);

    await app.press("id:settings-nav-device");
    await app.waitFor("id:settings-device");
    expect(app.shows("id:settings-device-status >> text:Running, connected")).toBe(true);
    // The computer's name from the board view (#2704) heads This device; Profile carries no device card.
    expect(app.shows("id:settings-device-name")).toBe(true);
    expect(app.shows("text:Studio Mac")).toBe(true);
    // No device id, clock or other technical facts on the page (owner 2026-12-11).
    expect(app.shows("id:settings-device-details")).toBe(false);
    expect(app.shows("text:dev-1")).toBe(false);
    // Agents on this device use the shared status glyphs; a missing CLI is quiet, not a warning.
    expect(app.shows("text:AIs on this device")).toBe(true);
    expect(app.accessibility("id:settings-brain-pi-status")?.label).toBe("not checked");
    expect(app.shows("id:settings-brain-pi >> text:Pi")).toBe(true);
    expect(app.texts().join(" ")).not.toContain("1.3.0");
    expect(app.accessibility("id:settings-brain-codex-status")?.label).toBe("not installed");
    expect(app.shows("id:settings-brain-codex-status >> text:■")).toBe(true);
    expect(app.shows("id:settings-attention")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("not on PATH");
    // Health checks: a count of the passed checks, then each check that did not pass.
    expect(app.shows("id:settings-doctor-summary >> text:1 of 2 checks passed")).toBe(true);
    expect(app.accessibility("id:settings-check-brains-status")?.label).toBe("Warning");
    expect(app.shows("id:settings-check-config")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("codex not found");

    await app.wait(50);
    expect(count(calls, "settings.device")).toBe(1);
    expect(count(calls, "settings.get")).toBe(1);

    await app.press("id:settings-nav-general");
    await app.waitUntil(() => count(calls, "settings.get") === 2);
    expect(count(calls, "settings.device")).toBe(1);
    await app.press("id:settings-nav-device");
    await app.waitUntil(() => count(calls, "settings.device") === 2);
    expect(count(calls, "settings.get")).toBe(2);
  });

  test("General: Retry reads the nightly memory settings again after a failed read, without leaving the page (#3029)", async () => {
    const calls: Call[] = [];
    let reads = 0;
    const dreaming = () => {
      if (++reads === 1) throw Object.assign(new Error("Host busy"), { code: "host_unavailable" });
      return { models: ["m1"] };
    };
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: settingsShell(calls, { dreaming }) });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dreaming-load-error");
    expect(app.shows("id:settings-dreaming-form")).toBe(false);
    expect(count(calls, "settings.get")).toBe(1);

    await app.press("id:settings-dreaming-retry");
    await app.waitFor("id:settings-dreaming-form");
    expect(app.shows("id:settings-dreaming-load-error")).toBe(false);
    expect(app.shows("id:settings-dreaming-retry")).toBe(false);
    await app.wait(50);
    expect(count(calls, "settings.get")).toBe(2);
  });

  test("adds a custom tool by address and name, asks once for an access token, and has no command form (#3265)", async () => {
    const calls: Call[] = [];
    const base = settingsShell(calls)["byok-nsh-adapter"];
    const docs = {
      id: "docs", lifecycle: "ready", servers: [], connection: true,
      definitionRevision: "definition-1", observedTools: null, usedByBots: [],
    } as unknown as ToolsetRegistryView["toolsets"][number];
    let toolsets: ToolsetRegistryView["toolsets"] = [docs];
    let prepares = 0;
    const connection = { kind: "token", key: "address:team-notes", revision: "c".repeat(64), target: "https://notes.example", connected: false };
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 1200, locale: "en-US",
      modules: {
        "byok-nsh-adapter": {
          ...base,
          "ByokShell.call": (method: string, params: any) => {
            switch (method) {
              case "settings.toolsets": return { revision: "revision-1", toolsets };
              case "tools.prepareAddress":
                calls.push({ method, params });
                return ++prepares === 1 ? { ok: false, code: "transport_unsupported" } : { ok: true, connection };
              case "keys.submit":
                calls.push({ method, params });
                return { stored: true, revision: params.revision };
              case "tools.connect":
                calls.push({ method, params });
                toolsets = [docs, { ...docs, id: "team-notes" }];
                return { ok: true, id: "team-notes" };
              default: return base["ByokShell.call"](method, params);
            }
          },
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-mcp");
    await app.waitFor("id:mcp-toolset-docs");
    expect(app.accessibility("id:mcp-toolset-docs-status")?.label).toBe("Ready");
    for (const removed of ["id:mcp-edit", "id:mcp-detail-approved"]) expect(app.shows(removed)).toBe(false);

    await app.press("id:mcp-add");
    await app.waitFor("id:tool-add-address");
    expect(app.shows("id:mcp-server-command-0")).toBe(false);
    await app.type("id:tool-add-address", "https://notes.example/mcp");
    await app.type("id:tool-add-name", "Team Notes");
    await app.press("id:tool-add-submit");
    await app.waitFor("id:tool-add-error");
    expect(app.shows("text:This tool uses a kind of connection the app doesn’t support yet.")).toBe(true);
    expect(count(calls, "keys.submit")).toBe(0);

    await app.press("id:tool-add-submit");
    await app.waitFor("id:tool-connect-key");
    await app.type("id:tool-connect-key", "fixture-only");
    await app.press("id:tool-connect-submit");
    await app.waitFor("id:mcp-toolset-team-notes");
    expect(calls.filter((call) => call.method === "tools.prepareAddress").map((call) => call.params)).toEqual([
      { name: "Team Notes", address: "https://notes.example/mcp" }, { name: "Team Notes", address: "https://notes.example/mcp" },
    ]);
    expect(calls.filter((call) => call.method === "keys.submit").map((call) => call.params)).toEqual([
      { op: "tool_token", revision: connection.revision, secret: "fixture-only" },
    ]);
    expect(calls.filter((call) => call.method === "tools.connect").map((call) => call.params)).toEqual([{ key: connection.key, revision: connection.revision }]);
  });

  test("lists each toolset's tools by server once a task has probed them", async () => {
    const base = settingsShell([])["byok-nsh-adapter"];
    const toolset = (id: string, servers: string[], observedTools: ToolsetRegistryView["toolsets"][number]["observedTools"]) => ({
      id, lifecycle: "unobserved" as const,
      servers: servers.map((name) => ({ name, command: `/opt/mcp/${name}`, args: [], approveTools: [] })),
      definitionRevision: `definition-${id}`, observedTools, usedByBots: [],
    });
    const toolsets: ToolsetRegistryView["toolsets"] = [
      toolset("docs", ["docs"], { observedAt: "2026-12-05T07:01:00.000Z", servers: { docs: ["get_doc", "list_docs"] } }),
      toolset("crm", ["leads", "mail"], { observedAt: "2026-12-05T07:02:00.000Z", servers: { leads: ["find_leads"], mail: ["send"] } }),
      toolset("later", ["later"], null),
      toolset("decided", ["decided"], null),
    ];
    const allowed = { server: "decided", tool: "send", family: "connected", toolsetId: "decided", defaultDecision: "ask", decision: "allow" };
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 1200, locale: "en-US",
      modules: {
        "byok-nsh-adapter": {
          ...base,
          "ByokShell.call": (method: string, params: any) =>
            method === "settings.toolsets" ? { revision: "revision-1", toolsets }
            : method === "permissions.view" ? { revision: 1, productToolsets: [], tools: [allowed] } : base["ByokShell.call"](method, params),
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-mcp");
    await app.waitFor("id:mcp-detail-tools");
    // One server: its tools alone, with how many and when they were listed.
    expect(app.shows("id:mcp-detail-tools-docs >> text:get_doc")).toBe(true);
    expect(app.shows("id:mcp-detail-tools-docs >> text:list_docs")).toBe(true);
    expect(app.shows("id:mcp-detail-tools-docs >> text:docs")).toBe(false);
    expect(app.shows("id:mcp-detail-tools-listed >> text:/^2 tools, listed /")).toBe(true);

    // More servers: each server's tools under its name.
    await app.press("id:mcp-toolset-crm");
    await app.waitFor("id:mcp-detail-tools-mail");
    expect(app.shows("id:mcp-detail-tools-leads >> text:leads")).toBe(true);
    expect(app.shows("id:mcp-detail-tools-leads >> text:find_leads")).toBe(true);
    expect(app.shows("id:mcp-detail-tools-mail >> text:send")).toBe(true);

    // Not probed yet: says when the list appears.
    await app.press("id:mcp-toolset-later");
    await app.waitFor("id:mcp-detail-tools-none");
    expect(app.shows("id:mcp-detail-tools-none >> text:Not listed yet")).toBe(true);

    // Not probed since the Host started, but a tool has a decision: it can be taken back.
    await app.press("id:mcp-toolset-decided");
    await app.waitFor("id:permissions-tool-decided-send-decision");
    expect(app.shows("id:mcp-detail-tools-listed")).toBe(false);
  });

  const SKILL_METHODS = new Set([
    "settings.skills", "settings.addSkillFolder", "settings.removeSkill", "settings.reloadSkills", "shell.pickFolder", "tools.scan", "tools.import", "tools.connect", "tools.cancelConnect", "tools.prepareAddress", "keys.submit",
    "tools.catalog", "tools.add", "tools.install", "tools.installCancel", "tools.installed", "tools.uninstall",
    "plugins.list", "plugins.addFolder", "plugins.setEnabled", "plugins.remove", "plugins.prepareServer", "settings.toolsets",
    "permissions.view", "permissions.setToolDecision",
    "tools.connect", "tools.cancelConnect", "keys.submit",
  ]);

  /** App.tsx on Settings, with `answer` taking the skills methods; every call lands in `calls`. */
  async function openSkills(calls: Call[], answer: (method: string, params: any) => unknown) {
    const base = settingsShell(calls)["byok-nsh-adapter"];
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 2400, locale: "en-US",
      modules: {
        "byok-nsh-adapter": {
          ...base,
          "ByokShell.call": (method: string, params: any) => {
            if (!SKILL_METHODS.has(method)) return base["ByokShell.call"](method, params);
            calls.push({ method, params });
            return answer(method, params);
          },
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-skills");
    return app;
  }

  const skillParams = (calls: Call[], method: string) => calls.filter((call) => call.method === method).map((call) => call.params);
  const SKILLS_CONFLICT = skillsTranslations.en["skills.refusal.skill_library_revision_conflict"];

  test("Remove sends the revision the user saw: a broken entry that changed since is refused, read again, and removed only after a new Remove", async () => {
    const calls: Call[] = [];
    const missing = {
      id: "review", source: { path: "/skills/review" }, status: "missing", code: "path_not_found", message: "no such folder", usedByBots: [],
    };
    // Same id and source, another broken state (#2654): the Host's revision covers it, the panel compares nothing.
    const invalid = { ...missing, status: "invalid", code: "entry_missing", message: "no SKILL.md" };
    let library = { revision: "r1", skills: [missing] };
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return library;
      if (method !== "settings.removeSkill") return null;
      if (params.expectedRevision !== library.revision) {
        return { ok: false, code: "skill_library_revision_conflict", message: "Host text" };
      }
      library = { revision: "r3", skills: [] };
      return { ok: true, library };
    });
    await app.waitUntil(() => app.shows("id:skill-review-status >> text:Folder missing"));

    await app.press("id:skill-review-remove");
    await app.waitFor("id:skills-remove-dialog");
    library = { revision: "r2", skills: [invalid] };
    await app.press("id:skills-remove-confirm");
    await app.waitUntil(() => app.shows("id:skill-review-status >> text:Can’t be used"));
    await app.waitFor("id:skills-remove-dialog", { state: "gone" });
    expect(skillParams(calls, "settings.removeSkill")).toEqual([{ id: "review", expectedRevision: "r1" }]);
    expect(app.shows(`id:skills-error >> text:${SKILLS_CONFLICT}`)).toBe(true);
    expect(app.shows("id:skill-review >> text:entry_missing: no SKILL.md")).toBe(false);

    await app.press("id:skill-review-remove");
    await app.waitUntil(() => app.shows("id:skills-remove-entry-status >> text:Can’t be used"));
    await app.press("id:skills-remove-confirm");
    await app.waitUntil(() => !app.shows("id:skill-review"));
    expect(skillParams(calls, "settings.removeSkill")).toEqual([
      { id: "review", expectedRevision: "r1" },
      { id: "review", expectedRevision: "r2" },
    ]);
    expect(app.shows("id:skills-error")).toBe(false);
  });

  const plugin = (name: string, over: Record<string, unknown> = {}) => ({
    name, displayName: name.toUpperCase(), enabled: true, state: "usable", skills: [], servers: [], problems: [], ...over,
  });
  const pluginConnection = (kind: "oauth" | "token") => ({
    key: "address:crm", revision: "rev-1", kind, target: "https://crm.example/mcp", connected: false,
  });

  test("Plugins: the switch turns a plugin off for every Bot, the open row lists its skills and tools, and Remove needs no second press", async () => {
    const calls: Call[] = [];
    let plugins = [plugin("stocks", {
      skills: [{ id: "earnings", status: "verified" }],
      servers: [{ name: "quotes", toolsetId: "quotes", state: "usable" }],
      problems: [{ component: "skills", id: "too-big", code: "skill_too_large", message: "raw" }],
    })];
    let quote = { server: "quotes", tool: "get_quote", family: "connected", toolsetId: "quotes", defaultDecision: "ask", decision: "ask" };
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") {
        return { revision: "r1", skills: [{
          id: "earnings", plugin: "stocks", source: { path: "/copy/earnings" }, name: "earnings", description: "", contentHash: `sha256:${"a".repeat(64)}`,
          status: "verified", usedByBots: [],
        }] };
      }
      if (method === "settings.toolsets") {
        return { revision: "t1", toolsets: [{ id: "quotes", source: { plugin: "stocks" }, observedTools: { observedAt: SNAPSHOT_AT, servers: { quotes: ["get_quote"] } } }] };
      }
      if (method === "plugins.list") return { plugins };
      if (method === "plugins.setEnabled") {
        plugins = [{ ...plugins[0]!, enabled: params.enabled }];
        return { ok: true, plugin: plugins[0] };
      }
      if (method === "plugins.remove") {
        plugins = [];
        return { ok: true };
      }
      if (method === "permissions.setToolDecision") quote = { ...quote, decision: params.decision };
      if (method === "permissions.view") return { revision: 4, productToolsets: [], tools: [quote] };
      if (method === "permissions.setToolDecision") return { ok: true, view: { revision: 5, productToolsets: [], tools: [quote] } };
      return null;
    });
    await app.waitFor("id:plugin-stocks");
    expect(app.shows("id:plugin-stocks >> text:STOCKS")).toBe(true);
    expect(app.shows("id:plugin-stocks-state")).toBe(false);
    // Its skill is in its row, not in the library below.
    expect(app.shows("id:skill-earnings")).toBe(false);

    await app.press("id:plugin-stocks-open");
    await app.waitFor("id:plugin-stocks-skill-earnings");
    await app.waitFor("id:plugin-stocks-tool-quotes-get_quote");
    expect(app.shows("id:plugin-stocks-refused-skills-too-big >> text:Unavailable")).toBe(true);

    // Its tool asks each time until the owner allows it here.
    await app.waitUntil(() => app.shows("id:permissions-tool-quotes-get_quote-decision >> text:Ask me each time"));
    await app.press("id:permissions-tool-quotes-get_quote-decision");
    await app.press("role:option[Allow]");
    await app.waitUntil(() => app.shows("id:permissions-tool-quotes-get_quote-decision >> text:Allow"));
    expect(skillParams(calls, "permissions.setToolDecision")).toEqual([{ expectedRevision: 4, server: "quotes", tool: "get_quote", decision: "allow" }]);

    await app.press("id:plugin-stocks-switch");
    await app.waitUntil(() => app.accessibility("id:plugin-stocks-switch")?.checked === "false" && app.enabled("id:plugin-stocks-remove"));
    await app.press("id:plugin-stocks-remove");
    await app.waitFor("id:plugin-stocks", { state: "gone" });
    expect(skillParams(calls, "plugins.setEnabled")).toEqual([{ name: "stocks", enabled: false }]);
    expect(skillParams(calls, "plugins.remove")).toEqual([{ name: "stocks" }]);
  });

  test("Plugins: a missing key and a sign-in are done in the row, one server after the other; a rejected key says so and asks again", async () => {
    const calls: Call[] = [];
    let servers = [{ name: "crm", toolsetId: null, state: "needs_key" }, { name: "mail", toolsetId: null, state: "needs_sign_in" }];
    let prepared = "";
    let key: "missing" | "stored" = "missing";
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "settings.toolsets") return { revision: "t1", toolsets: [] };
      if (method === "plugins.list") {
        const state = ["needs_sign_in", "needs_key"].find((value) => servers.some((server) => server.state === value)) ?? "usable";
        return { plugins: [plugin("clients", { state, servers })] };
      }
      if (method === "plugins.prepareServer") {
        prepared = params.server;
        return { ok: true, connection: pluginConnection(prepared === "crm" ? "token" : "oauth") };
      }
      if (method === "keys.submit") {
        key = params.secret === "right" ? "stored" : "missing";
        return { stored: true, revision: "rev-1" };
      }
      if (method === "tools.connect") {
        if (prepared === "crm" && key === "missing") return { ok: false, code: "token_rejected" };
        servers = servers.map((server) => (server.name === prepared ? { ...server, state: "usable" } : server));
        return { ok: true, id: prepared };
      }
      return null;
    });
    await app.waitFor("id:plugin-clients-sign-in");
    expect(app.shows("text:Needs sign-in")).toBe(true);
    expect(app.shows("id:plugin-clients-key")).toBe(false);
    await app.press("id:plugin-clients-sign-in");
    await app.waitFor("id:plugin-clients-key");
    expect(app.shows("text:Needs a key")).toBe(true);
    await app.type("id:plugin-clients-key", "wrong");
    await app.press("id:plugin-clients-key-save");
    await app.waitFor("id:plugin-clients-error");
    expect(app.value("id:plugin-clients-key")).toBe("");
    await app.waitUntil(() => app.enabled("id:plugin-clients-key"));
    await app.type("id:plugin-clients-key", "right");
    await app.press("id:plugin-clients-key-save");
    await app.waitFor("id:plugin-clients-state", { state: "gone" });
    expect(app.shows("id:plugin-clients-error")).toBe(false);
    expect(skillParams(calls, "keys.submit")).toEqual([
      { op: "tool_token", revision: "rev-1", secret: "wrong" }, { op: "tool_token", revision: "rev-1", secret: "right" },
    ]);
    expect(skillParams(calls, "plugins.prepareServer").map(({ server }: { server: string }) => server)).toEqual(["mail", "crm", "crm"]);
  });

  test("Plugins: Add installs the picked folder; a folder that is no plugin says so, and Try again reconnects a server that was down", async () => {
    const calls: Call[] = [];
    let plugins: unknown[] = [];
    let adds = 0;
    const down = plugin("weather", { state: "error", servers: [{ name: "sky", toolsetId: null, state: "error" }] });
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "settings.toolsets") return { revision: "t1", toolsets: [] };
      if (method === "plugins.list") return { plugins };
      if (method === "shell.pickFolder") return { path: "/plugins/weather" };
      if (method === "plugins.addFolder") {
        if (++adds === 1) return { ok: false, code: "invalid_package", message: "raw Host text" };
        plugins = [down];
        return { ok: true, plugin: down, updated: false };
      }
      if (method === "plugins.setEnabled") {
        plugins = [plugin("weather", { servers: [{ name: "sky", toolsetId: "sky", state: "usable" }] })];
        return { ok: true, plugin: plugins[0] };
      }
      return null;
    });
    await app.waitUntil(() => app.enabled("id:plugins-add"));
    await app.press("id:plugins-add");
    await app.waitFor("id:plugins-error");
    expect(app.shows("text:This folder isn’t a plugin.")).toBe(true);
    await app.press("id:plugins-add");
    await app.waitFor("id:plugin-weather-retry");
    expect(app.shows("id:plugins-error")).toBe(false);
    await app.press("id:plugin-weather-retry");
    await app.waitFor("id:plugin-weather-retry", { state: "gone" });
    expect(skillParams(calls, "plugins.addFolder")).toEqual([{ path: "/plugins/weather" }, { path: "/plugins/weather" }]);
    expect(skillParams(calls, "plugins.setEnabled")).toEqual([{ name: "weather", enabled: true }]);
  });

  test("Add folder: a cancelled picker changes nothing; a picked folder is sent with the typed ID and the list's revision", async () => {
    const calls: Call[] = [];
    const added = {
      id: "notes", source: { path: "/skills/notes" }, name: "notes", description: "", contentHash: `sha256:${"a".repeat(64)}`,
      status: "verified", usedByBots: [],
    };
    let library: { revision: string; skills: unknown[] } = { revision: "r1", skills: [] };
    let picks = 0;
    let adds = 0;
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return library;
      if (method === "shell.pickFolder") return ++picks === 1 ? null : { path: "/skills/notes" };
      if (method !== "settings.addSkillFolder") return null;
      if (++adds === 1) return { ok: false, code: "skill_already_saved", message: "Host text" };
      library = { revision: "r2", skills: [added] };
      return { ok: true, library };
    });
    await app.waitUntil(() => app.enabled("id:skills-add"));

    await app.press("id:skills-add");
    await app.waitUntil(() => count(calls, "shell.pickFolder") === 1 && app.enabled("id:skills-add"));
    expect(app.shows("id:skills-add-draft")).toBe(false);
    expect(app.shows("id:skills-error")).toBe(false);

    await app.press("id:skills-add");
    await app.waitFor("id:skills-add-draft");
    await app.type("id:skills-add-id", "notes");
    await app.press("id:skills-add-confirm");
    await app.waitFor("id:skills-error");
    expect(app.value("id:skills-add-id")).toBe("notes");

    await app.press("id:skills-add-confirm");
    await app.waitFor("id:skill-notes");
    expect(app.shows("id:skills-add-draft")).toBe(false);
    const sent = { id: "notes", path: "/skills/notes", expectedRevision: "r1" };
    expect(skillParams(calls, "settings.addSkillFolder")).toEqual([sent, sent]);
  });

  test("Import from my AIs (#2896): the banner counts what can come in, View says why the rest can't, Import all brings them in and re-reads Skills", async () => {
    const calls: Call[] = [];
    const tool = (key: string, name: string, status: string, extra: Record<string, unknown> = {}) => ({
      key, kind: key.includes(":skill:") ? "skill" : "mcp", source: key.split(":")[0], name, status, ...extra,
    });
    let found = [
      tool("claude:skill:slides", "slides", "importable", { id: "slides", description: "Builds a deck" }),
      tool("claude:mcp:fetch", "fetch", "importable", { id: "fetch" }),
      tool("claude:mcp:notion", "notion", "remote", { id: "notion" }),
      tool("codex:mcp:github", "github", "needs_key", { id: "github" }),
      tool("codex:skill:pdf", "pdf", "added", { id: "pdf" }),
    ];
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.scan") return { found };
      if (method !== "tools.import") return null;
      found = found.map((entry) => (params.keys.includes(entry.key) ? { ...entry, status: "added" } : entry));
      return { results: params.keys.map((key: string) => ({ key, ok: true, id: key.split(":")[2] })), found };
    });
    await app.waitFor("id:settings-tools-import-all");
    expect(app.shows("text:Found 2 tools in your Claude")).toBe(true);
    expect(app.shows("text:slides, fetch")).toBe(true);

    await app.press("id:settings-tools-import-view");
    await app.waitFor("id:settings-tools-import-list");
    expect(app.shows("id:settings-tools-found-claude:mcp:notion-line >> text:From Claude · unsupported online connection")).toBe(true);
    expect(app.shows("id:settings-tools-found-codex:mcp:github-line >> text:From Codex · unsupported key setup")).toBe(true);
    expect(app.shows("id:settings-tools-found-claude:mcp:notion-import")).toBe(false);
    expect(app.shows("id:settings-tools-found-codex:skill:pdf")).toBe(false);

    const skillReads = count(calls, "settings.skills");
    await app.press("id:settings-tools-import-all");
    await app.waitFor("id:settings-tools-import-outcome");
    expect(calls.filter((call) => call.method === "tools.import").map((call) => call.params)).toEqual([{ keys: ["claude:skill:slides", "claude:mcp:fetch"] }]);
    expect(app.shows("text:Imported 2")).toBe(true);
    expect(app.shows("id:settings-tools-import-all")).toBe(false);
    await app.waitUntil(() => count(calls, "settings.skills") > skillReads);
  });

  const today = new Date().toISOString().slice(0, 10);
  const catalogEntry = (id: string, category: string, extra: Record<string, unknown> = {}) => ({
    id, kind: "skill", category, publisher: "app", verified: true, featured: false, addedOn: today, status: "addable", missing: [], ...extra,
  });

  test("Linear opens the Add dialog with its address filled in, Escape cancels, then sign-in adds it to both views (#3265)", async () => {
    const calls: Call[] = [];
    const address = "https://mcp.linear.app/mcp";
    const connection = { kind: "oauth", key: "address:linear-mcp", revision: "r1", target: "https://mcp.linear.app", connected: false };
    let added = false;
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      const status = added ? "added" : "remote";
      if (method === "tools.scan") return { found: [{ key: "claude:mcp:linear", kind: "mcp", source: "claude", name: "Linear", status, address }] };
      if (method === "tools.catalog") return { entries: [catalogEntry("linear-mcp", "code", { kind: "mcp", status, address })] };
      if (method === "tools.prepareAddress") return { ok: true, connection };
      if (method !== "tools.connect") return null;
      added = true;
      return { ok: true, id: "linear-mcp" };
    });
    await app.waitFor("id:settings-tools-import-view");
    expect(app.shows("id:settings-tools-import-all")).toBe(false);
    await app.press("id:settings-tools-import-view");
    const button = "id:settings-tools-found-claude:mcp:linear-connect";
    await app.press(button);
    await app.waitFor("id:tool-add-address");
    expect(app.value("id:tool-add-address")).toBe(address);
    expect(app.value("id:tool-add-name")).toBe("Linear");
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows("id:tool-add"));
    expect(count(calls, "tools.prepareAddress")).toBe(0);
    await app.press(button);
    await app.press("id:tool-add-submit");
    await app.waitFor("id:tool-connect-target");
    expect(app.shows("id:tool-connect-key")).toBe(false);
    await app.press("id:tool-connect-submit");
    await app.waitFor("id:tools-catalog-linear-mcp-added");
    await app.waitUntil(() => !app.shows("id:settings-tools-import-view"));
    expect(skillParams(calls, "tools.prepareAddress")).toEqual([{ name: "Linear", address }]);
    expect(skillParams(calls, "tools.connect")).toEqual([{ key: connection.key, revision: "r1" }]);
    expect(count(calls, "keys.submit")).toBe(0);
    expect(count(calls, "bot.save")).toBe(0);
  });

  test("A catalog key goes only to custody and a changed program needs a new review (#2978)", async () => {
    const calls: Call[] = [];
    const connection = { kind: "key", key: "catalog:brave-search-mcp", target: "/tools/brave-search-mcp-server", revision: "r1" };
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries: [catalogEntry("brave-search-mcp", "web", { kind: "mcp", status: "needs_key", connection })] };
      if (method === "keys.submit") return { stored: true, revision: params.revision };
      if (method === "tools.connect") return { ok: false, code: "tool_changed" };
      return null;
    });
    await app.waitFor("id:tools-catalog-brave-search-mcp-connect");
    await app.press("id:tools-catalog-brave-search-mcp-connect");
    await app.waitFor("id:tool-connect-key");
    await app.type("id:tool-connect-key", "fixture-only");
    await app.press("id:tool-connect-submit");
    await app.waitFor("id:tool-connect-error");
    expect(app.shows("text:This tool changed. Review it again.")).toBe(true);
    expect(app.shows("id:tool-connect-submit")).toBe(false);
    expect(skillParams(calls, "keys.submit")).toEqual([{ op: "tool_credential", revision: "r1", secret: "fixture-only" }]);
    expect(skillParams(calls, "tools.connect")).toEqual([{ key: connection.key, revision: "r1" }]);
    expect(count(calls, "tools.add")).toBe(0);
    expect(count(calls, "tools.import")).toBe(0);
    await app.press("id:tool-connect-cancel");
    await app.waitUntil(() => count(calls, "tools.catalog") === 2);
  });

  test("A different custody revision cannot add a tool (#2978)", async () => {
    const calls: Call[] = [];
    const connection = { kind: "key", key: "catalog:brave-search-mcp", target: "/tools/brave-search-mcp-server", revision: "a".repeat(64) };
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries: [catalogEntry("brave-search-mcp", "web", { kind: "mcp", status: "needs_key", connection })] };
      if (method === "keys.submit") return { stored: true, revision: "b".repeat(64) };
      return null;
    });
    await app.waitFor("id:tools-catalog-brave-search-mcp-connect");
    await app.press("id:tools-catalog-brave-search-mcp-connect");
    await app.waitFor("id:tool-connect-key");
    await app.type("id:tool-connect-key", "fixture-only");
    await app.press("id:tool-connect-submit");
    await app.waitFor("id:tool-connect-error");
    expect(count(calls, "tools.connect")).toBe(0);
    expect(app.shows("id:tool-connect-key")).toBe(false);
  });

  test("a shelf holds two 320 pt rows side by side when they fit the page column, else one, never wider than the page (#2994)", async () => {
    expect([0, 320, 671, 672, 1100, 2000].map(shelfColumns)).toEqual([1, 1, 1, 2, 2, 2]);
    const entries = ["a", "b", "c", "d", "e", "f", "g"].map((id) => catalogEntry(id, "docs", { featured: true }));
    const app = await openSkills([], (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries };
      return null;
    });
    await app.waitFor("id:tools-catalog-featured");
    const top = (id: string) => app.layout(`id:tools-catalog-${id}`)!.y;
    await app.setViewport(1920, 2400);
    await app.waitUntil(() => top("b") === top("a"));
    expect(top("c") > top("a")).toBe(true);
    await app.setViewport(840, 2400);
    await app.waitUntil(() => top("b") > top("a"));
    expect(app.layout("id:tools-catalog-featured-grid")!.width <= app.layout("id:settings-scroll")!.width).toBe(true);
  });

  test("the catalog shows Featured and New, filters by search and kind, and Add puts a tool in the library", async () => {
    const calls: Call[] = [];
    let entries = [
      catalogEntry("pdf", "docs", { publisher: "anthropic", featured: true }),
      catalogEntry("weekly-report", "writing", { featured: true, status: "added" }),
      catalogEntry("email-reply", "calendar"),
      catalogEntry("theme-factory", "design", { publisher: "anthropic", addedOn: "2020-01-01" }),
    ];
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries };
      if (method !== "tools.add") return null;
      entries = entries.map((entry) => (entry.id === params.id ? { ...entry, status: "added" } : entry));
      return { ok: true, id: params.id, entries };
    });
    await app.waitFor("id:tools-catalog-featured");
    expect(app.shows("id:tools-catalog-featured >> id:tools-catalog-pdf")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf >> text:Anthropic")).toBe(true);
    expect(app.shows("id:tools-catalog-featured >> id:tools-catalog-weekly-report-added")).toBe(true);
    // New holds what came in this month and is not already featured; an old entry waits for a filter or a search.
    expect(app.shows("id:tools-catalog-new >> id:tools-catalog-email-reply")).toBe(true);
    expect(app.shows("id:tools-catalog-new >> id:tools-catalog-pdf")).toBe(false);
    expect(app.shows("id:tools-catalog-theme-factory")).toBe(false);
    await app.press("id:tools-catalog-category-design");
    await app.waitFor("id:tools-catalog-results");
    expect(app.shows("id:tools-catalog-theme-factory")).toBe(true);
    expect(app.shows("id:tools-catalog-weekly-report")).toBe(false);
    expect(app.shows("id:tools-catalog-results >> text:1 found")).toBe(true);
    await app.press("id:tools-catalog-category-design");
    await app.type("id:tools-catalog-search", "reply");
    await app.waitUntil(() => app.shows("id:tools-catalog-results >> text:1 found"));
    expect(app.shows("id:tools-catalog-email-reply")).toBe(true);
    await app.clear("id:tools-catalog-search");
    await app.type("id:tools-catalog-search", "nothing like this");
    await app.waitFor("id:tools-catalog-none");
    await app.clear("id:tools-catalog-search");
    await app.waitFor("id:tools-catalog-featured");

    const skillReads = count(calls, "settings.skills");
    expect(app.accessibility("id:tools-catalog-email-reply-add")?.label).toBe("Add Email replies");
    await app.press("id:tools-catalog-email-reply-add");
    await app.waitFor("id:tools-catalog-email-reply-added");
    expect(calls.filter((call) => call.method === "tools.add").map((call) => call.params)).toEqual([{ id: "email-reply" }]);
    await app.waitUntil(() => count(calls, "settings.skills") > skillReads);
  });

  test("removing a catalog skill from the library reads the catalog again, so its card can be added again", async () => {
    const calls: Call[] = [];
    const skill = {
      id: "weekly-report", source: { path: "/host/tools/catalog/weekly-report/abc" }, name: "weekly-report", description: "",
      contentHash: `sha256:${"a".repeat(64)}`, status: "verified", usedByBots: [],
    };
    let library: { revision: string; skills: unknown[] } = { revision: "r1", skills: [skill] };
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return library;
      if (method === "tools.catalog") {
        return { entries: [catalogEntry("weekly-report", "writing", { featured: true, status: library.skills.length > 0 ? "added" : "addable" })] };
      }
      if (method !== "settings.removeSkill") return null;
      library = { revision: "r2", skills: [] };
      return { ok: true, library };
    });
    await app.waitFor("id:tools-catalog-weekly-report-added");
    await app.press("id:skill-weekly-report-remove");
    await app.waitFor("id:skills-remove-dialog");
    await app.press("id:skills-remove-confirm");
    await app.waitFor("id:tools-catalog-weekly-report-add");
    expect(count(calls, "tools.catalog")).toBe(2);
  });

  test("a catalog card whose needs this computer lacks says what is missing and offers no Add", async () => {
    const calls: Call[] = [];
    const entries = [catalogEntry("pdf", "docs", {
      publisher: "anthropic", featured: true, status: "needs_program",
      missing: [{ kind: "program", name: "soffice" }, { kind: "python", name: "pdfplumber" }],
    })];
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries };
      return null;
    });
    await app.waitFor("id:tools-catalog-pdf-needs");
    expect(app.shows("id:tools-catalog-pdf-needs >> text:Needs LibreOffice, Python package pdfplumber on this computer first")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-add")).toBe(false);
    expect(app.shows("id:tools-catalog-pdf-added")).toBe(false);
  });

  const MiB = 1024 * 1024;
  const xlsxNeeds = {
    publisher: "anthropic", featured: true, status: "needs_program",
    missing: [{ kind: "program", name: "soffice" }, { kind: "python", name: "openpyxl" }],
    install: { items: [{ kind: "files", bytes: 60 * MiB }, { kind: "libreoffice", bytes: 330 * MiB }], supported: true },
  };

  test("Install and add installs what a card needs, shows progress, and adds it once installed", async () => {
    const calls: Call[] = [];
    let entries: any[] = [catalogEntry("pdf", "data", xlsxNeeds)];
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries };
      if (method !== "tools.install") return null;
      entries = entries.map((entry) => ({ ...entry, progress: { state: "downloading", kind: "libreoffice", step: 2, steps: 3, fraction: 0.42 } }));
      return { queued: true };
    });
    await app.waitFor("id:tools-catalog-pdf-needs");
    expect(app.shows("id:tools-catalog-pdf-needs >> text:2 more to install first, about 390 MB to download")).toBe(true);
    expect(app.accessibility("id:tools-catalog-pdf-install")?.label).toBe("Install and add PDF");

    await app.press("id:tools-catalog-pdf-what");
    await app.waitFor("id:tools-catalog-pdf-item-libreoffice");
    expect(app.shows("id:tools-catalog-pdf-item-libreoffice >> text:about 330 MB to download")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-item-files >> text:File tools")).toBe(true);
    await app.press("id:tools-catalog-pdf-details-install");

    await app.waitFor("id:tools-catalog-pdf-progress");
    expect(skillParams(calls, "tools.install")).toEqual([{ id: "pdf" }]);
    expect(app.shows("id:tools-catalog-pdf-progress >> text:Downloading LibreOffice · 2/3")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-progress >> text:42%")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-install")).toBe(false);

    // Everything installed, the skill itself still being added: the card is addable but keeps its bar and Cancel.
    entries = entries.map(({ install: _plan, ...entry }) => ({ ...entry, status: "addable", missing: [], progress: { state: "installing", step: 3, steps: 3 } }));
    await app.waitUntil(() => app.shows("id:tools-catalog-pdf-progress >> text:Installed, adding…"));
    expect(app.shows("id:tools-catalog-pdf-cancel")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-add")).toBe(false);

    const skillReads = count(calls, "settings.skills");
    entries = entries.map(({ progress: _done, ...entry }) => ({ ...entry, status: "added" }));
    // The card reads its progress every second while it installs.
    await app.waitFor("id:tools-catalog-pdf-installed");
    expect(app.shows("id:tools-catalog-pdf-added")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-installed >> text:Installed and added")).toBe(true);
    await app.waitUntil(() => count(calls, "settings.skills") > skillReads);
  });

  test("an install that failed says why in plain words and offers Retry; Cancel stops a running one", async () => {
    const calls: Call[] = [];
    let entries: any[] = [
      catalogEntry("pdf", "docs", { ...xlsxNeeds, progress: { state: "failed", step: 1, steps: 3, error: "network" } }),
      catalogEntry("weekly-report", "writing", { ...xlsxNeeds, progress: { state: "queued", step: 0, steps: 0 } }),
    ];
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries };
      if (method === "tools.installCancel") {
        entries = entries.map((entry) => (entry.id === params.id ? { ...entry, progress: { state: "failed", step: 0, steps: 0, error: "cancelled" } } : entry));
        return { cancelled: true };
      }
      return null;
    });
    await app.waitFor("id:tools-catalog-pdf-install-error");
    expect(app.shows("id:tools-catalog-pdf-install-error >> text:Didn't install: the network dropped. Check your connection and try again.")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-install >> text:Retry")).toBe(true);
    expect(app.shows("id:tools-catalog-weekly-report-progress >> text:Waiting: starts when the one before it finishes")).toBe(true);

    await app.press("id:tools-catalog-weekly-report-cancel");
    await app.waitFor("id:tools-catalog-weekly-report-install");
    expect(skillParams(calls, "tools.installCancel")).toEqual([{ id: "weekly-report" }]);
    // A cancelled install is no failure: the card offers the install again with no error.
    expect(app.shows("id:tools-catalog-weekly-report-install >> text:Install and add")).toBe(true);
    expect(app.shows("id:tools-catalog-weekly-report-install-error")).toBe(false);
  });

  test("Device status lists what the Tools library installed for Bots, with its size, and Remove takes it away", async () => {
    const calls: Call[] = [];
    let items = [{ kind: "files", bytes: 380 * MiB }, { kind: "libreoffice", bytes: 1.3 * 1024 * MiB }];
    const app = await openSkills(calls, (method, params) => {
      if (method === "tools.installed") return { items };
      if (method !== "tools.uninstall") return null;
      items = items.filter((item) => item.kind !== params.kind);
      return { ok: true };
    });
    await app.press("id:settings-nav-device");
    await app.waitFor("id:settings-bot-components");
    expect(app.shows("id:settings-bot-components-files >> text:Uses 380 MB")).toBe(true);
    expect(app.shows("id:settings-bot-components-libreoffice >> text:Uses 1.3 GB")).toBe(true);
    await app.press("id:settings-bot-components-libreoffice-remove");
    await app.waitUntil(() => !app.shows("id:settings-bot-components-libreoffice"));
    expect(skillParams(calls, "tools.uninstall")).toEqual([{ kind: "libreoffice" }]);
    expect(app.shows("id:settings-bot-components-files")).toBe(true);
  });

  test("a catalog add that fails says why on its card and leaves it addable", async () => {
    const calls: Call[] = [];
    const entries = [catalogEntry("pdf", "docs", { publisher: "anthropic", featured: true })];
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.catalog") return { entries };
      if (method === "tools.add") return { ok: false, code: "catalog_download_failed", message: "HTTP 503", entries };
      return null;
    });
    await app.waitFor("id:tools-catalog-pdf-add");
    await app.press("id:tools-catalog-pdf-add");
    await app.waitFor("id:tools-catalog-pdf-error");
    expect(app.shows("id:tools-catalog-pdf-error >> text:Couldn't download it. Check your connection and try again.")).toBe(true);
    expect(app.enabled("id:tools-catalog-pdf-add")).toBe(true);
    expect(app.shows("id:tools-catalog-pdf-added")).toBe(false);
  });

  test("the catalog shows nothing when the Host has no tools domain", async () => {
    const calls: Call[] = [];
    const app = await openSkills(calls, (method) => (method === "settings.skills" ? { revision: "r1", skills: [] } : null));
    await app.waitUntil(() => count(calls, "tools.catalog") === 1);
    expect(app.shows("id:tools-catalog")).toBe(false);
  });

  test("Import from my AIs still lists tools that can't come in, with no Import all", async () => {
    const calls: Call[] = [];
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.scan") return { found: [{ key: "claude:mcp:notion", kind: "mcp", source: "claude", name: "notion", id: "notion", status: "remote" }] };
      return null;
    });
    await app.waitFor("id:settings-tools-import-view");
    expect(app.shows("text:1 tool in your Claude can't come in yet")).toBe(true);
    expect(app.shows("id:settings-tools-import-all")).toBe(false);
    await app.press("id:settings-tools-import-view");
    await app.waitFor("id:settings-tools-found-claude:mcp:notion");
  });

  test("Import all sends a large library in turns of 128, the Host's limit", async () => {
    const calls: Call[] = [];
    let found = Array.from({ length: 130 }, (_, index) => ({
      key: `claude:mcp:s${index}`, kind: "mcp", source: "claude", name: `s${index}`, id: `s${index}`, status: "importable",
    }));
    const app = await openSkills(calls, (method, params) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      if (method === "tools.scan") return { found };
      if (method !== "tools.import") return null;
      found = found.map((entry) => (params.keys.includes(entry.key) ? { ...entry, status: "added" } : entry));
      return { results: params.keys.map((key: string) => ({ key, ok: true, id: key.split(":")[2] })), found };
    });
    await app.waitFor("id:settings-tools-import-all");
    await app.press("id:settings-tools-import-all");
    await app.waitFor("id:settings-tools-import-outcome");
    expect(calls.filter((call) => call.method === "tools.import").map((call) => call.params.keys.length)).toEqual([128, 2]);
    expect(app.shows("text:Imported 130")).toBe(true);
  });

  test("Import from my AIs shows nothing when the AIs have nothing new, or the Host has no tools domain", async () => {
    const calls: Call[] = [];
    const app = await openSkills(calls, (method) => {
      if (method === "settings.skills") return { revision: "r1", skills: [] };
      return null;
    });
    await app.waitUntil(() => count(calls, "tools.scan") === 1);
    expect(app.shows("id:settings-tools-import-all")).toBe(false);
    expect(app.shows("id:settings-tools-import-error")).toBe(false);
  });

  test("Reload shows the Host's checked library, and Agents follow each model's skills support", async () => {
    const calls: Call[] = [];
    const entry = {
      id: "review", source: { path: "/skills/review" }, status: "missing", code: "path_not_found", message: "no such folder", usedByBots: [],
    };
    const base = settingsShell(calls)["byok-nsh-adapter"];
    const models = [{ id: "pi", label: "Pi", skills: true }, { id: "codex", label: "Codex", skills: false }];
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 2400, locale: "en-US",
      modules: {
        "byok-nsh-adapter": {
          ...base,
          "ByokShell.call": (method: string, params: any) => {
            if (method === "board.view") return { bots: [RETURNING_BOT], roles: [FIRST_ROLE], models, groups: [], needsYou: 0, busy: false };
            if (method === "settings.skills") return { revision: "r1", skills: [entry] };
            if (method !== "settings.reloadSkills") return base["ByokShell.call"](method, params);
            calls.push({ method, params });
            return { ok: true, library: { revision: "r2", skills: [{ ...entry, status: "invalid", code: "entry_missing", message: "no SKILL.md" }] } };
          },
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-skills");
    await app.waitUntil(() => app.shows("id:skill-review-status >> text:Folder missing"));
    await app.press("id:skills-reload");
    await app.waitUntil(() => app.shows("id:skill-review-status >> text:Can’t be used"));
    expect(count(calls, "settings.reloadSkills")).toBe(1);

    const { en } = skillsTranslations;
    // Only the AIs that can't use Bot skills are named, in one line.
    expect(app.shows(`text:${en["skills.agentsCant"].replace("%{names}", "Codex")}`)).toBe(true);
  });

  test("the next-message switch saves the moment it changes, and a failed save puts it back", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: settingsShell(calls) });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-next-prompt-switch");
    expect(app.accessibility("id:settings-next-prompt-switch")?.checked).toBe("true");
    await app.press("id:settings-next-prompt-switch");
    await app.waitUntil(() => count(calls, "settings.setNextPrompt") === 1);
    expect(calls.find((call) => call.method === "settings.setNextPrompt")?.params).toEqual({ enabled: false });
    await app.waitUntil(() => app.accessibility("id:settings-next-prompt-switch")?.checked === "false");
    expect(app.shows("id:settings-next-prompt-error")).toBe(false);
    // A save keeps the form: no new settings read.
    expect(count(calls, "settings.get")).toBe(1);

    const failing: Call[] = [];
    const broken = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: settingsShell(failing, { nextPromptFails: true }) });
    await broken.keyboard.press("mod+,");
    await broken.waitFor("id:settings-next-prompt-switch");
    await broken.press("id:settings-next-prompt-switch");
    await broken.waitFor("id:settings-next-prompt-error");
    expect(broken.accessibility("id:settings-next-prompt-switch")?.checked).toBe("true");
  });

  test("the AI that tidies saves the moment it changes, and has no switch; the models come from the shared board.view", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", { platform: "macos", width: 1280, height: 900, modules: settingsShell(calls) });
    const saved = () => calls.filter((call) => call.method === "settings.setDreaming").map((call) => call.params);
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dreaming-form");
    // Whether a Bot tidies its memory is a setting of the Bot.
    expect(app.shows("id:settings-dreaming-switch")).toBe(false);
    expect(app.shows("id:settings-dreaming-model >> text:Pi › Model One")).toBe(true);

    await app.press("id:settings-dreaming-model");
    await app.press("role:option[Model Two]");
    await app.waitFor("id:settings-dreaming-result");
    expect(saved()).toEqual([{ models: ["m2"] }]);
    await app.waitFor("id:settings-dreaming-model >> text:Pi › Model Two");

    await app.press("id:settings-dreaming-model");
    await app.press("role:option[Each Bot’s own AI]");
    await app.waitUntil(() => saved().length === 2);
    expect(saved()[1]).toEqual({ models: [] });

    // A save keeps the form: no new settings read.
    expect(count(calls, "settings.get")).toBe(1);
    expect(count(calls, "settings.device")).toBe(0);
    expect(count(calls, "board.view")).toBe(1);
  });

  test("a saved list keeps its first AI, and one that left the catalog stays listed until another is picked", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: settingsShell(calls, { dreaming: () => ({ models: ["gone", "m1"] }) }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dreaming-model >> text:gone (no longer available)");

    await app.press("id:settings-dreaming-model");
    await app.press("role:option[Model One]");
    await app.waitFor("id:settings-dreaming-result");
    expect(calls.filter((call) => call.method === "settings.setDreaming").map((call) => call.params)).toEqual([
      { models: ["m1"] },
    ]);
    await app.press("id:settings-dreaming-model");
    expect(app.shows("role:option[gone (no longer available)]")).toBe(false);
  });

  test("a refused save puts the AI back and says why", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: settingsShell(calls, {
        save: () => {
          throw Object.assign(new Error("refused"), { code: "invalid_params" });
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dreaming-form");
    await app.press("id:settings-dreaming-model");
    await app.press("role:option[Model Two]");
    await app.waitFor("id:settings-dreaming-error");
    expect(app.shows("id:settings-dreaming-model >> text:Pi › Model One")).toBe(true);
    expect(app.enabled("id:settings-dreaming-model")).toBe(true);
  });

  test("a save that outlives a page switch holds the remounted read until it settles", async () => {
    const calls: Call[] = [];
    let stored: DreamingSetting = { models: ["m1"] };
    let checkedWhileSaving: Promise<void> | undefined;
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      // A manual clock bounds how long a step settles while the save is in flight.
      clock: {},
      modules: settingsShell(calls, {
        dreaming: () => stored,
        save: async (setting) => {
          checkedWhileSaving = checkWhileSaving();
          await checkedWhileSaving;
          stored = setting;
          return { dreaming: setting };
        },
      }),
    });

    // The handler drives the page switch before replying, even if waitUntil serves the save.
    async function checkWhileSaving(): Promise<void> {
      await app.press("id:settings-nav-device");
      await app.waitUntil(() => count(calls, "settings.device") === 1);
      await app.press("id:settings-nav-general");
      await app.waitFor("id:settings-dreaming");
      expect(app.shows("id:settings-dreaming-form")).toBe(false);
      expect(count(calls, "settings.get")).toBe(1);
    }

    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dreaming-form");
    await app.press("id:settings-dreaming-model");
    await app.press("role:option[Model Two]");
    await app.waitUntil(() => count(calls, "settings.setDreaming") === 1);
    await checkedWhileSaving;
    await app.waitFor("id:settings-dreaming-form");
    expect(count(calls, "settings.get")).toBe(2);
    expect(app.shows("id:settings-dreaming-model >> text:Pi › Model Two")).toBe(true);
  });

  test("a Settings view left before a running save settles sends no read once it settles", async () => {
    const calls: Call[] = [];
    let checkedWhileSaving: Promise<void> | undefined;
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      // A manual clock bounds how long a step settles while the save is in flight.
      clock: {},
      modules: settingsShell(calls, {
        save: async (setting) => {
          checkedWhileSaving = checkWhileSaving();
          await checkedWhileSaving;
          return { dreaming: setting };
        },
      }),
    });

    async function checkWhileSaving(): Promise<void> {
      await app.press("id:settings-nav-mcp");
      await app.press("id:settings-nav-general");
      await app.waitFor("id:settings-dreaming");
      await app.press("id:settings-back");
      await app.waitFor("id:settings-section", { state: "gone" });
    }

    await app.keyboard.press("mod+,");
    await app.waitFor("id:settings-dreaming-form");
    await app.press("id:settings-dreaming-model");
    await app.press("role:option[Model Two]");
    await app.waitUntil(() => count(calls, "settings.setDreaming") === 1);
    await checkedWhileSaving;
    await app.wait(100);
    expect(count(calls, "settings.get")).toBe(1);
  });

  test("while no Host runs (the start refused), nothing loads and diagnostics export is disabled with its note", async () => {
    const calls: Call[] = [];
    // A starting, restarting, stopped or failed Host takes the whole window (#2701); Settings stays reachable only
    // when no supervisor runs at all.
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: {
        "byok-nsh-adapter": {
          ...settingsShell(calls)["byok-nsh-adapter"],
          "ByokShell.start": () => {
            throw Object.assign(new Error("No packaged Host binary"), { code: "host_exited" });
          },
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-device");
    await app.waitFor("id:settings-diagnostics-btn");
    expect(app.enabled("id:settings-diagnostics-btn")).toBe(false);
    expect(app.enabled("id:settings-refresh")).toBe(false);
    await app.wait(50);
    expect(count(calls, "settings.device")).toBe(0);
    expect(count(calls, "settings.get")).toBe(0);
    expect(count(calls, "settings.exportDiagnostics")).toBe(0);
  });

  test("at the 840 px minimum window width, the agent status badges stay inside their rows", async () => {
    const calls: Call[] = [];
    const app = await open("../../../App.tsx", {
      platform: "linux",
      width: 840,
      height: 560,
      modules: settingsShell(calls, {
        device: () => ({ ...DEVICE, brains: [DEVICE.brains[0]!, { id: "codex", present: true, outcome: "available", version: "1.0.0", authPresent: false }] }),
      }),
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-device");
    await app.waitFor("id:settings-brain-codex-status");
    for (const id of ["pi", "codex"]) {
      const row = app.layout(`id:settings-brain-${id}`)!;
      const badge = app.layout(`id:settings-brain-${id}-status`)!;
      expect(badge.x + badge.width <= row.x + row.width).toBe(true);
    }
    await app.press("id:settings-nav-agents");
    await app.waitFor("id:settings-agent-codex-status");
    const agentRow = app.layout("id:settings-agent-codex")!;
    for (const id of ["settings-agent-codex-status", "settings-agent-codex-check-again"]) {
      const part = app.layout(`id:${id}`)!;
      expect(part.x + part.width <= agentRow.x + agentRow.width).toBe(true);
    }
    const keys = app.layout("id:settings-agents-pi")!;
    const keysRow = app.layout("id:settings-agents-pi-row")!;
    expect(keys.x + keys.width <= keysRow.x + keysRow.width).toBe(true);
  });

  test("AgentsPanel shows each AI on one row with its status, offers Sign in only where the app can run it, and Check again sends checkAuth: true", async () => {
    const calls: Call[] = [];
    const initialBrains: BrainView[] = [
      {
        id: "claude",
        present: true,
        outcome: "available",
        version: "2.1.0",
        verdict: "allow",
        authPresent: false,
        executablePath: "/usr/local/bin/claude",
        executableSource: "path",
      },
      {
        id: "codex",
        present: true,
        outcome: "refused",
        reason: "version_unsupported",
        minimumVersion: "0.174.0",
        unsupportedVersion: { installedVersion: "0.50.0", requiredVersion: "0.174.0" },
        upgrade: {
          state: "required",
          installedVersion: "0.50.0",
          minimumVersion: "0.174.0",
          command: "upgradeBrain({ installRoot, brainId: 'codex' })",
        },
      },
      { id: "opencode", present: true, outcome: "available", version: "0.9.0" },
      { id: "grok", present: false, outcome: "timeout" },
      { id: "dsh", present: true, outcome: "available", version: "0.1.0", verdict: "block" },
      { id: "agy", present: false, outcome: "not-found" },
      { id: "pi", present: false, outcome: "refused", reason: "brain_environment_unavailable" },
    ];
    let checked = false;
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: settingsShell(calls, {
        device: (params) => {
          if (params?.checkAuth === true) {
            checked = true;
            return { ...DEVICE, brains: initialBrains.map((rt) => (rt.id === "claude" ? { ...rt, authPresent: true } : rt)) };
          }
          return { ...DEVICE, brains: initialBrains };
        },
        agents: (method) => (method === "agents.view" ? agentsView() : null),
      }),
    });

    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-agents");
    await app.waitFor("id:settings-agent-claude-sign-in");

    // Each status shows the glyph and label of brainStatus.ts (StatusGlyphs board): the label never depends on colour.
    const glyphs = [
      ["claude", "▲", "signed out"],
      ["codex", "↑", "needs update"],
      ["opencode", "?", "not checked"],
      ["grok", "◐", "check timed out"],
      ["dsh", "⊘", "version can’t be used"],
    ] as const;
    for (const [id, symbol, label] of glyphs) {
      expect(app.accessibility(`id:settings-agent-${id}-status`)?.label).toBe(label);
      expect(app.shows(`id:settings-agent-${id}-status >> text:${symbol}`)).toBe(true);
    }
    // Each row says in plain words what the person can do now.
    expect(app.shows("id:settings-agent-claude-line >> text:Not signed in yet")).toBe(true);
    expect(app.shows("id:settings-agent-codex-line >> text:Needs an update")).toBe(true);
    // One that is not installed folds under the count.
    expect(app.shows("id:settings-agent-agy")).toBe(false);
    expect(app.shows("id:settings-agents-missing-open >> text:1 not installed")).toBe(true);
    expect(app.shows("id:settings-agent-grok-line >> text:The check took too long")).toBe(true);
    // Pi uses API keys: its own row opens them, and it is not an AI row.
    expect(app.shows("id:settings-agent-pi")).toBe(false);
    expect(app.shows("id:settings-agents-pi-row")).toBe(true);
    const text = app.texts().join(" ");
    for (const word of ["brain_environment_unavailable", "claude auth login", "codex login", "Terminal", "0.174.0"]) {
      expect(text).not.toContain(word);
    }

    // Only an installed AI the app can sign in to offers Sign in; the others offer Check again.
    expect(app.shows("id:settings-agent-claude-sign-in >> text:Sign in")).toBe(true);
    expect(app.shows("id:settings-agent-claude-check-again")).toBe(false);
    for (const id of ["codex", "opencode", "grok", "dsh"]) {
      expect(app.shows(`id:settings-agent-${id}-sign-in`)).toBe(false);
      expect(app.enabled(`id:settings-agent-${id}-check-again`)).toBe(true);
    }

    // No program path, versions or checks on the page (owner 2026-12-11).
    expect(app.shows("text:/^\\/usr\\/local\\/bin\\/claude$/")).toBe(false);
    expect(app.shows("id:settings-agents-details")).toBe(false);

    // Initial load sends default (no checkAuth: true).
    const initialCalls = calls.filter((call) => call.method === "settings.device");
    expect(initialCalls).toHaveLength(1);
    expect(initialCalls[0]?.params).toBeNull();

    // Check again sends { checkAuth: true } without reading settings.get again (General read it once on the way).
    await app.press("id:settings-agent-opencode-check-again");
    await app.waitUntil(() => checked && app.shows("id:settings-agent-claude-line >> text:Signed in"));
    // A signed-in AI shows no badge and no button: switch account and check again sit in its ⋯ menu.
    expect(app.shows("id:settings-agent-claude-status")).toBe(false);
    expect(app.shows("id:settings-agent-claude-sign-in")).toBe(false);
    await app.press("id:settings-agent-claude-more");
    expect(app.shows("id:settings-agent-claude-sign-in >> text:Switch account")).toBe(true);
    await app.keyboard.press("Escape");
    expect(count(calls, "settings.get")).toBe(1);
    const deviceCalls = calls.filter((call) => call.method === "settings.device");
    expect(deviceCalls).toHaveLength(2);
    expect(deviceCalls[1]?.params).toEqual({ checkAuth: true });

    // Device's Check again stays on the default no-probe call.
    await app.press("id:settings-nav-device");
    await app.waitUntil(() => count(calls, "settings.device") === 3);
    await app.press("id:settings-refresh");
    await app.waitUntil(() => count(calls, "settings.device") === 4);
    expect(calls.filter((call) => call.method === "settings.device").slice(2).map((call) => call.params)).toEqual([null, null]);

    // A signed-in AI's Check again (in its ⋯ menu) re-reads only that AI's quota; the others keep theirs (#3030).
    await app.press("id:settings-nav-agents");
    await app.press("id:settings-agent-claude-more");
    await app.press("id:settings-agent-claude-check-again");
    await app.waitUntil(() => count(calls, "usage.refresh") === 1);
    expect(calls.find((call) => call.method === "usage.refresh")?.params).toEqual({ target: "brain", brainId: "claude" });
  });

  test("without the Host's sign-in, no AI offers Sign in and each offers Check again", async () => {
    const calls: Call[] = [];
    const brains: BrainView[] = [
      { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: false },
    ];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: settingsShell(calls, { device: () => ({ ...DEVICE, brains }) }),
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-agents");
    await app.waitFor("id:settings-agent-claude-check-again");
    expect(app.shows("id:settings-agent-claude-sign-in")).toBe(false);
  });

  test("Updates and Device show no saved copy, folders put aside or paths, and neither acts", async () => {
    const calls: Call[] = [];
    const base = settingsShell(calls)["byok-nsh-adapter"];
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: {
        "byok-nsh-adapter": {
          ...base,
          "ByokShell.call": (method: string, params: any) => {
            if (method === "shell.state") {
              return {
                host: { state: "running", pid: 1, activeWork: 0 }, restore: { version: "0.45.0", at: SNAPSHOT_AT }, restoreError: null,
                aside: [{ at: ASIDE_AT, paths: ["/Users/me/.byok/byok-desktop-bots.aside-2026-11-30T18-00-00.000Z"] }],
              };
            }
            return base["ByokShell.call"](method, params);
          },
        },
      },
    });
    await app.keyboard.press("mod+,");
    expect(app.shows("id:settings-nav-recovery")).toBe(false);
    await app.press("id:settings-nav-updates");
    await app.waitFor("id:update-card");
    // No saved copy, folders put aside or paths on an everyday page (owner 2026-12-11); going back is offered by the
    // startup screen only.
    await app.wait(50);
    expect(app.shows("text:/0\\.45\\.0/")).toBe(false);
    expect(app.shows("text:/byok-desktop-bots/")).toBe(false);
    for (const id of ["recovery-restore", "recovery-start-fresh", "update-snapshot"]) {
      expect(app.shows(`id:${id}`)).toBe(false);
    }

    await app.press("id:settings-nav-device");
    await app.waitFor("id:settings-device");
    expect(app.shows("text:/byok-desktop-bots/")).toBe(false);
    for (const id of ["recovery-restore", "recovery-start-fresh", "settings-recovery", "update-card"]) {
      expect(app.shows(`id:${id}`)).toBe(false);
    }
  });

  test("Sign in runs the AI's own login: link, QR and code for a phone, a pasted code goes back to it, and signed in reads the AIs again", async () => {
    const calls: Call[] = [];
    let authPresent = false;
    let signIn: any = null;
    const url = "https://claude.ai/oauth/authorize?code=true&client_id=x";
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: {
        ...settingsShell(calls, {
          device: () => ({
            ...DEVICE,
            brains: [{ id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent }],
          }),
          agents: (method, params) => {
            if (method === "agents.view") return agentsView({ claude: signIn });
            if (method === "agents.signInStart") {
              signIn = { sessionId: "s1", brain: params.brain, phase: "waiting", url, needsCode: true, expiresAt: "2026-12-07T12:00:00.000Z" };
              return { ok: true, ...signIn };
            }
            if (method === "agents.signInSubmitCode") {
              signIn = { ...signIn, phase: "verifying" };
              return { ok: true, ...signIn };
            }
            if (method === "agents.signInCancel") {
              signIn = { ...signIn, phase: "cancelled" };
              return { ok: true, ...signIn };
            }
            return null;
          },
        }),
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-agents");
    await app.press("id:settings-agent-claude-sign-in");
    await app.waitFor("id:settings-agent-claude-signin");
    expect(calls.find((call) => call.method === "agents.signInStart")?.params).toEqual({ brain: "claude" });

    // While it runs, the row says so and offers no second Sign in; the panel holds the link as a QR code and a button.
    expect(app.shows("id:settings-agent-claude-line >> text:Signing in…")).toBe(true);
    expect(app.shows("id:settings-agent-claude-sign-in")).toBe(false);
    expect(app.shows("id:settings-agent-claude-signin-qr")).toBe(true);
    expect(app.shows("id:settings-agent-claude-signin-code")).toBe(false);
    await app.press("id:settings-agent-claude-signin-open");
    await app.waitUntil(() => app.openedUrls().length === 1);
    expect(app.openedUrls()).toEqual([url]);

    // The code the browser shows goes back to the login program.
    expect(app.enabled("id:settings-agent-claude-signin-submit")).toBe(false);
    await app.type("id:settings-agent-claude-signin-input", "  abc#123  ");
    await app.press("id:settings-agent-claude-signin-submit");
    await app.waitUntil(() => calls.some((call) => call.method === "agents.signInSubmitCode"));
    expect(calls.find((call) => call.method === "agents.signInSubmitCode")?.params).toEqual({ sessionId: "s1", code: "  abc#123  " });
    await app.waitFor("id:settings-agent-claude-line >> text:Checking the code…");
    expect(app.shows("id:settings-agent-claude-signin-input")).toBe(false);

    // Signed in: the panel closes and the AIs are read again with checkAuth, so the row turns ready by itself.
    authPresent = true;
    // The app reads the view again on its own while a sign-in runs.
    signIn = { ...signIn, phase: "signedIn" };
    await app.waitFor("id:settings-agent-claude-line >> text:Signed in");
    expect(app.shows("id:settings-agent-claude-signin")).toBe(false);
    expect(calls.filter((call) => call.method === "settings.device").at(-1)?.params).toEqual({ checkAuth: true });
    await app.press("id:settings-agent-claude-more");
    expect(app.shows("id:settings-agent-claude-sign-in >> text:Switch account")).toBe(true);
  });

  test("a sign-in that has not printed its link yet can still be cancelled", async () => {
    const calls: Call[] = [];
    let signIn: any = { sessionId: "s3", brain: "claude", phase: "starting", expiresAt: "2026-12-07T12:00:00.000Z" };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: settingsShell(calls, {
        device: () => ({
          ...DEVICE,
          brains: [{ id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: false }],
        }),
        agents: (method) => {
          if (method === "agents.view") return agentsView({ claude: signIn });
          if (method === "agents.signInCancel") {
            signIn = { ...signIn, phase: "cancelled" };
            return { ok: true, ...signIn };
          }
          return null;
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-agents");
    await app.waitFor("id:settings-agent-claude-signin >> text:Opening the sign-in page…");
    expect(app.shows("id:settings-agent-claude-signin-open")).toBe(false);
    await app.press("id:settings-agent-claude-signin-cancel");
    await app.waitFor("id:settings-agent-claude-sign-in");
    expect(calls.find((call) => call.method === "agents.signInCancel")?.params).toEqual({ sessionId: "s3" });
  });

  test("a sign-in that shows a one-time code shows it, and Cancel stops it", async () => {
    const calls: Call[] = [];
    let signIn: any = null;
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      locale: "zh-CN",
      storage: { language: "zh-Hans" },
      modules: settingsShell(calls, {
        device: () => ({
          ...DEVICE,
          brains: [{ id: "codex", present: true, outcome: "available", version: "0.180.0", verdict: "allow", authPresent: false }],
        }),
        agents: (method, params) => {
          if (method === "agents.view") return agentsView({ codex: signIn });
          if (method === "agents.signInStart") {
            signIn = { sessionId: "s2", brain: params.brain, phase: "waiting", url: "https://auth.openai.com/codex/device", userCode: "ABCD-12345", expiresAt: "2026-12-07T12:00:00.000Z" };
            return { ok: true, ...signIn };
          }
          if (method === "agents.signInCancel") {
            signIn = { ...signIn, phase: "cancelled" };
            return { ok: true, ...signIn };
          }
          return null;
        },
      }),
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-agents");
    await app.press("id:settings-agent-codex-sign-in >> text:登录");
    await app.waitFor("id:settings-agent-codex-signin >> text:ABCD-12345");
    expect(app.shows("id:settings-agent-codex-signin-code")).toBe(true);
    expect(app.shows("id:settings-agent-codex-signin-input")).toBe(false);
    await app.press("id:settings-agent-codex-signin-cancel");
    await app.waitUntil(() => !app.shows("id:settings-agent-codex-signin"));
    expect(calls.find((call) => call.method === "agents.signInCancel")?.params).toEqual({ sessionId: "s2" });
    expect(app.shows("id:settings-agent-codex-sign-in")).toBe(true);
  });

  test("other accounts of an AI: add one with the same sign-in panel, rename, pause and remove (#2885)", async () => {
    const calls: Call[] = [];
    const work = "00000000-0000-4000-8000-000000000001";
    let accounts: any[] = [];
    let adding: any = null;
    const url = "https://claude.ai/oauth/authorize?code=true&client_id=x";
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: {
        ...settingsShell(calls, {
          device: () => ({
            ...DEVICE,
            brains: [{ id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: true }],
          }),
          agents: (method, params) => {
            if (method === "agents.view") return agentsView({}, { claude: { accounts, adding } });
            if (method === "agents.signInStart") {
              adding = { sessionId: "a1", brain: "claude", phase: "waiting", url, expiresAt: "2026-12-07T12:00:00.000Z" };
              return { ok: true, ...adding };
            }
            if (method === "agents.rename") {
              accounts = accounts.map((row) => ({ ...row, label: params.label }));
              return { ok: true };
            }
            if (method === "agents.setPaused") {
              accounts = accounts.map((row) => ({ ...row, paused: params.paused }));
              return { ok: true };
            }
            if (method === "agents.remove") {
              accounts = [];
              return { ok: true };
            }
            return null;
          },
        }),
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-agents");
    await app.press("id:settings-agent-claude-open");
    await app.press("id:settings-agent-claude-add");
    await app.waitFor("id:settings-agent-claude-add-signin");
    expect(calls.find((call) => call.method === "agents.signInStart")?.params).toEqual({ brain: "claude", add: true });
    expect(app.shows("text:Adding an account…")).toBe(true);
    expect(app.shows("id:settings-agent-claude-add-signin-qr")).toBe(true);
    expect(app.shows("id:settings-agent-claude-add")).toBe(false);

    // Signed in: the account shows under the AI with its email, and the add button comes back.
    adding = { ...adding, phase: "signedIn", accountId: work };
    accounts = [{ accountId: work, label: "", email: "work@example.com", paused: false, signIn: null }];
    await app.waitFor("id:settings-agent-claude-account-2-name");
    expect(app.shows("id:settings-agent-claude-account-2-name >> text:Account 2")).toBe(true);
    expect(app.shows("text:work@example.com · Signed in")).toBe(true);
    expect(app.shows("id:settings-agent-claude-add")).toBe(true);

    await app.press("id:settings-agent-claude-account-2-more");
    await app.press("id:settings-agent-claude-account-2-rename");
    await app.type("id:settings-agent-claude-account-2-name-input", "Work");
    await app.press("id:settings-agent-claude-account-2-name-save");
    await app.waitFor("id:settings-agent-claude-account-2-name >> text:Work");
    expect(calls.find((call) => call.method === "agents.rename")?.params).toEqual({ brain: "claude", accountId: work, label: "Work" });

    await app.press("id:settings-agent-claude-account-2-more");
    await app.press("id:settings-agent-claude-account-2-pause");
    await app.waitFor("id:settings-agent-claude-account-2-paused");
    expect(app.shows("text:work@example.com · Paused: takes no new work")).toBe(true);
    expect(calls.find((call) => call.method === "agents.setPaused")?.params).toEqual({ brain: "claude", accountId: work, paused: true });
  });

  test("Device lists what needs attention first, and its Open Agents shows that agent", async () => {
    const calls: Call[] = [];
    const signedOut: BrainView = { id: "claude", present: true, outcome: "available", version: "2.1.0", verdict: "allow", authPresent: false };
    const app = await open("../../../App.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: settingsShell(calls, {
        device: () => ({
          ...DEVICE,
          brains: [...DEVICE.brains, signedOut],
          doctor: { ...DEVICE.doctor, worst: "fail", checks: [...DEVICE.doctor.checks, { id: "journal", status: "fail", summary: "x" }] },
        }),
      }),
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-device");
    await app.waitFor("id:settings-attention");
    expect(app.shows("id:settings-attention-claude >> text:Claude Code is signed out")).toBe(true);
    expect(app.shows("id:settings-attention-journal >> text:Journal check failed")).toBe(true);
    // A missing CLI is quiet: it waits on nothing.
    expect(app.shows("id:settings-attention-codex")).toBe(false);
    expect(app.shows("id:settings-doctor-summary >> text:1 of 3 checks passed")).toBe(true);
    const attention = app.layout("id:settings-attention")!;
    const checks = app.layout("id:settings-checks")!;
    expect(attention.y < checks.y || attention.x < checks.x).toBe(true);

    await app.press("id:settings-attention-claude-open");
    await app.waitFor("id:settings-agent-claude-line >> text:Not signed in yet");
    expect(app.accessibility("id:settings-nav-agents")?.selected).toBe(true);
  });

  test("a Host that restarts while Settings stays mounted gets the default read without replaying checkAuth", async () => {
    const calls: Call[] = [];
    let starts = 0;
    const app = await open("./restart.fixture.tsx", {
      platform: "macos",
      width: 1280,
      height: 900,
      modules: {
        "byok-nsh-adapter": {
          "ByokShell.start": async () => {
            starts += 1;
            return {
              started: true,
              alreadyStarted: false,
              state: { state: "running", pid: starts, activeWork: 0 },
            };
          },
          "ByokShell.call": (method: string, params: any) => {
            calls.push({ method, params });
            if (method === "board.view") return { bots: [RETURNING_BOT], roles: [FIRST_ROLE], models: MODELS, groups: [], needsYou: 0, busy: false };
            if (method === "settings.device") return DEVICE;
            if (method === "settings.get") return { dreaming: { models: ["m1"] }, nextPrompt: { enabled: true } };
            if (method === "settings.loginItem") return { supported: true, enabled: false };
            return null;
          },
        },
      },
    });

    await app.waitFor("id:settings-agents");
    expect(calls.filter((call) => call.method === "settings.device").map((call) => call.params)).toEqual([null]);

    await app.press("id:settings-agents-missing-open");
    await app.press("id:settings-agents-missing-check-again");
    await app.waitUntil(() => count(calls, "settings.device") === 2);
    expect(calls.filter((call) => call.method === "settings.device")[1]?.params).toEqual({ checkAuth: true });

    // Host restarts (hostReady: true -> false -> true) while SettingsScreen stays mounted.
    await app.press("id:fixture-restart");
    await app.waitUntil(() => starts === 2 && count(calls, "settings.device") === 3);
    expect(calls.filter((call) => call.method === "settings.device")[2]?.params).toBeNull();
  });
});

describe("in-app updates (#2462)", () => {
  /** App.tsx on Settings › Updates, with `update` answering the check; every updater call lands in the returned list. */
  async function openUpdates(update: unknown) {
    const updates: string[] = [];
    const answer = (name: string, result: unknown) => () => {
      updates.push(name);
      return result;
    };
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 2400, locale: "en-US",
      modules: {
        "byok-nsh-adapter": {
          ...settingsShell([])["byok-nsh-adapter"],
          "ByokShell.checkUpdate": answer("check", update),
          "ByokShell.stageUpdate": answer("stage", null),
          "ByokShell.discardUpdate": answer("discard", null),
          "ByokShell.installUpdate": answer("install", null),
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-updates");
    await app.waitFor("id:update-check");
    return { app, updates };
  }

  const INSTALLABLE = { canInstall: true, version: "2.0.0", notes: "Notes", releasePageUrl: null };

  test("a check that finds no update offers no download", async () => {
    const { app, updates } = await openUpdates(null);
    expect(updates).toEqual([]);
    await app.press("id:update-check");
    await app.waitFor("id:update-none");
    expect(app.shows("id:update-available")).toBe(false);
    expect(app.shows("id:update-download")).toBe(false);
  });

  test("check, download and install run in order, the staged update survives a page switch, and only the confirmation installs", async () => {
    const { app, updates } = await openUpdates(INSTALLABLE);
    await app.press("id:update-check");
    await app.waitFor("id:update-available");
    await app.press("id:update-download");
    await app.waitFor("id:update-install");
    expect(app.shows("id:update-check")).toBe(false);

    await app.press("id:settings-nav-general");
    await app.waitFor("id:update-card", { state: "gone" });
    await app.press("id:settings-nav-updates");
    await app.waitFor("id:update-install");

    await app.press("id:update-install");
    await app.waitFor("id:update-install-dialog");
    await app.press("id:update-install-cancel");
    await app.waitFor("id:update-install-dialog", { state: "gone" });
    expect(updates).toEqual(["discard", "check", "stage"]);

    await app.press("id:update-install");
    await app.press("id:update-install-confirm");
    await app.waitUntil(() => updates.length === 4);
    expect(updates).toEqual(["discard", "check", "stage", "install"]);
    expect(app.enabled("id:update-install")).toBe(false);
    expect(app.enabled("id:update-discard")).toBe(false);
  });

  test("Discard drops the staged update, so it cannot be installed", async () => {
    const { app, updates } = await openUpdates(INSTALLABLE);
    await app.press("id:update-check");
    await app.waitFor("id:update-download");
    await app.press("id:update-download");
    await app.waitFor("id:update-install");
    await app.press("id:update-discard");
    await app.waitFor("id:update-install", { state: "gone" });
    expect(app.shows("id:update-available")).toBe(false);
    expect(app.enabled("id:update-check")).toBe(true);
    expect(updates).toEqual(["discard", "check", "stage", "discard"]);
  });

  /** The card alone on a named fixture case, after its check. */
  async function openCase(name: string) {
    const app = await open("./UpdateSettings.fixture.tsx", { platform: "macos", width: 1200, height: 900, locale: "en-US" });
    await app.press(`id:show-${name}`);
    await app.press("id:update-check");
    await app.waitFor("id:update-available");
    return app;
  }

  async function failInstall(name: string) {
    const app = await openCase(name);
    await app.press("id:update-download");
    await app.waitFor("id:update-install");
    await app.press("id:update-install");
    await app.press("id:update-install-confirm");
    await app.waitFor("id:update-error");
    expect(app.shows("id:update-install")).toBe(false);
    return app;
  }

  test("an update that cannot be installed in the app opens an allowed release page", async () => {
    const app = await openCase("manual allowed");
    expect(app.shows("id:update-download")).toBe(false);
    await app.press("id:update-manual-link");
    expect(app.openedUrls()).toEqual(["https://releases.byok.test/latest"]);
  });

  test("a release page that is not allowed shows no link", async () => {
    const app = await openCase("manual refused");
    expect(app.shows("id:update-manual-link")).toBe(false);
    expect(app.shows("id:update-download")).toBe(false);
  });

  test("a failed install whose Host recovered offers no restart", async () => {
    const app = await failInstall("host recovered");
    expect(app.shows("id:update-recovered")).toBe(true);
    expect(app.shows("id:update-restart-host")).toBe(false);
    expect(app.enabled("id:update-check")).toBe(true);
  });

  test("a failed Host recovery offers a restart, which clears the error", async () => {
    const app = await failInstall("host recovery failed");
    expect(app.shows("id:update-recovery-failed")).toBe(true);
    expect(app.shows("id:update-recovered")).toBe(false);
    await app.press("id:update-restart-host");
    await app.waitFor("id:update-error", { state: "gone" });
    expect(app.shows(`text:calls ${JSON.stringify(["discard", "check", "stage", "install", "restart"])}`)).toBe(true);
  });

  test("a corrupted install asks for a repair with the release page, and offers no restart even with recovery fields", async () => {
    const app = await failInstall("install corrupted");
    expect(app.shows("id:update-repair")).toBe(true);
    expect(app.shows("id:update-manual-link")).toBe(true);
    expect(app.shows("id:update-restart-host")).toBe(false);
    expect(app.shows("id:update-recovered")).toBe(false);
  });
});

describe("automatic updates (#2929)", () => {
  const INSTALLABLE = { canInstall: true, version: "2.0.0", notes: "Notes", releasePageUrl: null };

  /** App.tsx with the stored choice `automatic`; the switch's saves and every updater call land in the returned lists. */
  async function openApp(automatic: boolean, update: unknown, options: { clock?: boolean } = {}) {
    const updates: string[] = [];
    const saves: boolean[] = [];
    const answer = (name: string, result: unknown) => () => {
      updates.push(name);
      return result;
    };
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 1400, locale: "en-US",
      ...(options.clock ? { clock: {} } : {}),
      modules: {
        "byok-nsh-adapter": {
          ...settingsShell([])["byok-nsh-adapter"],
          "ByokShell.autoUpdate": automatic,
          "ByokShell.setAutoUpdate": (enabled: boolean) => {
            saves.push(enabled);
            return enabled;
          },
          "ByokShell.checkUpdate": answer("check", update),
          "ByokShell.stageUpdate": answer("stage", null),
          "ByokShell.discardUpdate": answer("discard", null),
          "ByokShell.installUpdate": answer("install", null),
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-updates");
    await app.waitFor("id:update-auto-switch");
    return { app, updates, saves };
  }

  test("the switch shows the stored choice, and turning it off stores off and runs nothing", async () => {
    const { app, updates, saves } = await openApp(true, INSTALLABLE);
    expect(app.accessibility("id:update-auto-switch")?.checked).toBe("true");
    await app.press("id:update-auto-switch");
    await app.waitUntil(() => saves.length === 1);
    expect(saves).toEqual([false]);
    await app.waitUntil(() => app.accessibility("id:update-auto-switch")?.checked === "false");
    expect(updates).toEqual([]);
  });

  test("turning it on checks and downloads at once, and the sidebar's one press installs", async () => {
    const { app, updates, saves } = await openApp(false, INSTALLABLE);
    expect(app.shows("id:update-ready")).toBe(false);
    await app.press("id:update-auto-switch");
    await app.waitUntil(() => updates.length === 3);
    expect(saves).toEqual([true]);
    expect(updates).toEqual(["discard", "check", "stage"]);
    await app.waitFor("id:update-install");

    await app.press("id:settings-back");
    await app.waitFor("id:update-ready");
    expect(app.shows("text:Version 2.0.0 is ready")).toBe(true);
    await app.press("id:update-ready-install");
    await app.waitUntil(() => updates.length === 4);
    expect(updates).toEqual(["discard", "check", "stage", "install"]);
  });

  test("a downloaded update installs by itself only after the app stays in the background for 10 minutes", async () => {
    const { app, updates } = await openApp(true, INSTALLABLE, { clock: true });
    await app.wait(AUTO_UPDATE_FIRST_MS);
    await app.waitUntil(() => updates.length === 3);
    expect(updates).toEqual(["discard", "check", "stage"]);
    await app.press("id:settings-back");
    await app.waitFor("id:update-ready");

    // In front, nothing installs however long it waits.
    await app.wait(IDLE_INSTALL_MS + 1000);
    expect(updates).toHaveLength(3);

    // Coming back before the 10 minutes are up starts the wait again.
    await app.setLifecycle("background");
    await app.wait(IDLE_INSTALL_MS - 60_000);
    await app.setLifecycle("active");
    await app.setLifecycle("background");
    await app.wait(IDLE_INSTALL_MS - 60_000);
    expect(updates).toHaveLength(3);
    await app.wait(60_000);
    await app.waitUntil(() => updates.length === 4);
    expect(updates[3]).toBe("install");
  });

  test("an update the app cannot install is not downloaded; the sidebar points to the download page", async () => {
    const { app, updates } = await openApp(false, { canInstall: false, version: "2.0.0", notes: null, releasePageUrl: null });
    await app.press("id:update-auto-switch");
    await app.waitUntil(() => updates.length === 2);
    await app.press("id:settings-back");
    await app.waitFor("id:update-ready");
    expect(app.shows("text:Version 2.0.0 is available")).toBe(true);
    expect(app.shows("id:update-ready-install")).toBe(false);
    expect(updates).toEqual(["discard", "check"]);
  });

  test("a choice that cannot be saved keeps the switch as it was and says so", async () => {
    const app = await open("../../../App.tsx", {
      platform: "macos", width: 1280, height: 1400, locale: "en-US",
      modules: {
        "byok-nsh-adapter": {
          ...settingsShell([])["byok-nsh-adapter"],
          "ByokShell.autoUpdate": true,
          "ByokShell.setAutoUpdate": () => {
            throw Object.assign(new Error("disk full"), { code: "update_preference_failed" });
          },
        },
      },
    });
    await app.keyboard.press("mod+,");
    await app.press("id:settings-nav-updates");
    await app.press("id:update-auto-switch");
    await app.waitFor("id:update-auto-error");
    expect(app.accessibility("id:update-auto-switch")?.checked).toBe("true");
  });
});

describe("brainStatus shared vocabulary (#2543)", () => {
  test("maps every brain state to its unique vocabulary entry with symbol and label", () => {
    const GLYPHS: Readonly<Record<string, readonly [symbol: string, attention: boolean]>> = {
      "signed-in": ["✓", false],
      "signed-out": ["▲", true],
      "not-checked": ["?", false],
      "check-timed-out": ["◐", false],
      "needs-update": ["↑", true],
      "version-blocked": ["⊘", true],
      "not-installed": ["■", false],
      "cant-run": ["✕", true],
      "rejected-during-turn": ["▲", true],
    };
    const cases: Array<[Parameters<typeof brainStatus>[0], Parameters<typeof brainStatus>[1], string, string]> = [
      [{ outcome: "available", verdict: "allow", authPresent: true }, undefined, "signed-in", "signed in"],
      [{ outcome: "available", verdict: "allow", authPresent: false }, undefined, "signed-out", "signed out"],
      [{ outcome: "available", verdict: "allow", authPresent: undefined }, undefined, "not-checked", "not checked"],
      [{ outcome: "timeout" }, undefined, "check-timed-out", "check timed out"],
      [{ outcome: "refused", reason: "version_unsupported" }, undefined, "needs-update", "needs update"],
      [{ outcome: "available", verdict: "block", authPresent: true }, undefined, "version-blocked", "version can’t be used"],
      [{ outcome: "not-found" }, undefined, "not-installed", "not installed"],
      [{ outcome: "refused" }, undefined, "cant-run", "can't run"],
      [{ outcome: "available", verdict: "allow", authPresent: true }, { rejectedDuringTurn: true }, "rejected-during-turn", "turned down while working"],
    ];
    for (const [input, options, expectedKey, expectedLabel] of cases) {
      const meta = brainStatus(input, options);
      expect(meta.key).toBe(expectedKey);
      expect(meta.label).toBe(expectedLabel);
      expect(meta.symbol).toBe(GLYPHS[meta.key]![0]);
      // Only a status that waits on the user is coloured (StatusGlyphs board); the others are quiet.
      expect(brainStatusNeedsAttention(meta)).toBe(GLYPHS[meta.key]![1]);
      expect(meta.variant === "ghost").toBe(!GLYPHS[meta.key]![1]);
      expect(brainStatusMeta(meta.key)).toEqual(meta);
    }
  });
});
