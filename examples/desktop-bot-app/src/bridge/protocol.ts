/**
 * The private bridge between the native shell (`native/byok-shell`) and the Host
 * child: NDJSON over the child's stdin and stdout, one JSON message per line. Shell
 * and Host ship in one app version, so the version is compared exactly and a
 * mismatch fails closed; there is no negotiation. The shell sends requests; the
 * Host sends replies and `state` pushes, which carry no id.
 */
import { CUSTODY_COMMAND } from '../custody/protocol.ts';
import {
  RESTORE_COMMAND,
  SNAPSHOT_COMMAND,
  SNAPSHOT_STATUS_COMMAND,
  START_FRESH_COMMAND,
} from '../recovery/protocol.ts';
import type { Prefixed } from './domain.ts';
import { ACTIVITY_DOMAIN, type ActivityMethods } from './domains/activity.ts';
import { BOARD_DOMAIN, type BoardMethods } from './domains/board.ts';
import { BOT_DOMAIN, type BotMethods } from './domains/bot.ts';
import { BROWSER_DOMAIN, type BrowserMethods } from './domains/browser.ts';
import { AGENTS_DOMAIN, type AgentsMethods } from './domains/agents.ts';
import { TOOLS_DOMAIN, type ToolsMethods } from './domains/tools.ts';
import { PLUGINS_DOMAIN, type PluginsMethods } from './domains/plugins.ts';
import { CONNECT_DOMAIN, type ConnectMethods } from './domains/connect.ts';
import { EFFECTS_DOMAIN, type EffectsMethods } from './domains/effects.ts';
import { EXTENSION_DOMAIN, type ExtensionMethods } from './domains/extension.ts';
import { USAGE_DOMAIN, type UsageMethods } from './domains/usage.ts';
import { PERMISSIONS_DOMAIN, type PermissionsMethods } from './domains/permissions.ts';
import { RULES_DOMAIN, type RulesMethods } from './domains/rules.ts';
import { DRIVE_DOMAIN, type DriveMethods } from './domains/drive.ts';
import { GOOGLE_DOMAIN, type GoogleLoginEvent, type GoogleMethods } from './domains/google.ts';
import { MICROSOFT_DOMAIN, type MicrosoftMethods } from './domains/microsoft.ts';
import { ONEDRIVE_DOMAIN, type OneDriveMethods } from './domains/onedrive.ts';
import type { OAuthLoginEvent } from './domains/oauth.ts';
import { NOTION_DOMAIN, type NotionAuthEvent, type NotionMethods } from './domains/notion.ts';
import { DINGTALK_ROBOT_DOMAIN, type DingtalkRobotAuthEvent, type DingtalkRobotMethods } from './domains/dingtalk-robot.ts';
import { IM_PUSH_DOMAIN, type ImPushMethods } from './domains/im-push.ts';
import { WECOM_ROBOT_DOMAIN, type WecomRobotAuthEvent, type WecomRobotMethods } from './domains/wecom-robot.ts';
import { WECHAT_DOMAIN, type WechatAuthEvent, type WechatMethods } from './domains/wechat.ts';
import { WATCH_DOMAIN, type CloudflareLoginEvent, type WatchMethods } from './domains/watch.ts';
import { KEYS_DOMAIN, type KeysMethods } from './domains/keys.ts';
import { CHANNEL_DOMAIN, type ChannelMethods } from './domains/channel.ts';
import { TOPIC_DOMAIN, type TopicMethods } from './domains/topic.ts';
import { ROUTINE_DOMAIN, type RoutineMethods } from './domains/routine.ts';
import { SETTINGS_DOMAIN, type SettingsMethods } from './domains/settings.ts';
import { SHELL_DOMAIN, type ShellMethods } from './domains/shell.ts';
import { DINGTALK_DOMAIN, FEISHU_DOMAIN, type CliAuthProgress, type CliConnectorMethods } from './domains/cli-connectors.ts';
import { PRODUCT_DOMAIN, type ProductMethods } from './domains/product.ts';
import { THREAD_DOMAIN, type ThreadMethods, type ThreadPreparedEvent } from './domains/thread.ts';

