import { workspaceTaskSkills } from '../workspace-task-skills.js';
import { resolveInterruptTimeoutMs, resolveMaxRetainedBytes } from '../session-limits.js';
import { readNpmRuntime } from '../npm-reader.js';
import { createRuntimeReaders } from '../../runtime/runtime-readers.js';
import type {
  AccountProbeConfig,
  AccountUsage,
  Descriptor,
  Found,
  Launch,
  RuntimeListModelsOptions,
  RuntimeModelCatalog,
} from '@byok-sdk/runtime';
import { CODEX_MCP_TOOL_ALLOWLIST_REFUSAL, supportsCodexMcpToolAllowlist, withCodexMcpToolGrants } from './reserved-mcp-tool-grants.js';
import type { ExecutionScratch } from '@byok-sdk/platform';
import { requireImageInput } from '../input-images.js';
import type { RuntimeInputImage, RuntimeInputOptions } from '@byok-sdk/runtime';
import { type RuntimeTaskInput } from '@byok-sdk/runtime';
import { offerSelection } from '@byok-sdk/runtime/internal';
import { type NativeInteractionChannel, type NativeInteractionHostOptions } from '@byok-sdk/runtime';
import { snapshotNativeInteractionHostOptions } from '@byok-sdk/runtime/internal';
import { CodexNativeInteractions } from './native-interactions.js';
import { type spawn as nodeSpawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentEvent, HarnessSelection, TaskFailure } from '@byok-sdk/runtime';
import {
  type MessageDraftDelta,
  type PreparedRuntimeOperation,
  type Runtime,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeOperationStartInput,
  type RuntimeVersionPolicy,
  type Session,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import {
  accountProbeConfigDir,
  accountUsageFromDriver,
  descriptorFromDriver,
  foundFromDetectResult,
  startDriverSession,
  type DriverDescriptor,
  type DriverDetectResult,
  type DriverSession,
} from '../runtime-session.js';
import { PolicyUnsupportedError } from '@byok-sdk/runtime/internal';
import { RuntimeStartupDisposalFailure } from '@byok-sdk/runtime';
import {
  RuntimeExecutionFailure,
  isRuntimeExecutionFailure,
  runtimeFailureClassOf,
} from '@byok-sdk/runtime/internal';
import { assertRuntimeEnvironmentPolicy, buildRuntimeEnvironment, type RuntimeEnvironment, type RuntimeEnvironmentPolicy } from '../../runtime/environment.js';
import { classifyDetectError, probeRuntimeVersion, probeTimeouts, runDetectCommand } from '../detect-outcome.js';
import {
  bindVerifiedDetection,
  registerAdmissionDetect,
  takeVerifiedDetection,
} from '@byok-sdk/runtime/internal';
import { sessionCredentialRedactor } from '../../runtime/credential-redactor.js';
import { createOwnedLineProcessSpawn } from '@byok-sdk/platform';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { objectRecord as recordOf, toOarMcpServers } from '../shared-rules.js';
import { CodexProjection, type CodexRecord } from './projection.js';
import { AsyncQueue } from '../../util/async-queue.js';
import { SettleWaiters, raceDeadline, RetryableOnce } from '../session-kit.js';
import { probeCodexAppServerAccount } from './app-server-rpc.js';
import type { RawCodexSession } from './npm-driver.js';
import { CodexAppServerTransport, codexSessionCapabilities } from './transport.js';
import { resolveCodexBin, type ResolvedBin } from './resolve-bin.js';
import { findRuntimeCommandOnPath, resolveRuntimeInvocation, runtimeInvocationHost, type RuntimeInvocation } from '../runtime-invocation.js';
import { resolveRuntimeCommand, runtimeExecutableFields } from '../runtime-executable.js';
import { resolveManagedRuntime } from '../managed-runtime-path.js';
import { CODEX_RUNTIME_CAPABILITIES } from './codex-capabilities.js';
import { CODEX_VERSION_POLICY, codexVersionToken } from './codex-version.js';
import { compareRuntimeSemver } from '@byok-sdk/runtime/internal';
import {
  resolveRuntimeVersionPolicy,
  runtimeVersionDetectionFields,
  runtimeVersionFloorRefusal,
} from '@byok-sdk/runtime/internal';
import { codexUserMcpServerNames, verifyCodexUserMcpServersExcluded, withCodexUserMcpServersExcluded } from './agent-user-mcp-servers.js';
import { assertCodexFileCredentials, createCodexAgentHome } from './agent-user-context.js';
import { ownedRuntimeHomeLinksAvailable } from '../owned-runtime-home.js';
import { agentPersona } from '../agent-persona.js';
import { untrustedHomeArgs } from './home-project-layer.js';
import { windowsSandboxConfig } from './windows-sandbox.js';

const DETECT_VERSION_TIMEOUT_MS = 10_000;
const APP_SERVER_HELP_TIMEOUT_MS = 10_000;
/** `login status` and `account/read` read the credential store; a loaded background service needs headroom (#2468). */
const AUTH_STATUS_TIMEOUT_MS = 25_000;
/** Test seam only: no package entry exports it. */
export const codexProbeTimeouts = probeTimeouts({
  version: DETECT_VERSION_TIMEOUT_MS, appServerHelp: APP_SERVER_HELP_TIMEOUT_MS, authStatus: AUTH_STATUS_TIMEOUT_MS,
});
const DEFAULT_OPERATION_MS = 30_000;
type VerifiedCodexInstallation = { readonly invocation: RuntimeInvocation; readonly version: string };
type CodexInstallation =
  | { readonly detected: Exclude<DriverDetectResult, { kind: 'available' }> }
  | (VerifiedCodexInstallation & { readonly detected: Extract<DriverDetectResult, { kind: 'available' }> });
const SUBSCRIPTION_REQUIRED = 'Codex subscription selection requires a ChatGPT login';
type CodexLaunchInput = Parameters<NonNullable<PreparedRuntimeOperation['resolveRuntimeLaunch']>>[0];
/** A Codex `sandbox_mode`, or `inherit` to pass no override so the user's `config.toml` applies. */
import { type CodexSandboxSetting, assertCodexSandboxSetting } from '@byok-sdk/runtime';
import { CODEX_SANDBOX_WITHOUT_ASKING } from '@byok-sdk/runtime/internal';

export { type CodexSandboxSetting, assertCodexSandboxSetting } from '@byok-sdk/runtime';

type CodexSandbox = CodexSandboxSetting | typeof CODEX_SANDBOX_WITHOUT_ASKING;

export interface CodexAdapterOptions {
  /** SDK install root in which to find a managed runtime. */
  runtimeInstallRoot?: string;
  /** Absolute product native asset directory; scoped to this adapter. */
  nativeAssetRoot?: string;
  /** The environment Codex and its MCP servers get (#1095). Default: the login-shell snapshot. */
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
  /**
   * Codex sandbox for every session, over the user's own `config.toml`.
   * Without it the user's sandbox applies, or `workspace-write` on the working
   * folder if they chose none; a user who lets agents run without asking gets
   * no sandbox. `inherit` never adds one.
   */
  sandbox?: CodexSandboxSetting;
  resolveBin?: () => ResolvedBin;
  spawnFn?: typeof nodeSpawn;
  maxRetainedBytes?: number;
  interruptTimeoutMs?: number;
  /**
   * Deadline in milliseconds for the session open, each prompt and each steer.
   * Default 30000. On expiry the session fails and the app-server is killed.
   */
  operationTimeoutMs?: number;
  /** Opt-in local Host UI. Requires a verified Codex version of 0.107.0 or later. */
  nativeInteractions?: NativeInteractionHostOptions;
  /**
   * For an Agent task (`task.offer`), `excluded` gives the Codex
   * thread only the task's and the SDK's MCP servers. Before the thread
   * opens, the adapter reads Codex's effective configuration for the task cwd
   * (`config/read`), sets `enabled = false` on every other `mcp_servers`
   * entry, and turns off the `apps` (connectors) and `plugins` features for
   * the thread. Plugin exclusion also applies at app-server launch, before
   * startup plugin sync. The thread then has no plugins at all, not only no plugin
   * MCP servers. After the open it reads the thread's MCP server status
   * back, and the start fails if any other server is not disabled, or if a
   * user server has the name of a task or SDK server. The user's
   * login, model, sandbox setting and other configuration still apply, and
   * so does the user's `AGENTS.md` unless `agentUserContext` is `excluded`. It covers new and resumed threads. On a resume, Codex may start a
   * queued turn before the read-back: that turn already runs with the
   * overrides, and a failed read-back stops the app server. Other tasks are
   * unchanged. Default `inherit`.
   */
  agentUserMcpServers?: 'inherit' | 'excluded';
  /**
   * For an Agent task (`task.offer`), `excluded` runs Codex in an SDK-owned
   * `CODEX_HOME` in the execution's scratch, so the user's `AGENTS.md`,
   * `AGENTS.override.md`, `skills/`, `memories/` and threads stay out, and
   * plugins and the memory pipeline are off. The home holds symbolic links to
   * the user's `auth.json`, `config.toml`, `hooks.json` and `rules/`, and its
   * `sessions/` and `archived_sessions/` link to the Agent's own store in
   * `<Agent home>/.byok/codex/`. Threads made under `inherit` are not
   * resumable under `excluded`. The start fails without a sealed Agent home,
   * unless Codex's effective `cli_auth_credentials_store` is `file`, without
   * the user's `auth.json`, and on Windows when the account may not create
   * symbolic links. MCP servers are `agentUserMcpServers`' concern. Default
   * `inherit`.
   */
  agentUserContext?: 'inherit' | 'excluded';
  /** A complete Host version policy that replaces the descriptor default wholesale (#1103). */
  versionPolicy?: RuntimeVersionPolicy;
}

/**
 * Codex looks for `.agents/skills` from its project root down to `cwd`, and
 * finds the project root by the `project_root_markers` config (default
 * `[".git"]`). When no ancestor has a marker, it looks in `cwd` only. A
 * `memory-reader` cwd is `<home>/.byok/runs/<taskId>/`, so Codex would miss
 * the skills in the home.
 * The home always holds the SDK-owned `.byok/`, so this marker makes the home
 * the project root. The run directory itself has no `.byok/`.
 */
const READER_PROJECT_ROOT_ARGS = Object.freeze(['-c', 'project_root_markers=[".byok"]']);
const DISABLE_PLUGINS_ARGS = ['-c', 'features.plugins=false'] as const;
const DISABLE_MEMORIES_ARGS = ['-c', 'features.memories=false'] as const;
// A command allowed by the user's Codex rules runs outside the read-only sandbox, so read-only turns turn the shell off.
const DISABLE_SHELL_TOOL_ARGS = ['-c', 'features.shell_tool=false'] as const;
// Codex 0.180 fetches experiment assignments at startup, before a thread or its provider exists.
const DISABLE_STATSIG_ARGS = ['-c', 'features.statsig_gates=false'] as const;
const ACCOUNT_READ_ARGS = [...DISABLE_STATSIG_ARGS, ...DISABLE_PLUGINS_ARGS, ...DISABLE_MEMORIES_ARGS];
const NATIVE_INTERACTIONS_MINIMUM_VERSION = '0.107.0';
const DEFAULT_MODE_USER_INPUT_ARGS = ['-c', 'features.default_mode_request_user_input=true'] as const;
const ENABLE_UPDATE_PLAN_ARGS = ['-c', 'tools.update_plan.enabled=true'] as const;
const INCLUDE_SKILL_DESCRIPTIONS_ARGS = ['-c', 'features.omit_skill_descriptions=false'] as const;

/** Codex app-server is experimental and has no exec compatibility path. Version policy: `codex-version.ts`. */
export class CodexAdapter implements Runtime {
  #runtimeReaders?: ReturnType<typeof createRuntimeReaders>;

  private get readers() {
    return this.#runtimeReaders ??= createRuntimeReaders(this, {
      nativeAssetRoot: this.options.nativeAssetRoot,
      spawnFn: this.options.spawnFn,
      command: (_env) => resolveRuntimeCommand(this.options.resolveBin, resolveCodexBin, () => resolveManagedRuntime(this.options.runtimeInstallRoot, 'codex')).bin.command,
      version: codexVersionToken,
      environment: env => ({ env: withoutProviderCredentials(env) }),
    });
  }

  listModels(options: RuntimeListModelsOptions = {}): Promise<RuntimeModelCatalog> {
    return this.readers.listModels(options, (installation, reader) => readNpmRuntime('codex.models', installation, reader, this.options.spawnFn));
  }

  async accountUsage(config?: AccountProbeConfig): Promise<AccountUsage> {
    const configDir = accountProbeConfigDir(this.descriptor(), config);
    return accountUsageFromDriver(await this.readers.accountUsage({
      ...(configDir === undefined ? {} : { configDir }),
      ...(config?.signal === undefined ? {} : { signal: config.signal }),
    }, (installation, reader) => readNpmRuntime('codex.usage', installation, reader, this.options.spawnFn)));
  }

  get driverDescriptor(): DriverDescriptor { return freezeRuntimeAdapterDescriptor({
    id: 'codex',
    selectionModes: ['device-default', 'subscription'],
    supportsEffort: true,
    supportsServiceTier: true,
    supportsServiceTierFallback: true,
    progressMessageBoundary: 'event',
    platforms: ['darwin', 'linux', 'win32'],
    mcpToolApprovals: true,
    mcpLoopbackGateway: true,
    coordinator: 'tools-off',
    accounts: { configDirEnv: 'CODEX_HOME' },
    readerResourceFolders: true,
    resourceFoldersIncludeCwdWhenReadOnly: true,
    requiresWithoutAskingHandoffForResume: true,
    capabilities: {
      ...CODEX_RUNTIME_CAPABILITIES,
      isolation: {
        ...CODEX_RUNTIME_CAPABILITIES.isolation!,
        ...(this.options.agentUserContext === 'excluded' ? {} : {
          userInstructions: false, userMemory: false,
        }),
        ...(this.options.agentUserMcpServers === 'excluded' ? {} : { userMcpServers: false }),
      },
      // Questions only: tool permission is the SDK `auto | all` decision.
      ...(this.options.nativeInteractions === undefined ? {} : { nativeInteractions: { approvalDecisions: [], structuredQuestions: true } }),
    },
    ...(this.effectiveVersionPolicy === undefined ? {} : { versionPolicy: this.effectiveVersionPolicy }),
  }); }
  private readonly environmentPolicy: RuntimeEnvironmentPolicy;
  private readonly effectiveVersionPolicy: RuntimeVersionPolicy | undefined;
  private readonly interruptTimeoutMs: number;
  private readonly maxRetainedBytes: number;
  constructor(private readonly options: CodexAdapterOptions = {}) {
    registerAdmissionDetect(this, CodexAdapter.prototype.detect, async signal => (await this.detectInstallation({ checkAuth: false, signal })).detected);
    if (options.sandbox !== undefined) assertCodexSandboxSetting(options.sandbox, 'CodexAdapterOptions.sandbox');
    this.environmentPolicy = assertRuntimeEnvironmentPolicy(options.runtimeEnvironment, 'CodexAdapterOptions.runtimeEnvironment');
    if (options.agentUserMcpServers !== undefined && options.agentUserMcpServers !== 'inherit' && options.agentUserMcpServers !== 'excluded')
      throw new TypeError('CodexAdapterOptions.agentUserMcpServers must be inherit or excluded');
    if (options.agentUserContext !== undefined && options.agentUserContext !== 'inherit' && options.agentUserContext !== 'excluded')
      throw new TypeError('CodexAdapterOptions.agentUserContext must be inherit or excluded');
    this.options = { ...options, ...(options.nativeInteractions === undefined ? {} : { nativeInteractions: snapshotNativeInteractionHostOptions(options.nativeInteractions) }) };
    this.maxRetainedBytes = resolveMaxRetainedBytes(options.maxRetainedBytes, 'Codex');
    this.interruptTimeoutMs = resolveInterruptTimeoutMs(options.interruptTimeoutMs, 'Codex');
    if (
      !Number.isFinite(options.operationTimeoutMs ?? DEFAULT_OPERATION_MS) ||
      (options.operationTimeoutMs ?? DEFAULT_OPERATION_MS) <= 0 ||
      (options.operationTimeoutMs ?? DEFAULT_OPERATION_MS) > 2_147_483_647
    )
      throw new TypeError('invalid Codex operation timeout');
    this.effectiveVersionPolicy = resolveRuntimeVersionPolicy(CODEX_VERSION_POLICY, options.versionPolicy);
  }
  descriptor(): Descriptor {
    return descriptorFromDriver(this.driverDescriptor, {
      toolGate: false,
      providerKey: false,
      instructions: true,
      fileScope: false,
      readOnly: true,
      provider: false,
      usagePerRequest: false,
      subscription: true,
      images: true,
      skills: true,
      search: false,
      accounts: { configDirEnv: 'CODEX_HOME', usageProbe: true },
      prepareInput: false,
      onlyWithoutAsking: false,
    });
  }

  async probe(launch: Launch): Promise<Found> {
    return foundFromDetectResult('codex', await this.detect(launch.signal), launch.executable);
  }

  start(launch: Launch, signal?: AbortSignal): Promise<Session> {
    return startDriverSession(this, launch, signal);
  }

  runtimeEnvironment(): Promise<RuntimeEnvironment> {
    return buildRuntimeEnvironment(this.environmentPolicy);
  }
  async detect(signal?: AbortSignal): Promise<DriverDetectResult> {
    return (await this.detectInstallation({ checkAuth: true, signal })).detected;
  }

  /**
   * `checkAuth: false` (task admission and prepare()) omits `authPresent` (unmeasured):
   * neither reads it, and a subscription launch confirms the account itself
   * (`#readSubscription`), so `login status` would only spend the admission deadline.
   * A caller abort rethrows its reason, also before PATH lookup. An
   * `available` observation carries its verified invocation
   * (`bindVerifiedDetection`) for this adapter's `prepare()`.
   */
  private async detectInstallation(options: { readonly checkAuth: boolean; readonly signal?: AbortSignal }): Promise<CodexInstallation> {
    const { checkAuth, signal } = options;
    signal?.throwIfAborted();
    try {
      const env = withoutProviderCredentials((await this.runtimeEnvironment()).env);
      const resolved = resolveRuntimeCommand(this.options.resolveBin, resolveCodexBin, () => resolveManagedRuntime(this.options.runtimeInstallRoot, 'codex'));
      const host = runtimeInvocationHost(env);
      const named = resolved.bin.command;
      const explicitlyPathed = named.includes('/') || (host.platform === 'win32' && named.includes('\\'));
      const executableCommand = explicitlyPathed || path.isAbsolute(named) ? path.resolve(named) : findRuntimeCommandOnPath(named, host);
      if (executableCommand === undefined) return { detected: { kind: 'not-found' } };
      const resolvedInvocation = resolveRuntimeInvocation(executableCommand, host);
      const invocation = { ...resolvedInvocation, command: path.resolve(resolvedInvocation.command) };
      const { command, args, executable } = invocation;
      const timeouts = codexProbeTimeouts.of(this);
      const version = await probeRuntimeVersion(command, timeouts.version, env, args, signal);
      if (version.kind !== 'available') return { detected: version };
      const text = version.stdout.trim() || version.stderr.trim();
      const token = codexVersionToken(text);
      const floorRefusal = runtimeVersionFloorRefusal(this.effectiveVersionPolicy, token);
      if (floorRefusal !== undefined) return { detected: floorRefusal };
      const appServer = await runDetectCommand(command, [...args, 'app-server', '--help'], { timeoutMs: timeouts.appServerHelp, env, signal });
      if (appServer.kind === 'aborted') throw appServer.reason;
      if (appServer.kind === 'timeout') return { detected: { kind: 'timeout' } };
      if (appServer.kind !== 'ok') return { detected: { kind: 'refused', reason: 'app_server_unavailable' } };
      if (this.options.agentUserContext === 'excluded') {
        let linksAvailable: boolean;
        try {
          linksAvailable = await ownedRuntimeHomeLinksAvailable();
        } catch {
          return { detected: { kind: 'probe-failed' } };
        }
        // Refuses the whole runtime: the option is per adapter, and detection precedes every offer.
        if (!linksAvailable) return { detected: { kind: 'refused', reason: 'agent_user_context_unavailable' } };
      }
      let authPresent: boolean | undefined;
      let subscriptionAuth: boolean | undefined;
      if (checkAuth) {
        const login = await runDetectCommand(command, [...args, 'login', 'status'], { timeoutMs: timeouts.authStatus, env, signal });
        if (login.kind === 'aborted') throw login.reason;
        if (login.kind === 'timeout') return { detected: { kind: 'timeout' } };
        // Codex reports configured credentials with exit 0; its display text is not a contract.
        // Any other end, such as an unreadable credential store, leaves auth presence unconfirmed.
        authPresent = login.kind === 'ok';
        if (authPresent) {
          try {
            subscriptionAuth = await this.#readSubscription(invocation, env, undefined, ACCOUNT_READ_ARGS, signal);
          } catch {
            // The CLI confirmed sign-in. An unsuccessful account read does not establish its type.
            signal?.throwIfAborted();
          }
        }
      }
      const verified: VerifiedCodexInstallation = { invocation, version: text };
      return { ...verified, detected: bindVerifiedDetection(this, {
        kind: 'available' as const,
        sessionCapabilities: await codexSessionCapabilities(command),
        version: text,
        ...(authPresent === undefined ? {} : { authPresent }),
        ...(subscriptionAuth === undefined ? {} : { subscriptionAuth }),
        ...runtimeExecutableFields(resolved, host.platform === 'win32' ? executable : named),
        ...runtimeVersionDetectionFields(this.effectiveVersionPolicy, token),
      }, verified) };
    } catch (error) {
      signal?.throwIfAborted();
      return { detected: classifyDetectError(error) };
    }
  }
  async prepare(
    input: RuntimeAdapterPrepareInput,
  ): Promise<RuntimeAdapterPrepareResult> {
    const { effort, serviceTier, serviceTierFallback } = input.offer;
    let model: string | undefined;
    try {
      model = subscriptionModel(offerSelection(input.offer.target));
    } catch (error) {
      return {
        kind: 'reject',
        reason:
          error instanceof Error ? error.message : 'unsupported selection',
        retryable: false,
      };
    }
    input.signal?.throwIfAborted();
    // This offer's admission observation, when this adapter verified it, carries
    // the invocation its probes ran; otherwise probe now and launch what that probe ran.
    const verified = takeVerifiedDetection<VerifiedCodexInstallation>(this, input.detected);
    const installation: CodexInstallation = verified === undefined
      ? await this.detectInstallation({ checkAuth: false, signal: input.signal })
      : { ...verified, detected: input.detected as Extract<DriverDetectResult, { kind: 'available' }> };
    const { detected } = installation;
    if (!('invocation' in installation))
      return {
        kind: 'reject',
        reason: `codex installation refused: ${detected.kind === 'refused' ? detected.reason : detected.kind}`,
        // A probe deadline is no verdict on the installation.
        retryable: detected.kind === 'timeout',
      };
    const { invocation, version, detected: { executableSource, versionVerdict } } = installation;
    if (this.options.nativeInteractions !== undefined) {
      const order = compareRuntimeSemver(codexVersionToken(version), NATIVE_INTERACTIONS_MINIMUM_VERSION);
      if (order === null || order < 0) {
        const detail = order === null ? 'the installed version could not be confirmed' : 'the installed version is below the minimum';
        return {
          kind: 'reject',
          code: 'runtime_unavailable',
          reason: `Codex nativeInteractions requires Codex ${NATIVE_INTERACTIONS_MINIMUM_VERSION} or later (${detail})`,
          retryable: false,
        };
      }
    }
    const mcpAllowlistSupported = supportsCodexMcpToolAllowlist(version);
    if (!mcpAllowlistSupported && (input.requiredToolsetIds.length > 0 || Object.keys(input.mcpServers ?? {}).length > 0)) {
      return { kind: 'reject', reason: CODEX_MCP_TOOL_ALLOWLIST_REFUSAL, retryable: false };
    }
    let admittedLaunch: CodexAppServerLaunch | undefined;
    return {
      kind: 'prepared',
      detected: { version, executableSource, versionVerdict },
      operation: {
        ...(model === undefined ? {} : { resolveRuntimeLaunch: async (resources: CodexLaunchInput) => {
          if (admittedLaunch !== undefined) throw authority('Codex subscription launch was already resolved');
          const signal = resources.signal ?? input.signal;
          signal?.throwIfAborted();
          const launch = await this.#appServerLaunch(resources);
          let subscribed: boolean | undefined;
          try {
            subscribed = await this.#readSubscription(invocation, launch.env, launch.cwd, [
              ...sandboxArgs(launch.sandbox),
              ...launch.launchArgs,
              ...(launch.excludeUserMcp || launch.excludeUserContext ? [] : DISABLE_PLUGINS_ARGS),
              ...(launch.excludeUserContext ? [] : DISABLE_MEMORIES_ARGS),
            ], signal);
          }
          catch {
            signal?.throwIfAborted();
            throw retryable('Codex could not confirm the CLI account type');
          }
          if (!subscribed) throw codexSubscriptionRequired();
          admittedLaunch = launch;
          return launch;
        } }),
        start: start => this.startDriver(start, invocation, model, { effort, serviceTier, serviceTierFallback }, mcpAllowlistSupported, admittedLaunch),
      },
    };
  }

  async #appServerLaunch(resources: CodexLaunchInput): Promise<CodexAppServerLaunch> {
    const { cwd, agentHome, scratch } = resources;
    const coordinator = resources.disableNativeWriteTools === true;
    const excludeUserMcp = coordinator || (this.options.agentUserMcpServers === 'excluded' && agentHome !== undefined);
    const excludeUserContext = this.options.agentUserContext === 'excluded' && agentHome !== undefined;
    const env = withoutProviderCredentials({ ...resources.env, ...scratch.env });
    if (excludeUserContext) env.CODEX_HOME = await createCodexAgentHome(resources.env, scratch.sdkDir, agentHome.canonicalHome);
    const sandbox = coordinator ? 'read-only' : this.options.sandbox ?? (resources.withoutAsking ? CODEX_SANDBOX_WITHOUT_ASKING : undefined);
    const launchArgs = [
      ...DISABLE_STATSIG_ARGS,
      ...(agentHome === undefined ? [] : untrustedHomeArgs(cwd, agentHome.canonicalHome)),
      ...(agentHome?.access === 'memory-reader' ? READER_PROJECT_ROOT_ARGS : []),
      // Plugin sync and memory processing can start before the first thread opens.
      ...(excludeUserMcp || excludeUserContext ? DISABLE_PLUGINS_ARGS : []),
      ...(excludeUserContext ? DISABLE_MEMORIES_ARGS : []),
      ...(coordinator ? DISABLE_SHELL_TOOL_ARGS : []),
      // Codex 0.174.0 disables update_plan by default; enable it so turn/plan/updated reports todo progress.
      ...ENABLE_UPDATE_PLAN_ARGS,
    ];
    return Object.freeze({ cwd, agentHome: agentHome === undefined ? undefined : Object.freeze({ ...agentHome }), scratch,
      env: Object.freeze(env), sandbox, launchArgs: Object.freeze(launchArgs), excludeUserMcp, excludeUserContext,
      disableNativeWriteTools: coordinator, release: () => scratch.release() });
  }

  async #readSubscription(invocation: RuntimeInvocation, env: Readonly<Record<string, string>>, cwd: string | undefined,
    launchArgs: readonly string[], signal?: AbortSignal): Promise<boolean | undefined> {
    const account = await probeCodexAppServerAccount({
      invocation,
      env,
      cwd,
      // Codex starts an online catalog refresh alongside account/read. Only a session needs models.
      launchArgs: [...launchArgs, '-c', 'features.api_key_model_discovery=false'],
      timeoutMs: codexProbeTimeouts.of(this).authStatus,
      signal,
      nativeAssetRoot: this.options.nativeAssetRoot,
      spawnFn: this.options.spawnFn,
    });
    return subscriptionAuthOf(account);
  }

  private async startDriver(
    input: RuntimeOperationStartInput,
    invocation: RuntimeInvocation,
    model: string | undefined,
    executionOptions: Pick<RuntimeTaskInput, 'effort' | 'serviceTier' | 'serviceTierFallback'>,
    mcpAllowlistSupported: boolean,
    admittedLaunch: CodexAppServerLaunch | undefined,
  ): Promise<DriverSession> {
    if (input.kind !== 'instruction' || typeof input.instruction !== 'string')
      throw authority('codex requires a resolved instruction');
    const { effort, serviceTier, serviceTierFallback } = executionOptions;
    if (subscriptionModel(input.manifest.selection) !== model || input.manifest.effort !== effort
      || input.manifest.serviceTier !== serviceTier || input.manifest.serviceTierFallback !== serviceTierFallback)
      throw authority(
        'prepared codex operation received a manifest with different runtime selection',
      );
    const cwd = input.manifest.cwd;
    if (!cwd) throw authority('codex manifest has no sealed cwd');
    const agentHome = input.manifest.agentRef === undefined ? undefined : {
      canonicalHome: input.manifest.lease?.canonicalHome ?? '', access: input.manifest.homeAccess ?? 'writer' as const,
    };
    if (model !== undefined && (admittedLaunch === undefined || admittedLaunch !== input.runtimeLaunch
      || admittedLaunch.cwd !== cwd || admittedLaunch.scratch !== input.scratch
      || admittedLaunch.disableNativeWriteTools !== (input.disableNativeWriteTools === true)
      || admittedLaunch.agentHome?.canonicalHome !== agentHome?.canonicalHome || admittedLaunch.agentHome?.access !== agentHome?.access)) {
      throw authority('Codex subscription start requires its exact admitted launch');
    }
    const workspace = await fs.realpath(cwd);
    // As OAR: the servers go in the thread/start or thread/resume config.
    const mcpServers = toOarMcpServers(input.mcpServers);
    const taskServers = mcpServers.map(server => server.name);
    if (taskServers.length > 0 && !mcpAllowlistSupported) throw authority(CODEX_MCP_TOOL_ALLOWLIST_REFUSAL);
    const skills = workspaceTaskSkills(input);
    const session = new CodexSession(
      skills.scratch,
      workspace,
      model,
      executionOptions,
      this.interruptTimeoutMs,
      this.options.operationTimeoutMs ?? DEFAULT_OPERATION_MS,
      input.manifest.sessionRef === undefined,
      this.options.nativeInteractions,
    );
    try {
      await skills.stage();
      const launch = admittedLaunch ?? await this.#appServerLaunch({
        kind: input.kind, cwd, env: input.env, scratch: input.scratch, agentHome, disableNativeWriteTools: input.disableNativeWriteTools, withoutAsking: input.withoutAsking,
      });
      const { excludeUserMcp, excludeUserContext } = launch;
      const resourceFolders = input.resourceFolders ?? [];
      const scopedSandbox = input.disableNativeWriteTools ? 'read-only' : resourceFolders.length > 0 ? 'workspace-write' : undefined;
      const persona = await agentPersona('codex', input.manifest, { reappliesOnResume: true });
      const sandbox = scopedSandbox ?? launch.sandbox;
      const launchArgs = [
        ...sandboxArgs(sandbox),
        ...(resourceFolders.length === 0 ? [] : [
          '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([workspace, ...resourceFolders])}`,
          '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
          '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
        ]),
        // Codex 0.176.0 omits skill descriptions by default; include them when Host skills are staged.
        ...(input.skills?.length ? INCLUDE_SKILL_DESCRIPTIONS_ARGS : []),
        ...launch.launchArgs,
        // Outside plan mode Codex refuses request_user_input unless this feature is on (Codex >= 0.107.0 asks and resolves).
        ...(this.options.nativeInteractions === undefined ? [] : DEFAULT_MODE_USER_INPUT_ARGS),
      ];
      const redactor = sessionCredentialRedactor({ env: launch.env, mcpServers });
      const spawned = createOwnedLineProcessSpawn({
        nativeAssetRoot: this.options.nativeAssetRoot, spawnFn: this.options.spawnFn, stderrRedactor: redactor,
      });
      // The open deadline covers spawn, initialize, the thread open and its read-back.
      await session.within('open', retryable, session.transport.start({
        cwd: launch.cwd,
        codexHome: launch.env.CODEX_HOME,
        expectedSessionRef: input.manifest.sessionRef,
        redactor,
        spawnAppServer: args => spawned(invocation.command, [...invocation.args, ...args], { cwd: launch.cwd, env: launch.env }),
        beforeOpen: async (request, params) => {
          const inspectUserMcp = excludeUserMcp || taskServers.length > 0;
          const effective = inspectUserMcp || excludeUserContext ? await request('config/read', { cwd, includeLayers: false }) : undefined;
          if (model !== undefined && subscriptionAuthOf(await request('account/read', {})) !== true) {
            throw codexSubscriptionRequired();
          }
          if (excludeUserContext) assertCodexFileCredentials(effective!);
          const userServerNames = inspectUserMcp ? codexUserMcpServerNames(effective!, taskServers) : [];
          const fixedSandbox = scopedSandbox ?? (sandbox === 'inherit' ? undefined : sandbox);
          const approvalsOfUser = !input.withoutAsking && !input.disableNativeWriteTools;
          // Without a cwd the answer has no project layer: what a folder says is not the user's choice.
          const user = approvalsOfUser || fixedSandbox === undefined || persona !== undefined ? await request('config/read', { includeLayers: true }) : {};
          const windowsSandbox = approvalsOfUser && sandbox !== 'inherit' ? windowsSandboxConfig(codexUserConfig(user)) : {};
          const readOnlyConfig = input.disableNativeWriteTools ? { 'features.shell_tool': false } : {};
          const extraConfig = { ...windowsSandbox, ...readOnlyConfig };
          const config = Object.keys(extraConfig).length === 0 ? params.config : { ...recordOf(params.config), ...extraConfig };
          // Each value is named, because Codex otherwise takes it from the project layer, and on a resume from the saved session.
          const scoped = {
            ...params,
            ...(config === undefined ? {} : { config }),
            ...(persona === undefined ? {} : { developerInstructions: [codexUserConfig(user).developer_instructions, persona].filter(Boolean).join('\n\n') }),
            ...(approvalsOfUser ? codexUserApprovals(user) : {}),
            ...(fixedSandbox === undefined ? codexUserSandbox(user, config, sandbox === undefined)
              : scopedSandbox !== undefined || input.manifest.sessionRef !== undefined ? { sandbox: fixedSandbox } : {}),
          };
          return withCodexMcpToolGrants(
            excludeUserMcp ? withCodexUserMcpServersExcluded(scoped, userServerNames) : scoped,
            taskServers,
            input.mcpToolApprovals,
            input.mediatedMcpServers,
          );
        },
        ...(excludeUserMcp ? {
          afterOpen: (request, threadId) => verifyCodexUserMcpServersExcluded(request, threadId, taskServers),
        } : {}),
        ...(this.options.nativeInteractions === undefined ? {} : {
          onServerRequest: session.serverRequest.bind(session),
          onNativeIdentity: (method: string, identity: Record<string, unknown>) => session.nativeIdentity(method, identity),
        }),
        failed: error => session.fail(error),
      }, {
        retainedBytes: this.maxRetainedBytes,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(serviceTier === undefined ? {} : { serviceTier }),
        ...(serviceTierFallback === undefined ? {} : { serviceTierFallback }),
        ...(input.resourceFolders === undefined ? {} : { additionalDirectories: input.resourceFolders }),
        ...(mcpServers.length === 0 ? {} : { mcpServers }),
        launchArgs,
        ...(input.withoutAsking || input.disableNativeWriteTools ? {} : { nativePermissions: 'inherit' as const }),
        ...(input.manifest.sessionRef === undefined ? {} : { resume: input.manifest.sessionRef }),
      }, session));
      if (input.signal?.aborted)
        throw infrastructure('codex start was aborted');
      await session.prompt(input.instruction, input.images);
      return session;
    } catch (thrown) {
      try {
        await session.close();
      } catch (disposal) {
        throw new RuntimeStartupDisposalFailure(() => session.close(), {
          cause: disposal,
        });
      }
      throw session.transport.startFailure(session.halted ?? thrown, {
        exitedOnItsOwn: session.exitedOnItsOwn,
        serviceTier,
        resume: input.manifest.sessionRef,
      });
    }
  }
}
interface CodexAppServerLaunch {
  readonly cwd: string;
  readonly agentHome?: CodexLaunchInput['agentHome'];
  readonly scratch: ExecutionScratch;
  readonly env: Readonly<Record<string, string>>;
  /** Absent: the user's own Codex configuration decides, see {@link codexUserSandbox}. */
  readonly sandbox: CodexSandbox | undefined;
  readonly launchArgs: readonly string[];
  readonly excludeUserMcp: boolean;
  readonly excludeUserContext: boolean;
  readonly disableNativeWriteTools: boolean;
  release(): Promise<void>;
}

