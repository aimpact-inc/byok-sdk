import type { RuntimeListModelsOptions, RuntimeModelCatalog } from '@byok-sdk/runtime';
import type { AgentEvent } from '@byok-sdk/runtime';
import {
  RuntimeExecutionFailure,
  isRuntimeExecutionFailure,
  runtimeFailureClassOf,
} from '@byok-sdk/runtime/internal';
import { isRuntimeDisposalFailure } from '@byok-sdk/platform/internal';
import { assertRuntimeEnvironmentPolicy, buildRuntimeEnvironment, type RuntimeEnvironmentPolicy } from '../../runtime/environment.js';
import type { RuntimeInputOptions } from '@byok-sdk/runtime';
import { SteerUnsupportedError } from '@byok-sdk/runtime/internal';
import type { AcpRecord } from '../acp-types.js';
import {
  type Descriptor,
  type Found,
  type Launch,
  type Runtime,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeOperationStartInput,
  type RuntimeVersionPolicy,
  type Session,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import { PolicyUnsupportedError, isMcpHttpServerConfig } from '@byok-sdk/runtime/internal';
import {
  descriptorFromDriver,
  foundFromDetectResult,
  startDriverSession,
  type DriverDescriptor,
  type DriverDetectResult,
  type DriverSession,
} from '../runtime-session.js';
import {
  resolveRuntimeVersionPolicy,
  runtimeVersionDetectionFields,
  runtimeVersionFloorRefusal,
} from '@byok-sdk/runtime/internal';
import { classifyDetectError, probeRuntimeVersion } from '../detect-outcome.js';
import { bindVerifiedDetection } from '@byok-sdk/runtime/internal';
import { resolveRuntimeCommand, runtimeExecutableFields } from '../runtime-executable.js';
import { resolveManagedRuntime } from '../managed-runtime-path.js';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { resolveRuntimeInvocation, runtimeInvocationHost } from '../runtime-invocation.js';
import { resolveInterruptTimeoutMs, resolveMaxRetainedBytes } from '../session-limits.js';
import { oarCancelAccepted, raceDeadline } from '../session-kit.js';
import { AcpBaseSession, AcpProjection, startSessionWithCleanup, verifyAdapterDetection, type AcpTurnOutcome } from '../acp-dialect.js';
import { objectRecord as object, toOarMcpServers, type OarMcpServerInput } from '../shared-rules.js';
import { mcpEventIdentities } from '@byok-sdk/runtime/internal';
import type { ResolvedBin } from '../codex/resolve-bin.js';
import { agentPersona } from '../agent-persona.js';
import { OPENCODE_RUNTIME_CAPABILITIES } from './opencode-capabilities.js';
import { OPENCODE_VERSION_POLICY, opencodeVersionToken, opencodeVersionUnsupported } from './opencode-version.js';
import { openCodeDriver } from './opencode-driver.js';
import { resolveOpenCodeBin } from './resolve-bin.js';

const CHILD_UPDATE_AFTER_ANSWER = 'opencode/session/child_update/after_answer';

export interface OpenCodeAdapterOptions {
  /** SDK install root in which to find a managed runtime. */
  runtimeInstallRoot?: string;
  /** Ordered Host model IDs. Without a list, each offer selects a model explicitly. */
  models?: readonly string[];
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
  /** A complete Host version policy that replaces the descriptor default wholesale (#1103, #2772). */
  versionPolicy?: RuntimeVersionPolicy;
  resolveBin?: () => ResolvedBin;
  maxRetainedBytes?: number;
  interruptTimeoutMs?: number;
}

const authority = (reason: string) => new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason });
const infrastructure = (reason: string) => new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason });

/** Native OpenCode ACP, addressed through harnessId `opencode`; never touches user configuration or login storage. */
export class OpenCodeAdapter implements Runtime {
  #runtimeReaders?: Promise<(options: RuntimeListModelsOptions) => Promise<RuntimeModelCatalog>>;

