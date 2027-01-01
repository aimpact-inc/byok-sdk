import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode/opencode-adapter.js';
import { isAbsolute } from 'node:path';
import type { Brain, BrainEnvironmentPolicy } from '@byok-sdk/brain';
import type { SdkHelperHostConfig } from '@byok-sdk/platform';
import { foldNameAliases } from '@byok-sdk/platform/internal';
import {
  type CodexSandboxSetting,
  DaemonConfigInvalidError,
  type DaemonConfigIssue,
  type DaemonPiBrainConfig,
  type DaemonBrainsConfig,
  type PiByokLauncherConfig,
  type PiBrainConfig,
  type BrainAdaptersBrains,
  assertCodexSandboxSetting,
} from '@byok-sdk/brain';
import {
  DEFAULT_BRAIN_IDS,
  PI_PACKAGE_DIR_ENV,
  SDK_BUILT_BRAIN_IDS,
  type SdkBuiltBrainId,
  assertBrainEnvironmentPolicies,
  resolvePiByokLauncherWith,
  brainEnvironmentFor,
  brainEnvironmentPolicyIssues,
  sandboxHint,
  versionPolicyConfigIssuesFor,
} from '@byok-sdk/brain/internal';
import { PiAdapter } from './pi/pi-adapter.js';
import { ClaudeAdapter } from './claude/claude-adapter.js';
import { CodexAdapter } from './codex/codex-adapter.js';
import { GrokAdapter } from './grok/grok-adapter.js';
import { DshAdapter, type DshAdapterOptions } from './dsh/dsh-adapter.js';
import { AgyAdapter, type AgyAdapterOptions } from './antigravity/agy-adapter.js';

export {
  type DaemonPiBrainConfig,
  type DaemonBrainsConfig,
  type PiBrainConfig,
  type BrainAdaptersBrains,
} from '@byok-sdk/brain';
export {
  DEFAULT_BRAIN_IDS,
  assertBrainEnvironmentPolicies,
  brainEnvironmentFor,
  brainEnvironmentPolicyIssues,
} from '@byok-sdk/brain/internal';

/**
 * The input of {@link createBrainAdapters}: the `DaemonConfig` keys that
 * configure the SDK-built adapters, with the same meaning. The durable Pi
 * lane (`DaemonConfig.brains.pi.durableLane`) needs the daemon's journal,
 * so only the daemon builds it.
 */
export interface BrainAdaptersConfig {
  /** SDK install root for the explicitly managed CLI copies. */
  brainInstallRoot?: string;
  /** Absolute native asset root of every built adapter. */
  nativeAssetRoot?: string;
  /** Re-enter the product's single-file/SEA executable for SDK helpers and every Pi launch. */
  sdkHelperHost?: SdkHelperHostConfig;
  /** Brains to build: unset = pi, claude, codex and agy (`DEFAULT_BRAIN_IDS`); set = exactly the listed ids (unknown ids ignored). The other custom harnesses, such as `grok` or `opencode`, are built only when listed. */
  brainAllowlist?: string[];
  brains?: BrainAdaptersBrains;
  /** The environment a built brain gives its children (#1095) when `brains.<id>.brainEnvironment` is unset; Pi's policy must not pass `PI_PACKAGE_DIR`. The default `login-shell` base gives children the daemon's live `HOME`, not the snapshot's (#2084). */
  brainEnvironment?: BrainEnvironmentPolicy;
  /** Separate-process Pi BYOK credential boundary. */
  piByokLauncher?: PiByokLauncherConfig;
  /** Codex sandbox of the built Codex adapter. Default: `CodexAdapterOptions.sandbox`. */
  codexSandbox?: CodexSandboxSetting;
}

/** The daemon's form of {@link BrainAdaptersConfig}: it also admits the durable Pi lane. */
export interface DaemonBrainAdaptersConfig extends BrainAdaptersConfig {
  brains?: DaemonBrainsConfig;
}