function codexUserConfig(user: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const config = recordOf(user.config);
  if (config === undefined) throw authority('codex config/read returned no readable configuration');
  return config;
}

/**
 * Who decides about a request. Codex lets a reviewer model approve by default
 * for some logins; only a user who chose that gets it here.
 */
function codexUserApprovals(user: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { approval_policy: policy, approvals_reviewer: reviewer } = codexUserConfig(user);
  return { approvalPolicy: policy ?? 'on-request', approvalsReviewer: reviewer ?? 'user' };
}

/**
 * What the user chose about a sandbox wins, in the highest layer that names
 * one; there a permission profile wins over a mode, as in Codex. Without a
 * choice Codex is read-only in a folder that is not a trusted project, so the
 * task gets its working folder and the temporary directory of the device,
 * not the /tmp of the system. A Host that asks for `inherit` gets no such value.
 */
function codexUserSandbox(user: Readonly<Record<string, unknown>>, config: unknown, workingFolder: boolean): Record<string, unknown> {
  const { sandbox_mode: mode, default_permissions: profile } = codexUserConfig(user);
  if (!Array.isArray(user.layers)) throw authority('codex config/read returned no readable layers');
  const chosen = user.layers.map(recordOf).filter(layer => (layer?.disabledReason ?? undefined) === undefined).map(layer => recordOf(layer?.config))
    .find(layer => (layer?.sandbox_mode ?? layer?.default_permissions ?? undefined) !== undefined);
  if ((chosen?.default_permissions ?? undefined) !== undefined) return { config: { ...recordOf(config), default_permissions: profile } };
  if (chosen !== undefined) return { sandbox: mode };
  return workingFolder ? { sandbox: 'workspace-write', config: { ...recordOf(config), 'sandbox_workspace_write.exclude_slash_tmp': true } } : {};
}

