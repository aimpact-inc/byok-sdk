import { isAbsolute } from 'node:path';
import type { RuntimeVersionPolicy } from '../types.js';
import { runtimeVersionPolicyIssues } from '../runtime-version-policy.js';
import { assertRuntimeEnvironmentPolicy, type RuntimeEnvironmentPolicy } from './environment.js';

/**
 * Runtime configuration contract types, issue vocabulary, and pure validators
 * shared by `device` (daemon config check / construction) and `worker`
 * (adapter factory / adapter constructors).
 */

export type DaemonConfigIssueCode =
  | 'not_an_object'
  | 'missing_required'
  | 'invalid_type'
  | 'invalid_value'
  | 'invalid_version_policy'
  | 'unknown_field'
  | 'embedded_only'
  | 'distribution_owned';

/**
 * One finding of `validateDaemonConfig`. Messages name the field path
 * and the expected type, never the supplied value.
 */
export interface DaemonConfigIssue {
  readonly code: DaemonConfigIssueCode;
  /** Dotted path from the config root; `''` for the root itself. */
  readonly path: string;
  readonly message: string;
}

/**
 * Daemon construction rejected configuration or injected runtime adapters:
 * a missing required field, an unknown field, an invalid value, or a
 * duplicate adapter ID.
 * `createRuntimeAdapters` throws it too, so this module stays free of the
 * schema and the validator that the `/adapters` entry must not load.
 */
export class DaemonConfigInvalidError extends Error {
  readonly code = 'daemon_config_invalid' as const;

  constructor(readonly issues: readonly DaemonConfigIssue[]) {
    super(issues.map((issue) => issue.message).join('; '));
    this.name = 'DaemonConfigInvalidError';
  }
}

/** Semantic checks for `runtimes.<id>.versionPolicy` over an explicit list of runtime IDs (#1103). */
export function versionPolicyConfigIssuesFor(config: unknown, runtimeIds: readonly string[]): DaemonConfigIssue[] {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return [];
  const runtimes = (config as Record<string, unknown>).runtimes;
  if (runtimes === null || typeof runtimes !== 'object' || Array.isArray(runtimes)) return [];
  const issues: DaemonConfigIssue[] = [];
  for (const id of runtimeIds) {
    const runtime = (runtimes as Record<string, unknown>)[id];
    if (runtime === null || typeof runtime !== 'object' || Array.isArray(runtime)) continue;
    const policy = (runtime as Record<string, unknown>).versionPolicy;
    if (policy === undefined) continue;
    const path = `runtimes.${id}.versionPolicy`;
    for (const issue of runtimeVersionPolicyIssues(policy, { path, hostLayer: true })) {
      issues.push({
        code: 'invalid_version_policy',
        path: issue.path,
        message: `DaemonConfig.${issue.message}`,
      });
    }
  }
  return issues;
}

/** The Codex sandbox of a user who lets agents run without asking. `inherit` would leave it to the user's own `config.toml`. */
export const CODEX_SANDBOX_WITHOUT_ASKING: 'danger-full-access' | 'inherit' = 'danger-full-access';

/** The end of a refusal, for a Host that asks for what only the user of the device may give. */
export function sandboxHint(value: unknown): string {
  return value === 'danger-full-access' ? '; only the user of this device turns the sandbox off, with DaemonConfig.runWithoutAsking' : '';
}

export type CodexSandboxSetting = 'read-only' | 'workspace-write' | 'inherit';
const CODEX_SANDBOX_SETTINGS: readonly string[] = ['read-only', 'workspace-write', 'inherit'];

/** Throws a TypeError unless `value` is a {@link CodexSandboxSetting}. */
export function assertCodexSandboxSetting(value: unknown, label: string): asserts value is CodexSandboxSetting {
  if (typeof value !== 'string' || !CODEX_SANDBOX_SETTINGS.includes(value)) {
    throw new TypeError(`${label} must be one of ${CODEX_SANDBOX_SETTINGS.join(', ')}${sandboxHint(value)}`);
  }
}

/** The variable Pi reads its asset root from; the SDK writes it from `PiAdapterOptions.packageDir` only. */
export const PI_PACKAGE_DIR_ENV = 'PI_PACKAGE_DIR';