export const BRIDGE_VERSION = 36;

/**
 * What the Host is doing. `stopped` is final for this Host process: a store
 * refused at start or a daemon halt, with its reason; the shell does not restart it.
 * `storeRefused` marks stores the Host refused to open as they are: a store
 * its precheck refused, or a device enrollment the embedded server refused.
 * It is the one stop the window offers to start fresh from.
 * `storeNotBound` identifies the refusal that allows Start fresh to discard
 * a product-wide OS enrollment belonging to another store.
 */
export type HostState =
  | { readonly state: 'starting'; readonly pid: number }
  | { readonly state: 'running'; readonly pid: number; readonly activeWork: number }
  | { readonly state: 'stopped'; readonly pid: number; readonly reason: string; readonly storeRefused: boolean; readonly storeNotBound?: true };

/** The Host's own state, or the shell's view while no Host answers: restarting after a crash, or failed for good. */
export type SupervisedHostState =
  | HostState
  | { readonly state: 'restarting'; readonly inMs: number; readonly reason: string }
  | { readonly state: 'failed'; readonly reason: string };

/** Host-to-shell state push: the Host's state after every change. */
export interface HostStateEvent { readonly event: 'state'; readonly state: HostState }

/** Host-to-shell push during `cf auth login` carrying the device-code verification URL and one-time code (ADR-058 D5). */
export interface CloudflareAuthEvent { readonly event: 'watch.auth'; readonly auth: CloudflareLoginEvent }

export interface GoogleAuthEvent { readonly event: 'google.auth'; readonly auth: GoogleLoginEvent }
export interface MicrosoftAuthEvent { readonly event: 'microsoft.auth'; readonly auth: OAuthLoginEvent }

/** Every push event sent by the Host without a request id. */
export type HostBridgeEvent = HostStateEvent | ThreadPreparedEvent | CloudflareAuthEvent | GoogleAuthEvent | MicrosoftAuthEvent | NotionAuthEvent | WechatAuthEvent | DingtalkRobotAuthEvent | WecomRobotAuthEvent
  | { readonly event: 'feishu.auth' | 'dingtalk.auth'; readonly auth: CliAuthProgress };

/** The bridge's own methods. `hello` and `shutdown` belong to the shell alone. */
export const CORE_METHODS = ['hello', 'status', 'shutdown'] as const;

export interface CoreMethods {
  hello: { params: { bridgeVersion: number }; result: { bridgeVersion: number } };
  status: { params: undefined; result: HostState };
  shutdown: { params: undefined; result: null };
}

/**
 * Every bridge method with its params and result: the core methods and each
 * domain's (`src/bridge/domains/`). A domain method not named `<domain>.<verb>`
 * fails to compile, so no two modules can declare one name.
 */
export interface BridgeMethods extends CoreMethods, CliConnectorMethods, Prefixed<BoardMethods, 'board'>, Prefixed<BotMethods, 'bot'>,
  Prefixed<ThreadMethods, 'thread'>, Prefixed<RoutineMethods, 'routine'>, Prefixed<ChannelMethods, 'channel'>, Prefixed<TopicMethods, 'topic'>, Prefixed<ActivityMethods, 'activity'>,
  Prefixed<SettingsMethods, 'settings'>, Prefixed<KeysMethods, 'keys'>, Prefixed<ShellMethods, 'shell'>,
  Prefixed<EffectsMethods, 'effects'>, Prefixed<ExtensionMethods, 'extension'>,
  Prefixed<WatchMethods, 'watch'>, Prefixed<GoogleMethods, 'google'>, Prefixed<DriveMethods, 'drive'>, Prefixed<ConnectMethods, 'connect'>, Prefixed<UsageMethods, 'usage'>, Prefixed<PermissionsMethods, 'permissions'>, Prefixed<RulesMethods, 'rules'>, Prefixed<AgentsMethods, 'agents'>, Prefixed<ToolsMethods, 'tools'>, Prefixed<PluginsMethods, 'plugins'>,
  Prefixed<BrowserMethods, 'browser'>, Prefixed<MicrosoftMethods, 'microsoft'>, Prefixed<OneDriveMethods, 'onedrive'>, Prefixed<NotionMethods, 'notion'>, Prefixed<WechatMethods, 'wechat'>, Prefixed<DingtalkRobotMethods, 'dingtalkRobot'>, Prefixed<WecomRobotMethods, 'wecomRobot'>, Prefixed<ImPushMethods, 'imPush'>, Prefixed<ProductMethods, 'product'> {}