function sandboxArgs(sandbox: CodexSandbox | undefined): string[] {
  return sandbox === undefined || sandbox === 'inherit' ? [] : ['-c', `sandbox_mode=${JSON.stringify(sandbox)}`];
}

function codexSubscriptionRequired(): RuntimeExecutionFailure {
  return new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason: SUBSCRIPTION_REQUIRED,
    failure: { class: 'invalid_request' } });
}

function subscriptionAuthOf(result: Readonly<Record<string, unknown>>): boolean | undefined {
  const type = recordOf(result.account)?.type;
  if (result.requiresOpenaiAuth === false || type === 'apiKey' || type === 'amazonBedrock') return false;
  return type === 'chatgpt' ? true : undefined;
}

const authority = (reason: string) =>
  new RuntimeExecutionFailure({
    phase: 'start',
    retry: 'non-retryable',
    reason,
  });
const infrastructure = (reason: string, failure?: TaskFailure) =>
  new RuntimeExecutionFailure({
    phase: 'run',
    retry: 'non-retryable',
    reason,
    failure,
  });
/** An open that timed out may succeed on a fresh app-server, as before the deadline moved here. */
const retryable = (reason: string) =>
  new RuntimeExecutionFailure({
    phase: 'start',
    retry: 'retryable',
    reason,
  });