/** The enumerated brain options and their admitted values. */
const BRAIN_OPTION_VALUES: Readonly<Record<keyof BrainAdaptersBrains, Readonly<Record<string, readonly string[]>>>> = {
  pi: { agentUserContext: ['excluded', 'inherit'] },
  claude: { agentUserContext: ['excluded', 'inherit'], agentSessionPersistence: ['disabled', 'enabled'] },
  codex: { agentUserMcpServers: ['excluded', 'inherit'], agentUserContext: ['excluded', 'inherit'] },
  grok: { compatInstructions: ['disabled', 'inherit'], agentUserMcpServers: ['excluded', 'inherit'], agentUserContext: ['excluded', 'inherit'] },
  dsh: { sandbox: ['read-only', 'workspace-write'] },
  agy: {},
  opencode: {},
};

/**
 * Builds Rust-aligned {@link Brain} instances for the same configuration as
 * the daemon. Throws a `TypeError` for an invalid `codexSandbox` or
 * `brainEnvironment`, and `DaemonConfigInvalidError` for any other invalid
 * value, including `brains.pi.durableLane`.
 */
export function createBrains(config: BrainAdaptersConfig): Brain[] {
  if (config.codexSandbox !== undefined) assertCodexSandboxSetting(config.codexSandbox, 'DaemonConfig.codexSandbox');
  assertBrainEnvironmentPolicies(config);
  const issues = brainAdaptersConfigIssues(config);
  if (issues.length > 0) throw new DaemonConfigInvalidError(issues);
  return buildBrains(config, resolvePiByokLauncher(config));
}

/** Validates `piByokLauncher` and folds its `sessionDir`; the daemon and its retention build Pi from this one value. */
export function resolvePiByokLauncher(config: Pick<BrainAdaptersConfig, 'piByokLauncher'>): PiByokLauncherConfig | undefined {
  return resolvePiByokLauncherWith(config, foldNameAliases);
}

/** Builds Rust-aligned {@link Brain} instances from a validated `DaemonConfig`. */
export function buildBrains(config: DaemonBrainAdaptersConfig, piByokLauncher: PiByokLauncherConfig | undefined): Brain[] {
  const issues = [...piBrainConfigIssues(config), ...providerKeyResolverIssues(config.brains)];
  if (config.brainInstallRoot !== undefined && !(typeof config.brainInstallRoot === 'string' && isAbsolute(config.brainInstallRoot))) {
    issues.push(invalid('brainInstallRoot', 'DaemonConfig.brainInstallRoot must be an absolute path'));
  }
  if (issues.length > 0) throw new DaemonConfigInvalidError(issues);
  const ids = config.brainAllowlist
    ? SDK_BUILT_BRAIN_IDS.filter((id) => config.brainAllowlist?.includes(id))
    : DEFAULT_BRAIN_IDS;
  return ids.map((id) => buildBrain(id, config, piByokLauncher));
}

function buildBrain(id: SdkBuiltBrainId, config: DaemonBrainAdaptersConfig, piByokLauncher: PiByokLauncherConfig | undefined): Brain {
  const policy = brainEnvironmentFor(id, config);
  const environment = policy === undefined ? {} : { brainEnvironment: policy };
  // An unset option keeps the adapter default.
  const pi = config.brains?.pi;
  const claude = config.brains?.claude;
  const codex = config.brains?.codex;
  const grok = config.brains?.grok;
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
        nativeAssetRoot: config.nativeAssetRoot, brainInstallRoot: config.brainInstallRoot, ...environment,
        ...(claude?.agentUserContext === undefined ? {} : { agentUserContext: claude.agentUserContext }),
        ...(claude?.agentSessionPersistence === undefined ? {} : { agentSessionPersistence: claude.agentSessionPersistence }),
        ...(claude?.versionPolicy === undefined ? {} : { versionPolicy: claude.versionPolicy }),
        ...(claude?.byok === undefined ? {} : { byok: claude.byok }),
      });
    case 'codex':
      return new CodexAdapter({
        nativeAssetRoot: config.nativeAssetRoot, brainInstallRoot: config.brainInstallRoot, ...environment,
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
      const options = config.brains?.opencode ?? {};
      try {
        return new OpenCodeAdapter({ models: options.models, brainInstallRoot: config.brainInstallRoot, ...environment,
          ...(options.executable === undefined ? {} : { resolveBin: () => ({ command: options.executable!, source: 'env' as const }) }),
          ...(options.versionPolicy === undefined ? {} : { versionPolicy: options.versionPolicy }),
        });
      } catch (error) {
        if (error instanceof TypeError) throw new DaemonConfigInvalidError([invalid('brains.opencode', error.message)]);
        throw error;
      }
    }
  }
}