export type BridgeMethod = keyof BridgeMethods;

const DOMAINS = [BOARD_DOMAIN, BOT_DOMAIN, THREAD_DOMAIN, ROUTINE_DOMAIN, CHANNEL_DOMAIN, TOPIC_DOMAIN, ACTIVITY_DOMAIN, SETTINGS_DOMAIN, KEYS_DOMAIN, SHELL_DOMAIN, EFFECTS_DOMAIN, EXTENSION_DOMAIN, WATCH_DOMAIN, GOOGLE_DOMAIN, DRIVE_DOMAIN, CONNECT_DOMAIN, USAGE_DOMAIN, PERMISSIONS_DOMAIN, RULES_DOMAIN, AGENTS_DOMAIN, TOOLS_DOMAIN, PLUGINS_DOMAIN, BROWSER_DOMAIN, MICROSOFT_DOMAIN, ONEDRIVE_DOMAIN, FEISHU_DOMAIN, DINGTALK_DOMAIN, NOTION_DOMAIN, WECHAT_DOMAIN, DINGTALK_ROBOT_DOMAIN, WECOM_ROBOT_DOMAIN, IM_PUSH_DOMAIN, PRODUCT_DOMAIN] as const;

/** The methods the UI (renderer) may call. The shell answers {@link MAIN_METHODS} itself and forwards the rest to the Host. */
export const RENDERER_METHODS = ['status', ...DOMAINS.flatMap(domain => domain.renderer), ...DOMAINS.flatMap(domain => domain.main)] as const satisfies readonly BridgeMethod[];
export type RendererMethod = 'status' | (typeof DOMAINS)[number]['renderer'][number] | MainMethod;

/** The UI methods the shell (main) answers without the Host; the Host refuses a handler for one. */
export const MAIN_METHODS: readonly MainMethod[] = DOMAINS.flatMap(domain => domain.main);
export type MainMethod = (typeof DOMAINS)[number]['main'][number];

/** The Host methods callable only by the shell itself, never by the UI. */
export const SHELL_TO_HOST_METHODS: readonly ShellToHostMethod[] = DOMAINS.flatMap(domain => domain.shellToHost);
export type ShellToHostMethod = (typeof DOMAINS)[number]['shellToHost'][number];

/** Compile-time guard: every non-core domain method must be classified into renderer, main, or shellToHost. */
type UndeclaredDomainMethod = Exclude<BridgeMethod, (typeof CORE_METHODS)[number] | RendererMethod | ShellToHostMethod>;
const _allDomainMethodsClassified: UndeclaredDomainMethod extends never ? true : never = true;
void _allDomainMethodsClassified;

/** The domain methods served by the Host behind the bridge (both renderer-forwarded and shell-only methods). */
export type HostDomainMethod = (typeof DOMAINS)[number]['renderer'][number] | ShellToHostMethod;
export const HOST_METHODS: readonly HostDomainMethod[] = [
  ...DOMAINS.flatMap(domain => domain.renderer),
  ...SHELL_TO_HOST_METHODS,
];

/** The methods the Host answers behind the bridge, besides `hello` and `shutdown`. */
export type HostMethods = Omit<BridgeMethods, 'hello' | 'shutdown' | MainMethod>;

