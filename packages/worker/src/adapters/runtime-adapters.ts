import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode/opencode-adapter.js';
import { isAbsolute } from 'node:path';
import type { Runtime, RuntimeAdapter, RuntimeEnvironmentPolicy } from '@byok-sdk/runtime';
import type { SdkHelperHostConfig } from '@byok-sdk/platform';
import { foldNameAliases } from '@byok-sdk/platform/internal';
import {
  type CodexSandboxSetting,
  DaemonConfigInvalidError,
  type DaemonConfigIssue,
  type DaemonPiRuntimeConfig,
  type DaemonRuntimesConfig,
  type PiByokLauncherConfig,
  type PiRuntimeConfig,
  type RuntimeAdaptersRuntimes,
  assertCodexSandboxSetting,
} from '@byok-sdk/runtime';
import {
  DEFAULT_RUNTIME_IDS,
  PI_PACKAGE_DIR_ENV,
  SDK_BUILT_RUNTIME_IDS,
  type SdkBuiltRuntimeId,
  assertRuntimeEnvironmentPolicies,
  resolvePiByokLauncherWith,
  runtimeEnvironmentFor,
  runtimeEnvironmentPolicyIssues,
  sandboxHint,
  versionPolicyConfigIssuesFor,
} from '@byok-sdk/runtime/internal';
import { PiAdapter } from './pi/pi-adapter.js';
import { ClaudeAdapter } from './claude/claude-adapter.js';
import { CodexAdapter } from './codex/codex-adapter.js';
import { GrokAdapter } from './grok/grok-adapter.js';
import { DshAdapter, type DshAdapterOptions } from './dsh/dsh-adapter.js';
import { AgyAdapter, type AgyAdapterOptions } from './antigravity/agy-adapter.js';

export {
  type DaemonPiRuntimeConfig,
  type DaemonRuntimesConfig,
  type PiRuntimeConfig,
  type RuntimeAdaptersRuntimes,
} from '@byok-sdk/runtime';
export {
  DEFAULT_RUNTIME_IDS,
  assertRuntimeEnvironmentPolicies,
  runtimeEnvironmentFor,
  runtimeEnvironmentPolicyIssues,
} from '@byok-sdk/runtime/internal';

/**
 * The input of {@link createRuntimeAdapters}: the `DaemonConfig` keys that
 * configure the SDK-built adapters, with the same meaning. The durable Pi
 * lane (`DaemonConfig.runtimes.pi.durableLane`) needs the daemon's journal,
 * so only the daemon builds it.
 */
export interface RuntimeAdaptersConfig {
  /** SDK install root for the explicitly managed CLI copies. */
  runtimeInstallRoot?: string;
  /** Absolute native asset root of every built adapter. */
  nativeAssetRoot?: string;
  /** Re-enter the product's single-file/SEA executable for SDK helpers and every Pi launch. */
  sdkHelperHost?: SdkHelperHostConfig;
  /** Runtimes to build: unset = pi, claude, codex and agy (`DEFAULT_RUNTIME_IDS`); set = exactly the listed ids (unknown ids ignored). The other custom harnesses, such as `grok` or `opencode`, are built only when listed. */
  runtimeAllowlist?: string[];
  runtimes?: RuntimeAdaptersRuntimes;
  /** The environment a built runtime gives its children (#1095) when `runtimes.<id>.runtimeEnvironment` is unset; Pi's policy must not pass `PI_PACKAGE_DIR`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084). */
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
  /** Separate-process Pi BYOK credential boundary. */
  piByokLauncher?: PiByokLauncherConfig;
  /** Codex sandbox of the built Codex adapter. Default: `CodexAdapterOptions.sandbox`. */
  codexSandbox?: CodexSandboxSetting;
}

/** The daemon's form of {@link RuntimeAdaptersConfig}: it also admits the durable Pi lane. */
export interface DaemonRuntimeAdaptersConfig extends RuntimeAdaptersConfig {
  runtimes?: DaemonRuntimesConfig;
}

