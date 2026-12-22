import { resolveInterruptTimeoutMs, resolveMaxRetainedBytes } from '../session-limits.js';
import { openCommandPipe } from '../npm-acp/transport.js';
import { readNpmRuntime } from '../npm-reader.js';
import type { OwnedReaderOptions, ReaderInstallation, VersionRefusal } from '../../runtime/oar-reader-contract.js';
import { createRuntimeReaders } from '../../runtime/runtime-readers.js';
import type { RuntimeListModelsOptions, RuntimeModelCatalog } from '../../runtime/runtime-reader-types.js';
import { type spawn as nodeSpawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requireImageInput } from '../input-images.js';
import type { RuntimeExecutableSource, RuntimeInputOptions } from '../../types.js';
import { oarStartClassifier, runtimeStartFailure } from '../runtime-start-failure.js';
import type { AgentEvent, TaskFailure } from '@byok-sdk/protocol';
import type { ExecutionScratch } from '../../daemon/retention/scratch.js';
import {
  freezeRuntimeAdapterDescriptor,
  PolicyUnsupportedError,
  type RuntimeAdapter,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeDetectResult,
  type RuntimeOperationStartInput,
  type RuntimeVersionPolicy,
  type Session,
} from '../../types.js';
import { isRuntimeExecutionFailure, RuntimeExecutionFailure } from '../../runtime-failure.js';
import { assertRuntimeEnvironmentPolicy, buildRuntimeEnvironment, type RuntimeEnvironment, type RuntimeEnvironmentPolicy } from '../../runtime/environment.js';
import { createOwnedLineProcessSpawn } from '../../runtime/owned-line-process.js';
import { sessionCredentialRedactor, type CredentialRedactor } from '../../runtime/credential-redactor.js';
import { resolveRuntimeApiKey } from '../resolve-runtime-api-key.js';
import { resolveRuntimeVersionPolicy, runtimeNativeVersionRefusal, runtimeVersionDetectionFields, runtimeVersionFloorRefusal } from '../../runtime-version-policy.js';
import { comparablePath } from '../../util/comparable-path.js';
import { classifyDetectError, probeRuntimeVersion, runDetectCommand } from '../detect-outcome.js';
import { bindVerifiedDetection, takeVerifiedDetection } from '../../runtime-detection.js';
import { resolveRuntimeCommand, runtimeExecutableFields } from '../runtime-executable.js';
import { resolveManagedRuntime } from '../managed-runtime-path.js';
import type { ResolvedBin } from '../codex/resolve-bin.js';
import { mcpEventIdentities, type McpEventIdentities } from '../../mcp/event-identity.js';
import { AcpBaseSession, startSessionWithCleanup } from '../acp-dialect.js';
import { objectRecord, toOarMcpServers } from '../shared-rules.js';
import { agentPersona } from '../agent-persona.js';
import { redactDshBridgeMessage, sanitizeDshOpenResponse, validateDshMcpServers, type RequestedDshOpen } from './bridge-redaction.js';
import { DSH_RUNTIME_CAPABILITIES } from './dsh-capabilities.js';
import { assertDshModelSelection, assertDshSandboxMode, dshAgentsHome, dshEnvironment, dshPatch, dshRoute, DSH_PROVIDER_KEY_ENV } from './dsh-profile.js';
import { DSH_VERSION_POLICY, dshVersionRefusalForFloor, dshVersionToken } from './dsh-version.js';
import type { RawDshSession } from './npm-driver.js';
import { DshProjection, type DshRecord, type DshTurnOutcome } from './projection.js';
import { resolveDshBin } from './resolve-bin.js';
import { PI_PROVIDER_ENV_KEYS } from '../pi/pi-provider-env.generated.js';
import { offerSelection } from '../../types.js';

const dshDriver = () => import('#byok-npm-dsh');

const dshVersionUnsupported = async (version: string | undefined): Promise<VersionRefusal | null> =>
  dshVersionRefusalForFloor(version, (await dshDriver()).minVersion);

/** DSH uses pi-ai catalog ids verbatim except for its own DeepSeek plugin. */
const DSH_PROVIDER_CATALOG_IDS = new Map([
  ...Object.keys(PI_PROVIDER_ENV_KEYS).map(id => [id, id] as const),
  ['deepseek', 'deepseek'], // The deepseek-official plugin serves pi-ai's deepseek provider.
]);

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

/** dsh's own sandbox modes (`DSH_PERMISSION_MODE`). `danger-full-access` also sets approval to `never`; the other two ask, but the bridge has no approval channel, so dsh refuses the request and returns it to the model as a tool error. */
export type DshSandboxMode = 'danger-full-access' | 'workspace-write' | 'read-only';