/**
 * The `DshAdapter` constructor is the one authority on `home`, `model` and
 * `sandbox`; the daemon reports what it refuses as a config issue.
 */
function buildDshAdapter(config: DaemonBrainAdaptersConfig, environment: Pick<DshAdapterOptions, 'brainEnvironment'>): DshAdapter {
  const dsh = config.brains?.dsh;
  if (dsh === undefined) {
    throw new DaemonConfigInvalidError([{ code: 'missing_required', path: 'brains.dsh', message: 'DaemonConfig.brains.dsh is required when brainAllowlist lists dsh' }]);
  }
  try {
    return new DshAdapter({
      home: dsh.home, model: dsh.model, resolveKey: dsh.resolveKey, nativeAssetRoot: config.nativeAssetRoot, brainInstallRoot: config.brainInstallRoot, ...environment,
      ...(dsh.sandbox === undefined ? {} : { sandbox: dsh.sandbox }),
      ...(dsh.versionPolicy === undefined ? {} : { versionPolicy: dsh.versionPolicy }),
    });
  } catch (error) {
    if (error instanceof TypeError) throw new DaemonConfigInvalidError([invalid('brains.dsh', `DaemonConfig.brains.dsh is invalid: ${error.message}`)]);
    throw error;
  }
}

/**
 * The `AgyAdapter` constructor is the one authority on `home`, `resolveKey`
 * and `model`; without `home` and `resolveKey` it runs agy on the user's own
 * Google sign-in.
 */
function buildAgyAdapter(config: DaemonBrainAdaptersConfig, environment: Pick<AgyAdapterOptions, 'brainEnvironment'>): AgyAdapter {
  const agy = config.brains?.agy ?? {};
  try {
    return new AgyAdapter({
      nativeAssetRoot: config.nativeAssetRoot, ...environment,
      ...(agy.home === undefined ? {} : { home: agy.home }),
      ...(agy.resolveKey === undefined ? {} : { resolveKey: agy.resolveKey }),
      ...(agy.model === undefined ? {} : { model: agy.model }),
      ...(agy.versionPolicy === undefined ? {} : { versionPolicy: agy.versionPolicy }),
    });
  } catch (error) {
    if (error instanceof TypeError) throw new DaemonConfigInvalidError([invalid('brains.agy', `DaemonConfig.brains.agy is invalid: ${error.message}`)]);
    throw error;
  }
}

/**
 * `brains.pi.packageDir` is the one Pi asset root: absolute, and never also
 */
function piBrainConfigIssues(config: DaemonBrainAdaptersConfig): DaemonConfigIssue[] {
  const issues: DaemonConfigIssue[] = [];
  const packageDir = config.brains?.pi?.packageDir;
  if (packageDir !== undefined && !(typeof packageDir === 'string' && isAbsolute(packageDir))) {
    issues.push(invalid('brains.pi.packageDir', 'DaemonConfig.brains.pi.packageDir must be an absolute path'));
  }
  const path = config.brains?.pi?.brainEnvironment === undefined ? 'brainEnvironment.pass' : 'brains.pi.brainEnvironment.pass';
  if (brainEnvironmentFor('pi', config)?.pass?.some((name) => name.toUpperCase() === PI_PACKAGE_DIR_ENV) === true) {
    issues.push(invalid(path, `DaemonConfig.${path} must not name ${PI_PACKAGE_DIR_ENV}; set brains.pi.packageDir, the only source of the Pi asset root`));
  }
  return issues;
}