  private get readers() {
    return this.#runtimeReaders ??= openCodeDriver().then(driver => driver.createModelReader(this, env =>
      resolveRuntimeCommand(this.options.resolveBin, () => resolveOpenCodeBin(env), () => resolveManagedRuntime(this.options.runtimeInstallRoot, 'opencode')).bin.command));
  }

  async listModels(options: RuntimeListModelsOptions = {}): Promise<RuntimeModelCatalog> {
    return (await this.readers)(options);
  }

  private readonly options: OpenCodeAdapterOptions & { maxRetainedBytes: number; interruptTimeoutMs: number };
  private readonly environment: RuntimeEnvironmentPolicy;
  private readonly policy?: RuntimeVersionPolicy;

  constructor(options: OpenCodeAdapterOptions = {}) {
    if ('spawnFn' in options && options.spawnFn !== undefined) throw new TypeError('OpenCode uses the npm OAR process owner and does not accept spawnFn');
    const { models } = options;
    if (models !== undefined && (!Array.isArray(models) || models.length === 0 || models.some(id => typeof id !== 'string' || !id.trim())))
      throw new TypeError('OpenCodeAdapterOptions.models must be a nonempty list of nonblank Host model ids');
    const maxRetainedBytes = resolveMaxRetainedBytes(options.maxRetainedBytes, 'opencode');
    const interruptTimeoutMs = resolveInterruptTimeoutMs(options.interruptTimeoutMs, 'opencode');
    this.environment = assertRuntimeEnvironmentPolicy(options.runtimeEnvironment, 'OpenCodeAdapterOptions.runtimeEnvironment');
    this.policy = resolveRuntimeVersionPolicy(OPENCODE_VERSION_POLICY, options.versionPolicy);
    this.options = { ...options, ...(models === undefined ? {} : { models: Object.freeze([...models]) }), maxRetainedBytes, interruptTimeoutMs };
  }

  get driverDescriptor(): DriverDescriptor {
    return freezeRuntimeAdapterDescriptor({ id: 'opencode',
      selectionModes: this.options.models === undefined ? ['adapter-model'] : ['device-default', 'adapter-model'],
      ...(this.options.models === undefined ? {} : { defaultModelModes: ['adapter-model'] }),
      supportsEffort: true, requiresMcpToolsetToolObservation: true, mcpLoopbackGateway: true,
      // OpenCode allows every tool by default, and each configuration that the SDK can add wins over the user's own `permission`.
      onlyWithoutAsking: true,
      platforms: ['darwin', 'win32'], capabilities: OPENCODE_RUNTIME_CAPABILITIES,
      ...(this.policy === undefined ? {} : { versionPolicy: this.policy }),
    });
  }
  descriptor(): Descriptor {
    return descriptorFromDriver(this.driverDescriptor, {
      toolGate: false,
      providerKey: false,
      instructions: true,
      fileScope: false,
      readOnly: false,
      provider: false,
      usagePerRequest: false,
      subscription: false,
      images: false,
      skills: false,
      search: false,
      prepareInput: false,
      onlyWithoutAsking: true,
    });
  }

  async probe(launch: Launch): Promise<Found> {
    return foundFromDetectResult('opencode', await this.detect(launch.signal), launch.executable);
  }

  start(launch: Launch, signal?: AbortSignal): Promise<Session> {
    return startDriverSession(this, launch, signal);
  }

  runtimeEnvironment() { return buildRuntimeEnvironment(this.environment); }

  private async probeInstallation(signal?: AbortSignal): Promise<{ detected: DriverDetectResult; command?: string; version?: string }> {
    signal?.throwIfAborted();
    try {
      const env = withoutProviderCredentials((await this.runtimeEnvironment()).env);
      const resolved = resolveRuntimeCommand(this.options.resolveBin, () => resolveOpenCodeBin(env), () => resolveManagedRuntime(this.options.runtimeInstallRoot, 'opencode'));
      const invocation = resolveRuntimeInvocation(resolved.bin.command, runtimeInvocationHost(env));
      const version = await probeRuntimeVersion(invocation.command, 15_000, env, invocation.args, signal);
      if (version.kind !== 'available') return { detected: version };
      const token = opencodeVersionToken(version.stdout.trim() || version.stderr);
      if (token === undefined) return { detected: { kind: 'refused', reason: 'acp_unavailable' } };
      const floorRefusal = runtimeVersionFloorRefusal(this.policy, token);
      if (floorRefusal !== undefined) return { detected: floorRefusal };
      const unsupportedVersion = opencodeVersionUnsupported(token);
      if (unsupportedVersion !== undefined) return { detected: { kind: 'refused', reason: 'version_unsupported', unsupportedVersion } };
      const command = resolved.bin.command;
      return { command, version: token, detected: bindVerifiedDetection(this, {
        kind: 'available' as const, version: token, rawVersion: version.stdout,
        sessionCapabilities: (await openCodeDriver()).sessionCapabilities({ kind: 'available', via: 'executable', command: resolved.bin.command, version: token }),
        ...runtimeExecutableFields(resolved, invocation.executable), ...runtimeVersionDetectionFields(this.policy, token),
      }, { command, version: token }) };
    } catch (error) {
      signal?.throwIfAborted();
      return { detected: classifyDetectError(error) };
    }
  }
  async detect(signal?: AbortSignal): Promise<DriverDetectResult> { return (await this.probeInstallation(signal)).detected; }

  async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const { target, effort } = input.offer;
    const selection = target.lane === 'harness' ? target.selection : undefined;
    if (target.lane === 'harness' && (target.harnessId !== 'opencode' || (selection?.mode !== 'device-default' && selection?.mode !== 'adapter-model'))) {
      return { kind: 'reject', reason: 'OpenCode does not support the requested selection', retryable: false };
    }
    const modelId = selection?.mode === 'adapter-model' ? selection.modelId : undefined;
    const configured = this.options.models;
    const models = modelId === undefined ? configured : [modelId];
    if (models === undefined || modelId?.trim() === '') {
      return { kind: 'reject', code: 'invalid_request', reason: 'OpenCode requires a model ID when no models are configured', retryable: false };
    }
    if (modelId !== undefined && configured !== undefined && !configured.includes(modelId)) {
      return { kind: 'reject', code: 'model_unavailable', reason: 'The requested OpenCode model is outside the configured list', retryable: false };
    }
    for (const [name, server] of Object.entries(input.mcpServers ?? {})) {
      if (!name) return { kind: 'reject', reason: 'invalid opencode Host MCP server', retryable: false };
      if (isMcpHttpServerConfig(server)) {
        if (!server.url.trim() || Object.values(server.headers ?? {}).some(value => typeof value !== 'string')) {
          return { kind: 'reject', reason: 'invalid opencode Host MCP server', retryable: false };
        }
      } else if (typeof server.command !== 'string' || !server.command.trim()
        || server.args?.some(arg => typeof arg !== 'string')
        || Object.values(server.env ?? {}).some(value => typeof value !== 'string')) {
        return { kind: 'reject', reason: 'invalid opencode Host MCP server', retryable: false };
      }
    }
    input.signal?.throwIfAborted();
    const verified = await verifyAdapterDetection<{ command: string; version: string }>(
      this, input.detected, async () => (await this.probeInstallation(input.signal)).detected, 'opencode', 'kind',
    );
    if (!verified.ok) return verified.rejection;
    const { value: { command, version }, detected: { executableSource, versionVerdict } } = verified;
    return {
      kind: 'prepared',
      detected: { version, executableSource, versionVerdict },
      operation: { start: start => {
        const actual = start.manifest.selection;
        if (actual?.mode !== selection?.mode || (actual?.mode === 'adapter-model' && actual.modelId !== modelId) || start.manifest.effort !== effort) {
          throw authority('prepared OpenCode operation received a manifest with different runtime selection');
        }
        return this.startDriver(start, command, version, models, effort);
      } },
    };
  }

  private async startDriver(input: RuntimeOperationStartInput, command: string, version: string, models: readonly string[], effort: string | undefined): Promise<DriverSession> {
    if (input.kind !== 'instruction' || typeof input.instruction !== 'string') throw authority('opencode requires a resolved instruction');
    if (!input.manifest.cwd) throw authority('opencode requires a sealed cwd');
    if (version.startsWith('2.') && input.manifest.homeAccess === 'memory-reader')
      throw authority('opencode v2 does not load the instructions configuration used for session-local appended prompts; ACP exposes no equivalent transient instruction channel');
    const persona = input.manifest.homeAccess === 'memory-reader'
      ? await agentPersona('opencode', input.manifest, { reappliesOnResume: true }) : undefined;
    const mcpServers = toOarMcpServers(input.mcpServers);
    const session = new OpenCodeSession(input, command, version, models, effort, mcpServers, this.options.maxRetainedBytes, this.options.interruptTimeoutMs, persona);
    const failure = (await openCodeDriver()).startFailureMapper();
    return startSessionWithCleanup(session, () => session.start(), error => {
      throw failure(error);
    });
  }
}