/** The enumerated runtime options and their admitted values. */
const RUNTIME_OPTION_VALUES: Readonly<Record<keyof RuntimeAdaptersRuntimes, Readonly<Record<string, readonly string[]>>>> = {
  pi: { agentUserContext: ['excluded', 'inherit'] },
  claude: { agentUserContext: ['excluded', 'inherit'], agentSessionPersistence: ['disabled', 'enabled'] },
  codex: { agentUserMcpServers: ['excluded', 'inherit'], agentUserContext: ['excluded', 'inherit'] },
  grok: { compatInstructions: ['disabled', 'inherit'], agentUserMcpServers: ['excluded', 'inherit'], agentUserContext: ['excluded', 'inherit'] },
  dsh: { sandbox: ['read-only', 'workspace-write'] },
  agy: {},
  opencode: {},
};

/**
 * Builds the adapters `createDaemon` builds for the same configuration, for a
 * Host that decorates them and passes them to `createDaemonWithAdapters`.
 *
 * Throws a `TypeError` for an invalid `codexSandbox` or `runtimeEnvironment`,
 * and `DaemonConfigInvalidError` for any other invalid value, including
 * `runtimes.pi.durableLane`.
 */
export function createRuntimeAdapters(config: RuntimeAdaptersConfig): RuntimeAdapter[] {
  if (config.codexSandbox !== undefined) assertCodexSandboxSetting(config.codexSandbox, 'DaemonConfig.codexSandbox');
  assertRuntimeEnvironmentPolicies(config);
  const issues = runtimeAdaptersConfigIssues(config);
  if (issues.length > 0) throw new DaemonConfigInvalidError(issues);
  return buildRuntimeAdapters(config, resolvePiByokLauncher(config));
}

type RuntimeBridgeAdapter = RuntimeAdapter & { toRuntime(): Runtime };

/**
 * Builds Rust-aligned {@link Runtime} instances for the same configuration as
 * {@link createRuntimeAdapters}.
 */
export function createRuntimes(config: RuntimeAdaptersConfig): Runtime[] {
  return createRuntimeAdapters(config).map((adapter) => (adapter as RuntimeBridgeAdapter).toRuntime());
}

/**
 * The adapter set of a validated `DaemonConfig`: `createDaemon`, config check,
 * `byok-agent runtimes` and doctor build through it, and
 * {@link createRuntimeAdapters} after its own validation.
 */
export function buildRuntimeAdapters(config: DaemonRuntimeAdaptersConfig, piByokLauncher: PiByokLauncherConfig | undefined): RuntimeAdapter[] {
  const issues = [...piRuntimeConfigIssues(config), ...providerKeyResolverIssues(config.runtimes)];
  if (config.runtimeInstallRoot !== undefined && !(typeof config.runtimeInstallRoot === 'string' && isAbsolute(config.runtimeInstallRoot))) {
    issues.push(invalid('runtimeInstallRoot', 'DaemonConfig.runtimeInstallRoot must be an absolute path'));
  }
  if (issues.length > 0) throw new DaemonConfigInvalidError(issues);
  const ids = config.runtimeAllowlist
    ? SDK_BUILT_RUNTIME_IDS.filter((id) => config.runtimeAllowlist?.includes(id))
    : DEFAULT_RUNTIME_IDS;
  return ids.map((id) => buildAdapter(id, config, piByokLauncher));
}

/** Builds Rust-aligned {@link Runtime} instances from a validated `DaemonConfig`. */
export function buildRuntimes(config: DaemonRuntimeAdaptersConfig, piByokLauncher: PiByokLauncherConfig | undefined): Runtime[] {
  return buildRuntimeAdapters(config, piByokLauncher).map((adapter) => (adapter as RuntimeBridgeAdapter).toRuntime());
}

/** Validates `piByokLauncher` and folds its `sessionDir`; the daemon and its retention build Pi from this one value. */
export function resolvePiByokLauncher(config: Pick<RuntimeAdaptersConfig, 'piByokLauncher'>): PiByokLauncherConfig | undefined {
  return resolvePiByokLauncherWith(config, foldNameAliases);
}