const VERSION_TIMEOUT_MS = 5_000;
/** `dsh --profile acp --help` boots the launcher and, on a new root, writes the acp profile: about 1.7 s measured. */
const PROFILE_PROBE_TIMEOUT_MS = 30_000;
const PATCH_FILE = 'dsh.patch.yml';

export interface DshAdapterOptions {
  /** SDK install root in which to find a managed runtime. */
  runtimeInstallRoot?: string;
  /**
   * Absolute path of the dsh home (`DSH_HOME`) this SDK owns, for example
   * under the Host's store directory. It must persist across executions:
   * dsh keeps its sessions there, and resume reads them back. It must not be
   * the user's dsh home (`~/.dsh`): dsh's stored credentials outrank the
   * environment, and the user's profile patches and plugins would change the
   * composition the SDK relies on.
   */
  home: string;
  /** Provider and default model of every execution. */
  model: DshModelSelection;
  /** Resolves the provider API key in the Host's credential scope just before each authenticated spawn. */
  resolveKey: () => Promise<string>;
  /**
   * dsh's sandbox for every session (`DSH_PERMISSION_MODE`). Default
   * `danger-full-access`, as for Codex: the bridge has no approval channel, so
   * dsh refuses every escalation the narrower modes ask for and returns it to
   * the model as a tool error.
   */
  sandbox?: DshSandboxMode;
  /** Absolute product native asset directory; scoped to this adapter. */
  nativeAssetRoot?: string;
  /** The environment dsh and its MCP servers get (#1095). Default: the login-shell snapshot. */
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
  /** A complete Host version policy that replaces the descriptor default wholesale (#1103). */
  versionPolicy?: RuntimeVersionPolicy;
  resolveBin?: () => ResolvedBin;
  spawnFn?: typeof nodeSpawn;
  maxRetainedBytes?: number;
  /** Deadline for a cancelled turn to settle before the session fails. Default 1 s. */
  interruptTimeoutMs?: number;
}

/** The command a version probe ran, its version token, and who chose the command. */
type DshInstallation = { readonly command: string; readonly version: string; readonly executableSource: RuntimeExecutableSource };

const authority = (reason: string) =>
  new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason });
const infrastructure = (reason: string, failure?: TaskFailure) =>
  new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason, failure });

/** `dsh --profile acp --help` exits 0 when the acp profile resolves; it also writes that profile into a new root. A caller abort rethrows its reason. */
async function probeAcpProfile(command: string, root: string, env: Record<string, string>, signal?: AbortSignal): Promise<boolean> {
  const outcome = await runDetectCommand(command, ['--profile', 'acp', '--help'], { timeoutMs: PROFILE_PROBE_TIMEOUT_MS, env, cwd: root, signal });
  if (outcome.kind === 'aborted') throw outcome.reason;
  return outcome.kind === 'ok';
}

/**
 * DeepSeek Harness through the published `@botiverse/oar` DSH runtime: a
 * private plugin loaded into `dsh --profile acp`, with the ACP protocol plugin
 * off. Each session runs one SDK-owned dsh process behind the private relay in
 * an SDK-owned `DSH_HOME`, with a per-execution `--patch` overlay that names
 * the provider route and its key variable. The process starts in the execution
 * scratch directory, not the workspace, so dsh does not load a workspace
 * `.env`; the workspace is the session cwd. The SDK owns the process, the
 * environment, credential redaction and the record budget.
 *
 * `dsh` is not a frozen wire runtime id, so a task reaches this adapter by the
 * custom-harness identity (`harnessId: 'dsh'`).
 */
/** The relay closed its end. `EOF` is the write error of a closed pipe on Windows. */
const relayHungUp = (error: unknown): boolean =>
  ['EPIPE', 'ECONNRESET', 'EOF'].includes((error as NodeJS.ErrnoException | undefined)?.code ?? '');

/**
 * OAR owns DSH catalog parsing and startup lock coordination; the SDK injects
 * its `--patch dsh.patch.yml`, temp cwd and authenticated env by owning the
 * real `dsh` process behind the one-shot relay pipe.
 */
