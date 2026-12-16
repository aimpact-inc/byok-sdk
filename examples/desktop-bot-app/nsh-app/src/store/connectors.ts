import { batch, resource, signal } from "nsh";
import type { ConnectView, MobileRemoteSetupView } from "../../../src/bridge/domains/connect.ts";
import type { DriveSaved, DriveSaveTarget, DriveView } from "../../../src/bridge/domains/drive.ts";
import type { GoogleLoginEvent, GoogleView } from "../../../src/bridge/domains/google.ts";
import type { MicrosoftView } from "../../../src/bridge/domains/microsoft.ts";
import type { NotionAuthEvent, NotionView } from "../../../src/bridge/domains/notion.ts";
import type { OAuthLoginEvent } from "../../../src/bridge/domains/oauth.ts";
import type { OneDriveSaved, OneDriveSaveTarget, OneDriveView } from "../../../src/bridge/domains/onedrive.ts";
import { CLI_CONNECTORS, type CliAuthProgress, type CliConnectorId, type CliConnectorView } from "../../../src/bridge/domains/cli-connectors.ts";
import type { DingtalkRobotAuth, DingtalkRobotView } from "../../../src/bridge/domains/dingtalk-robot.ts";
import type { ImPushView } from "../../../src/bridge/domains/im-push.ts";
import type { WecomRobotAuth, WecomRobotView } from "../../../src/bridge/domains/wecom-robot.ts";
import type { CloudflareLoginEvent, WatchView } from "../../../src/bridge/domains/watch.ts";
import type { WechatAuth, WechatView } from "../../../src/bridge/domains/wechat.ts";
import { bridge } from "../bridge.ts";
import type { PhoneChannel } from "../notifyPrefs.ts";
import { showOnboarding } from "./board.ts";
import { hostReady, onHostEvent, stateHintCount } from "./host.ts";
import { route, selectedBotId } from "./navigation.ts";

const watchReloadSignal = signal(0);
/** The latest `watch.auth` push of the Host's `cf auth login` (ADR-058 D5); null before one arrived. */
const watchAuthSignal = signal<CloudflareLoginEvent | null>(null);
const googleReloadSignal = signal(0);
const driveSavedReloadSignal = signal(0);
/** The latest `google.auth` push of the Google sign-in (ADR-0075); null before one arrived. */
const googleAuthSignal = signal<GoogleLoginEvent | null>(null);
const connectReloadSignal = signal(0);
const mobileRemoteReloadSignal = signal(0);
const microsoftReloadSignal = signal(0);
/** The latest `microsoft.auth` push of the Microsoft 365 sign-in (ADR-0078); null before one arrived. */
const microsoftAuthSignal = signal<OAuthLoginEvent | null>(null);
const notionReloadSignal = signal(0);
/** The latest `notion.auth` push of the Notion sign-in (ADR-0076); null before one arrived. */
const notionAuthSignal = signal<NotionAuthEvent["auth"] | null>(null);
const cliReloadSignal = signal(0);
const wechatReloadSignal = signal(0);
/** The latest `wechat.auth` push of the WeChat sign-in; null before one arrived. */
const wechatAuthSignal = signal<WechatAuth | null>(null);
const dingtalkRobotReloadSignal = signal(0);
/** The latest `dingtalkRobot.auth` push of the DingTalk enterprise robot sign-in; null before one arrived. */
const dingtalkRobotAuthSignal = signal<DingtalkRobotAuth | null>(null);
const wecomRobotReloadSignal = signal(0);
/** The latest `wecomRobot.auth` push of the WeCom intelligent robot sign-in; null before one arrived. */
const wecomRobotAuthSignal = signal<WecomRobotAuth | null>(null);
const imPushReloadSignal = signal(0);
/** The latest `feishu.auth` / `dingtalk.auth` push of each CLI sign-in (ADR-0077); null before one arrived. */
const cliAuthSignals: Readonly<Record<CliConnectorId, ReturnType<typeof signal<CliAuthProgress | null>>>> = {
  feishu: signal<CliAuthProgress | null>(null),
  dingtalk: signal<CliAuthProgress | null>(null),
};