export interface PiByokLauncherConfig {
  command: string;
  /** Optional fixed launcher arguments, before BYOK's required arguments. */
  args?: string[];
  profileDbPath: string;
  sessionDir: string;
  macosKeychainPath?: string;
  secretServicePrefix?: string;
}

export function validatePiByokLauncherConfig(
  launcher: PiByokLauncherConfig | undefined,
): void {
  if (launcher === undefined) return;

  for (const [field, value] of [
    ['command', launcher.command],
    ['profileDbPath', launcher.profileDbPath],
    ['sessionDir', launcher.sessionDir],
  ] as const) {
    if (value.trim().length === 0 || /[\u0000\r\n]/u.test(value)) {
      throw new Error(`DaemonConfig.piByokLauncher.${field} must be a non-empty single-line string`);
    }
  }
  if (!isAbsolute(launcher.profileDbPath) || !isAbsolute(launcher.sessionDir)) {
    throw new Error(
      'DaemonConfig.piByokLauncher profileDbPath and sessionDir must be absolute paths',
    );
  }
  if (launcher.macosKeychainPath !== undefined && (
    launcher.macosKeychainPath.trim().length === 0 ||
    /[\u0000\r\n]/u.test(launcher.macosKeychainPath)
  )) {
    throw new Error(
      'DaemonConfig.piByokLauncher.macosKeychainPath must be a non-empty single-line string',
    );
  }
  if (launcher.macosKeychainPath !== undefined && !isAbsolute(launcher.macosKeychainPath)) {
    throw new Error(
      'DaemonConfig.piByokLauncher.macosKeychainPath must be an absolute path',
    );
  }
  if (launcher.secretServicePrefix !== undefined && (
    launcher.secretServicePrefix.trim().length === 0 ||
    /[\u0000\r\n]/u.test(launcher.secretServicePrefix)
  )) {
    throw new Error(
      'DaemonConfig.piByokLauncher.secretServicePrefix must be a non-empty single-line string',
    );
  }
  const reserved = new Set([
    '--',
    '--pi-bin',
    '--pi-entry',
    '--pi-cwd',
    '--pi-fixed-args',
    '--pi-projection-dir',
    '--pi-config-digest',
    '--runtime-entry',
    '--profile-db',
    '--session-dir',
    '--macos-keychain-path',
    '--secret-service-prefix',
    '--provider',
    '--model',
    '--profile-revision',
    '--profile-hash',
    '--required-capabilities',
    '--validate-only',
  ]);
  const conflicting = launcher.args?.find((arg) => reserved.has(arg));
  if (conflicting !== undefined) {
    throw new Error(
      `DaemonConfig.piByokLauncher.args must not override reserved launcher argument ${conflicting}`,
    );
  }
  const invalidArg = launcher.args?.find((arg) => arg.length === 0 || /[\u0000\r\n]/u.test(arg));
  if (invalidArg !== undefined) {
    throw new Error('DaemonConfig.piByokLauncher.args must contain only non-empty single-line strings');
  }
}

/** Validates `piByokLauncher` and folds its `sessionDir` using the caller-provided platform path folder. */
export function resolvePiByokLauncherWith(
  config: { readonly piByokLauncher?: PiByokLauncherConfig },
  foldPath: (value: string) => string,
): PiByokLauncherConfig | undefined {
  validatePiByokLauncherConfig(config.piByokLauncher);
  return config.piByokLauncher === undefined
    ? undefined
    : Object.freeze({ ...config.piByokLauncher, sessionDir: foldPath(config.piByokLauncher.sessionDir) });
}

/** Provider and model for dsh. The patch names the route and the SDK's child-only key variable. */
export interface DshModelSelection {
  /**
   * `deepseek` routes through dsh's own DeepSeek API plugin
   * (`deepseek-official`). `custom` is an OpenAI-compatible endpoint at
   * `baseUrl`. Any other value is a pi-ai catalog provider id dsh ships, for
   * example `openai`, `anthropic` or `openrouter`.
   */
  readonly provider: string;
  /** pi-ai id of a Host's custom endpoint. */
  readonly providerId?: string;
  /** Default model in the configured route. An offer can select another model on that route. */
  readonly model?: string;
  /** Endpoint for `custom` (required) or a catalog provider (optional). Not allowed for `deepseek`. It must not carry credentials. */
  readonly baseUrl?: string;
}