class OpenCodeSession extends AcpBaseSession<AgentEvent> {
  private projection?: AcpProjection<AgentEvent>;
  private readonly identities;
  private model?: string;
  private prompting = false;
  private rateLimit?: 'pre-output' | 'draining';
  private ending = false;
  private cancelled = false;
  private runner?: Promise<void>;
  private settle?: (outcome: AcpTurnOutcome) => void;
  private outcome?: Promise<AcpTurnOutcome>;
  private opening?: Promise<void>;

  constructor(private readonly input: RuntimeOperationStartInput & { kind: 'instruction' },
    private readonly command: string, private readonly version: string,
    private readonly models: readonly string[], private readonly effort: string | undefined,
    private readonly mcpServers: readonly OarMcpServerInput[],
    private readonly maxRetainedBytes: number, interruptTimeoutMs: number, private readonly persona?: string) {
    super('opencode', input.scratch, interruptTimeoutMs);
    this.identities = mcpEventIdentities(input.mcpToolsetTools, input.mcpServers, 'opencode');
  }

  async start(): Promise<void> {
    await this.open(0);
    if (this.input.signal?.aborted) throw infrastructure('opencode start was aborted');
    await this.prompt();
    this.runner = this.finish(0).catch(error => {
      this.failure ??= isRuntimeExecutionFailure(error) ? error : infrastructure(error instanceof Error ? error.message : 'opencode execution failed');
    }).finally(() => { this.queue.end(); });
  }