export interface BridgeContract {
  readonly schemaVersion: 3;
  readonly bridgeVersion: typeof BRIDGE_VERSION;
  readonly coreMethods: readonly (typeof CORE_METHODS)[number][];
  readonly rendererMethods: readonly BridgeMethod[];
  readonly mainMethods: readonly MainMethod[];
  readonly hostMethods: readonly HostDomainMethod[];
  readonly shellToHostMethods: readonly ShellToHostMethod[];
  readonly hostCommands: {
    readonly custody: typeof CUSTODY_COMMAND;
    readonly startFresh: typeof START_FRESH_COMMAND;
    readonly snapshot: typeof SNAPSHOT_COMMAND;
    readonly snapshotStatus: typeof SNAPSHOT_STATUS_COMMAND;
    readonly restore: typeof RESTORE_COMMAND;
  };
}

/** Deterministic machine-readable bridge contract (S2), projected from `src/bridge/protocol.ts` and `src/bridge/domains/*.ts`. */
export function buildBridgeContract(): BridgeContract {
  return {
    schemaVersion: 3,
    bridgeVersion: BRIDGE_VERSION,
    coreMethods: [...CORE_METHODS],
    rendererMethods: [...RENDERER_METHODS],
    mainMethods: [...MAIN_METHODS],
    hostMethods: [...HOST_METHODS],
    shellToHostMethods: [...SHELL_TO_HOST_METHODS],
    hostCommands: {
      custody: CUSTODY_COMMAND,
      startFresh: START_FRESH_COMMAND,
      snapshot: SNAPSHOT_COMMAND,
      snapshotStatus: SNAPSHOT_STATUS_COMMAND,
      restore: RESTORE_COMMAND,
    },
  };
}

/**
 * `invalid_params`: a handler refused the params. Connector-specific codes carry the reason shown by the UI.
 * `method_failed`: a handler threw anything else.
 * Each answers one call; the bridge keeps serving.
 */
export type BridgeErrorCode = 'bridge_version_mismatch' | 'hello_required' | 'unknown_method' | 'invalid_message' | 'host_exited'
  | 'invalid_params' | 'method_failed' | 'google_expired' | 'drive_not_connected' | 'drive_failed'
  | 'microsoft_expired' | 'onedrive_not_connected' | 'onedrive_failed'
  | 'wechat_not_connected' | 'wechat_waiting_hello'
  | 'dingtalk_robot_not_connected' | 'dingtalk_robot_waiting_hello'
  | 'wecom_robot_not_connected' | 'wecom_robot_waiting_hello' | 'wecom_robot_used_elsewhere';

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

/** A handler failure answers its call only; the bridge keeps serving. */
export const bridgeCallFailure = (error: unknown): BridgeError => error instanceof BridgeError
  && (error.code === 'invalid_params' || error.code === 'google_expired' || error.code === 'drive_not_connected' || error.code === 'drive_failed'
    || error.code === 'microsoft_expired' || error.code === 'onedrive_not_connected' || error.code === 'onedrive_failed'
    || error.code === 'wechat_not_connected' || error.code === 'wechat_waiting_hello'
    || error.code === 'dingtalk_robot_not_connected' || error.code === 'dingtalk_robot_waiting_hello'
    || error.code === 'wecom_robot_not_connected' || error.code === 'wecom_robot_waiting_hello' || error.code === 'wecom_robot_used_elsewhere')
  ? error
  : new BridgeError('method_failed', error instanceof Error ? error.message : String(error));

export interface BridgeRequest { readonly id: number; readonly method: string; readonly params?: unknown }
export type BridgeResponse =
  | { readonly id: number; readonly result: unknown }
  | { readonly id: number; readonly error: { readonly code: BridgeErrorCode; readonly message: string } };

export const encodeMessage = (message: BridgeRequest | BridgeResponse | HostBridgeEvent): string => `${JSON.stringify(message)}\n`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseLine = (line: string): Record<string, unknown> => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new BridgeError('invalid_message', 'Bridge line is not JSON');
  }
  if (!isRecord(value)) throw new BridgeError('invalid_message', 'Bridge line is not an object');
  return value;
};