/** The sandbox modes of dsh (`DSH_PERMISSION_MODE`) that a Host may choose. Both ask, but the bridge has no approval channel, so dsh refuses the request and returns it to the model as a tool error. */
export type DshSandboxMode = 'workspace-write' | 'read-only';

/** `RuntimeAdaptersConfig.runtimes.pi`: the Pi options a Host can configure. */
export interface PiRuntimeConfig {
  /** `PiAdapterOptions.agentUserContext`: `excluded` keeps user Pi resources and settings out of an Agent task (model and auth stores stay). Default `inherit`. */
  agentUserContext?: 'inherit' | 'excluded';
  /** A complete version policy that replaces the adapter default wholesale; `block` is allowed here because it is Host configuration (#1103). */
  versionPolicy?: RuntimeVersionPolicy;
  /** This runtime's environment policy (#1759): it replaces the top-level `runtimeEnvironment` for this runtime; it is not merged with the top-level `pass`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084); `pass` and `allowlist` are unchanged. */
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
  /**
   * `PiAdapterOptions.packageDir`: the absolute Pi asset root of a product
   * that bundles Pi. It is the only source: the SDK sets it as
   * `PI_PACKAGE_DIR` for Pi and the pi-host helper process alone, and
   * removes any `PI_PACKAGE_DIR` the login shell or Host environment holds.
   */
  packageDir?: string;
}

/**
 * Isolation options of the SDK-built runtime adapters (#1094), passed to each
 * adapter's constructor; an unset option keeps the adapter's default, under
 * which a runtime keeps the user's own context, sessions and MCP servers.
 * Which runtimes are built stays `runtimeAllowlist`, and the Codex sandbox
 * stays `codexSandbox`.
 */