async function dshModels(
  installation: ReaderInstallation,
  reader: OwnedReaderOptions,
  model: DshModelSelection,
): Promise<RuntimeModelCatalog> {
  reader.signal?.throwIfAborted();
  const stop = new AbortController();
  const signal = reader.signal ? AbortSignal.any([reader.signal, stop.signal]) : stop.signal;
  let agent: ReturnType<OwnedReaderOptions['spawn']> | undefined;
  let channel: Awaited<ReturnType<typeof openCommandPipe>> | undefined;
  const failed = (error: unknown) => stop.abort(error);
  const channelFailed = (error: unknown) => { if (!relayHungUp(error)) failed(error); };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-dsh-catalog-'));
  try {
    const patch = path.join(directory, PATCH_FILE);
    await fs.writeFile(patch, dshPatch(model), { mode: 0o600 });
    channel = await openCommandPipe((socket, args) => {
      signal.throwIfAborted();
      if (args.length !== 4 || args[0] !== '--profile' || args[1] !== 'acp' || args[2] !== '--patch' || !args[3]) {
        throw new Error('Unexpected dsh reader command');
      }
      if (agent !== undefined) throw new Error('Duplicate dsh reader command');
      const child = agent = reader.spawn(installation.command, ['--profile', 'acp', '--patch', patch, '--patch', args[3]], {
        cwd: directory, env: reader.env,
      });
      child.onLine(line => { if (socket.writable) socket.write(line + '\n'); });
      child.onExit(() => socket.end());
      socket.once('close', child.kill);
      return line => { void child.spawned.then(() => child.write(line + '\n')).catch(failed); };
    }, channelFailed);
    const env: Record<string, string> = {
      BYOK_ACP_PIPE: channel.pipe,
      BYOK_ACP_NONCE: channel.nonce,
      ...(reader.env.DSH_HOME === undefined ? {} : { DSH_HOME: reader.env.DSH_HOME }),
    };
    if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    signal.throwIfAborted();
    return await readNpmRuntime('dsh.models', installation, { env, cwd: directory, timeoutMs: reader.timeoutMs, signal });
  } catch (error) {
    if (stop.signal.aborted) throw stop.signal.reason;
    throw error;
  } finally {
    stop.abort();
    try { await agent?.dispose(); }
    finally {
      try { await channel?.dispose(); }
      finally { await fs.rm(directory, { recursive: true, force: true }); }
    }
  }
}

export class DshAdapter implements RuntimeAdapter {
  #runtimeReaders?: ReturnType<typeof createRuntimeReaders>;

