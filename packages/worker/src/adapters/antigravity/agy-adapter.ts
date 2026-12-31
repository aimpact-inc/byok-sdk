import { workspaceTaskSkills } from '../workspace-task-skills.js';
import { resolveInterruptTimeoutMs, resolveMaxRetainedBytes } from '../session-limits.js';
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
import { agyModels, agySignIn, agyUsage, agyVersionRefusal } from './readers.js';
import type { spawn as nodeSpawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { acpCapabilities, NpmAcpTransport } from '../npm-acp/transport.js';
import type { AgentEvent, HarnessSelection, TaskFailure } from '@byok-sdk/runtime';
import type { ExecutionScratch } from '@byok-sdk/platform';
import type { McpEventIdentities } from '@byok-sdk/runtime/internal';
import {
  type MessageDraftDelta,
  type Runtime,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeOperationManifest,
  type RuntimeOperationStartInput,
  type RuntimeVersionPolicy,
  type Session,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import { PolicyUnsupportedError, offerSelection } from '@byok-sdk/runtime/internal';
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
import { RuntimeExecutionFailure, runtimeFailureClassOf } from '@byok-sdk/runtime/internal';
import { assertRuntimeEnvironmentPolicy, buildRuntimeEnvironment, type RuntimeEnvironment, type RuntimeEnvironmentPolicy } from '../../runtime/environment.js';
import type { RuntimeInputImage, RuntimeInputOptions } from '@byok-sdk/runtime';
import type { AcpControl, AcpPermissionRequest, AcpPermissionResponse, AcpRecord } from '../acp-types.js';
import { createOwnedLineProcessSpawn } from '@byok-sdk/platform';
import { sessionCredentialRedactor } from '../../runtime/credential-redactor.js';
import { resolveRuntimeApiKey } from '../resolve-runtime-api-key.js';
import { createOwnedTerminalSpawn } from '../owned-terminal-spawn.js';
import {
  resolveRuntimeVersionPolicy,
  runtimeNativeVersionRefusal,
  runtimeVersionDetectionFields,
  runtimeVersionFloorRefusal,
} from '@byok-sdk/runtime/internal';
import { AcpBaseSession, startSessionWithCleanup, verifyAdapterDetection } from '../acp-dialect.js';
import { objectRecord, toOarMcpServers } from '../shared-rules.js';
import { comparablePath } from '@byok-sdk/platform/internal';
import { agentPersona } from '../agent-persona.js';
import { agyEndpointOf } from './agy-endpoint.js';
import { startAgyGeminiProxy, type AgyGeminiProxy } from './agy-gemini-proxy.js';
import { agyPermissionDecision, type AgyReaderScope } from './permissions.js';
import { agyWorkspaceCwd } from './workspace-cwd.js';
import { acquireAgySessionRetention, brandAgySessionStore } from '../../util/agy-session-retention.js';
import { classifyDetectError, probeRuntimeVersion, probeTimeouts } from '../detect-outcome.js';
import { bindVerifiedDetection, registerAdmissionDetect } from '@byok-sdk/runtime/internal';
import { resolveRuntimeCommand, runtimeExecutableFields } from '../runtime-executable.js';
import type { ResolvedBin } from '../codex/resolve-bin.js';
import { DirectoryNoSymlinkError } from '@byok-sdk/platform';
import { AGY_RUNTIME_CAPABILITIES } from './agy-capabilities.js';
import { agyEnvironment, agyNativeEnvironment, agyNativeHome, agyStoreDir, ensureAgyHome, prepareAgyCoordinatorDir } from './agy-profile.js';
import { AGY_VERSION_POLICY, agyVersionToken } from './agy-version.js';
import { AgyProjection, agyMcpEventIdentities, type AgyTurnOutcome } from './projection.js';
import { resolveAgyBin } from './resolve-bin.js';

/** Upstream's bound: the CLI can read its update state before it prints the version. */
const VERSION_TIMEOUT_MS = 30_000;
/** `agy models` checks Google sign-in remotely; allow headroom on loaded hosts. */
const AUTH_STATUS_TIMEOUT_MS = 25_000;
/** Test seam only: no package entry exports it. */
export const agyProbeTimeouts = probeTimeouts({ version: VERSION_TIMEOUT_MS, authStatus: AUTH_STATUS_TIMEOUT_MS });
const AGY_PROVIDER_ID = 'google';
/** How long a confirmed native sign-in is reused before `agy models` runs again. */
const AGY_SIGNED_IN_TTL_MS = 10 * 60_000;

interface AgyByokConfig {
  readonly root: string;
  readonly resolveKey: () => Promise<string>;
}

type AgySelection =
  | { readonly mode: 'device-default'; readonly modelId: string | undefined }
  | { readonly mode: 'subscription'; readonly modelId: string | undefined }
  | { readonly mode: 'byok'; readonly providerId: typeof AGY_PROVIDER_ID; readonly modelId: string };

export interface AgyAdapterOptions {
  /**
   * Absolute path of the OS home (`HOME`, `USERPROFILE`) this SDK owns for the
   * optional Gemini-key (`byok`) lane and every tool it starts. It must persist
   * across executions: agy keeps its keyed conversations below it, and resume
   * reads them back. It must not be the user's home or anything under the
   * user's `~/.gemini`.
   *
   * `home` and `resolveKey` are set together or not at all. Without them, agy
   * runs on the user's own Google sign-in under native `~/.gemini`
   * (`device-default`, `subscription`); setting both adds the `byok` lane.
   */
  home?: string;
  /** Resolves the Gemini API key in the Host's credential scope just before each keyed (`byok`) spawn. Set with `home`. */
  resolveKey?: () => Promise<string>;
  /** Default model id for native-lane sessions when an offer omits one. Absent: the CLI default. */
  model?: string;
  /** Absolute product native asset directory; scoped to this adapter. */
  nativeAssetRoot?: string;
  /** The environment agy and its tools get (#1095). Default: the login-shell snapshot. */
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
  /** A complete Host version policy that replaces the descriptor default wholesale (#1103). */
  versionPolicy?: RuntimeVersionPolicy;
  resolveBin?: () => ResolvedBin;
  spawnFn?: typeof nodeSpawn;
  maxRetainedBytes?: number;
  /** Deadline for a cancelled turn to settle before the session fails. Default 1 s. */
  interruptTimeoutMs?: number;
}

const authority = (reason: string) =>
  new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason });
const infrastructure = (reason: string, failure?: TaskFailure) =>
  new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason, failure });
/** OAR's own class on a refusal (`input_too_large` past agy's input bound) is structured evidence, so it reaches `task.fail`. */
const refused = (body: AcpControl['response']['body'] | undefined, fallback: string) =>
  infrastructure(body?.reason ?? fallback, body?.failure === undefined ? undefined : { class: runtimeFailureClassOf(body.failure) });

/**
 * The Antigravity CLI over its native ACP
 * (`agy acp --dangerously-skip-permissions --process-per-session`), through
 * the public OAR Antigravity profile. By default it runs on the user's own
 * Google sign-in under native `~/.gemini` (`device-default`, `subscription`).
 * Configuring `home` and `resolveKey` adds the keyed Gemini (`byok`) lane in an
 * SDK-owned home behind a loopback key proxy. On a coordinator start
 * (`disableNativeWriteTools`), `--gemini-dir` points at `<Agent home>/.byok/agy`
 * with deny rules for file writes and shell commands on both lanes. The SDK
 * owns the process, record budget and permission policy on both lanes.
 */
export class AgyAdapter implements Runtime {
  /** When `agy models` last confirmed the native sign-in, for one installation (`command`, version). */
  #signedInAt: { readonly key: string; readonly at: number } | undefined;
  #runtimeReaders?: ReturnType<typeof createRuntimeReaders>;