function buildAdapter(id: SdkBuiltRuntimeId, config: DaemonRuntimeAdaptersConfig, piByokLauncher: PiByokLauncherConfig | undefined): RuntimeAdapter {
  const policy = runtimeEnvironmentFor(id, config);
  const environment = policy === undefined ? {} : { runtimeEnvironment: policy };
  // An unset option keeps the adapter default.
  const pi = config.runtimes?.pi;
  const claude = config.runtimes?.claude;
  const codex = config.runtimes?.codex;
  const grok = config.runtimes?.grok;
  switch (id) {
    case 'pi':
      return new PiAdapter({
        nativeAssetRoot: config.nativeAssetRoot, byokLauncher: piByokLauncher, ...environment,
        ...(config.sdkHelperHost === undefined ? {} : { sdkHelperHost: config.sdkHelperHost }),
        ...(pi?.durableLane === true ? { durableLane: true } : {}),
        ...(pi?.agentUserContext === undefined ? {} : { agentUserContext: pi.agentUserContext }),
        ...(pi?.packageDir === undefined ? {} : { packageDir: pi.packageDir }),
        ...(pi?.versionPolicy === undefined ? {} : { versionPolicy: pi.versionPolicy }),
      });
    case 'claude':
      return new ClaudeAdapter({
        nativeAssetRoot: config.nativeAssetRoot, runtimeInstallRoot: config.runtimeInstallRoot, ...environment,
        ...(claude?.agentUserContext === undefined ? {} : { agentUserContext: claude.agentUserContext }),
        ...(claude?.agentSessionPersistence === undefined ? {} : { agentSessionPersistence: claude.agentSessionPersistence }),
        ...(claude?.versionPolicy === undefined ? {} : { versionPolicy: claude.versionPolicy }),
        ...(claude?.byok === undefined ? {} : { byok: claude.byok }),
      });
    case 'codex':
      return new CodexAdapter({
        nativeAssetRoot: config.nativeAssetRoot, runtimeInstallRoot: config.runtimeInstallRoot, ...environment,
        ...(config.codexSandbox === undefined ? {} : { sandbox: config.codexSandbox }),
        ...(codex?.agentUserMcpServers === undefined ? {} : { agentUserMcpServers: codex.agentUserMcpServers }),
        ...(codex?.agentUserContext === undefined ? {} : { agentUserContext: codex.agentUserContext }),
        ...(codex?.versionPolicy === undefined ? {} : { versionPolicy: codex.versionPolicy }),
      });
    case 'grok':
      return new GrokAdapter({
        nativeAssetRoot: config.nativeAssetRoot, ...environment,
        ...(grok?.compatInstructions === undefined ? {} : { compatInstructions: grok.compatInstructions }),
        ...(grok?.agentUserMcpServers === undefined ? {} : { agentUserMcpServers: grok.agentUserMcpServers }),
        ...(grok?.agentUserContext === undefined ? {} : { agentUserContext: grok.agentUserContext }),
        ...(grok?.versionPolicy === undefined ? {} : { versionPolicy: grok.versionPolicy }),
      });
    case 'dsh':
      return buildDshAdapter(config, environment);
    case 'agy':
      return buildAgyAdapter(config, environment);
    case 'opencode': {
      const options = config.runtimes?.opencode ?? {};
      try {
        return new OpenCodeAdapter({ models: options.models, runtimeInstallRoot: config.runtimeInstallRoot, ...environment,
          ...(options.executable === undefined ? {} : { resolveBin: () => ({ command: options.executable!, source: 'env' as const }) }),
          ...(options.versionPolicy === undefined ? {} : { versionPolicy: options.versionPolicy }),
        });
      } catch (error) {
        if (error instanceof TypeError) throw new DaemonConfigInvalidError([invalid('runtimes.opencode', error.message)]);
        throw error;
      }
    }
  }
}

/**
 * The `DshAdapter` constructor is the one authority on `home`, `model` and
 * `sandbox`; the daemon reports what it refuses as a config issue.
 */