class CodexSession implements DriverSession {
  readonly transport = new CodexAppServerTransport();
  sessionRef = '';
  private raw?: RawCodexSession;
  private child?: { dispose(): Promise<void>; kill(): void };
  private exit?: { readonly exitedOnItsOwn: boolean };
  private projection?: CodexProjection;
  private readonly stream = {};
  private readonly queue = new AsyncQueue<AgentEvent | MessageDraftDelta>();
  private failure?: RuntimeExecutionFailure;
  private active = false;
  private readonly turnWaiters = new SettleWaiters();
  private stopping = false;
  private readonly closeOnce = new RetryableOnce();
  /** Set when the record consumer failed: no later line reaches the client, so the kernel retains no more of them. */
  halted?: RuntimeExecutionFailure;
  private readonly native?: CodexNativeInteractions;
  declare readonly interactions?: NativeInteractionChannel;
  constructor(
    private readonly scratch: ExecutionScratch,
    private readonly workspace: string,
    private readonly model: string | undefined,
    private readonly executionOptions: Pick<RuntimeTaskInput, 'effort' | 'serviceTier' | 'serviceTierFallback'>,
    private readonly interruptMs: number,
    private readonly operationMs: number,
    private readonly fresh: boolean,
    interactions?: NativeInteractionHostOptions,
  ) {
    if (interactions) {
      this.native = new CodexNativeInteractions(() => this.sessionRef, interactions, () => this.fail(infrastructure('codex native interaction transport failed')));
      this.interactions = this.native.channel;
    }
  }
  serverRequest(id: string | number, method: string, params: Record<string, unknown>, reply: import('./native-interactions.js').CodexNativeReply): void {
    this.native!.receive(id, method, params, reply);
  }
  nativeIdentity(method: string, identity: Record<string, unknown>): void {
    this.native?.notification(method, identity);
  }
  own(child: { dispose(): Promise<void>; kill(): void; readonly exitedOnItsOwn: boolean }): void {
    this.child = child;
    this.exit = child;
  }
  get exitedOnItsOwn(): boolean {
    return this.exit?.exitedOnItsOwn === true;
  }
  /** Fails the session and kills the app-server when `work` outlives the operation deadline. */
  async within<T>(
    operation: string,
    failure: (reason: string) => RuntimeExecutionFailure,
    work: Promise<T>,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = failure(`codex ${operation} timed out after ${this.operationMs}ms`);
            this.fail(error);
            reject(error);
          }, this.operationMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  ready(id: string): void {
    this.sessionRef = id;
    this.projection = new CodexProjection(this.workspace, id, this.fresh);
  }
  bind(raw: RawCodexSession): void {
    this.raw = raw;
  }
  record(record: CodexRecord): void {
    if (this.halted !== undefined) return;
    try {
      const body = recordOf(record.body);
      const params = recordOf(body?.native);
      const sessionId = typeof params?.threadId === 'string' ? params.threadId : record.sessionId;
      const rootRecord = record.agentPath.length === 0 && sessionId === this.sessionRef;
      let terminalFailure: RuntimeExecutionFailure | undefined;
      if (record.kind === 'frame' && rootRecord && body?.type === 'turn/completed' && Array.isArray(body.events)) {
        const ended = body.events.map(recordOf).find(event => event?.kind === 'turn_ended');
        const outcome = recordOf(ended?.outcome);
        if (outcome === undefined) return;
        this.active = false;
        this.turnWaiters.settleAll();
        const nativeTurn = recordOf(params?.turn);
        if (outcome.kind === 'failed' && nativeTurn?.status === 'failed') {
          const nativeError = recordOf(nativeTurn.error);
          const reason = typeof nativeError?.message === 'string' ? nativeError.message
            : typeof outcome.reason === 'string' ? outcome.reason : 'codex turn failed';
          const failure = isTextDerivedCodexFailure(nativeError, outcome.failure)
            ? 'unknown'
            : runtimeFailureClassOf(outcome.failure);
          terminalFailure = new RuntimeExecutionFailure({
            phase: 'run',
            retry: 'non-retryable',
            reason,
            failure: failure === 'quota' && typeof outcome.resetsAt === 'string'
              ? { class: 'quota', resetsAt: outcome.resetsAt } : { class: failure },
          });
          // Establish the typed terminal before a required SDK record consumer can throw.
          this.failure ??= terminalFailure;
        }
      }
      this.projection?.consume(this.stream, record, (event) =>
        this.queue.push(event),
      );
      if (terminalFailure !== undefined) this.fail(terminalFailure);
    } catch (error) {
      // After an exit the app-server made on its own, a failing record is one that exit produced
      // (its exit record, or a control it settled as exited): the exit stays the class.
      this.fail(this.exitedOnItsOwn
        ? infrastructure(error instanceof Error ? error.message : 'codex runtime failed', { class: 'runtime_exited' })
        : error);
      this.halted = this.failure;
      throw error;
    }
  }
  fail(error: unknown): void {
    if (this.stopping) return;
    this.native?.close("process-exited");
    this.failure ??= isRuntimeExecutionFailure(error)
      ? error
      : infrastructure(
          error instanceof Error ? error.message : 'codex runtime failed',
        );
    this.flushPendingUsage();
    this.queue.end();
    void this.close().catch(() => {});
  }
  exited(): void {
    if (!this.stopping) {
      this.fail(infrastructure('codex app-server exited', { class: this.exitedOnItsOwn ? 'runtime_exited' : 'unknown' }));
    }
  }
  get events(): AsyncIterable<AgentEvent | MessageDraftDelta> {
    const self = this;
    return (async function* () {
      try {
        for await (const event of self.queue) yield event;
      } catch (error) {
        self.fail(error);
        throw self.failure;
      }
      if (self.failure) throw self.failure;
    })();
  }
  get capabilities() { return { images: this.raw?.capabilities.images === true }; }