const withId = (value: Record<string, unknown>): Record<string, unknown> & { id: number } => {
  if (!Number.isSafeInteger(value.id)) throw new BridgeError('invalid_message', 'Bridge message has no integer id');
  return value as Record<string, unknown> & { id: number };
};

/** Parses one line from the peer. A malformed line is a broken pipe, never skipped. */
export const decodeMessage = (line: string): Record<string, unknown> & { id: number } => withId(parseLine(line));

/** Main's read of a Host line: a push event (`state`, `thread.prepared` or connector auth), or a reply carrying its request id. */
export function decodeHostMessage(line: string): HostBridgeEvent | (Record<string, unknown> & { id: number }) {
  const value = parseLine(line);
  if (!('event' in value)) return withId(value);
  if (value.event === 'state' && isRecord(value.state)) return value as unknown as HostStateEvent;
  if (value.event === 'thread.prepared' && typeof value.botId === 'string' && typeof value.threadId === 'string' && typeof value.text === 'string' && typeof value.sent === 'boolean') {
    return value as unknown as ThreadPreparedEvent;
  }
  if ((value.event === 'watch.auth' || value.event === 'google.auth' || value.event === 'microsoft.auth') && isRecord(value.auth) && typeof value.auth.state === 'string') {
    return value as unknown as CloudflareAuthEvent | GoogleAuthEvent | MicrosoftAuthEvent;
  }
  if ((value.event === 'feishu.auth' || value.event === 'dingtalk.auth')
    && isRecord(value.auth) && typeof value.auth.state === 'string' && typeof value.auth.step === 'string') {
    return value as unknown as HostBridgeEvent;
  }
  if (value.event === 'notion.auth' && isRecord(value.auth)) {
    const { state, authorizationUrl, code, message } = value.auth;
    if (state === 'starting' || state === 'succeeded' || state === 'cancelled'
      || (state === 'challenge' && typeof authorizationUrl === 'string')
      || (state === 'failed' && typeof code === 'string' && typeof message === 'string')) {
      return value as unknown as NotionAuthEvent;
    }
  }
  if (value.event === 'wechat.auth' && isRecord(value.auth)) {
    const { state, qrUrl, code } = value.auth;
    if (state === 'scanned' || state === 'succeeded'
      || (state === 'challenge' && typeof qrUrl === 'string')
      || (state === 'failed' && (code === 'sign_in_expired' || code === 'sign_in_failed'))) {
      return value as unknown as WechatAuthEvent;
    }
  }
  if (value.event === 'dingtalkRobot.auth' && isRecord(value.auth)) {
    const { state, verificationUrl, userCode, code } = value.auth;
    if (state === 'starting' || state === 'verifying' || state === 'waiting_hello' || state === 'needs_admin' || state === 'succeeded' || state === 'cancelled'
      || (state === 'challenge' && typeof verificationUrl === 'string' && (userCode === undefined || typeof userCode === 'string'))
      || (state === 'failed' && (code === 'sign_in_expired' || code === 'sign_in_failed' || code === 'probe_failed'))) {
      return value as unknown as DingtalkRobotAuthEvent;
    }
  }
  if (value.event === 'wecomRobot.auth' && isRecord(value.auth)) {
    const { state, qrUrl, pageUrl, code } = value.auth;
    if (state === 'starting' || state === 'verifying' || state === 'waiting_hello' || state === 'needs_admin' || state === 'used_elsewhere' || state === 'succeeded' || state === 'cancelled'
      || (state === 'challenge' && typeof qrUrl === 'string' && typeof pageUrl === 'string')
      || (state === 'failed' && (code === 'sign_in_expired' || code === 'sign_in_failed' || code === 'probe_failed'))) {
      return value as unknown as WecomRobotAuthEvent;
    }
  }
  throw new BridgeError('invalid_message', 'Bridge event is not a valid Host event');
}