function buildDshAdapter(config: DaemonRuntimeAdaptersConfig, environment: Pick<DshAdapterOptions, 'runtimeEnvironment'>): DshAdapter {
  const dsh = config.runtimes?.dsh;
  if (dsh === undefined) {
    throw new DaemonConfigInvalidError([{ code: 'missing_required', path: 'runtimes.dsh', message: 'DaemonConfig.runtimes.dsh is required when runtimeAllowlist lists dsh' }]);
  }
  try {
    return new DshAdapter({
      home: dsh.home, model: dsh.model, resolveKey: dsh.resolveKey, nativeAssetRoot: config.nativeAssetRoot, runtimeInstallRoot: config.runtimeInstallRoot, ...environment,
      ...(dsh.sandbox === undefined ? {} : { sandbox: dsh.sandbox }),
      ...(dsh.versionPolicy === undefined ? {} : { versionPolicy: dsh.versionPolicy }),
    });
  } catch (error) {
    if (error instanceof TypeError) throw new DaemonConfigInvalidError([invalid('runtimes.dsh', `DaemonConfig.runtimes.dsh is invalid: ${error.message}`)]);
    throw error;
  }
}

/**
 * The `AgyAdapter` constructor is the one authority on `home`, `resolveKey`
 * and `model`; without `home` and `resolveKey` it runs agy on the user's own
 * Google sign-in.
 */
function buildAgyAdapter(config: DaemonRuntimeAdaptersConfig, environment: Pick<AgyAdapterOptions, 'runtimeEnvironment'>): AgyAdapter {
  const agy = config.runtimes?.agy ?? {};
  try {
    return new AgyAdapter({
      nativeAssetRoot: config.nativeAssetRoot, ...environment,
      ...(agy.home === undefined ? {} : { home: agy.home }),
      ...(agy.resolveKey === undefined ? {} : { resolveKey: agy.resolveKey }),
      ...(agy.model === undefined ? {} : { model: agy.model }),
      ...(agy.versionPolicy === undefined ? {} : { versionPolicy: agy.versionPolicy }),
    });
  } catch (error) {
    if (error instanceof TypeError) throw new DaemonConfigInvalidError([invalid('runtimes.agy', `DaemonConfig.runtimes.agy is invalid: ${error.message}`)]);
    throw error;
  }
}

/**
 * `runtimes.pi.packageDir` is the one Pi asset root: absolute, and never also
 */
function piRuntimeConfigIssues(config: DaemonRuntimeAdaptersConfig): DaemonConfigIssue[] {
  const issues: DaemonConfigIssue[] = [];
  const packageDir = config.runtimes?.pi?.packageDir;
  if (packageDir !== undefined && !(typeof packageDir === 'string' && isAbsolute(packageDir))) {
    issues.push(invalid('runtimes.pi.packageDir', 'DaemonConfig.runtimes.pi.packageDir must be an absolute path'));
  }
  const path = config.runtimes?.pi?.runtimeEnvironment === undefined ? 'runtimeEnvironment.pass' : 'runtimes.pi.runtimeEnvironment.pass';
  if (runtimeEnvironmentFor('pi', config)?.pass?.some((name) => name.toUpperCase() === PI_PACKAGE_DIR_ENV) === true) {
    issues.push(invalid(path, `DaemonConfig.${path} must not name ${PI_PACKAGE_DIR_ENV}; set runtimes.pi.packageDir, the only source of the Pi asset root`));
  }
  return issues;
}