  private get readers() {
    const keyed = this.byok;
    return this.#runtimeReaders ??= createRuntimeReaders(this, {
      nativeAssetRoot: this.options.nativeAssetRoot,
      spawnFn: this.options.spawnFn,
      command: (env) => resolveRuntimeCommand(this.options.resolveBin, () => resolveAgyBin(env)).bin.command,
      version: agyVersionToken,
      versionRefusal: agyVersionRefusal,
      environment: env => ({ env: keyed === undefined ? agyNativeEnvironment(env) : agyEnvironment(env, keyed.root) }),
      ...(keyed === undefined ? {} : {
        authenticate: async (env, signal) => {
          await ensureAgyHome(keyed.root);
          const { env: authenticated, proxy, credentials } = await this.authenticatedEnvironment(keyed, env, signal);
          return { env: authenticated, credentials, close: proxy.close };
        },
      }),
    });
  }

  listModels(options: RuntimeListModelsOptions = {}): Promise<RuntimeModelCatalog> {
    return this.readers.listModels(options, (installation, _reader, withAuthentication) =>
      withAuthentication(reader => agyModels(installation, reader)));
  }

  async accountUsage(config?: AccountProbeConfig): Promise<AccountUsage> {
    const configDir = accountProbeConfigDir(this.descriptor(), config);
    return accountUsageFromDriver(await this.readers.accountUsage({
      ...(configDir === undefined ? {} : { configDir }),
      ...(config?.signal === undefined ? {} : { signal: config.signal }),
    }, agyUsage));
  }

  /** The optional SDK-owned home and key resolver for the Gemini `byok` lane. */
  private readonly byok: AgyByokConfig | undefined;
  private readonly options: AgyAdapterOptions;
  private readonly environmentPolicy: RuntimeEnvironmentPolicy;
  private readonly effectiveVersionPolicy: RuntimeVersionPolicy | undefined;
  private readonly interruptTimeoutMs: number;
  private readonly maxRetainedBytes: number;

  get driverDescriptor(): DriverDescriptor {
    return freezeRuntimeAdapterDescriptor({
      id: 'agy',
      selectionModes: ['device-default', 'subscription', ...(this.byok === undefined ? [] : ['byok' as const])],
      ...(this.byok === undefined ? {} : { byokProviderId: AGY_PROVIDER_ID }),
      supportsEffort: true,
      requiresMcpToolsetToolObservation: true,
      mcpLoopbackGateway: true,
      // Read-only main needs a separate `--gemini-dir`. Only on macOS was the Google sign-in measured to work with one.
      coordinator: process.platform === 'darwin' ? 'tools-off' : 'prompt-only',
      readerResourceFolders: true,
      onlyWithoutAsking: true,
      mcpSchemaDialect: 'gemini',
      readerCwdFollowsFirstGitWriteFolder: true,
      platforms: ['darwin', 'linux', 'win32'],
      capabilities: AGY_RUNTIME_CAPABILITIES,
      ...(this.effectiveVersionPolicy === undefined ? {} : { versionPolicy: this.effectiveVersionPolicy }),
    });
  }

  constructor(options: AgyAdapterOptions = {}) {
    registerAdmissionDetect(this, AgyAdapter.prototype.detect, signal => this.#detectInstallation({ checkAuth: false, signal }));
    if (options.model !== undefined && options.model.trim() === '') throw new TypeError('AgyAdapterOptions.model must not be blank');
    if (options.home === undefined && options.resolveKey === undefined) {
      this.byok = undefined;
    } else {
      if (typeof options.home !== 'string' || !path.isAbsolute(options.home)) throw new TypeError('AgyAdapterOptions.home must be an absolute path');
      const root = path.resolve(options.home);
      const candidate = comparablePath(root);
      const userNative = comparablePath(agyNativeHome(os.homedir()));
      if (candidate === comparablePath(os.homedir()) || candidate === userNative || candidate.startsWith(`${userNative}${path.sep}`))
        throw new TypeError('AgyAdapterOptions.home must not be the user\'s home or ~/.gemini');
      if (typeof options.resolveKey !== 'function') throw new TypeError('AgyAdapterOptions.resolveKey must be a function');
      this.byok = { root, resolveKey: options.resolveKey };
    }
    this.maxRetainedBytes = resolveMaxRetainedBytes(options.maxRetainedBytes, 'agy');
    this.interruptTimeoutMs = resolveInterruptTimeoutMs(options.interruptTimeoutMs, 'agy');
    this.environmentPolicy = assertRuntimeEnvironmentPolicy(options.runtimeEnvironment, 'AgyAdapterOptions.runtimeEnvironment');
    this.effectiveVersionPolicy = resolveRuntimeVersionPolicy(AGY_VERSION_POLICY, options.versionPolicy);
    this.options = { ...options };
    // Never brand the user's native `~/.gemini/antigravity-cli`: retention only sweeps the SDK-owned BYOK store.
    if (this.byok !== undefined) brandAgySessionStore(this, agyStoreDir(this.byok.root));
  }

  descriptor(): Descriptor {
    return descriptorFromDriver(this.driverDescriptor, {
      toolGate: false,
      providerKey: this.byok !== undefined,
      instructions: true,
      fileScope: false,
      readOnly: process.platform === 'darwin',
      provider: false,
      usagePerRequest: false,
      subscription: true,
      images: false,
      skills: true,
      search: false,
      prepareInput: false,
      onlyWithoutAsking: true,
    });
  }

  async probe(launch: Launch): Promise<Found> {
    return foundFromDetectResult('agy', await this.detect(launch.signal), launch.executable);
  }

  start(launch: Launch, signal?: AbortSignal): Promise<Session> {
    return startDriverSession(this, launch, signal);
  }

  runtimeEnvironment(): Promise<RuntimeEnvironment> {
    return buildRuntimeEnvironment(this.environmentPolicy);
  }

  private async authenticatedEnvironment(keyed: AgyByokConfig, base: Readonly<NodeJS.ProcessEnv>, signal?: AbortSignal) {
    const apiKey = await resolveRuntimeApiKey('agy', keyed.resolveKey, signal);
    const proxy = await startAgyGeminiProxy({ apiKey, environment: base, upstreamOrigin: agyEndpointOf(this) });
    return { env: agyEnvironment(base, keyed.root, proxy), proxy, credentials: [apiKey, proxy.token] };
  }

  /**
   * Reads the installation version and native Google sign-in status (`agy models`)
   * without resolving any BYOK key. A caller abort rethrows its reason.
   */
  async detect(signal?: AbortSignal): Promise<DriverDetectResult> {
    return this.#detectInstallation({ checkAuth: true, signal });
  }

  /**
   * `checkAuth: false` (task admission and prepare()) omits `authPresent`
   * (unmeasured) so admission does not spend its deadline on the remote
   * `agy models` call. An `available` observation carries the probed command
   * (`bindVerifiedDetection`) for this adapter's `prepare()`.
   */
  async #detectInstallation(options: { readonly checkAuth: boolean; readonly signal?: AbortSignal }): Promise<DriverDetectResult> {
    const { checkAuth, signal } = options;
    signal?.throwIfAborted();
    try {
      const { env: base } = await this.runtimeEnvironment();
      const env = agyNativeEnvironment(base);
      const resolved = resolveRuntimeCommand(this.options.resolveBin, () => resolveAgyBin(base));
      const command = resolved.bin.command;
      const timeouts = agyProbeTimeouts.of(this);
      const version = await probeRuntimeVersion(command, timeouts.version, env, [], signal);
      if (version.kind !== 'available') return version;
      const token = agyVersionToken(version.stdout);
      const floorRefusal = runtimeVersionFloorRefusal(this.effectiveVersionPolicy, token);
      if (floorRefusal !== undefined) return floorRefusal;
      const unsupported = await agyVersionRefusal(token);
      if (unsupported !== null) return runtimeNativeVersionRefusal(this.effectiveVersionPolicy, unsupported);
      const authPresent = checkAuth ? await this.#signedIn(command, token, env, timeouts.authStatus, signal) : undefined;
      return bindVerifiedDetection(this, {
        kind: 'available' as const,
        sessionCapabilities: await acpCapabilities('antigravity', command),
        version: token,
        ...(authPresent === undefined ? {} : { authPresent }),
        ...runtimeExecutableFields(resolved, command),
        ...runtimeVersionDetectionFields(this.effectiveVersionPolicy, token),
      }, command);
    } catch (error) {
      signal?.throwIfAborted();
      return classifyDetectError(error);
    }
  }

  /**
   * Native Google sign-in through `agy models` (OAR `authStatus`).
   * Unlike Claude's and Codex's local login reads, it is a remote call that also
   * sends agy's own telemetry (measured on agy 1.5.25, which has no switch for it
   * outside `agy acp`), so a signed-in answer is kept for {@link AGY_SIGNED_IN_TTL_MS}
   * per installation: the daemon's periodic scan does not call Google every
   * minute. A signed-out or unknown answer is never kept, so Check again after
   * `agy acp --login` reads afresh. A timeout or failure leaves sign-in
   * unmeasured (`undefined`) rather than making the installation unavailable.
   */
  async #signedIn(command: string, version: string, env: Record<string, string>, timeoutMs: number, signal: AbortSignal | undefined): Promise<boolean | undefined> {
    const key = `${command}\0${version}`;
    const cached = this.#signedInAt;
    if (cached?.key === key && Date.now() - cached.at < AGY_SIGNED_IN_TTL_MS) return true;
    const status = await agySignIn({ kind: 'available', via: 'executable', command, version }, env, timeoutMs, signal);
    signal?.throwIfAborted();
    if (status === 'logged_in') {
      this.#signedInAt = { key, at: Date.now() };
      return true;
    }
    this.#signedInAt = undefined;
    return status === 'logged_out' ? false : undefined;
  }

  private executionSelection(input: HarnessSelection | undefined): AgySelection {
    if (input === undefined || input.mode === 'device-default') {
      return { mode: 'device-default', modelId: this.options.model };
    }
    if (input.mode === 'subscription') {
      if (input.modelId !== undefined && input.modelId.trim() === '') {
        throw new PolicyUnsupportedError('agy subscription model ID must not be blank');
      }
      return { mode: 'subscription', modelId: input.modelId ?? this.options.model };
    }
    if (input.mode === 'byok' && this.byok !== undefined && input.providerId === AGY_PROVIDER_ID) {
      if (input.modelId === undefined || input.modelId.trim() === '') {
        throw new PolicyUnsupportedError('AGY requires an explicit BYOK model ID');
      }
      return { mode: 'byok', providerId: AGY_PROVIDER_ID, modelId: input.modelId };
    }
    throw new PolicyUnsupportedError('agy does not support the selected credential source or provider');
  }

  async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const { effort, target } = input.offer;
    if (target.lane === 'harness' && target.harnessId !== 'agy') {
      return { kind: 'reject', reason: 'agy does not support the requested harness', retryable: false };
    }
    const requested = offerSelection(target);
    if (requested?.mode === 'byok' && this.byok !== undefined && requested.providerId === AGY_PROVIDER_ID
      && (requested.modelId === undefined || requested.modelId.trim() === '')) {
      return { kind: 'reject', code: 'invalid_request', reason: 'AGY requires an explicit BYOK model ID', retryable: false };
    }
    if (requested?.mode === 'subscription' && requested.modelId !== undefined && requested.modelId.trim() === '') {
      return { kind: 'reject', code: 'invalid_request', reason: 'agy subscription model ID must not be blank', retryable: false };
    }
    let selection: AgySelection;
    try {
      selection = this.executionSelection(requested);
    } catch (error) {
      return { kind: 'reject', reason: error instanceof Error ? error.message : String(error), retryable: false };
    }
    input.signal?.throwIfAborted();
    const verified = await verifyAdapterDetection<string>(this, input.detected, () => this.#detectInstallation({ checkAuth: false, signal: input.signal }), 'agy');
    if (!verified.ok) return verified.rejection;
    const { value: command, detected: { version, executableSource, versionVerdict } } = verified;
    return { kind: 'prepared', detected: { version, executableSource, versionVerdict }, operation: {
      ...(selection.mode === 'byok'
        ? { acquireSessionLease: (sessionRef) => acquireAgySessionRetention(agyStoreDir(this.byok!.root), sessionRef) }
        : {}),
      start: (start) => this.startDriver(start, command, selection, effort),
    } };
  }

  private async startDriver(input: RuntimeOperationStartInput, command: string, selection: AgySelection, effort: string | undefined): Promise<DriverSession> {
    if (input.kind !== 'instruction' || typeof input.instruction !== 'string') throw authority('agy requires a resolved instruction');
    let manifestSelection: AgySelection;
    try {
      manifestSelection = this.executionSelection(input.manifest.selection);
    } catch {
      throw authority('agy manifest differs from the admitted provider, model or effort');
    }
    if (manifestSelection.mode !== selection.mode || manifestSelection.modelId !== selection.modelId
      || (selection.mode === 'byok' && (manifestSelection.mode !== 'byok' || manifestSelection.providerId !== selection.providerId))
      || input.manifest.effort !== effort) {
      throw authority('agy manifest differs from the admitted provider, model or effort');
    }
    const runCwd = input.manifest.cwd;
    if (!runCwd) throw authority('agy manifest has no sealed cwd');
    // `--add-dir` carries the write folders that are not the cwd; admission
    // keeps them out of the Agent home.
    const folders = input.resourceFolders ?? [];
    const cwd = agyWorkspaceCwd(runCwd, folders);
    const addDirs = folders.filter(folder => folder !== cwd).flatMap(folder => ['--add-dir', folder]);
    const resume = input.manifest.sessionRef;
    const persona = input.manifest.homeAccess === 'memory-reader'
      ? await agentPersona('agy', input.manifest, { reappliesOnResume: true })
      : undefined;
    const skills = workspaceTaskSkills(input, cwd);
    const session = new AgySession(skills.scratch, this.interruptTimeoutMs, agyMcpEventIdentities(input.mcpToolsetTools), resume, readerScope(input.manifest, cwd));
    return startSessionWithCleanup(session, async () => {
      await skills.stage();
      const baseEnv = { ...input.env, ...input.scratch.env };
      let env: Record<string, string>;
      let credentials: string[];
      if (selection.mode === 'byok') {
        const keyed = this.byok;
        if (keyed === undefined) throw authority('agy BYOK lane requires home and resolveKey');
        await ensureAgyHome(keyed.root);
        const authenticated = await this.authenticatedEnvironment(keyed, baseEnv, input.signal);
        session.useProxy(authenticated.proxy);
        env = authenticated.env;
        credentials = authenticated.credentials;
      } else {
        env = agyNativeEnvironment(baseEnv);
        credentials = [];
      }
      if (input.disableNativeWriteTools) {
        const coordinatorHome = input.manifest.lease?.canonicalHome;
        if (!coordinatorHome) throw authority('agy coordinator requires a sealed Agent home');
        try {
          env.GEMINI_HOME = await prepareAgyCoordinatorDir(coordinatorHome, selection.mode === 'byok');
        } catch (error) {
          if (error instanceof DirectoryNoSymlinkError) {
            throw authority('agy coordinator state is not a real directory inside the Agent home');
          }
          throw error;
        }
      }
      if (input.signal?.aborted) throw infrastructure('agy start was aborted');
      const mcpServers = toOarMcpServers(input.mcpServers);
      const redactor = sessionCredentialRedactor({ env, mcpServers });
      for (const value of credentials) redactor.addExplicit(value);
      const spawnAgent = createOwnedLineProcessSpawn({ nativeAssetRoot: this.options.nativeAssetRoot, spawnFn: this.options.spawnFn, label: 'agy acp', stderrRedactor: redactor });
      await session.transport.start({
        cwd, env, redact: redactor.redactValue,
        spawnAgent(args) {
          const child = spawnAgent(command, args, { cwd, env });
          session.own(child);
          void child.exited.then(() => session.exited(), error => session.fail(redactor.redactValue(error)));
          return child;
        },
        spawnTerminal: createOwnedTerminalSpawn({ nativeAssetRoot: this.options.nativeAssetRoot, spawnFn: this.options.spawnFn }),
        permission: request => session.permission(request),
        failed: error => session.fail(redactor.redactValue(error)),
      }, {
        retainedBytes: this.maxRetainedBytes, launchArgs: ['--disable-telemetry', ...addDirs],
        ...(persona === undefined ? {} : { appendSystemPrompt: persona }),
        ...(selection.modelId === undefined ? {} : { model: selection.modelId }),
        ...(effort === undefined ? {} : { effort }),
        ...(mcpServers.length === 0 ? {} : { mcpServers }),
        ...(resume === undefined ? {} : { resume }),
      }, session);
      if (input.signal?.aborted) throw infrastructure('agy start was aborted');
      await session.prompt(input.instruction, input.images);
    }, thrown => {
      throw session.transport.startFailure(session.halted ?? thrown, session.exitedOnItsOwn);
    });
  }
}