onHostEvent((event) => {
  const push = event as { readonly event?: unknown; readonly auth?: unknown } | null;
  if (push?.auth === undefined) return;
  if (push.event === "microsoft.auth") {
    batch(() => {
      microsoftAuthSignal.set(push.auth as OAuthLoginEvent);
      microsoftReloadSignal.update((n) => n + 1);
    });
    return;
  }
  if (push.event === "wechat.auth") {
    batch(() => {
      wechatAuthSignal.set(push.auth as WechatAuth);
      wechatReloadSignal.update((n) => n + 1);
    });
    return;
  }
  if (push.event === "dingtalkRobot.auth") {
    batch(() => {
      dingtalkRobotAuthSignal.set(push.auth as DingtalkRobotAuth);
      dingtalkRobotReloadSignal.update((n) => n + 1);
      imPushReloadSignal.update((n) => n + 1);
    });
    return;
  }
  if (push.event === "wecomRobot.auth") {
    batch(() => {
      wecomRobotAuthSignal.set(push.auth as WecomRobotAuth);
      wecomRobotReloadSignal.update((n) => n + 1);
      imPushReloadSignal.update((n) => n + 1);
    });
    return;
  }
  if (push.event === "notion.auth") {
    batch(() => {
      notionAuthSignal.set(push.auth as NotionAuthEvent["auth"]);
      notionReloadSignal.update((n) => n + 1);
    });
    return;
  }
  const cli = CLI_CONNECTORS.find((id) => push.event === `${id}.auth`);
  if (cli !== undefined) {
    batch(() => {
      cliAuthSignals[cli].set(push.auth as CliAuthProgress);
      cliReloadSignal.update((n) => n + 1);
    });
    return;
  }
  if (push.event === "watch.auth") {
    batch(() => {
      watchAuthSignal.set(push.auth as CloudflareLoginEvent);
      watchReloadSignal.update((n) => n + 1);
    });
  } else if (push.event === "google.auth") {
    batch(() => {
      googleAuthSignal.set(push.auth as GoogleLoginEvent);
      googleReloadSignal.update((n) => n + 1);
    });
  }
});

const onConnectorsPage = () => {
  const current = route();
  return current.mode === "settings" && current.page === "connectors";
};

/**
 * Settings › Connectors › Cloudflare (ADR-059 D9, D10, D14): the one `watch.view` load while that page shows, and again on
 * each Host state hint, so a hit, a status read or a custody result shows without a reload. Null: this build ships no
 * watch Worker template.
 */
export const watchView = resource(
  () => {
    const current = route();
    return hostReady() && current.mode === "settings" && current.page === "connectors"
      ? { tick: stateHintCount() + watchReloadSignal() }
      : false;
  },
  async (): Promise<WatchView | null> => await bridge.call("watch.view", undefined),
);

/** The latest `watch.auth` push (Settings › Connections › Cloudflare shows a failed sign-in's reason from it). */
export const watchAuth = () => watchAuthSignal();

/** Clears the last sign-in push when a new sign-in starts. */
export function clearWatchAuth(): void {
  watchAuthSignal.set(null);
}

/** Reads `watch.view` again (Retry, and after a credential was saved through keys custody). */
export function reloadWatchView(): void {
  watchReloadSignal.update((n) => n + 1);
}

/**
 * The device's Google connection (ADR-0075), read once the Host runs, after each sign-in push or change, and on each
 * Host state hint while Settings › Connections shows. Settings shows the Google rows from it; a report offers 存到
 * Google Drive only while Drive is granted. `unavailable`: this build ships no Google client, so nothing Google shows.
 */
export const googleView = resource(
  () => (hostReady() ? { tick: googleReloadSignal() + (onConnectorsPage() ? stateHintCount() : 0) } : false),
  async (): Promise<GoogleView> => await bridge.call("google.view", undefined),
);

/** Whether 存到 Google Drive is offered now. */
export const driveConnected = () => {
  const view = googleView();
  return view?.state === "connected" && view.services.drive;
};