  private get readers() {
    return this.#runtimeReaders ??= createRuntimeReaders(this, {
      nativeAssetRoot: this.options.nativeAssetRoot,
      spawnFn: this.options.spawnFn,
      command: (_env) => resolveRuntimeCommand(this.options.resolveBin, resolveDshBin, () => resolveManagedRuntime(this.options.runtimeInstallRoot, 'dsh')).bin.command,
      version: dshVersionToken,
      versionRefusal: dshVersionUnsupported,
      environment: env => ({ env: dshEnvironment(env, this.root, this.sandbox) }),
      authenticate: async (env, signal) => {
        await this.ensureRoot();
        const key = await resolveRuntimeApiKey('dsh', this.options.resolveKey, signal);
        return { env: { ...env, [DSH_PROVIDER_KEY_ENV]: key }, credentials: [key] };
      },
    });
  }

  listModels(options: RuntimeListModelsOptions = {}): Promise<RuntimeModelCatalog> {
    return this.readers.listModels(options, (installation, _reader, withAuthentication) =>
      withAuthentication(reader => dshModels(installation, reader, this.options.model)));
  }

  private readonly root: string;
  private readonly options: DshAdapterOptions;
  private readonly sandbox: DshSandboxMode;
  private readonly environmentPolicy: RuntimeEnvironmentPolicy;
  private readonly effectiveVersionPolicy: RuntimeVersionPolicy | undefined;
  private readonly interruptTimeoutMs: number;
  private readonly maxRetainedBytes: number;

  private providerId(): string | undefined {
    const { provider, providerId } = this.options.model;
    return DSH_PROVIDER_CATALOG_IDS.get(provider === 'custom' ? providerId ?? '' : provider);
  }

  get descriptor() {
    const byokProviderId = this.providerId();
    return freezeRuntimeAdapterDescriptor({
      id: 'dsh',
      selectionModes: byokProviderId === undefined ? [] : ['byok'],
      ...(byokProviderId === undefined || this.options.model.model === undefined ? {} : { defaultModelModes: ['byok'] }),
      ...(byokProviderId === undefined ? {} : { byokProviderId }),
      supportsEffort: true,
      // dsh ships no win32 build of its native addon (docs/researches/2026-11-01-dsh-adapter.md §1.9).
      platforms: ['darwin', 'linux'],
      capabilities: DSH_RUNTIME_CAPABILITIES,
      requiresMcpToolsetToolObservation: true,
      mcpLoopbackGateway: true,
      // Each `progress` is one committed assistant message.
      progressMessageBoundary: 'event',
      ...(this.effectiveVersionPolicy === undefined ? {} : { versionPolicy: this.effectiveVersionPolicy }),
    });
  }

  constructor(options: DshAdapterOptions) {
    if (typeof options?.home !== 'string' || !path.isAbsolute(options.home)) throw new TypeError('DshAdapterOptions.home must be an absolute path');
    const root = path.resolve(options.home);
    const candidate = comparablePath(root);
    const userHome = comparablePath(path.join(os.homedir(), '.dsh'));
    if (candidate === userHome || candidate.startsWith(`${userHome}${path.sep}`)) throw new TypeError('DshAdapterOptions.home must not be the user\'s dsh home (~/.dsh)');
    assertDshModelSelection(options.model, 'DshAdapterOptions.model');
    if (typeof options.resolveKey !== 'function') throw new TypeError('DshAdapterOptions.resolveKey must be a function');
    const sandbox = options.sandbox ?? 'danger-full-access';
    assertDshSandboxMode(sandbox, 'DshAdapterOptions.sandbox');
    this.maxRetainedBytes = resolveMaxRetainedBytes(options.maxRetainedBytes, 'dsh');
    this.interruptTimeoutMs = resolveInterruptTimeoutMs(options.interruptTimeoutMs, 'dsh');
    this.environmentPolicy = assertRuntimeEnvironmentPolicy(options.runtimeEnvironment, 'DshAdapterOptions.runtimeEnvironment');
    this.effectiveVersionPolicy = resolveRuntimeVersionPolicy(DSH_VERSION_POLICY, options.versionPolicy);
    this.root = root;
    this.sandbox = sandbox;
    this.options = { ...options, model: Object.freeze({ ...options.model }) };
  }

  runtimeEnvironment(): Promise<RuntimeEnvironment> {
    return buildRuntimeEnvironment(this.environmentPolicy);
  }

  private async ensureRoot(): Promise<void> {
    await fs.mkdir(dshAgentsHome(this.root), { recursive: true, mode: 0o700 });
  }

  /**
   * Prepares the SDK root, reads `dsh --version`, then resolves the acp
   * profile, which writes it into a new root. Detection leaves key resolution
   * to authenticated spawns. A caller abort rethrows its reason, before the
   * root is written. An `available` observation carries the probed command
   * and version for this adapter's `prepare()`.
   */
  async detect(signal?: AbortSignal): Promise<RuntimeDetectResult> {
    signal?.throwIfAborted();
    try {
      const resolved = resolveRuntimeCommand(this.options.resolveBin, resolveDshBin, () => resolveManagedRuntime(this.options.runtimeInstallRoot, 'dsh'));
      const command = resolved.bin.command;
      const { env: base } = await this.runtimeEnvironment();
      const env = dshEnvironment(base, this.root, this.sandbox);
      await this.ensureRoot();
      const version = await probeRuntimeVersion(command, VERSION_TIMEOUT_MS, env, [], signal);
      if (version.kind !== 'available') return version;
      const token = dshVersionToken(version.stdout);
      const floorRefusal = runtimeVersionFloorRefusal(this.effectiveVersionPolicy, token);
      if (floorRefusal !== undefined) return floorRefusal;
      const unsupported = await dshVersionUnsupported(token);
      if (unsupported !== null) return runtimeNativeVersionRefusal(this.effectiveVersionPolicy, unsupported);
      if (!await probeAcpProfile(command, this.root, env, signal)) return { kind: 'refused', reason: 'acp_unavailable' };
      const fields = runtimeExecutableFields(resolved, command);
      const installation: DshInstallation = { command, version: token, executableSource: fields.executableSource };
      const sessionCapabilities = (await dshDriver()).sessionCapabilities({ kind: 'available', via: 'executable', command, version: token });
      return bindVerifiedDetection(this, {
        kind: 'available' as const,
        sessionCapabilities,
        version: token,
        ...fields,
        ...runtimeVersionDetectionFields(this.effectiveVersionPolicy, token),
      }, installation);
    } catch (error) {
      signal?.throwIfAborted();
      return classifyDetectError(error);
    }
  }

  /**
   * Cheap admission: the version probe only, or none when this offer's
   * admission observation was made by this adapter. The acp profile probe
   * belongs to `detect()`.
   */
  async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const { effort, target } = input.offer;
    const selection = offerSelection(target);
    const configured = this.options.model;
    if (target.lane !== 'harness' || target.harnessId !== 'dsh' || selection?.mode !== 'byok' || selection.providerId !== this.providerId()) {
      return { kind: 'reject', reason: 'dsh requires its configured BYOK provider', retryable: false };
    }
    const modelId = selection.modelId;
    const prefix = `${dshRoute(configured)}/`;
    if (modelId !== undefined && (!modelId.startsWith(prefix) || modelId.slice(prefix.length).trim() === '')) {
      return { kind: 'reject', code: 'model_unavailable', reason: 'The requested DSH model is outside the configured route', retryable: false };
    }
    const model = modelId === undefined ? configured.model : modelId.slice(prefix.length);
    if (model === undefined) {
      return { kind: 'reject', code: 'invalid_request', reason: 'DSH requires a model ID when no default is configured', retryable: false };
    }
    try {
      validateDshMcpServers(toOarMcpServers(input.mcpServers));
    } catch (error) {
      return { kind: 'reject', reason: `dsh cannot attach the task MCP servers: ${(error as Error).message}`, retryable: false };
    }
    input.signal?.throwIfAborted();
    let installation = takeVerifiedDetection<DshInstallation>(this, input.detected);
    if (installation === undefined) {
      const resolved = resolveRuntimeCommand(this.options.resolveBin, resolveDshBin, () => resolveManagedRuntime(this.options.runtimeInstallRoot, 'dsh'));
      const command = resolved.bin.command;
      const { env: base } = await this.runtimeEnvironment();
      const version = await probeRuntimeVersion(command, VERSION_TIMEOUT_MS, dshEnvironment(base, this.root, this.sandbox), [], input.signal);
      if (version.kind !== 'available') {
        return { kind: 'reject', reason: `dsh installation refused: ${version.kind === 'refused' ? version.reason : version.kind}`, retryable: false };
      }
      installation = { command, version: dshVersionToken(version.stdout), executableSource: runtimeExecutableFields(resolved, command).executableSource };
    }
    const { command, version: token, executableSource } = installation;
    const floorRefusal = runtimeVersionFloorRefusal(this.effectiveVersionPolicy, token);
    if (floorRefusal !== undefined) {
      return { kind: 'reject', reason: `dsh installation refused: ${floorRefusal.reason}`, retryable: false };
    }
    const unsupported = await dshVersionUnsupported(token);
    if (unsupported !== null) {
      return { kind: 'reject', reason: `dsh installation refused: ${unsupported.reason}`, retryable: false };
    }
    const modelSelection = { ...configured, model };
    return {
      kind: 'prepared',
      operation: { start: (start) => this.start(start, { command, version: token }, modelSelection, modelId, effort) },
      detected: { version: token, executableSource, ...runtimeVersionDetectionFields(this.effectiveVersionPolicy, token) },
    };
  }

  private async start(input: RuntimeOperationStartInput, installation: { command: string; version: string }, selection: DshModelSelection & { model: string }, modelId: string | undefined, effort: string | undefined): Promise<Session> {
    if (input.kind !== 'instruction' || typeof input.instruction !== 'string') throw authority('dsh requires a resolved instruction');
    const cwd = input.manifest.cwd;
    if (!cwd) throw authority('dsh manifest has no sealed cwd');
    const resume = input.manifest.sessionRef;
    // A writer runs in the Agent home, which dsh loads as the project's AGENTS.md. A reader runs in `.byok/runs/<task>`,
    // and dsh climbs to the home only when it has `.git`, where that reader sees the persona twice. OAR re-applies the
    // append on every resume and the section is gone when it is omitted, so the reader's persona goes in every open.
    const persona = input.manifest.homeAccess === 'memory-reader'
      ? await agentPersona('dsh', input.manifest, { reappliesOnResume: true })
      : undefined;
    const model = `${dshRoute(selection)}/${selection.model}`;
    const requested = input.manifest.selection;
    if (requested?.mode !== 'byok' || requested.providerId !== this.providerId() || requested.modelId !== modelId || input.manifest.effort !== effort) {
      throw authority('dsh manifest differs from the admitted provider, model or effort');
    }
    const session = new DshSession(
      input.scratch,
      this.interruptTimeoutMs,
      mcpEventIdentities(input.mcpToolsetTools, input.mcpServers),
    );
    let driver: Awaited<ReturnType<typeof dshDriver>> | undefined;
    let redactor: CredentialRedactor | undefined;
    let ownedChild: ReturnType<ReturnType<typeof createOwnedLineProcessSpawn>> | undefined;
    let started = false;
    let childEndedDuringOpen = false;
    return startSessionWithCleanup(session, async () => {
      // dsh compares the canonical workspace on resume.
      const workspace = await fs.realpath(cwd);
      await this.ensureRoot();
      const patch = path.join(input.scratch.sdkDir, PATCH_FILE);
      await fs.writeFile(patch, dshPatch(selection), { mode: 0o600 });
      const env = dshEnvironment({ ...input.env, ...input.scratch.env }, this.root, this.sandbox);
      const mcpServers = toOarMcpServers(input.mcpServers);
      const key = await resolveRuntimeApiKey('dsh', this.options.resolveKey, input.signal);
      env[DSH_PROVIDER_KEY_ENV] = key;
      // The shared redactor registers the credential-shaped MCP env and header values and their JSON escaping; the provider
      // key is registered here.
      const sessionRedactor = redactor = sessionCredentialRedactor({ env, mcpServers });
      sessionRedactor.addExplicit(key);
      driver = await dshDriver();
      const waitSignal = input.signal === undefined
        ? AbortSignal.timeout(60_000)
        : AbortSignal.any([input.signal, AbortSignal.timeout(60_000)]);
      try {
        await driver.waitForProfile(this.root, waitSignal);
      } catch (error) {
        if (input.signal?.aborted) throw authority('dsh start was cancelled');
        throw error;
      }
      if (input.signal?.aborted) throw authority('dsh start was cancelled');
      const spawnAgent = createOwnedLineProcessSpawn({ nativeAssetRoot: this.options.nativeAssetRoot, spawnFn: this.options.spawnFn, label: 'dsh acp', stderrRedactor: sessionRedactor });
      const openRequests = new Map<string, RequestedDshOpen>();
      const disposeRequests = new Set<string>();
      let rootSessionId = resume;
      let spawned = false;
      const channelFailed = (error: unknown) => {
        if (!session.isStopping && !relayHungUp(error) && (started || !childEndedDuringOpen)) {
          session.fail(sessionRedactor.redactValue(error));
        }
      };
      const channel = await openCommandPipe((socket, args) => {
        if (input.signal?.aborted) throw authority('dsh start was cancelled');
        if (args.length !== 4 || args[0] !== '--profile' || args[1] !== 'acp' || args[2] !== '--patch' || !args[3]) {
          throw new Error('Unexpected dsh session command');
        }
        if (spawned) throw new Error('Duplicate dsh session command');
        spawned = true;
        // The real dsh process runs in the scratch directory so it reads no workspace `.env`; the workspace stays the session cwd.
        const child = ownedChild = spawnAgent(installation.command, ['--profile', 'acp', '--patch', patch, '--patch', args[3]], {
          cwd: input.scratch.sdkDir,
          env,
        });
        session.own(child);
        void child.exited.then(
          () => {
            if (started) session.exited();
            else childEndedDuringOpen = true;
          },
          (error) => {
            if (started) session.fail(sessionRedactor.redactValue(error));
            else {
              childEndedDuringOpen = true;
              socket.destroy();
            }
          },
        );
        child.onLine(text => {
          if (socket.destroyed) return;
          let parsed: unknown;
          try { parsed = JSON.parse(text); }
          catch {
            if (session.halted === undefined && socket.writable) socket.write(sessionRedactor.redact(text) + '\n');
            return;
          }
          const message = objectRecord(parsed);
          if (message === undefined) {
            if (session.halted === undefined && socket.writable) socket.write(sessionRedactor.redact(text) + '\n');
            return;
          }
          // After halt, drop every runtime frame except the answer to OAR's own `dispose` command so shutdown finishes immediately.
          if (session.halted !== undefined) {
            if (message.type === 'response' && typeof message.id === 'string' && disposeRequests.delete(message.id)) {
              const safe = redactDshBridgeMessage(message, sessionRedactor);
              if (socket.writable) socket.write((safe === message ? text : JSON.stringify(safe)) + '\n');
            }
            return;
          }
          if (message.type === 'response' && typeof message.id === 'string') {
            const requestedOpen = openRequests.get(message.id);
            if (requestedOpen !== undefined) {
              openRequests.delete(message.id);
              const { message: safe, effortMismatch } = sanitizeDshOpenResponse(message, requestedOpen, sessionRedactor);
              if (effortMismatch) {
                session.halt(new RuntimeExecutionFailure({
                  phase: 'start',
                  retry: 'non-retryable',
                  failure: { class: 'invalid_request' },
                  reason: 'DSH did not apply the requested reasoning effort',
                }));
                socket.destroy();
                return;
              }
              if (socket.writable) socket.write((safe === message ? text : JSON.stringify(safe)) + '\n');
              return;
            }
          }
          if (message.type === 'native' && message.channel === 'session/event'
            && (message.sessionId === undefined || message.sessionId === rootSessionId)) {
            const event = objectRecord(message.event);
            if (event?.type === 'request/header') {
              const config = objectRecord(objectRecord(objectRecord(event.data)?.header)?.config);
              if (typeof config?.provider === 'string' && config.provider.length > 0
                && typeof config?.model === 'string' && config.model.length > 0
                && `${config.provider}/${config.model}` !== model) {
                session.refuseRoute();
                return;
              }
            }
          }
          const safe = redactDshBridgeMessage(message, sessionRedactor);
          if (socket.writable) socket.write((safe === message ? text : JSON.stringify(safe)) + '\n');
        });
        child.onExit(() => {
          if (!started) childEndedDuringOpen = true;
          socket.end();
        });
        socket.once('close', child.kill);
        return line => {
          const frame = objectRecord(JSON.parse(line));
          if (!frame) throw new Error('Invalid dsh bridge command');
          if (frame.method === 'dispose' && typeof frame.id === 'string') {
            disposeRequests.add(frame.id);
          } else if ((frame.method === 'open' || frame.method === 'resume') && typeof frame.id === 'string') {
            if (typeof frame.sessionId === 'string') rootSessionId = frame.sessionId;
            const agentOptions = objectRecord(frame.agentOptions);
            if (typeof agentOptions?.provider === 'string' && typeof agentOptions.model === 'string') {
              openRequests.set(frame.id, {
                provider: agentOptions.provider,
                model: agentOptions.model,
                ...(typeof agentOptions.reasoningEffort === 'string' ? { reasoningEffort: agentOptions.reasoningEffort } : {}),
              });
            }
          }
          void child.spawned.then(() => child.write(line + '\n')).catch(channelFailed);
        };
      }, channelFailed);
      session.attachChannel(channel);
      const onAbort = () => {
        void channel.dispose().catch(() => {});
        ownedChild?.kill();
      };
      input.signal?.addEventListener('abort', onAbort, { once: true });
      let raw: RawDshSession;
      try {
        raw = await driver.openSession(
          {
            pipe: channel.pipe,
            nonce: channel.nonce,
            dshHome: this.root,
            scratchDir: input.scratch.sdkDir,
          },
          { version: installation.version },
          {
            cwd: workspace,
            model,
            ...(effort === undefined ? {} : { effort }),
            retainedBytes: this.maxRetainedBytes,
            // dsh's DeepSeek session-log plugin attaches the session's events to every official DeepSeek request (#2446).
            // The bridge refuses the open before any model request unless dsh reports the plugin off.
            sessionLogUpload: 'off',
            ...(mcpServers.length === 0 ? {} : { mcpServers }),
            ...(persona === undefined ? {} : { appendSystemPrompt: persona }),
            ...(resume === undefined ? {} : { resume }),
          },
        );
      } catch (error) {
        if (input.signal?.aborted) throw authority('dsh start was cancelled');
        throw error;
      } finally {
        input.signal?.removeEventListener('abort', onAbort);
      }
      session.bind(raw);
      if (raw.steer === undefined) {
        throw new RuntimeExecutionFailure({
          phase: 'start',
          retry: 'non-retryable',
          failure: { class: 'invalid_request' },
          reason: 'This DSH does not provide steer(), which the SDK declares',
        });
      }
      if (childEndedDuringOpen) throw ownedChild?.exitError() ?? infrastructure('dsh acp exited');
      started = true;
      session.ready(raw.id);
      driver.observe(raw, record => session.record(record), () => session.exited());
      if (session.halted !== undefined) throw session.halted;
      if (input.signal?.aborted) throw infrastructure('dsh start was aborted');
      requireImageInput(input.images, raw.capabilities.images === true);
      await session.prompt(input.instruction);
    }, (thrown) => {
      const errors = driver?.errors;
      const isTypedOarError = errors !== undefined && (
        thrown instanceof errors.SessionNotFoundError
        || thrown instanceof errors.SessionUnavailableError
        || thrown instanceof errors.UnsupportedOptionError
        || thrown instanceof errors.ModelConfirmationError
        || thrown instanceof errors.RuntimeFailureError
      );
      const rawCause = session.halted
        ?? ((session.exitedOnItsOwn || childEndedDuringOpen)
          && !isTypedOarError
          && !isRuntimeExecutionFailure(thrown)
          && !(thrown instanceof Error && thrown.name === 'DshCommandError')
          && ownedChild !== undefined
          ? ownedChild.exitError()
          : thrown);
      const cause = redactor === undefined ? rawCause : redactor.redactValue(rawCause);
      throw runtimeStartFailure(cause, {
        classify: errors === undefined ? undefined : oarStartClassifier(errors),
        exitedOnItsOwn: session.exitedOnItsOwn,
        runtime: 'dsh',
      });
    });
  }
}