export interface RuntimeAdaptersRuntimes {
  pi?: PiRuntimeConfig;
  claude?: {
    /** Catalog identity and per-spawn provider key resolver for an embedded Host. */
    byok?: Readonly<{ providerId: string; resolveKey: () => Promise<string> }>;
    /** `ClaudeAdapterOptions.agentUserContext`: `excluded` keeps user MCP servers, `CLAUDE.md` files, rules and auto memory out of an Agent task. Default `inherit`. */
    agentUserContext?: 'inherit' | 'excluded';
    /** `ClaudeAdapterOptions.agentSessionPersistence`: `disabled` does not save an Agent task's session transcript, so it cannot be resumed. Default `enabled`. */
    agentSessionPersistence?: 'enabled' | 'disabled';
    /** A complete version policy that replaces the adapter default wholesale; `block` is allowed here because it is Host configuration (#1103). */
    versionPolicy?: RuntimeVersionPolicy;
    /** This runtime's environment policy (#1759): it replaces the top-level `runtimeEnvironment` for this runtime; it is not merged with the top-level `pass`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084); `pass` and `allowlist` are unchanged. */
    runtimeEnvironment?: RuntimeEnvironmentPolicy;
  };
  codex?: {
    /** `CodexAdapterOptions.agentUserMcpServers`: `excluded` disables the user's MCP servers and plugins for an Agent task. Default `inherit`. */
    agentUserMcpServers?: 'inherit' | 'excluded';
    /** `CodexAdapterOptions.agentUserContext`: `excluded` runs an Agent task in an SDK-owned `CODEX_HOME` that keeps the user's `AGENTS.md`, skills, memories and threads out, links the login, configuration and guardrails, and keeps the Agent's threads in its home. Default `inherit`. */
    agentUserContext?: 'inherit' | 'excluded';
    /** A complete version policy that replaces the adapter default wholesale; `block` is allowed here because it is Host configuration (#1103). */
    versionPolicy?: RuntimeVersionPolicy;
    /** This runtime's environment policy (#1759): it replaces the top-level `runtimeEnvironment` for this runtime; it is not merged with the top-level `pass`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084); `pass` and `allowlist` are unchanged. */
    runtimeEnvironment?: RuntimeEnvironmentPolicy;
  };
  /** Applies only when `runtimeAllowlist` lists `grok`. */
  grok?: {
    /** `GrokAdapterOptions.compatInstructions`: `disabled` turns off Grok's Claude and Cursor instruction and rules compatibility scanning. Default `inherit`. */
    compatInstructions?: 'inherit' | 'disabled';
    /** `GrokAdapterOptions.agentUserMcpServers`: `excluded` switches off the user MCP sources Grok can disable and refuses an Agent task while another is enabled. Default `inherit`. */
    agentUserMcpServers?: 'inherit' | 'excluded';
    /** `GrokAdapterOptions.agentUserContext`: `excluded` runs an Agent task in an SDK-owned `GROK_HOME` that keeps the user's `AGENTS.md`, rules, skills, memory, plugins and sessions out, links the login, configuration, folder trust and hooks, keeps the Agent's sessions in its home, and refuses a start while Grok still lists a user instruction file. Default `inherit`. */
    agentUserContext?: 'inherit' | 'excluded';
    /** A complete version policy that replaces the adapter default wholesale; `block` is allowed here because it is Host configuration (#1103). */
    versionPolicy?: RuntimeVersionPolicy;
    /** This runtime's environment policy (#1759): it replaces the top-level `runtimeEnvironment` for this runtime; it is not merged with the top-level `pass`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084); `pass` and `allowlist` are unchanged. */
    runtimeEnvironment?: RuntimeEnvironmentPolicy;
  };
  /** Required when `runtimeAllowlist` lists `dsh`. DSH runs on macOS and Linux. */
  dsh?: {
    /** `DshAdapterOptions.home`: the absolute `DSH_HOME` the SDK owns. It must persist across executions, because dsh keeps its sessions there, and must not be `~/.dsh`. */
    home: string;
    /** `DshAdapterOptions.model`: provider route, optional default model and optional `baseUrl`. */
    model: DshModelSelection;
    /** Per-spawn provider API key resolver for an embedded Host. */
    resolveKey: () => Promise<string>;
    /** `DshAdapterOptions.sandbox`: dsh's sandbox for every session. Default `workspace-write`, or none when `DaemonConfig.runWithoutAsking` is on. */
    sandbox?: DshSandboxMode;
    /** A complete version policy that replaces the adapter default wholesale; `block` is allowed here because it is Host configuration (#1103). */
    versionPolicy?: RuntimeVersionPolicy;
    /** This runtime's environment policy (#1759): it replaces the top-level `runtimeEnvironment` for this runtime; it is not merged with the top-level `pass`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084); `pass` and `allowlist` are unchanged. */
    runtimeEnvironment?: RuntimeEnvironmentPolicy;
  };
  /** Optional OpenCode settings. Native user configuration is inherited. */
  opencode?: {
    models?: readonly string[];
    /** Absolute executable override, resolved before PATH. Never installs or migrates OpenCode. */
    executable?: string;
    versionPolicy?: RuntimeVersionPolicy;
    /** This runtime's environment policy (#1759): it replaces the top-level `runtimeEnvironment` for this runtime; it is not merged with the top-level `pass`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084); `pass` and `allowlist` are unchanged. */
    runtimeEnvironment?: RuntimeEnvironmentPolicy;
  };
  /**
   * agy is built by default and runs on the user's own Google sign-in under
   * native `~/.gemini` (`device-default`, `subscription`). Setting `home` and
   * `resolveKey` together adds the Gemini-key (`byok`) lane in an SDK-owned
   * home.
   */
  agy?: {
    /** `AgyAdapterOptions.home`: the absolute OS home the SDK owns for the optional Gemini-key (`byok`) lane and its tools. It must persist across executions and must not be the user's home. Set with `resolveKey` to add the `byok` lane. */
    home?: string;
    /** Per-spawn Gemini API key resolver for an embedded Host's `byok` lane. Set with `home` to add the `byok` lane. */
    resolveKey?: () => Promise<string>;
    /** `AgyAdapterOptions.model`: default model id for native-lane sessions when an offer omits one. Default: the CLI's own. */
    model?: string;
    /** A complete version policy that replaces the adapter default wholesale; `block` is allowed here because it is Host configuration (#1103). */
    versionPolicy?: RuntimeVersionPolicy;
    /** This runtime's environment policy (#1759): it replaces the top-level `runtimeEnvironment` for this runtime; it is not merged with the top-level `pass`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084); `pass` and `allowlist` are unchanged. */
    runtimeEnvironment?: RuntimeEnvironmentPolicy;
  };
}