/** Settings › Connections › Google Drive's detail: the app folder, how many files are saved and when last. */
export const driveView = resource(
  () => (driveConnected() && onConnectorsPage() ? { tick: googleReloadSignal() + driveSavedReloadSignal() } : false),
  async (): Promise<DriveView> => await bridge.call("drive.view", undefined),
);

/** The selected Bot's artifacts already in Drive (`drive.saved`), for the saved marks on report cards and the Library. */
export const driveSaved = resource(
  () => {
    const botId = selectedBotId();
    return botId !== null && driveConnected() ? { botId, tick: driveSavedReloadSignal() } : false;
  },
  async (source) => ({ botId: source.botId, saved: await bridge.call("drive.saved", { botId: source.botId }) }),
);

/** The Drive copy of one of the selected Bot's artifacts in one form (a report's PDF or its tables), if it was saved. */
export function driveSavedFor(botId: string, key: string, kind?: DriveSaved["kind"]): DriveSaved | undefined {
  const value = driveSaved();
  return value?.botId === botId ? value.saved.find((saved) => saved.key === key && (kind === undefined || saved.kind === kind)) : undefined;
}

/** Saves one artifact to the owner's Drive (the same artifact again updates its Drive file) and refreshes the marks. */
export async function saveToDrive(botId: string, target: DriveSaveTarget): Promise<DriveSaved> {
  const saved = await bridge.call("drive.save", { botId, target });
  driveSavedReloadSignal.update((n) => n + 1);
  return saved;
}

/** Reads `google.view` again (Retry, and after connect, cancel or disconnect). */
export function reloadGoogleView(): void {
  googleReloadSignal.update((n) => n + 1);
}

/** The latest `google.auth` push (the sign-in's device code, or why it failed). */
export const googleAuth = () => googleAuthSignal();

/** Clears the last Google sign-in push when a new sign-in starts. */
export function clearGoogleAuth(): void {
  googleAuthSignal.set(null);
}

/**
 * The device's Microsoft 365 connection (ADR-0078), read like `googleView`: once the Host runs, after each sign-in push
 * or change, and on each Host state hint while Settings › Connections shows. `unavailable`: this build ships no
 * Microsoft client, so nothing Microsoft shows.
 */
export const microsoftView = resource(
  () => (hostReady() ? { tick: microsoftReloadSignal() + (onConnectorsPage() ? stateHintCount() : 0) } : false),
  async (): Promise<MicrosoftView> => await bridge.call("microsoft.view", undefined),
);

/** Settings › Connections › Microsoft 365's OneDrive folder, read while OneDrive is granted and the page shows. */
export const onedriveView = resource(
  () => {
    const view = microsoftView();
    return view?.state === "connected" && view.services.onedrive && onConnectorsPage() ? { tick: microsoftReloadSignal() } : false;
  },
  async (): Promise<OneDriveView> => await bridge.call("onedrive.view", undefined),
);

/** Whether 存到 OneDrive is offered now. */
export const onedriveConnected = () => {
  const view = microsoftView();
  return view?.state === "connected" && view.services.onedrive;
};

const onedriveSavedReloadSignal = signal(0);

/** The selected Bot's artifacts already in OneDrive (`onedrive.saved`), for the check in a report's 存到 menu. */
export const onedriveSaved = resource(
  () => {
    const botId = selectedBotId();
    return botId !== null && onedriveConnected() ? { botId, tick: onedriveSavedReloadSignal() } : false;
  },
  async (source) => ({ botId: source.botId, saved: await bridge.call("onedrive.saved", { botId: source.botId }) }),
);

/** The OneDrive copy of one of the selected Bot's artifacts in one form, if it was saved. */
export function onedriveSavedFor(botId: string, key: string, kind: OneDriveSaved["kind"]): OneDriveSaved | undefined {
  const value = onedriveSaved();
  return value?.botId === botId ? value.saved.find((saved) => saved.key === key && saved.kind === kind) : undefined;
}