function readerScope(manifest: RuntimeOperationManifest, cwd: string): AgyReaderScope | undefined {
  if (manifest.homeAccess !== 'memory-reader') return undefined;
  const home = manifest.lease?.canonicalHome;
  if (!home || !manifest.cwd) throw authority('agy reader requires a sealed home and run directory');
  return { home, run: manifest.cwd, cwd };
}

class AgySession extends AcpBaseSession<AgentEvent | MessageDraftDelta> {
  readonly transport = new NpmAcpTransport('antigravity');
  private proxy?: AgyGeminiProxy;
  private refused?: { readonly toolCallId: string; readonly reason: string };
  private projection?: AgyProjection;

  constructor(
    scratch: ExecutionScratch,
    interruptMs: number,
    private readonly identities: McpEventIdentities,
    private readonly expectedSessionRef?: string,
    private readonly reader?: AgyReaderScope,
  ) { super('agy', scratch, interruptMs); }

  useProxy(proxy: AgyGeminiProxy): void { this.proxy = proxy; }

  protected override async afterChildDispose(): Promise<void> {
    try { await this.transport.dispose(); }
    finally {
      await this.proxy?.close();
      this.proxy = undefined;
    }
  }

  protected override onCloseReset(): void { this.projection = undefined; }

  ready(id: string): void {
    if (this.expectedSessionRef !== undefined && id !== this.expectedSessionRef) throw authority('agy resume returned a different session id');
    this.sessionRef = id;
    this.projection = new AgyProjection(id, this.identities);
  }