  private open(index: number): Promise<void> {
    this.opening = this.openRuntime(index);
    return this.opening;
  }
  private async openRuntime(index: number): Promise<void> {
    if (this.stopping) throw infrastructure('opencode session is closing');
    this.raw = undefined;
    this.prompting = false;
    this.rateLimit = undefined;
    this.ending = false;
    this.model = undefined;
    this.stopAttempt = undefined;
    this.outcome = new Promise(resolve => { this.settle = resolve; });
    const env = withoutProviderCredentials({ ...this.input.env, ...this.input.scratch.env });
    const expected = this.sessionRef || this.input.manifest.sessionRef;
    const driver = await openCodeDriver();
    const raw = this.raw = await driver.openSession(
      { kind: 'available', via: 'executable', command: this.command, version: this.version },
      {
        cwd: this.input.manifest.cwd!, env,
        retainedBytes: this.maxRetainedBytes, model: this.models[index]!,
        ...(this.effort === undefined ? {} : { effort: this.effort }),
        ...(this.mcpServers.length === 0 ? {} : { mcpServers: this.mcpServers }),
        ...(expected === undefined ? {} : { resume: expected }),
        ...(this.persona === undefined ? {} : { appendSystemPrompt: this.persona }),
      },
      this.input.signal,
    );
    if (expected !== undefined && expected !== raw.id) throw authority('opencode resume returned a different native session id');
    this.sessionRef = raw.id;
    this.projection = new AcpProjection(raw.id, { runtime: 'opencode', identities: this.identities, trackOutput: true, childMode: 'opencode-child' });
    driver.observe(raw, record => this.record(record, index), () => {
      if (this.raw === raw && !this.ending) this.halt(this.runError('opencode acp exited', { class: 'runtime_exited' }));
    });
    if (this.failure) throw this.failure;
    if (this.model !== this.models[index]) throw authority('opencode session model readback does not match the Host selected model');
  }

  private record(record: AcpRecord, index: number): void {
    if (this.failure) return;
    try {
      const body = object(record.body);
      if (record.kind === 'frame' && record.sessionId === this.sessionRef && Array.isArray(body?.events)) {
        for (const value of body.events) {
          const event = object(value);
          if (event?.kind === 'model' && typeof event.model === 'string') {
            this.model = event.model;
            if (this.prompting && this.model !== this.models[index]) throw authority('opencode changed the selected model');
          }
        }
      }
      if (record.kind === 'frame' && body?.type === CHILD_UPDATE_AFTER_ANSWER) {
        console.warn(`[byok/client] opencode child ${record.sessionId} update after the root prompt answer is not delivered to this turn`);
        return;
      }
      // Keep projecting already-sent updates until OAR has drained the failed session.
      if (this.prompting || this.rateLimit === 'draining') {
        this.projection?.consume(record, event => this.queue.push(event), outcome => {
          if (!this.prompting) return;
          this.prompting = false;
          if (outcome.kind === 'failed' && outcome.failure === 'rate_limited') {
            this.rateLimit = body?.byokBeforeOutput === true ? 'pre-output' : 'draining';
          }
          this.settle?.(outcome);
        });
      }
    } catch (error) { this.halt(error); throw error; }
  }