/** Saves one artifact to the owner's OneDrive (the same artifact again updates its file) and refreshes the checks. */
export async function saveToOneDrive(botId: string, target: OneDriveSaveTarget): Promise<OneDriveSaved> {
  const saved = await bridge.call("onedrive.save", { botId, target });
  onedriveSavedReloadSignal.update((n) => n + 1);
  return saved;
}

/** Reads `microsoft.view` again (after connect, cancel or disconnect). */
export function reloadMicrosoftView(): void {
  microsoftReloadSignal.update((n) => n + 1);
}

/** The latest `microsoft.auth` push (the sign-in's device code, or why it failed). */
export const microsoftAuth = () => microsoftAuthSignal();

/** Clears the last Microsoft sign-in push when a new sign-in starts. */
export function clearMicrosoftAuth(): void {
  microsoftAuthSignal.set(null);
}

/**
 * The device's Notion connection (ADR-0076), read once the Host runs, after each sign-in push or change, and on each Host
 * state hint while Settings › Connections shows. A report offers 存到 Notion while it is connected.
 */
export const notionView = resource(
  () => (hostReady() ? { tick: notionReloadSignal() + (onConnectorsPage() ? stateHintCount() : 0) } : false),
  async (): Promise<NotionView> => await bridge.call("notion.view", undefined),
);

/** Reads `notion.view` again (after connect, cancel or disconnect). */
export function reloadNotionView(): void {
  notionReloadSignal.update((n) => n + 1);
}

/** The latest `notion.auth` push (the sign-in page's link, or why it failed). */
export const notionAuth = () => notionAuthSignal();

/** Clears the last Notion sign-in push when a new sign-in starts. */
export function clearNotionAuth(): void {
  notionAuthSignal.set(null);
}

const cliView = (id: CliConnectorId) => resource(
  () => (hostReady() ? { tick: cliReloadSignal() + (onConnectorsPage() ? stateHintCount() : 0) } : false),
  async (): Promise<CliConnectorView> => await bridge.call(`${id}.view`, undefined),
);

/**
 * 飞书 and 钉钉 (ADR-0077): each CLI's connection, read like `notionView`. A report offers 存到 飞书 / 钉钉 while connected.
 */
export const cliConnectorViews: Readonly<Record<CliConnectorId, ReturnType<typeof cliView>>> = {
  feishu: cliView("feishu"),
  dingtalk: cliView("dingtalk"),
};

/** Reads `feishu.view` and `dingtalk.view` again (after connect, cancel or disconnect). */
export function reloadCliConnectorViews(): void {
  cliReloadSignal.update((n) => n + 1);
}

/** The latest sign-in push of one CLI connector. */
export const cliConnectorAuth = (id: CliConnectorId) => cliAuthSignals[id]();

/** Clears one CLI connector's last sign-in push when a new sign-in starts. */
export function clearCliConnectorAuth(id: CliConnectorId): void {
  cliAuthSignals[id].set(null);
}

/**
 * WeChat phone push (trial, ADR-0069 D7): its sign-in and whether it can send, read once the Host runs, after each sign-in
 * push or change, and on each Host state hint while Settings shows (the owner's first message to it turns `waiting_hello`
 * into `connected`).
 */
export const wechatView = resource(
  () => (hostReady() ? { tick: wechatReloadSignal() + (route().mode === "settings" ? stateHintCount() : 0) } : false),
  async (): Promise<WechatView> => await bridge.call("wechat.view", undefined),
);

/** Reads `wechat.view` again (after connect, cancel or disconnect). */
export function reloadWechatView(): void {
  wechatReloadSignal.update((n) => n + 1);
}

/** The latest `wechat.auth` push (the QR code, a scan, or why it failed). */
export const wechatAuth = () => wechatAuthSignal();

/** Clears the last WeChat sign-in push when a new sign-in starts. */
export function clearWechatAuth(): void {
  wechatAuthSignal.set(null);
}