/** `DaemonConfig.runtimes.pi`: the factory's Pi options and the durable lane. */
export interface DaemonPiRuntimeConfig extends PiRuntimeConfig {
  /** `PiAdapterOptions.durableLane`: the opt-in durable worker. Disabled by default. Requires `agentHome` and `piByokLauncher`; unavailable on Windows. */
  durableLane?: boolean;
}

/** `DaemonConfig.runtimes`: {@link RuntimeAdaptersRuntimes} with the durable Pi lane. */
export interface DaemonRuntimesConfig extends RuntimeAdaptersRuntimes {
  pi?: DaemonPiRuntimeConfig;
}

export type SdkBuiltRuntimeId = keyof RuntimeAdaptersRuntimes;

/**
 * The runtimes `createDaemon` and `createRuntimeAdapters` build when
 * `runtimeAllowlist` is unset, in construction and `conn.hello` reporting order.
 */
export const DEFAULT_RUNTIME_IDS: readonly SdkBuiltRuntimeId[] = ['pi', 'claude', 'codex', 'agy'];

/** Every runtime the SDK can build, in construction order. */
export const SDK_BUILT_RUNTIME_IDS: readonly SdkBuiltRuntimeId[] = ['pi', 'claude', 'codex', 'grok', 'dsh', 'agy', 'opencode'];

interface RuntimeEnvironmentsConfig {
  runtimes?: RuntimeAdaptersRuntimes;
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
}

function configuredRuntimeEnvironments(config: RuntimeEnvironmentsConfig): Array<[path: string, value: unknown]> {
  return [['runtimeEnvironment', config.runtimeEnvironment],
    ...SDK_BUILT_RUNTIME_IDS.map((id): [string, unknown] => [`runtimes.${id}.runtimeEnvironment`, config.runtimes?.[id]?.runtimeEnvironment])];
}

/**
 * The one validation of every configured environment policy: the top-level
 * `runtimeEnvironment` and each `runtimes.<id>.runtimeEnvironment`, as config
 * issues at their own paths.
 *
 * @internal
 */
export function runtimeEnvironmentPolicyIssues(config: RuntimeEnvironmentsConfig): DaemonConfigIssue[] {
  const issues: DaemonConfigIssue[] = [];
  for (const [path, value] of configuredRuntimeEnvironments(config)) {
    try {
      assertRuntimeEnvironmentPolicy(value, `DaemonConfig.${path}`);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      issues.push({ code: 'invalid_value', path, message: error.message });
    }
  }
  return issues;
}

/**
 * {@link runtimeEnvironmentPolicyIssues} for `createDaemon` and
 * `createRuntimeAdapters`: throws a `TypeError` with the first issue's message.
 *
 * @internal
 */
export function assertRuntimeEnvironmentPolicies(config: RuntimeEnvironmentsConfig): void {
  const [issue] = runtimeEnvironmentPolicyIssues(config);
  if (issue !== undefined) throw new TypeError(issue.message);
}

/**
 * The one environment policy of an SDK-built runtime (#1759):
 * `runtimes.<id>.runtimeEnvironment` replaces the top-level policy wholesale,
 * like `versionPolicy` (ADR-044); the two are never merged.
 *
 * @internal
 */
export function runtimeEnvironmentFor(id: string, config: RuntimeEnvironmentsConfig): RuntimeEnvironmentPolicy | undefined {
  return config.runtimes?.[id as SdkBuiltRuntimeId]?.runtimeEnvironment ?? config.runtimeEnvironment;
}