/** The JSON types and literals of the factory keys, which `createDaemon` checks with the DaemonConfig schema. */
function runtimeAdaptersConfigIssues(config: RuntimeAdaptersConfig): DaemonConfigIssue[] {
  const issues: DaemonConfigIssue[] = [];
  const expect = (ok: boolean, path: string, expected: string): void => {
    if (!ok) issues.push(invalid(path, `DaemonConfig.${path} must be ${expected}`));
  };
  const optional = (value: unknown, ok: (value: unknown) => boolean): boolean => value === undefined || ok(value);
  expect(optional(config.nativeAssetRoot, isString), 'nativeAssetRoot', 'a string');
  expect(optional(config.runtimeAllowlist, isStringArray), 'runtimeAllowlist', 'an array of strings');
  const host: unknown = config.sdkHelperHost;
  expect(optional(host, (value) => isObject(value) && value.mode === 'self-executable'
    && optional(value.executable, isString) && optional(value.entry, isString)), 'sdkHelperHost', 'an object with mode "self-executable" and string executable and entry');
  const launcher: unknown = config.piByokLauncher;
  expect(optional(launcher, (value) => isObject(value) && isString(value.command) && isString(value.profileDbPath) && isString(value.sessionDir)
    && optional(value.args, isStringArray) && optional(value.macosKeychainPath, isString) && optional(value.secretServicePrefix, isString)),
  'piByokLauncher', 'an object with string command, profileDbPath and sessionDir');
  const runtimes: unknown = config.runtimes;
  if (!optional(runtimes, isObject)) {
    expect(false, 'runtimes', 'an object');
  } else if (runtimes !== undefined) {
    const record = runtimes as Record<string, unknown>;
    for (const [id, options] of Object.entries(RUNTIME_OPTION_VALUES)) {
      const runtime = record[id];
      if (!optional(runtime, isObject)) {
        expect(false, `runtimes.${id}`, 'an object');
        continue;
      }
      for (const [option, values] of Object.entries(options)) {
        const value = (runtime as Record<string, unknown> | undefined)?.[option];
        expect(optional(value, (candidate) => values.includes(candidate as string)), `runtimes.${id}.${option}`, `one of ${values.map((name) => JSON.stringify(name)).join(', ')}${sandboxHint(value)}`);
      }
    }
    const dsh = record.dsh;
    if (isObject(dsh)) {
      expect(isString(dsh.home), 'runtimes.dsh.home', 'a string');
      expect(isObject(dsh.model), 'runtimes.dsh.model', 'an object');
    }
    const opencode = record.opencode;
    if (isObject(opencode)) {
      if (opencode.models !== undefined && !isStringArray(opencode.models)) {
        issues.push(invalid('runtimes.opencode.models', 'DaemonConfig.runtimes.opencode.models must be an array of strings'));
      }
      expect(optional(opencode.executable, isString), 'runtimes.opencode.executable', 'a string');
    }
    const agy = record.agy;
    if (isObject(agy)) {
      expect(optional(agy.home, isString), 'runtimes.agy.home', 'a string');
      expect(optional(agy.model, isString), 'runtimes.agy.model', 'a string');
    }
    const pi = record.pi as Record<string, unknown> | undefined;
    if (isObject(pi) && Object.hasOwn(pi, 'durableLane')) {
      issues.push(invalid('runtimes.pi.durableLane', 'DaemonConfig.runtimes.pi.durableLane needs the daemon journal, so only the SDK daemon builds the durable Pi lane; createRuntimeAdapters does not accept it'));
    }
    issues.push(...versionPolicyConfigIssuesFor(config, SDK_BUILT_RUNTIME_IDS));
  }
  issues.push(...piRuntimeConfigIssues(config));
  return issues;
}

/** The key resolvers JSON cannot carry. agy's is required only with its `home`: without both, agy runs on the user's own Google sign-in. */
function providerKeyResolverIssues(runtimes: RuntimeAdaptersRuntimes | undefined): DaemonConfigIssue[] {
  const issues: DaemonConfigIssue[] = [];
  for (const id of ['dsh', 'agy'] as const) {
    const runtime = runtimes?.[id];
    if (runtime === undefined) continue;
    if (!isObject(runtime)) {
      issues.push(invalid(`runtimes.${id}`, `DaemonConfig.runtimes.${id} must be an object`));
    } else if ((id === 'dsh' || runtime.home !== undefined || runtime.resolveKey !== undefined) && typeof runtime.resolveKey !== 'function') {
      issues.push(invalid(`runtimes.${id}.resolveKey`, `DaemonConfig.runtimes.${id}.resolveKey must be a function`));
    }
  }
  return issues;
}

function invalid(path: string, message: string): DaemonConfigIssue {
  return { code: 'invalid_value', path, message };
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