/**
 * DingTalk enterprise robot phone push (#3223 Stage A): device-registration sign-in, real probe verification (R7),
 * and owner `waiting_hello` binding. Returns `unavailable` when this build configures no brand registration `source`.
 */
export const dingtalkRobotView = resource(
  () => (hostReady() ? { tick: dingtalkRobotReloadSignal() + (route().mode === "settings" ? stateHintCount() : 0) } : false),
  async (): Promise<DingtalkRobotView> => await bridge.call("dingtalkRobot.view", undefined),
);

export function reloadDingtalkRobotView(): void {
  dingtalkRobotReloadSignal.update((n) => n + 1);
}

export const dingtalkRobotAuth = () => dingtalkRobotAuthSignal();

export function clearDingtalkRobotAuth(): void {
  dingtalkRobotAuthSignal.set(null);
}

/** Whether this build configures DingTalk enterprise robot push (hidden when `unavailable`). */
export const dingtalkRobotAvailable = () => {
  const view = dingtalkRobotView();
  return view !== undefined && view !== null && view.state !== "unavailable";
};

/**
 * WeCom intelligent robot phone push (#3223 Stage A): QR sign-in, real probe verification (R7),
 * owner prior-DM `waiting_hello` binding, single-connection `used_elsewhere` fail-closed, and `needs_admin` guidance.
 */
export const wecomRobotView = resource(
  () => (hostReady() ? { tick: wecomRobotReloadSignal() + (route().mode === "settings" ? stateHintCount() : 0) } : false),
  async (): Promise<WecomRobotView> => await bridge.call("wecomRobot.view", undefined),
);

export function reloadWecomRobotView(): void {
  wecomRobotReloadSignal.update((n) => n + 1);
}

export const wecomRobotAuth = () => wecomRobotAuthSignal();

export function clearWecomRobotAuth(): void {
  wecomRobotAuthSignal.set(null);
}

/** Authoritative Host-side Stage A IM push route and active `unknown` delivery state. */
const imPushLatestSignal = signal<ImPushView | null>(null);
const imPushResource = resource(
  () => (hostReady() ? { tick: imPushReloadSignal() + (route().mode === "settings" ? stateHintCount() : 0) } : false),
  async (): Promise<ImPushView> => {
    const view = await bridge.call("imPush.view", undefined);
    imPushLatestSignal.set(view);
    return view;
  },
);

export const imPushView = (): ImPushView | undefined => {
  if (!hostReady()) return undefined;
  const fetched = imPushResource();
  return imPushLatestSignal() ?? fetched;
};

export function setImPushView(view: ImPushView): void {
  imPushLatestSignal.set(view);
}

export function reloadImPushView(): void {
  imPushReloadSignal.update((n) => n + 1);
}

/** Authoritative active Stage A IM push channel from the Host outbox, or null when no IM push route is enabled. */
export const activeImPushChannel = (): "feishu" | "dingtalk" | "wecom" | null => {
  const ch = imPushView()?.activeRoute?.channel;
  return ch === "feishu"
    ? "feishu"
    : ch === "dingtalk_robot"
      ? "dingtalk"
      : ch === "wecom_robot"
        ? "wecom"
        : null;
};

/** Whether a phone push channel can send now. DingTalk uses enterprise robot only (`dws` self-message push removed). */
export const phoneChannelConnected = (channel: PhoneChannel) =>
  channel === "wechat"
    ? wechatView()?.state === "connected"
    : channel === "dingtalk"
      ? dingtalkRobotView()?.state === "connected"
      : channel === "wecom"
        ? wecomRobotView()?.state === "connected"
        : cliConnectorConnected(channel);

/** Whether 存到 Notion is offered now. */
export const notionConnected = () => notionView()?.state === "connected";

/** Whether 存到 飞书 / 钉钉 is offered now. */
export const cliConnectorConnected = (id: CliConnectorId) => cliConnectorViews[id]()?.state === "connected";

/** A copy of a report in Notion, 飞书 or 钉钉: the rev it holds and where it opens. */
export interface RemoteCopy {
  readonly rev: number;
  readonly url: string | null;
}