  async prompt(input: string, images?: readonly RuntimeInputImage[]): Promise<void> {
    if (!this.raw) throw infrastructure('codex session is not open');
    requireImageInput(images, this.capabilities.images);
    if (this.active) throw infrastructure('codex turn is already active');
    this.active = true;
    this.native?.beginTurn();
    try {
      const result = await this.within('prompt', infrastructure, this.raw.prompt(input, { images }));
      if (result.response.body.kind !== 'accepted') throw infrastructure(result.response.body.reason ?? 'codex prompt refused');
    } catch (error) {
      this.active = false;
      this.native?.interrupt();
      throw error;
    }
  }
  async followUp(task: RuntimeTaskInput): Promise<void> {
    if (typeof task.instruction !== 'string')
      throw new PolicyUnsupportedError('codex requires a string instruction');
    if (task.effort !== undefined && task.effort !== this.executionOptions.effort) {
      throw new PolicyUnsupportedError('codex persistent session cannot change effort');
    }
    if ((task.serviceTier !== undefined || task.serviceTierFallback !== undefined)
      && (task.serviceTier !== this.executionOptions.serviceTier || task.serviceTierFallback !== this.executionOptions.serviceTierFallback)) {
      throw new PolicyUnsupportedError('codex persistent session cannot change service tier or fallback');
    }
    const model = subscriptionModel(offerSelection(task.target));
    if (model !== undefined && model !== this.model)
      throw new PolicyUnsupportedError(
        'codex persistent session cannot change model',
      );
    await this.prompt(task.instruction, task.images);
  }
  async steer(text: string, options?: RuntimeInputOptions): Promise<void> {
    if (!this.raw) throw infrastructure('codex session is not open');
    const result = await this.within('steer', infrastructure, this.raw.steer(text, options));
    if (result.response.body.kind !== 'accepted')
      throw infrastructure(
        result.response.body.reason ?? 'codex steer refused',
      );
  }
  async interrupt(): Promise<void> {
    this.native?.interrupt();
    if (!this.raw || !this.active) return;
    // The runner's cancel bound may finalize before this interrupt or close()
    // settles; usage observed so far must reach it now. A later final frame
    // supersedes it (terminal usage is last-observed).
    this.flushPendingUsage();
    const waiter = this.turnWaiters.wait();
    try {
      await raceDeadline(this.raw.abort().then(async result => {
        // The final turn frame carries usage after the interrupt acknowledgement.
        if (result.response.body.kind === 'accepted') await waiter.settled;
      }), this.interruptMs, () => infrastructure('codex late interrupt timed out'));
    } catch (error) {
      this.fail(error);
      throw error;
    } finally {
      waiter.release();
    }
  }
  async close(): Promise<void> {
    this.native?.close();
    this.stopping = true;
    this.transport.stop();
    await this.closeOnce.run(async () => {
      try {
        try {
          await this.raw?.dispose();
        } catch (error) {
          if (!this.failure) throw error;
        } finally {
          try {
            await this.child?.dispose();
          } finally {
            await this.transport.dispose();
          }
          await this.scratch.release();
        }
      } finally {
        // Stdout may contain final native frames after the interrupt ACK.
        // End the consumer only after disposal has drained that transport.
        this.flushPendingUsage();
        this.queue.end();
      }
      this.raw = undefined;
      this.projection = undefined;
      this.child = undefined;
    });
  }
  private flushPendingUsage(): void {
    const usage = this.projection?.takePendingUsage(this.stream);
    if (usage) this.queue.push(usage);
  }
}
const STRUCTURAL_ERROR_CODES = new Set([
  'invalid_api_key', 'model_not_found', 'rate_limit_exceeded', 'insufficient_quota',
  'organization_usage_limit_exceeded', 'usage_limit_reached', 'usage_not_included',
  'credit_balance_exhausted', 'context_length_exceeded', 'server_is_overloaded',
  'authentication_error', 'not_found_error', 'rate_limit_error', 'billing_error',
  'overloaded_error', 'api_error', 'server_error', 'invalid_request_error',
]);