  record(record: AcpRecord): void {
    if (this.halted !== undefined) return;
    try { this.projection?.consume(record, event => this.emit(event), turn => this.turnEnded(turn, record)); }
    catch (error) { this.fail(error); this.halted = this.failure; throw error; }
  }

  permission(request: AcpPermissionRequest): AcpPermissionResponse {
    const decision = agyPermissionDecision(request, this.reader);
    const option = request.options.find(candidate => candidate.kind === decision);
    const { toolCallId } = request.toolCall;
    if (option === undefined) {
      const reason = `agy offered no ${decision} option`;
      this.refused = { toolCallId, reason };
      throw new Error(reason);
    }
    if (decision === 'reject_once') this.refused = { toolCallId, reason: 'agy ended the turn on a refused write below the Agent home' };
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }

  private emit(event: AgentEvent | MessageDraftDelta): void {
    if (event.type === 'progress' || (event.type === 'tool_use' && event.toolCallId !== this.refused?.toolCallId)) this.refused = undefined;
    this.queue.push(event);
  }

  private turnEnded(turn: AgyTurnOutcome, record: AcpRecord): void {
    this.active = false;
    const refused = this.refused;
    void this.stopRuntime().then(() => {
      if (turn.kind === 'failed') {
        // agy reports auth through ACP and quota through a timed native notice. OAR's
        // text-only classifications cannot authorize retries or change the account state.
        const native = objectRecord(objectRecord(record.body)?.native);
        const failure: TaskFailure = turn.failure === 'quota' && turn.resetsAt !== undefined
          ? { class: 'quota', resetsAt: turn.resetsAt }
          : { class: turn.failure === 'auth' && native?.code === -32000 ? 'auth' : 'unknown' };
        this.fail(this.runError(turn.reason, failure));
      } else if (turn.kind === 'completed' && refused !== undefined) {
        this.fail(this.runError(refused.reason));
      } else {
        this.queue.push({ type: 'turn_end' });
      }
    }, (error: unknown) => this.fail(error)).finally(() => this.turnWaiters.settleAll());
  }

  async prompt(input: string, images?: readonly RuntimeInputImage[]): Promise<void> {
    if (!this.raw) throw infrastructure('agy session is not open');
    this.requireImages(images);
    if (this.active) throw infrastructure('agy turn is already active');
    this.active = true;
    try {
      const result = await this.raw.prompt(input, { images });
      if (result.response.body.kind !== 'accepted') throw refused(result.response.body, 'agy prompt refused');
    } catch (error) {
      this.active = false;
      throw error;
    }
  }
  async followUp(): Promise<void> {
    throw new PolicyUnsupportedError('agy runs one turn per process; a later turn resumes the session');
  }
  async steer(text: string, options?: RuntimeInputOptions): Promise<void> {
    const result = await this.raw?.steer?.(text, options);
    if (result?.response.body.kind !== 'accepted') throw refused(result?.response.body, 'agy steer refused');
  }
  async interrupt(): Promise<void> {
    if (!this.active) return;
    try { this.child?.observeDescendants?.(); }
    catch (error) { this.fail(error); throw error; }
    await this.interruptActive();
  }
}