const remoteSavedReloadSignal = signal(0);

/**
 * The selected Bot's pages in Notion (`notion.saved`), for the check in a report's 存到 menu. Read again after each save
 * and on each Host state hint, so a page the Host saved by itself (the Bot's Notion switch, ADR-0087) shows its check.
 */
export const notionSaved = resource(
  () => {
    const botId = selectedBotId();
    return botId !== null && notionConnected() ? { botId, tick: remoteSavedReloadSignal() + stateHintCount() } : false;
  },
  async (source) => ({ botId: source.botId, saved: await bridge.call("notion.saved", { botId: source.botId }) }),
);

/** The Notion page of one of the selected Bot's reports, if it was saved. */
export function notionSavedFor(botId: string, key: string): RemoteCopy | undefined {
  const value = notionSaved();
  return value?.botId === botId ? value.saved.find((saved) => saved.kind === "report" && saved.artifactKey === key) : undefined;
}

/**
 * One report's document in 飞书 or 钉钉 (`feishu.saved` / `dingtalk.saved`), read while that service is connected, again
 * after each save and on each Host state hint. `report` gives the Bot and report key; null when the copy is not there.
 */
export function cliSaved(id: CliConnectorId, report: () => { botId: string; key: string }) {
  return resource(
    () => {
      const { botId, key } = report();
      return cliConnectorConnected(id) ? { artifactId: `${botId}/${key}`, tick: remoteSavedReloadSignal() + stateHintCount() } : false;
    },
    async (source): Promise<RemoteCopy | null> => await bridge.call(`${id}.saved`, { artifactId: source.artifactId, format: "markdown" }),
  );
}

/** Saves a report to Notion as a page (the Host writes it from the stored report; ADR-0076). */
export async function saveToNotion(botId: string, key: string): Promise<void> {
  await bridge.call("notion.save", { botId, artifactKey: key, kind: "report" });
  remoteSavedReloadSignal.update((n) => n + 1);
}

/** Saves a report to 飞书 or 钉钉 as a document from its Markdown (ADR-0077). */
export async function saveToCliConnector(
  id: CliConnectorId, botId: string, key: string, rev: number, document: { title: string; markdown: string },
): Promise<void> {
  await bridge.call(`${id}.save`, { artifactId: `${botId}/${key}`, format: "markdown", title: document.title, content: document.markdown, rev });
  remoteSavedReloadSignal.update((n) => n + 1);
}

/**
 * Settings › Connect apps (ADR-065 D2) and first run (#2984): the one `connect.view` load while any Settings page or
 * first run shows, and again on each Host state hint, so a device approval, a relay change or a new inbound call shows
 * without a reload.
 */
export const connectView = resource(
  () =>
    hostReady() && (route().mode === "settings" || showOnboarding())
      ? { tick: stateHintCount() + connectReloadSignal() }
      : false,
  async (): Promise<ConnectView> => await bridge.call("connect.view", undefined),
);

/** Reads `connect.view` once and updates `connectView`, for first run when deciding whether to show the account step. */
export async function readConnectView(): Promise<ConnectView> {
  const view = await bridge.call("connect.view", undefined);
  connectView.mutate(view);
  return view;
}

/** Reads `connect.view` again (Retry, and after a Connect mutation). */
export function reloadConnectView(): void {
  connectReloadSignal.update((n) => n + 1);
}

/**
 * Settings › Connections › Phone access (#3093): reads real Host setup progress, provider availability,
 * reachability state, active pairing QR, and paired phones on every Connections view load and Host hint.
 */
export const mobileRemoteSetupView = resource(
  () =>
    hostReady() && onConnectorsPage()
      ? { tick: stateHintCount() + mobileRemoteReloadSignal() }
      : false,
  async (): Promise<MobileRemoteSetupView | null> => await bridge.call("connect.mobileSetupView", undefined),
);

/** Reads `connect.mobileSetupView` again after a remote-access mutation. */
export function reloadMobileRemoteSetupView(): void {
  mobileRemoteReloadSignal.update((n) => n + 1);
}