  private halt(error: unknown): void {
    this.failure ??= isRuntimeExecutionFailure(error) ? error : infrastructure(error instanceof Error ? error.message : 'opencode stream failed');
    this.settle?.({ kind: 'failed', failure: 'unknown', reason: this.failure.message });
  }

  private async prompt(): Promise<void> {
    this.requireImages(this.input.images);
    this.prompting = true;
    const result = await this.raw!.prompt(this.input.instruction, { images: this.input.images });
    if (result.response.body.kind !== 'accepted') throw infrastructure(result.response.body.reason ?? 'opencode prompt refused');
  }

  private async finish(index: number): Promise<void> {
    try {
      const outcome = await this.outcome!;
      await this.stop();
      if (this.stopping) return;
      if (this.failure) throw this.failure;
      if (outcome.kind === 'failed') {
        const failure = (cause?: unknown) => new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason: outcome.reason ?? 'opencode turn failed',
          failure: { class: outcome.fromText ? 'unknown' : runtimeFailureClassOf(outcome.failure) } }, { cause });
        if (!this.cancelled && !outcome.fromText && this.rateLimit === 'pre-output' && !this.projection?.output && index === 0 && this.models.length > 1 && this.effort === undefined) {
          try { await this.open(1); }
          catch (error) {
            if (isRuntimeDisposalFailure(error)) throw error;
            throw failure(error);
          }
          if (this.stopping || this.cancelled) return;
          this.queue.push({ type: 'error', message: JSON.stringify({ event: 'model_switch', from: this.models[0], to: this.models[1], reason: 'rate_limited' }) });
          await this.prompt();
          await this.finish(1);
          return;
        }
        throw failure();
      }
      this.queue.push({ type: 'turn_end' });
    } finally {
      await this.stop();
    }
  }

  private stop(): Promise<void> {
    this.ending = true;
    this.prompting = false;
    this.stopAttempt ??= (this.raw?.dispose() ?? Promise.resolve()).catch(error => { this.stopAttempt = undefined; throw error; });
    return this.stopAttempt;
  }

  async steer(text: string, options?: RuntimeInputOptions): Promise<void> {
    if (!this.raw?.steer) throw new SteerUnsupportedError('opencode', 'opened session has no steering channel');
    this.requireImages(options?.images);
    const result = await this.raw.steer(text, options);
    if (result.response.body.kind !== 'accepted') throw infrastructure(result.response.body.reason ?? 'opencode steer refused');
  }
  async followUp(): Promise<void> { throw new PolicyUnsupportedError('opencode runs one turn per process; resume for a later turn'); }
  async interrupt(): Promise<void> {
    this.cancelled = true;
    try {
      // OAR observes the process tree before dispatch. Start the turn deadline
      // when it accepts cancel and join native disposal separately afterwards.
      const timeout = () => infrastructure('opencode interrupt timed out');
      if (this.raw && this.prompting && this.outcome) {
        const turn = this.outcome;
        if (await oarCancelAccepted(this.raw.abort(), 'opencode')) await raceDeadline(turn, this.interruptMs, timeout);
      } else if (!this.ending && this.runner) {
        await raceDeadline(this.runner, this.interruptMs, timeout);
      }
      await this.runner;
    } catch (error) { this.halt(error); await this.close(); throw error; }
  }
  override async close(): Promise<void> {
    this.stopping = true;
    this.cancelled = true;
    return this.closeOnce.run(async () => {
      try {
        await this.opening?.catch(() => {});
        await this.stop();
        this.settle?.({ kind: 'aborted' });
        await this.runner;
        await this.input.scratch.release();
      } finally { this.queue.end(); }
    });
  }
}