/**
 * Published OAR maps `codexErrorInfo: "other"` `invalid_request_error` bodies to `invalid_request`
 * structurally and only overrides them to `input_too_large` / `billing` / `quota` via text rules.
 * Text-derived failure classes must be emitted as `unknown`.
 */
function isTextDerivedCodexFailure(nativeError: Record<string, unknown> | undefined, outcomeFailure: unknown): boolean {
  if (nativeError?.codexErrorInfo !== 'other' || typeof nativeError.message !== 'string') return false;
  const prefix = 'Error running remote compact task: ';
  const raw = nativeError.message.startsWith(prefix) ? nativeError.message.slice(prefix.length) : nativeError.message;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; }
  const providerError = recordOf(recordOf(parsed)?.error);
  if (providerError === undefined) return false;
  if (typeof providerError.code === 'string' && STRUCTURAL_ERROR_CODES.has(providerError.code)) return false;
  return providerError.type === 'invalid_request_error' && outcomeFailure !== 'invalid_request';
}

function subscriptionModel(
  selection: HarnessSelection | undefined,
): string | undefined {
  if (selection === undefined || selection.mode === 'device-default') return undefined;
  if (selection.mode !== 'subscription')
    throw new PolicyUnsupportedError(
      'codex cannot execute this runtime selection',
    );
  return selection.modelId;
}
