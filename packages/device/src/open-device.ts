import path from 'node:path';
import {
  attemptId as parseAttemptId,
  installationId as parseInstallationId,
  type AttemptId,
  type InstallationId,
} from '@byok-sdk/kernel';
import type { KeyStore } from '@byok-sdk/platform';
import type { SdkHelperHostConfig, ServiceEnvironmentStatus } from '@byok-sdk/platform';
import type {
  CodexSandboxSetting,
  DaemonRuntimesConfig,
  HostMcpToolRule,
  HostReservedToolsetConfig,
  InputPreparationAuthorityResolver,
  InputPreparationCounterAdapter,
  InputPreparationLimitsPolicyV1,
  McpToolsetConfig,
  McpToolsetConnectionResolver,
  McpToolsetRegistryStatus,
  McpToolsetReloadReceipt,
  NativeArtifactHost,
  PiByokLauncherConfig,
  RuntimeEnvironmentPolicy,
  RuntimeObservation,
  SkillRegistryStatus,
  SkillReloadReceipt,
  SkillSource,
  ToolAuthorizationPolicy,
  ToolAuthorizationVerdict,
} from '@byok-sdk/runtime';
import type { AgentEgressPolicy, AgentHomeAccess, AgentRef, RuntimeId } from '@byok-sdk/wire';
import type { RuntimeAccounts } from './accounts/runtime-accounts.js';
import { TaskAdmission, bindTaskAdmissionRuntimes } from './admission.js';
import type { AgentHomeExecutionStatus, AgentHomeProjection } from './agent-home.js';
import { Assertions } from './assertions.js';
import { Blobs, type Download } from './blobs.js';
import { Connection, HaltError, haltFromReason } from './connection.js';
import type { AgentContentReadRoot } from './daemon/agent-content-read.js';
import type { AgentEgressStatus } from './daemon/agent-egress-policy.js';
import type { LocalToolApprovalPolicy } from './daemon/approvals.js';
import { assertDaemonConfigValid } from './daemon/config-schema/errors.js';
import type { DaemonEffectiveConfig } from './daemon/config-schema/effective.js';
import type { ControlStorageStatus } from './daemon/control-protocol.js';
import {
  buildDaemonWithAdapters,
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from './daemon/create-daemon.js';
import { DaemonHaltError, type DaemonLifecycle } from './daemon/daemon-lifecycle.js';
import type { OperationalHealthSnapshot } from './daemon/operational-health.js';
import type { OutboundStatus } from './daemon/outbound-settlement.js';
import type { ProgressBatcherOptions } from './daemon/progress-batcher.js';
import type { StuckStartupRecord } from './daemon/startup-ownership.js';
import { driverAdapterFromRuntime } from './daemon/driver-adapter.js';
import { createDeviceCredentialStore } from './daemon/device-credential-provider.js';
import type {
  DeviceCredentialBackend,
  DeviceCredentialConfig,
} from './daemon/device-credential-store.js';
import type { LocalTaskJournal } from './daemon/journal/journal.js';
import type { StorageConfig } from './daemon/retention/config.js';
import type { RetentionTimers } from './daemon/retention/sweeper.js';
import type { DaemonEventListener } from './daemon/observer.js';
import type { DaemonTaskMcpObservations } from './daemon/task-mcp-observations.js';
import type { DaemonTaskSettlement } from './daemon/task-settlement.js';
import { Executions } from './executions.js';
import { Gateway, RemoteMcpStore } from './gateway.js';
import { DeviceRoot, Homes, borrowDeviceRootOwnerLease } from './homes.js';
import { Identity, syncIdentityFromStore, type Settings } from './identity.js';
import { InMemoryProfileStore, Profiles, type ProfileStore, type Receipts } from './profiles.js';
import { Providers } from './providers.js';
import type { ProviderProfileStore } from './profile-store.js';
import type { ModelProviderSecretName } from './provider-credential-store.js';
import type { LocalAgentReleaseIdentity } from './release-identity.js';
import { Runtimes, type Candidate } from './runtimes.js';
import { Skills } from './skills.js';
import { SqliteProviderProfileStore } from './sqlite-profile-store.js';
import { TaskOutbox, Tasks } from './tasks.js';
import { Toolsets } from './toolsets.js';

/** Server surface accepted by {@link OpenedDevice.pairEmbedded}. */
export interface EmbeddedPairingServer {
  readonly pairing: { createPairingCode(input: { productId: string }): Promise<{ readonly code: string }> };
  readonly machines: { list(): Promise<readonly { readonly deviceId: string }[]> };
}

/** Context passed to {@link OfferOptions.authorizeMcpToolCall} before each loopback MCP `tools/call`. */
export interface McpToolCallContext {
  readonly attempt: AttemptId;
  readonly agentRef: AgentRef;
  readonly server: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}

/** Live per-call Host authorization hook invoked before every loopback MCP `tools/call`. */
export type McpToolAuthorizer = (
  call: McpToolCallContext,
) => ToolAuthorizationVerdict | undefined | Promise<ToolAuthorizationVerdict | undefined>;

/** Local per-offer settings frozen before a runtime starts. Never accepted from the wire. */
export interface OfferOptions {
  readonly resourceFolders?: readonly { readonly path: string; readonly access: 'read' | 'write' }[];
  readonly mcpToolRules?: readonly HostMcpToolRule[];
  readonly authorizeMcpToolCall?: McpToolAuthorizer;
  readonly cloudflareCli?: { readonly binDir: string; readonly skillId: string; readonly skillDir: string };
  readonly nativeArtifacts?: NativeArtifactHost;
}

export interface DeviceBranding {
  readonly displayName?: string;
  readonly supportUrl?: string;
  readonly accent?: string;
}

export interface AgentContentReadSurfaceConfig {
  readonly root: AgentContentReadRoot;
  readonly maxTextBytes: number;
  readonly textMimeTypes: readonly string[];
  readonly sensitiveNames?: readonly string[];
}

export interface AgentContentReadConfig {
  readonly workspace?: AgentContentReadSurfaceConfig;
  readonly transcript?: AgentContentReadSurfaceConfig;
  readonly artifact?: AgentContentReadSurfaceConfig;
  readonly runtimeAllowlistedRoots?: readonly string[];
}

export interface DeviceEgressConfig {
  readonly policy?: AgentEgressPolicy;
  readonly contentRead?: AgentContentReadConfig;
}

export interface DeviceAssertionConfig {
  readonly audiences: string[];
  readonly ttlMs?: number;
}

export interface PresenceConfig {
  readonly intervalMs?: number;
  readonly ttlMs?: number;
  readonly minimumIntervalMs?: number;
}

export interface InputPreparationEngineConfig {
  readonly limits: InputPreparationLimitsPolicyV1;
  readonly authorityResolver: InputPreparationAuthorityResolver;
  readonly counter?: InputPreparationCounterAdapter;
}

export interface DeviceStatus {
  readonly environment: ServiceEnvironmentStatus;
  readonly environmentResolvedAt?: string;
  readonly runtimes: RuntimeObservation[];
  readonly runWithoutAsking: boolean;
  readonly storage: ControlStorageStatus;
  readonly localAgentRelease: Readonly<LocalAgentReleaseIdentity>;
  readonly paired: boolean;
  readonly lifecycle: DaemonLifecycle;
  readonly installation?: InstallationId;
  readonly activeTaskCount: number;
  readonly pendingTerminalCommits: number;
  readonly branding?: DeviceBranding;
  readonly operationalHealth: OperationalHealthSnapshot;
  readonly toolsets: McpToolsetRegistryStatus;
  readonly skills: SkillRegistryStatus;
  readonly egress: AgentEgressStatus;
  readonly outbound: OutboundStatus;
  readonly agentHomeExecution: AgentHomeExecutionStatus;
  readonly agentMemoryMcp: 'admitted' | 'off' | 'unavailable';
  readonly stuckStartups?: readonly StuckStartupRecord[];
  readonly config: DaemonEffectiveConfig;
}

/**
 * Engine options for the journal, mailbox, approvals, control socket, and
 * transport owned by {@link openDevice}. Replaces the legacy public `DaemonConfig`.
 */
export interface DeviceEngineOptions {
  readonly productId: string;
  readonly productName: string;
  readonly localAgentRelease: LocalAgentReleaseIdentity;
  readonly serverUrl: string;
  readonly storeDir?: string;
  readonly deviceName?: string;
  readonly branding?: DeviceBranding;
  readonly serviceEnrollment?: { readonly enabled: true };
  readonly dangerouslyAllowInsecureRemote?: boolean;
  readonly authRequestDeadlineMs?: number;
  readonly agentHome?: {
    hostStorageRoot: string;
    projection?: AgentHomeProjection;
  };
  readonly agentEgress?: DeviceEgressConfig;
  readonly toolAuthorization?: ToolAuthorizationPolicy;
  readonly runWithoutAsking?: boolean | (() => boolean);
  readonly localToolApproval?: LocalToolApprovalPolicy;
  readonly deviceCredentials?: DeviceCredentialConfig;
  readonly storage?: StorageConfig;
  readonly nativeAssetRoot?: string;
  readonly nativeSessions?: boolean;
  readonly agentMemoryMcp?: 'auto' | 'off';
  readonly agentMemoryHelperAssetRoot?: string;
  readonly sdkHelperHost?: SdkHelperHostConfig;
  readonly piByokLauncher?: PiByokLauncherConfig;
  readonly codexSandbox?: CodexSandboxSetting;
  readonly runtimeInstallRoot?: string;
  readonly runtimeEnvironment?: RuntimeEnvironmentPolicy;
  readonly runtimes?: DaemonRuntimesConfig;
  readonly runtimePreference?: RuntimeId[];
  readonly mcpToolsets?: Record<string, McpToolsetConfig>;
  readonly resolveMcpConnection?: McpToolsetConnectionResolver;
  readonly hostReservedToolsets?: Record<string, HostReservedToolsetConfig>;
  readonly readerToolsetDefaults?: readonly string[];
  readonly skills?: Record<string, SkillSource>;
  readonly maxTaskOutputBytes?: number;
  readonly maxInlineEventBytes?: number;
  readonly artifactLimits?: { maxFileBytes: number; maxTaskBytes: number };
  readonly startupTimeoutMs?: number;
  readonly progressBatch?: ProgressBatcherOptions;
  readonly shutdownGraceMs?: number;
  readonly presence?: PresenceConfig;
  readonly deviceAssertion?: DeviceAssertionConfig;
  readonly inputPreparation?: InputPreparationEngineConfig;
  readonly machineId?: () => Promise<string | undefined>;
  readonly maxConcurrentReaderAttemptsPerAgentHome?: number;
  readonly maxConcurrentTasks?: number;
  readonly defaultMaxDurationMs?: number;
  readonly runtimeAllowlist?: string[];
  readonly resolveOfferOptions?: (offer: {
    readonly attempt: AttemptId;
    readonly agentRef: AgentRef;
    readonly homeAccess?: AgentHomeAccess;
  }) => OfferOptions | undefined;
}

/** Optional engine dependency overrides for {@link openDevice}. Replaces public `DaemonOverrides`. */
export interface DeviceEngineOverrides {
  readonly deviceCredentials?: DeviceCredentialBackend;
  readonly retention?: { clock?: () => Date; timers?: RetentionTimers; freeBytesProvider?: () => Promise<number> };
  readonly executionRecoveryFault?: (step: 'terminal:before-send' | 'terminal:queued' | 'outbound:before-post' | 'outbound:after-ack') => void;
  readonly approvalTimeoutMs?: number;
  readonly shutdown?: {
    readonly taskInterruptTimeoutMs?: number;
    readonly outboxDrainTimeoutMs?: number;
  };
  readonly longPoll?: {
    readonly retryDelayMs?: number;
    readonly idleDelayMs?: number;
  };
  readonly journal?: LocalTaskJournal;
}

export interface OpenDeviceOptions {
  /** Storage root directory locked by `DeviceRoot` (absolute path). */
  readonly rootPath: string;
  /** Pairing and Host identity settings. */
  readonly settings: Settings;
  /** Configured runtime candidates supplied by the caller (`device` never imports `worker`). */
  readonly runtimes: readonly Candidate[];
  /** Provider credential store (required; no silent in-memory fallback). */
  readonly providerSecrets: KeyStore<ModelProviderSecretName>;
  /** Engine options for the journal, approvals, control socket, and transport. */
  readonly engine: DeviceEngineOptions;
  readonly engineOverrides?: DeviceEngineOverrides;
  readonly credentials?: DeviceCredentialBackend;
  readonly profileStore?: ProviderProfileStore;
  readonly agentProfileStore?: ProfileStore;
  readonly receipts?: Receipts;
  readonly assertionAudiences?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly hostApproves?: boolean;
  readonly blobs?: Download;
  readonly gateway?: Gateway;
  readonly toolsets?: Toolsets;
  readonly skills?: Skills;
  readonly remoteMcpStore?: RemoteMcpStore;
  readonly dangerouslyAllowInsecureRemote?: boolean;
}

export interface OpenedDevice {
  readonly root: DeviceRoot;
  readonly homes: Homes;
  readonly identity: Identity;
  readonly providers: Providers;
  readonly runtimes: Runtimes;
  readonly profiles: Profiles;
  readonly assertions: Assertions;
  readonly connection: Connection;
  readonly outbox: TaskOutbox;
  readonly tasks: Tasks;
  readonly admission: TaskAdmission;
  readonly executions: Executions;
  readonly accounts: RuntimeAccounts;
  readonly gateway: Gateway | undefined;
  readonly toolsets: Toolsets | undefined;
  readonly skills: Skills | undefined;
  readonly installation: InstallationId | undefined;
  pair(code: string, options?: { readonly verificationSecret?: string; readonly replaceOtherStore?: boolean }): Promise<{ readonly installation: InstallationId }>;
  pairEmbedded(server: EmbeddedPairingServer): Promise<{ readonly installation: InstallationId }>;
  unpair(): Promise<void>;
  start(): Promise<void>;
  whenOpen(options: { readonly signal: AbortSignal }): Promise<void>;
  whenTaskSettled(attempt: AttemptId, options?: { readonly signal?: AbortSignal }): Promise<DaemonTaskSettlement>;
  readTaskMcpObservations(attempt: AttemptId): DaemonTaskMcpObservations;
  waitForTaskMcpObservations(attempt: AttemptId, afterRevision: number, signal: AbortSignal): Promise<void>;
  pinReaderSessions(agentRef: AgentRef, sessionRefs: readonly string[]): void;
  requestToolAuthorization(
    attempt: AttemptId,
    summary: string,
    signal: AbortSignal,
  ): Promise<{ readonly approved: boolean; readonly reason?: string }>;
  status(): DeviceStatus;
  reloadMcpToolsets(
    mcpToolsets: Record<string, McpToolsetConfig> | undefined,
    expectedRevision: string,
  ): McpToolsetReloadReceipt;
  reloadSkills(
    skills: Record<string, SkillSource> | undefined,
    expectedRevision: string,
  ): SkillReloadReceipt;
  subscribe(listener: DaemonEventListener): () => void;
  close(): Promise<void>;
}

/**
 * Opens a device in the single safe order (`#3610`):
 * 1. Lock the storage root (`DeviceRoot.open`) so no second device runs.
 * 2. Prove previous worker process groups ended (`DeviceRoot.recover`) -> `Homes`.
 * 3. Open `Identity`, `Providers`, `Runtimes`, `Profiles`, `Assertions`, `Gateway`/`Toolsets`/`Skills`.
 * 4. Open the journal-backed execution engine, `Connection`, `TaskOutbox`, `Tasks`, `TaskAdmission`, and `Executions`.
 *
 * Closing unwinds in reverse order and releases the root lock cleanly.
 * `device` never imports `worker`: the caller supplies `runtimes`.
 */
export async function openDevice(options: OpenDeviceOptions): Promise<OpenedDevice> {
  return openDeviceWithEngine(options);
}

/** Internal seam for testing `openDevice` orchestration with a scripted engine. */
export async function openDeviceWithEngine(
  options: OpenDeviceOptions,
  createEngine?: (config: DeviceEngineOptions, overrides: DeviceEngineOverrides) => Daemon,
): Promise<OpenedDevice> {
  // Validate engine config before opening DeviceRoot so refused config leaves rootPath absent.
  if (createEngine === undefined) {
    assertDaemonConfigValid(options.engine);
  }
  // Lock rootPath first so no second device runs against the same storage root.
  const root = await DeviceRoot.open(options.rootPath);
  let homes: Homes | undefined;
  let providers: Providers | undefined;
  let identity: Identity | undefined;
  let engine: Daemon | undefined;
  let ownedProfileStore = false;

  try {
    homes = await root.recover();
    const sharedOwnerLease = borrowDeviceRootOwnerLease(root);
    const engineAdapters = options.runtimes.map((candidate) => driverAdapterFromRuntime(candidate.runtime));
    const buildEngine = createEngine ?? ((config, overrides) => {
      // `codexSandbox`, `runtimeEnvironment`, and `runtimes` configure runtime construction
      // (`createRuntimes`/`buildRuntimes`) and are rejected by the injected-adapter engine.
      const { codexSandbox: _cs, runtimeEnvironment: _re, runtimes: _rt, resolveOfferOptions, ...engineConfig } = config;
      const adaptedResolveOfferOptions: DaemonConfig['resolveOfferOptions'] = resolveOfferOptions === undefined
        ? undefined
        : (offer) => {
          const resolved = resolveOfferOptions({
            attempt: parseAttemptId(offer.taskId),
            agentRef: offer.agentRef,
            ...(offer.homeAccess === undefined ? {} : { homeAccess: offer.homeAccess }),
          });
          if (resolved === undefined) return undefined;
          const { authorizeMcpToolCall, ...rest } = resolved;
          return {
            ...rest,
            ...(authorizeMcpToolCall === undefined
              ? {}
              : {
                authorizeMcpToolCall: (call) => authorizeMcpToolCall({
                  attempt: parseAttemptId(call.taskId),
                  agentRef: call.agentRef,
                  server: call.server,
                  tool: call.tool,
                  arguments: call.arguments,
                  signal: call.signal,
                }),
              }),
          };
        };
      return buildDaemonWithAdapters(
        {
          ...engineConfig,
          ...(adaptedResolveOfferOptions === undefined ? {} : { resolveOfferOptions: adaptedResolveOfferOptions }),
        } as DaemonConfig,
        engineAdapters,
        overrides as DaemonOverrides,
        undefined,
        sharedOwnerLease,
      );
    });
    const credentials = options.credentials
      ?? options.engineOverrides?.deviceCredentials
      ?? createDeviceCredentialStore({
        productId: options.settings.productId,
        storeDir: root.path,
        ...(options.engine.deviceCredentials === undefined ? {} : { deviceCredentials: options.engine.deviceCredentials }),
        ...(options.engine.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: options.engine.nativeAssetRoot }),
      });
    identity = await Identity.open(root, options.settings, credentials, {
      dangerouslyAllowInsecureRemote: options.dangerouslyAllowInsecureRemote,
    });
    const profileStore = options.profileStore ?? (() => {
      ownedProfileStore = true;
      return new SqliteProviderProfileStore({ path: path.join(root.path, 'provider-profiles.sqlite') });
    })();
    providers = Providers.open(root, {
      profileStore,
      secretStore: options.providerSecrets,
    });
    const runtimes = Runtimes.new(options.runtimes, providers);
    const profiles = new Profiles(
      options.agentProfileStore ?? new InMemoryProfileStore(),
      options.receipts ?? { complete: async () => {} },
      { homeManager: homes.manager },
    );
    const assertions = new Assertions(identity, options.assertionAudiences ?? []);
    const outbox = new TaskOutbox(profiles);
    const blobs: Download = options.blobs ?? {
      fetch: async () => {
        throw new Error('Blob download is not configured on openDevice');
      },
    };
    const admission = new TaskAdmission({
      runtimes,
      env: options.env ?? {},
      hostApproves: options.hostApproves ?? false,
      blobs,
      outbox,
      ...(options.toolsets === undefined ? {} : { toolsets: options.toolsets }),
      ...(options.skills === undefined ? {} : { skills: options.skills }),
    });

    const engineOverrides: DeviceEngineOverrides =
      options.engineOverrides?.deviceCredentials === undefined
      && options.engine.deviceCredentials === undefined
      && options.credentials !== undefined
        ? { ...options.engineOverrides, deviceCredentials: options.credentials }
        : (options.engineOverrides ?? {});
    engine = buildEngine(options.engine, engineOverrides);
    const activeEngine = engine;
    const currentRuntimes = () => runtimes.withConsent(activeEngine.status().runWithoutAsking ? 'everybody' : 'nobody');
    bindTaskAdmissionRuntimes(admission, currentRuntimes);
    const troubleListeners = new Set<(message: string) => void>();
    activeEngine.subscribe((event) => {
      if (event.kind === 'lifecycle' && event.lifecycle.phase === 'halted') {
        for (const listener of troubleListeners) listener(event.lifecycle.reason);
      }
    });

    const connection = Connection.open({
      lifecycle: () => activeEngine.status().lifecycle,
      start: () => activeEngine.start(),
      whenOpen: (opts) => activeEngine.whenOpen(opts),
      stop: () => activeEngine.stop(),
      onTrouble: (listener) => {
        troubleListeners.add(listener);
        return () => { troubleListeners.delete(listener); };
      },
    });
    const tasks = new Tasks(outbox, {
      tasks: () => activeEngine.tasks(),
      subscribe: (listener) => activeEngine.subscribe(listener as Parameters<Daemon['subscribe']>[0]),
    });
    const executions = new Executions({
      approve: (id, opts) => activeEngine.approve(id, opts),
      reject: (id, opts) => activeEngine.reject(id, opts),
      requestMcpApproval: (id, summary, signal) => activeEngine.requestToolAuthorization(id, summary, signal),
      whenTaskSettled: (id, opts) => activeEngine.whenTaskSettled(id, opts),
      readTaskMcpObservations: (id) => activeEngine.readTaskMcpObservations(id),
      waitForTaskMcpObservations: (id, rev, signal) => activeEngine.waitForTaskMcpObservations(id, rev, signal),
    });

    const currentInstallation = (): InstallationId | undefined => {
      const id = activeEngine.status().deviceId ?? identity?.installation()?.deviceId;
      return id === undefined ? undefined : parseInstallationId(id);
    };

    const activeIdentity = identity;
    const activeProviders = providers;
    const activeHomes = homes;
    let closed = false;

    return {
      root,
      homes: activeHomes,
      identity: activeIdentity,
      providers: activeProviders,
      get runtimes() {
        return currentRuntimes();
      },
      profiles,
      assertions,
      connection,
      outbox,
      tasks,
      admission,
      executions,
      accounts: activeEngine.accounts,
      gateway: options.gateway,
      toolsets: options.toolsets,
      skills: options.skills,
      get installation() {
        return currentInstallation();
      },
      async pair(code, pairOptions) {
        const enrolled = await activeEngine.pair(code, pairOptions);
        await syncIdentityFromStore(activeIdentity);
        return { installation: parseInstallationId(enrolled.deviceId) };
      },
      async pairEmbedded(server) {
        const enrolled = await activeEngine.pairEmbedded(server);
        await syncIdentityFromStore(activeIdentity);
        return { installation: parseInstallationId(enrolled.deviceId) };
      },
      async unpair() {
        await activeEngine.unpair();
        await syncIdentityFromStore(activeIdentity);
      },
      start: async () => {
        try {
          await connection.start();
        } catch (error) {
          if (error instanceof DaemonHaltError) {
            throw new HaltError(haltFromReason(error.reason, error.message), error.reason, error.message, { cause: error });
          }
          throw error;
        }
      },
      whenOpen: async (opts) => {
        try {
          await connection.whenOpen(opts);
        } catch (error) {
          if (error instanceof DaemonHaltError) {
            throw new HaltError(haltFromReason(error.reason, error.message), error.reason, error.message, { cause: error });
          }
          throw error;
        }
      },
      whenTaskSettled: (attempt, opts) => executions.whenTaskSettled(parseAttemptId(attempt), opts),
      readTaskMcpObservations: (attempt) => executions.readTaskMcpObservations(parseAttemptId(attempt)),
      waitForTaskMcpObservations: (attempt, afterRevision, signal) =>
        executions.waitForTaskMcpObservations(parseAttemptId(attempt), afterRevision, signal),
      pinReaderSessions: (agentRef, sessionRefs) => activeEngine.pinReaderSessions(agentRef, sessionRefs),
      requestToolAuthorization: (attempt, summary, signal) =>
        executions.requestMcpApproval(parseAttemptId(attempt), summary, signal),
      status: (): DeviceStatus => {
        const { deviceId, ...rest } = activeEngine.status();
        return {
          ...rest,
          ...(deviceId === undefined ? {} : { installation: parseInstallationId(deviceId) }),
        };
      },
      reloadMcpToolsets: (mcpToolsets, expectedRevision) =>
        activeEngine.reloadMcpToolsets(mcpToolsets, expectedRevision),
      reloadSkills: (skills, expectedRevision) =>
        activeEngine.reloadSkills(skills, expectedRevision),
      subscribe: (listener) => activeEngine.subscribe(listener),
      async close() {
        if (closed) return;
        closed = true;
        await connection.stop().catch(() => {});
        await options.gateway?.close().catch(() => {});
        await activeIdentity.stop().catch(() => {});
        if (ownedProfileStore) {
          await activeProviders.close().catch(() => {});
        }
        await activeHomes.close().catch(() => {});
      },
    };
  } catch (error) {
    await engine?.stop().catch(() => {});
    await identity?.stop().catch(() => {});
    if (ownedProfileStore) {
      await providers?.close().catch(() => {});
    }
    await homes?.close().catch(() => {});
    await root.close().catch(() => {});
    throw error;
  }
}

export { Blobs };
