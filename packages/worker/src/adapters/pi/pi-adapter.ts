import { requireImageInput } from '../input-images.js';
import { PI_MEMORY_LANE } from '@byok-sdk/runtime';
import { assertRuntimeEnvironmentPolicy, buildRuntimeEnvironment, sdkLaneReport, type RuntimeEnvironment, type RuntimeEnvironmentLaneReport, type RuntimeEnvironmentPolicy } from '../../runtime/environment.js';
import { PI_DURABLE_RUNTIME_CAPABILITIES, PI_RUNTIME_CAPABILITIES } from './pi-capabilities.js';
import { parsePiAgentResources, INHERITED_PI_AGENT_RESOURCES, type PiAgentResources } from './agent-resources.js';
import type { RuntimeListModelsOptions, RuntimeModelCatalog } from '@byok-sdk/runtime';
import { brandInputPreparationCompiler, offerSelection } from '@byok-sdk/runtime/internal';
import { startDurablePi } from '../pi-durable/session.js';
import { parsePiMcpEnvironment, projectPiMcpEnvironment } from './mcp-environment.js';
import { PI_PREPARED_ENV_ALLOW, resolvePiRuntimeLaunch, type PiRuntimeLaunchResources } from './runtime-launch.js';
import { classifyDetectError, probeRuntimeVersion } from '../detect-outcome.js';
import { execFile } from 'node:child_process';
import path, { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { ProviderProfileBinding } from '@byok-sdk/runtime';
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
import {
  descriptorFromDriver,
  foundFromDetectResult,
  startDriverSession,
  type DriverDescriptor,
  type DriverDetectResult,
  type DriverSession,
} from '../runtime-session.js';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { clientPackageRoot, readClientPiRuntimePin } from './client-manifest.js';
import { PI_VERSION_POLICY } from './pi-version.js';
import {
  resolveRuntimeVersionPolicy,
  runtimeVersionDetectionFields,
  runtimeVersionFloorRefusal,
} from '@byok-sdk/runtime/internal';
import { locateBundledPiAssets } from './todo-locale-assets.js';
import { BYOK_SDK_HELPER_SUBCOMMAND, resolveSdkReservedHelperBin, type SdkHelperHostConfig } from '../../sdk-reserved-helper-host.js';
import { resolvePiBin, type ResolvedBin } from './resolve-bin.js';
import { runtimeExecutableFields } from '../runtime-executable.js';
import { PI_MODEL_UNAVAILABLE_REASON } from './events.js';
import { isProviderProfileModelId } from '@byok-sdk/kernel/internal';
import { PI_PROVIDER_MODEL_UNAVAILABLE_EXIT } from '@byok-sdk/runtime/internal';
import { type SpawnFn } from './rpc-client.js';
import { withoutProviderCredentials } from '../provider-credential-environment.js';
import { probePiAuthPresent } from './auth-presence.js';
import { acquirePiSessionRetention, type PiSessionRetentionLease } from '../../util/pi-session-retention.js';
import {
  authorityFailure,
  buildPiByokLauncherArgs,
  DETECT_TIMEOUT_MS,
  errorMessage,
  isPiCatalogRow,
  piInvocation,
  piMcpToolNames,
  samePiProfile,
  validatePiByokLauncherConfig,
  validateProviderProfileBindingWithLauncher,
  withPiPackageDir,
  withPiPackageDirEnv,
} from './pi-config.js';
import { preparedPiLaunchBin, startPreparedPiOperation } from './pi-prepared-launch.js';
import { createPiInputPreparationCompiler, resolvePinnedPiRuntimeIdentity } from './input-preparation.js';
import { startPiRpcOperation } from './pi-rpc-launch.js';
import { createPiUnattendedGate } from './unattended-gate.js';

const execFileAsync = promisify(execFile);

/** Pi launch options; execution scratch and replica authority come from start input. */
export interface PiAdapterOptions {
  /** Agent tasks only: exclude user resources/settings while retaining Pi model/auth stores and the global default model selection. Default inherit. Not a tool permission. */
  agentUserContext?: 'inherit' | 'excluded';
  /** Agent RPC tasks only: trusted executable local extensions, including with excluded context. Default []. */
  agentExtensionPaths?: readonly string[];
  /** Absolute product native asset directory; scoped to this adapter. */
  nativeAssetRoot?: string;
  /** The environment Pi and its MCP servers get (#1095). Default: the login-shell snapshot. */
  runtimeEnvironment?: RuntimeEnvironmentPolicy;
  /**
   * Absolute Pi asset root of a product that bundles Pi (`DaemonConfig.runtimes.pi.packageDir`).
   * Pi and the pi-host helper process get it as `PI_PACKAGE_DIR`; a
   * `PI_PACKAGE_DIR` from the login shell or the Host never reaches them.
   */
  packageDir?: string;
  /** Opt-in ordinary, lease-bound durable worker. */
  durableLane?: boolean;
  /** Override bin resolution — tests substitute the fake-pi fixture script. */
  resolveBin?: () => ResolvedBin;
  /** Override process spawning — tests substitute a fake spawn. */
  spawnFn?: SpawnFn;
  /**
   * Separate-process BYOK credential boundary. The launcher receives only
   * non-secret selection/config paths, resolves the OS credential itself,
   * and transparently proxies the pinned Pi RPC process.
   */
  byokLauncher?: PiByokLauncherConfig;
  /**
   * Re-enter the product's single-file/SEA executable for every Pi launch,
   * as `<executable> [<entry>] __byok_sdk_helper <pi-rpc|pi-prepared|pi-durable>`.
   * The product bundles Pi, so no installed Pi package is resolved.
   */
  sdkHelperHost?: SdkHelperHostConfig;
  /** Admission-time exact local profile and selected model check. Tests may replace the launcher boundary. */
  validateProviderProfileBinding?: (
    binding: ProviderProfileBinding,
    launcher: PiByokLauncherConfig,
    modelId?: string,
  ) => Promise<void>;
  /** A complete Host version policy that replaces the descriptor default wholesale (#1103). */
  versionPolicy?: RuntimeVersionPolicy;
}

import type { PiByokLauncherConfig } from '@byok-sdk/runtime';

export type { PiByokLauncherConfig } from '@byok-sdk/runtime';

export class PiAdapter implements Runtime {
  readonly driverDescriptor: DriverDescriptor = freezeRuntimeAdapterDescriptor({
    id: 'pi',
    selectionModes: [],
    supportsEffort: true,
    // Pi registers one tool per observed MCP tool, carrying that tool's real
    // schema (`./mcp-extension.ts`), so it consumes the daemon's observation
    // exactly like claude and codex do.
    requiresMcpToolsetToolObservation: true,
    mcpLoopbackGateway: true,
    coordinator: 'tools-off',
    readerResourceFolders: true,
    trajectoryEvidence: 'event-stream',
    platforms: ['darwin', 'linux', 'win32'],
    memoryLane: PI_MEMORY_LANE,
    // An exact `byok-profile` selection runs through the BYOK launcher.
    providerProfileBinding: true,
    scopedReaderRpc: true,
    resumeIgnoresWithoutAsking: true,
    usageStepGranularity: 'step',
    capabilities: PI_RUNTIME_CAPABILITIES,
  });

  private readonly agentResources: PiAgentResources;
  private readonly environmentPolicy: RuntimeEnvironmentPolicy;
  private readonly effectiveVersionPolicy: RuntimeVersionPolicy | undefined;

  constructor(private readonly options: PiAdapterOptions = {}) {
    this.environmentPolicy = assertRuntimeEnvironmentPolicy(options.runtimeEnvironment, 'PiAdapterOptions.runtimeEnvironment');
    this.effectiveVersionPolicy = resolveRuntimeVersionPolicy(PI_VERSION_POLICY, options.versionPolicy);
    this.agentResources = parsePiAgentResources({
      agentUserContext: options.agentUserContext === undefined ? 'inherit' : options.agentUserContext,
      extensionPaths: options.agentExtensionPaths === undefined ? [] : options.agentExtensionPaths,
    });
    if (options.packageDir !== undefined && !isAbsolute(options.packageDir)) throw new TypeError('PiAdapterOptions.packageDir must be an absolute path');
    if (options.durableLane !== undefined && typeof options.durableLane !== 'boolean') throw new Error('PiAdapterOptions.durableLane must be boolean; pass replicaRoot through durableContext');
    const profileModes = options.byokLauncher === undefined ? [] : ['byok-profile' as const];
    this.driverDescriptor = freezeRuntimeAdapterDescriptor({
      ...this.driverDescriptor,
      selectionModes: options.durableLane === true ? profileModes : ['device-default', 'adapter-model', ...profileModes],
      ...(options.byokLauncher === undefined ? {} : { defaultModelModes: profileModes }),
      capabilities: {
        ...PI_RUNTIME_CAPABILITIES,
        isolation: {
          ...PI_RUNTIME_CAPABILITIES.isolation!,
          ...(this.agentResources.agentUserContext === 'excluded' ? {} : {
            userInstructions: false, userSkills: false, userHookContext: false,
          }),
        },
      },
      ...(this.effectiveVersionPolicy === undefined ? {} : { versionPolicy: this.effectiveVersionPolicy }),
    });
    if (options.durableLane === true) this.driverDescriptor = freezeRuntimeAdapterDescriptor({ ...this.driverDescriptor, supportsEffort: false, coordinator: undefined, readerResourceFolders: false, memoryLane: undefined, trajectoryEvidence: undefined, scopedReaderRpc: undefined, platforms: ['darwin', 'linux'], capabilities: PI_DURABLE_RUNTIME_CAPABILITIES });
    validatePiByokLauncherConfig(options.byokLauncher);
    if (options.sdkHelperHost !== undefined) resolveSdkReservedHelperBin('pi-rpc', options.sdkHelperHost);
    brandInputPreparationCompiler(this, () => createPiInputPreparationCompiler(resolvePinnedPiRuntimeIdentity()));
  }

  descriptor(): Descriptor {
    const durable = this.options.durableLane === true;
    return descriptorFromDriver(this.driverDescriptor, {
      toolGate: true,
      providerKey: this.options.byokLauncher !== undefined,
      instructions: true,
      fileScope: true,
      readOnly: !durable,
      provider: this.options.byokLauncher !== undefined,
      usagePerRequest: true,
      subscription: false,
      images: !durable,
      skills: !durable,
      search: false,
      prepareInput: !durable,
      onlyWithoutAsking: false,
    });
  }

  async probe(launch: Launch): Promise<Found> {
    return foundFromDetectResult('pi', await this.detect(launch.signal), launch.executable);
  }

  start(launch: Launch, signal?: AbortSignal): Promise<Session> {
    return startDriverSession(this, launch, signal);
  }

  async runtimeEnvironment(): Promise<RuntimeEnvironment> {
    const { env, report } = withPiPackageDir(await buildRuntimeEnvironment(this.environmentPolicy), this.options.packageDir);
    const lanes: RuntimeEnvironmentLaneReport[] = [];
    if (this.options.durableLane !== true) lanes.push(sdkLaneReport('pi-prepared', env, PI_PREPARED_ENV_ALLOW));
    if (this.options.byokLauncher !== undefined) lanes.push({ lane: 'pi-keys-profile', narrowedBy: 'keys-launcher' });
    return { env, report: lanes.length === 0 ? report : { ...report, lanes } };
  }

  /** Reads models available through the native Pi auth store and environment. */
  async listModels(options: RuntimeListModelsOptions = {}): Promise<RuntimeModelCatalog> {
    if (this.options.durableLane === true) return { kind: 'unsupported', reason: 'Durable Pi uses a bound provider profile' };
    const { signal } = options;
    signal?.throwIfAborted();
    const { env } = await this.runtimeEnvironment();
    const helper = resolveSdkReservedHelperBin('pi-rpc', this.options.sdkHelperHost);
    try {
      const { stdout } = await execFileAsync(helper.command, [...helper.args, '--list-models-json'], {
        env: { ...withoutProviderCredentials(env), PI_OFFLINE: '1' }, signal, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      });
      const items: unknown = JSON.parse(stdout);
      if (!Array.isArray(items)) throw new Error('Invalid Pi model catalog');
      const models = items.map((item: unknown) => {
        if (!isPiCatalogRow(item)) throw new Error('Invalid Pi model catalog entry');
        return { id: `${item.provider}/${item.id}`, displayName: item.name, provider: { id: item.provider } };
      });
      return models.length === 0 ? { kind: 'unauthenticated' } : { kind: 'ok', models };
    } catch {
      signal?.throwIfAborted();
      return { kind: 'unsupported', reason: 'Pi model catalog unavailable' };
    }
  }

  /** Pi's directory selectors and provider credentials stay with Pi; its MCP servers never inherit them. */
  projectMcpEnvironment(env: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
    return projectPiMcpEnvironment(env);
  }

  /** A caller abort rethrows its reason, on the packaged and the CLI branch alike. */
  async detect(signal?: AbortSignal): Promise<DriverDetectResult> {
    signal?.throwIfAborted();
    try {
      const env = withoutProviderCredentials((await this.runtimeEnvironment()).env);
      signal?.throwIfAborted();
      const host = this.options.sdkHelperHost;
      if (host !== undefined) {
        // The product bundles Pi at the SDK pin; there is no package to probe.
        // Its asset root must hold the SDK asset manifest. The detect contract
        // carries no reason on `not-found`; a launch states the reason.
        const version = readClientPiRuntimePin();
        if (version === undefined) return { kind: 'not-found' };
        try {
          locateBundledPiAssets({ piPackageDir: this.options.packageDir, executable: host.executable ?? process.execPath, ...(host.entry === undefined ? {} : { entry: host.entry }) });
        } catch {
          return { kind: 'not-found' };
        }
        const floorRefusal = runtimeVersionFloorRefusal(this.effectiveVersionPolicy, version);
        if (floorRefusal !== undefined) return floorRefusal;
        const authPresent = await probePiAuthPresent(env, signal);
        return {
          kind: 'available', version, authPresent,
          ...runtimeVersionDetectionFields(this.effectiveVersionPolicy, version),
        };
      }
      const bin = this.resolveBin();
      const invocation = piInvocation(bin);
      const probe = await probeRuntimeVersion(invocation.command, DETECT_TIMEOUT_MS, env,
        invocation.entry === undefined ? [] : [invocation.entry], signal);
      if (probe.kind !== 'available') return probe;
      const version = probe.stdout.trim() || probe.stderr.trim();
      const floorRefusal = runtimeVersionFloorRefusal(this.effectiveVersionPolicy, version);
      if (floorRefusal !== undefined) return floorRefusal;
      const authPresent = await probePiAuthPresent(env, signal);
      return {
        kind: 'available', version, authPresent,
        // Only a Host resolveBin on the plain pi-rpc lane launches this file;
        // every other lane runs an SDK entry, so it reports no executable.
        ...(this.options.resolveBin !== undefined && this.options.durableLane !== true
          ? runtimeExecutableFields({ source: 'config' }, bin.command)
          : {}),
        ...runtimeVersionDetectionFields(this.effectiveVersionPolicy, version),
      };
    } catch (error) {
      signal?.throwIfAborted();
      return classifyDetectError(error);
    }
  }

  async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    const selection = offerSelection(input.offer.target);
    const profileModelId = selection?.mode === 'byok-profile' ? selection.modelId : undefined;
    if (profileModelId !== undefined && !isProviderProfileModelId(profileModelId)) {
      return { kind: 'reject', code: 'invalid_request', reason: 'invalid provider profile model ID', retryable: false };
    }
    if (this.options.durableLane === true && process.platform === 'win32') return { kind: 'reject', reason: 'durable Pi is unavailable on Windows until parent-death Job Object recovery is validated', retryable: false };
    if (this.options.durableLane === true && selection?.mode !== 'byok-profile') {
      return { kind: 'reject', reason: 'durable Pi requires an ordinary BYOK selection', retryable: false };
    }
    // Fail closed before spawning: pi registers one tool per observed MCP tool.
    const admittedTools = piMcpToolNames(input.mcpServers, input.mcpToolsetTools);
    if (!admittedTools.ok) {
      return {
        kind: 'reject',
        reason: `pi adapter cannot register projected MCP toolset tools: ${admittedTools.reason}`,
        retryable: false,
      };
    }

    const { effort } = input.offer;
    if (input.offer.target.lane === 'harness' && (input.offer.target.harnessId !== 'pi'
      || (selection?.mode !== 'byok-profile' && selection?.mode !== 'device-default' && selection?.mode !== 'adapter-model'))) {
      return { kind: 'reject', reason: 'Pi does not support the requested selection', retryable: false };
    }
    const modelId = selection?.mode === 'adapter-model' ? selection.modelId : undefined;
    let nativeModel: { provider: string; id: string } | undefined;
    if (selection?.mode === 'adapter-model') {
      if (modelId === undefined || modelId.trim() === '') {
        return { kind: 'reject', code: 'invalid_request', reason: 'Pi requires a model ID in provider/id form', retryable: false };
      }
      const slash = modelId.indexOf('/');
      if (slash < 1 || slash === modelId.length - 1) {
        return { kind: 'reject', code: 'model_unavailable', reason: 'The requested Pi model is absent from its catalog', retryable: false };
      }
      const catalog = await this.listModels({ signal: input.signal });
      const match = catalog.kind === 'ok' ? catalog.models.find(model => model.id === modelId) : undefined;
      if (match?.provider?.id !== modelId.slice(0, slash)) {
        return { kind: 'reject', code: 'model_unavailable', reason: 'The requested Pi model is absent from its catalog', retryable: false };
      }
      nativeModel = { provider: match.provider.id, id: modelId.slice(slash + 1) };
    }
    const admittedMode = selection?.mode;
    const providerProfile = selection?.mode !== 'byok-profile' ? undefined : Object.freeze({
      ...selection.providerProfile,
      requiredCapabilities: Object.freeze([...selection.providerProfile.requiredCapabilities]),
    });
    let launcherArgs: string[] | undefined;
    if (providerProfile !== undefined) {
      const launcher = this.options.byokLauncher;
      if (launcher === undefined) {
        return { kind: 'reject', reason: 'pi BYOK selection requires a configured credential-custody launcher', retryable: false };
      }
      try {
        const binding = { ...providerProfile, requiredCapabilities: [...providerProfile.requiredCapabilities] };
        if (this.options.validateProviderProfileBinding !== undefined) {
          await this.options.validateProviderProfileBinding(binding, launcher, ...(profileModelId === undefined ? [] : [profileModelId]));
        } else {
          await validateProviderProfileBindingWithLauncher(binding, launcher, profileModelId);
        }
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === PI_PROVIDER_MODEL_UNAVAILABLE_EXIT) {
          return { kind: 'reject', code: 'model_unavailable', reason: PI_MODEL_UNAVAILABLE_REASON, retryable: false };
        }
        return { kind: 'reject', reason: `provider profile admission failed: ${errorMessage(error)}`, retryable: false };
      }
      launcherArgs = buildPiByokLauncherArgs(launcher, providerProfile, profileModelId);
    }

    let boundRuntime: PiRuntimeLaunchResources | undefined;
    let sessionLease: PiSessionRetentionLease | undefined;
    const sessionDir = providerProfile === undefined || this.options.durableLane === true ? undefined : this.options.byokLauncher!.sessionDir;
    const acquireSessionLease = async (sessionRef: string) => {
      if (sessionDir === undefined) return undefined;
      if (sessionLease !== undefined) throw authorityFailure('Pi operation already owns a session retention lease');
      sessionLease = await acquirePiSessionRetention(sessionDir, sessionRef);
      return sessionLease;
    };
    return {
      kind: 'prepared',
      operation: {
        acquireSessionLease,
        resolveRuntimeLaunch: async (resources) => {
          if (boundRuntime !== undefined) throw authorityFailure('runtime launch resources were already resolved');
          if (this.options.durableLane === true && resources.kind === 'prepared') throw authorityFailure('durable Pi does not admit the prepared lane');
          const kind = this.options.durableLane === true ? 'pi-durable' : resources.kind === 'prepared' ? 'pi-prepared' : 'pi-rpc';
          boundRuntime = await resolvePiRuntimeLaunch({
            ...resources, sessionCwd: resources.cwd, kind,
            // The launch env may not come from runtimeEnvironment(); packageDir stays the one asset root.
            env: withPiPackageDirEnv(resources.env, this.options.packageDir),
            resolveInvocation: () => {
              const host = this.options.sdkHelperHost;
              if (host !== undefined) {
                const helper = resolveSdkReservedHelperBin(kind, host);
                try {
                  locateBundledPiAssets({ piPackageDir: this.options.packageDir, executable: helper.command, ...(host.entry === undefined ? {} : { entry: host.entry }) });
                } catch (error) {
                  throw authorityFailure(error instanceof Error ? error.message : String(error), error);
                }
                return { command: helper.command, ...(host.entry === undefined ? {} : { entry: host.entry }),
                  fixedArgs: [BYOK_SDK_HELPER_SUBCOMMAND, kind] };
              }
              // Resolve the installed Pi package before choosing the SDK entry.
              const bin = this.resolveBin();
              if (kind === 'pi-durable') return { command: process.execPath, entry: resolveSdkReservedHelperBin('pi-durable').args[0]! };
              if (kind === 'pi-prepared') return { command: process.execPath, entry: preparedPiLaunchBin() };
              return this.options.resolveBin === undefined
                ? { command: process.execPath, entry: resolveSdkReservedHelperBin('pi-rpc').args[0]! }
                : piInvocation(bin);
            },
            ...(providerProfile !== undefined
              ? { keysSessionDir: this.options.byokLauncher!.sessionDir } : {}),
          });
          return boundRuntime;
        },
        start: async (input: RuntimeOperationStartInput): Promise<DriverSession> => {
          let startInput = input;
          const runtimeLaunch = boundRuntime;
          if (runtimeLaunch === undefined || startInput.runtimeLaunch !== runtimeLaunch) throw authorityFailure('Pi start requires its resolved runtime launch');
          if (runtimeLaunch.scratch !== startInput.scratch) throw authorityFailure('Pi start scratch differs from runtime launch');
          if (runtimeLaunch.kind !== (this.options.durableLane === true ? 'pi-durable' : startInput.kind === 'prepared' ? 'pi-prepared' : 'pi-rpc')) throw authorityFailure('Pi start lane differs from runtime launch');
          if (runtimeLaunch.sessionCwd !== startInput.manifest.cwd) throw authorityFailure('Pi runtime session cwd differs from manifest');
          const resources = startInput.manifest.agentRef === undefined ? INHERITED_PI_AGENT_RESOURCES : this.agentResources;
          if ((resources.agentUserContext === 'excluded' || resources.extensionPaths.length > 0 || startInput.skills?.length) && runtimeLaunch.kind !== 'pi-rpc') {
            throw authorityFailure('Pi Agent resources are supported only by the ordinary RPC lane');
          }
          parsePiMcpEnvironment(startInput.mcpEnv);
          const mcpEnv = startInput.mcpEnv!; // Preserve the daemon admission object through serialization.
          const manifestSelection = startInput.manifest.selection;
          const sameSelection = manifestSelection?.mode === admittedMode && (admittedMode === 'byok-profile'
            ? samePiProfile(manifestSelection, providerProfile, profileModelId)
            : admittedMode !== 'adapter-model' || (manifestSelection?.mode === 'adapter-model' && manifestSelection.modelId === modelId));
          if (!sameSelection || startInput.manifest.effort !== effort) {
            throw new RuntimeExecutionFailure({
              phase: 'start', retry: 'non-retryable',
              reason: 'prepared pi operation received a manifest with different runtime selection',
            });
          }
          const manifestCwd = startInput.manifest.cwd;
          if (manifestCwd === undefined) {
            throw new RuntimeExecutionFailure({
              phase: 'start', retry: 'non-retryable',
              reason: 'prepared pi operation received a manifest without a sealed cwd',
            });
          }
          const startTools = piMcpToolNames(startInput.mcpServers, startInput.mcpToolsetTools);
          if (!startTools.ok || startTools.names !== admittedTools.names) {
            throw new RuntimeExecutionFailure({
              phase: 'start', retry: 'non-retryable',
              reason: 'prepared pi operation received different MCP toolset tool authority than it was admitted with',
            });
          }
          if (effort !== undefined && (runtimeLaunch.kind !== 'pi-rpc' || !(
            (await import('@earendil-works/pi-ai/providers/model-schema')).MODEL_THINKING_LEVELS as readonly string[]
          ).includes(effort))) {
            throw new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable',
              reason: 'pi cannot apply the requested effort on this execution lane', failure: { class: 'invalid_request' } });
          }
          // The prepared lane has only MCP tools, a read-only turn has no tool that
          // writes, and the memory lane is limited to the memory files.
          const commandsRefused = startInput.kind === 'instruction' && startInput.toolAuthorization === undefined
            && startInput.withoutAsking !== true && startInput.disableNativeWriteTools !== true && startInput.memoryLane === undefined;
          if (commandsRefused) {
            const toolAuthorization = await createPiUnattendedGate({
              cwd: manifestCwd,
              sharedFolders: startInput.resourceFolders ?? [],
              env: runtimeLaunch.env,
            }).catch((cause: unknown) => { throw authorityFailure('Pi cannot check its working folder or a shared folder', cause); });
            startInput = { ...startInput, toolAuthorization };
          }
          if (this.options.durableLane === true) {
            if (startInput.kind !== 'instruction' || launcherArgs === undefined || this.options.byokLauncher === undefined) throw authorityFailure('durable Pi requires ordinary custody launch');
            requireImageInput(startInput.images, false);
            if (startInput.durableContext === undefined) throw authorityFailure('durable Pi requires replica and journal context');
            return await startDurablePi({ input: startInput, runtimeLaunch, replicaRoot: startInput.durableContext.replicaRoot,
              launcher: this.options.byokLauncher, launcherArgs, nativeAssetRoot: this.options.nativeAssetRoot, spawnFn: this.options.spawnFn });
          }
          if (startInput.kind === 'prepared') {
            const preparedModel = startInput.preparation.expected.model;
            if ((nativeModel !== undefined && (preparedModel.provider !== nativeModel.provider || preparedModel.id !== nativeModel.id))
              || (profileModelId !== undefined && preparedModel.id !== profileModelId)) {
              throw new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' },
                reason: `the prepared Pi model differs from the admitted ${admittedMode} selection` });
            }
            return await startPreparedPiOperation({
              runtimeLaunch,
              scratch: startInput.scratch,
              mcpEnv,
              preparation: startInput.preparation,
              manifest: startInput.manifest,
              manifestCwd,
              manifestSelection,
              env: startInput.env,
              ...(launcherArgs === undefined ? {} : {
                launcher: Object.freeze({
                  command: this.options.byokLauncher!.command,
                  args: Object.freeze([...(this.options.byokLauncher!.args ?? [])]),
                  profileArgs: Object.freeze([...launcherArgs]),
                }),
              }),
              ...(startInput.mcpServers === undefined ? {} : { mcpServers: startInput.mcpServers }),
              ...(startInput.mcpToolsetTools === undefined ? {} : { mcpToolsetTools: startInput.mcpToolsetTools }),
              ...(startInput.toolAuthorization === undefined ? {} : { toolAuthorization: startInput.toolAuthorization }),
              nativeAssetRoot: this.options.nativeAssetRoot,
              ...(this.options.spawnFn === undefined ? {} : { spawnFn: this.options.spawnFn }),
              ...(startInput.signal === undefined ? {} : { signal: startInput.signal }),
            });
          }
          return await startPiRpcOperation({
            startInput,
            commandsRefused,
            runtimeLaunch,
            resources,
            mcpEnv,
            manifestSelection,
            nativeModel,
            effort,
            byokLauncher: this.options.byokLauncher,
            launcherArgs,
            sessionDir,
            getSessionLease: () => sessionLease,
            acquireSessionLease,
            nativeAssetRoot: this.options.nativeAssetRoot,
            spawnFn: this.options.spawnFn,
          });
        },
      },
    };
  }

  private resolveBin(): ResolvedBin {
    return (this.options.resolveBin ?? resolvePiBin)();
  }
}