class DshSession extends AcpBaseSession<AgentEvent, RawDshSession> {
  private projection?: DshProjection;
  private channel?: Awaited<ReturnType<typeof openCommandPipe>>;
  private turnClosed = false;

  constructor(
    scratch: ExecutionScratch,
    interruptMs: number,
    private readonly identities: McpEventIdentities,
  ) {
    super('dsh', scratch, interruptMs);
  }

  get isStopping(): boolean { return this.stopping; }
  attachChannel(channel: Awaited<ReturnType<typeof openCommandPipe>>): void { this.channel = channel; }
  protected override afterChildDispose(): Promise<void> { return this.channel?.dispose() ?? Promise.resolve(); }
  halt(error: RuntimeExecutionFailure): void {
    this.fail(error);
    this.halted = this.failure;
  }

  ready(id: string): void {
    this.sessionRef = id;
    this.projection = new DshProjection(id, this.identities);
  }
  refuseRoute(): void {
    if (this.turnClosed || this.halted !== undefined) return;
    this.halt(this.runError('dsh session does not run the configured provider route and model'));
  }
  record(record: DshRecord): void {
    if (this.halted !== undefined || this.turnClosed) return;
    try {
      this.projection?.consume(record, (event) => this.queue.push(event), (turn) => this.turnEnded(turn));
    } catch (error) {
      this.fail(error);
      this.halted = this.failure;
      throw error;
    }
  }
  /**
   * dsh's subagents and background jobs outlive the turn, and when one finishes
   * dsh opens a root turn with no prompt. Nothing of dsh's may outlive the turn:
   * the tree goes before the terminal is decided and before the home lease is
   * released, so a stopped subagent's unfinished work is lost. Resume reads what
   * dsh flushed at dispose.
   */
  private turnEnded(turn: DshTurnOutcome): void {
    this.active = false;
    this.turnClosed = true;
    void this.stopRuntime().then(() => {
      if (turn.kind === 'failed') {
        this.fail(new RuntimeExecutionFailure({
          phase: 'run',
          retry: turn.failure === 'rate_limited' ? 'retryable' : 'non-retryable',
          reason: turn.reason,
          failure: { class: turn.failure },
        }));
      } else {
        this.queue.push({ type: 'turn_end' });
      }
    }, (error: unknown) => this.fail(error)).finally(() => {
      this.turnWaiters.settleAll();
    });
  }
  protected override beforeQueueEnd(): void {
    const usage = this.projection?.takePendingUsage();
    if (usage) this.queue.push(usage);
  }
  protected override onCloseReset(): void {
    this.projection = undefined;
  }
  async prompt(input: string): Promise<void> {
    if (!this.raw) throw infrastructure('dsh session is not open');
    if (this.active) throw infrastructure('dsh turn is already active');
    this.active = true;
    try {
      const result = await this.raw.prompt(input);
      if (result.response.body.kind !== 'accepted') throw infrastructure(result.response.body.reason ?? 'dsh prompt refused');
    } catch (error) {
      this.active = false;
      throw error;
    }
  }
  async followUp(): Promise<void> {
    throw new PolicyUnsupportedError('dsh runs one turn per process; a later turn resumes the session');
  }
  async steer(text: string, options?: RuntimeInputOptions): Promise<void> {
    requireImageInput(options?.images, this.capabilities.images);
    if (!this.raw?.steer) throw infrastructure('dsh session cannot steer');
    const result = await this.raw.steer(text);
    if (result.response.body.kind !== 'accepted') throw infrastructure(result.response.body.reason ?? 'dsh steer refused');
  }
  async interrupt(): Promise<void> {
    if (!this.raw || !this.active) return;
    // Observe the real dsh process's descendants before sending native cancel so orphaned tools stay owned.
    try { this.child?.observeDescendants?.(); }
    catch (error) {
      const refusal = this.runError(`dsh interrupt refused: ${error instanceof Error ? error.message : 'cannot observe descendants'}`);
      this.fail(refusal);
      throw refusal;
    }
    return this.interruptActive();
  }
}