/** The JSON types and literals of the factory keys, which `createDaemon` checks with the DaemonConfig schema. */
function brainAdaptersConfigIssues(config: BrainAdaptersConfig): DaemonConfigIssue[] {
  const issues: DaemonConfigIssue[] = [];
  const expect = (ok: boolean, path: string, expected: string): void => {
    if (!ok) issues.push(invalid(path, `DaemonConfig.${path} must be ${expected}`));
  };
  const optional = (value: unknown, ok: (value: unknown) => boolean): boolean => value === undefined || ok(value);
  expect(optional(config.nativeAssetRoot, isString), 'nativeAssetRoot', 'a string');
  expect(optional(config.brainAllowlist, isStringArray), 'brainAllowlist', 'an array of strings');
  const host: unknown = config.sdkHelperHost;
  expect(optional(host, (value) => isObject(value) && value.mode === 'self-executable'
    && optional(value.executable, isString) && optional(value.entry, isString)), 'sdkHelperHost', 'an object with mode "self-executable" and string executable and entry');
  const launcher: unknown = config.piByokLauncher;
  expect(optional(launcher, (value) => isObject(value) && isString(value.command) && isString(value.profileDbPath) && isString(value.sessionDir)
    && optional(value.args, isStringArray) && optional(value.macosKeychainPath, isString) && optional(value.secretServicePrefix, isString)),
  'piByokLauncher', 'an object with string command, profileDbPath and sessionDir');
  const brains: unknown = config.brains;
  if (!optional(brains, isObject)) {
    expect(false, 'brains', 'an object');
  } else if (brains !== undefined) {
    const record = brains as Record<string, unknown>;
    for (const [id, options] of Object.entries(BRAIN_OPTION_VALUES)) {
      const brain = record[id];
      if (!optional(brain, isObject)) {
        expect(false, `brains.${id}`, 'an object');
        continue;
      }
      for (const [option, values] of Object.entries(options)) {
        const value = (brain as Record<string, unknown> | undefined)?.[option];
        expect(optional(value, (candidate) => values.includes(candidate as string)), `brains.${id}.${option}`, `one of ${values.map((name) => JSON.stringify(name)).join(', ')}${sandboxHint(value)}`);
      }
    }
    const dsh = record.dsh;
    if (isObject(dsh)) {
      expect(isString(dsh.home), 'brains.dsh.home', 'a string');
      expect(isObject(dsh.model), 'brains.dsh.model', 'an object');
    }
    const opencode = record.opencode;
    if (isObject(opencode)) {
      if (opencode.models !== undefined && !isStringArray(opencode.models)) {
        issues.push(invalid('brains.opencode.models', 'DaemonConfig.brains.opencode.models must be an array of strings'));
      }
      expect(optional(opencode.executable, isString), 'brains.opencode.executable', 'a string');
    }
    const agy = record.agy;
    if (isObject(agy)) {
      expect(optional(agy.home, isString), 'brains.agy.home', 'a string');
      expect(optional(agy.model, isString), 'brains.agy.model', 'a string');
    }
    const pi = record.pi as Record<string, unknown> | undefined;
    if (isObject(pi) && Object.hasOwn(pi, 'durableLane')) {
      issues.push(invalid('brains.pi.durableLane', 'DaemonConfig.brains.pi.durableLane needs the daemon journal, so only the SDK daemon builds the durable Pi lane; createBrainAdapters does not accept it'));
    }
    issues.push(...versionPolicyConfigIssuesFor(config, SDK_BUILT_BRAIN_IDS));
  }
  issues.push(...piBrainConfigIssues(config));
  return issues;
}

/** The key resolvers JSON cannot carry. agy's is required only with its `home`: without both, agy runs on the user's own Google sign-in. */
function providerKeyResolverIssues(brains: BrainAdaptersBrains | undefined): DaemonConfigIssue[] {
  const issues: DaemonConfigIssue[] = [];
  for (const id of ['dsh', 'agy'] as const) {
    const brain = brains?.[id];
    if (brain === undefined) continue;
    if (!isObject(brain)) {
      issues.push(invalid(`brains.${id}`, `DaemonConfig.brains.${id} must be an object`));
    } else if ((id === 'dsh' || brain.home !== undefined || brain.resolveKey !== undefined) && typeof brain.resolveKey !== 'function') {
      issues.push(invalid(`brains.${id}.resolveKey`, `DaemonConfig.brains.${id}.resolveKey must be a function`));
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
