import {
  DeviceStore,
  type DeviceEngineOptions,
  type DeviceEngineOverrides,
  type ModelProviderSecretName,
  type OpenedDevice,
  openDevice,
} from '@byok-sdk/device';
import {
  assertDaemonConfigValid,
  buildDaemonWithAdapters,
  createDaemonWithAdapters,
  driverAdapterFromBrain,
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from '@byok-sdk/device/internal';
import { InMemoryKeyStore, type KeyStore } from '@byok-sdk/platform';
import {
  OpenError,
  assertCodexSandboxSetting,
  type Descriptor,
  type Found,
  type Launch,
  type Brain,
} from '@byok-sdk/brain';
import { assertBrainEnvironmentPolicies, type BrainAdapter } from '@byok-sdk/brain/internal';
import { buildBrains, resolvePiByokLauncher } from '@byok-sdk/worker/internal';
import { openCliDevice } from '../../lifecycle/create-daemon.js';

export interface StubBrainOptions {
  readonly descriptor?: Partial<Descriptor>;
  readonly probe?: (launch: Launch) => Promise<Found>;
}

/** Minimal test-only `Brain` matching the flat Rust-aligned descriptor shape. */
export function stubBrain(id = 'pi', options: StubBrainOptions = {}): Brain {
  const descriptor: Descriptor = {
    id,
    steer: true,
    resume: true,
    mcpServers: true,
    toolGate: true,
    providerKey: false,
    effort: true,
    instructions: true,
    fileScope: true,
    readOnly: false,
    provider: false,
    usagePerRequest: false,
    subscription: false,
    images: false,
    skills: true,
    search: false,
    prepareInput: false,
    onlyWithoutAsking: false,
    ...options.descriptor,
  };
  return {
    descriptor: () => descriptor,
    probe: options.probe ?? (async () => ({ executable: `/stub/${id}`, version: '1.0.0' })),
    start: async () => {
      throw OpenError.failed(`stub brain ${id} cannot start sessions`);
    },
  };
}

export interface OpenTestDeviceOptions {
  readonly brains?: readonly Brain[];
  readonly overrides?: DeviceEngineOverrides;
  readonly providerSecrets?: KeyStore<ModelProviderSecretName>;
}

/** Thin shared test factory over `openCliDevice` preserving exact engine options and overrides. */
export async function openTestCliDevice(
  config: DeviceEngineOptions,
  overrides: DeviceEngineOverrides = {},
): Promise<OpenedDevice> {
  return openCliDevice(config, overrides);
}

/** Thin shared test factory over `openDevice` for CLI tests with injected brains. */
export async function openTestDevice(
  config: DeviceEngineOptions,
  options: OpenTestDeviceOptions = {},
): Promise<OpenedDevice> {
  return openDevice({
    rootPath: DeviceStore.resolveDir(config.productId, config.storeDir),
    settings: {
      serverUrl: config.serverUrl,
      productId: config.productId,
      deviceName: config.deviceName ?? config.productName,
    },
    brains: (options.brains ?? []).map((brain) => ({ brain })),
    providerSecrets: options.providerSecrets ?? new InMemoryKeyStore<ModelProviderSecretName>(),
    engine: config,
    engineOverrides: options.overrides ?? {},
    ...(options.overrides?.deviceCredentials === undefined ? {} : { credentials: options.overrides.deviceCredentials }),
  });
}

/** Internal-engine test factory for CLI-resident engine suites awaiting migration off `Daemon`. */
export function createTestEngine(config: DaemonConfig, overrides: DaemonOverrides = {}): Daemon {
  if (config.codexSandbox !== undefined) {
    assertCodexSandboxSetting(config.codexSandbox, 'DaemonConfig.codexSandbox');
  }
  assertBrainEnvironmentPolicies(config);
  assertDaemonConfigValid(config);
  return buildDaemonWithAdapters(
    config,
    buildBrains(config, resolvePiByokLauncher(config)).map((r) => driverAdapterFromBrain(r)!),
    overrides,
    undefined,
    undefined,
    'sdk-built',
  );
}

/** Internal-engine test factory accepting explicit legacy adapters for CLI-resident engine suites. */
export function createTestEngineWithAdapters(
  config: DaemonConfig,
  adapters: BrainAdapter[],
  overrides: DaemonOverrides = {},
): Daemon {
  return createDaemonWithAdapters(config, adapters, overrides);
}

/** Projects a legacy `BrainAdapter` test stub onto `Brain` + `driverHost` for CLI diagnostic tests. */
export function brainFromAdapter(adapter: BrainAdapter): Brain {
  const host = {
    get driverDescriptor() { return adapter.descriptor; },
    detect: (signal?: AbortSignal) => adapter.detect(signal),
    prepare: (input: Parameters<BrainAdapter['prepare']>[0]) => adapter.prepare(input),
    brainEnvironment: () => adapter.brainEnvironment(),
    descriptor: (): Descriptor => ({
      id: adapter.descriptor.id,
      steer: adapter.descriptor.capabilities.steer,
      resume: adapter.descriptor.capabilities.resume,
      mcpServers: adapter.descriptor.capabilities.mcpToolsets === true,
      toolGate: adapter.descriptor.capabilities.toolAuthorizationAuto === true,
      providerKey: adapter.descriptor.selectionModes.includes('byok'),
      effort: adapter.descriptor.supportsEffort === true,
      instructions: true,
      fileScope: adapter.descriptor.scopedReaderRpc === true,
      readOnly: adapter.descriptor.coordinator === 'tools-off',
      provider: adapter.descriptor.providerProfileBinding === true,
      usagePerRequest: adapter.descriptor.usageStepGranularity === 'step',
      subscription: adapter.descriptor.selectionModes.includes('subscription'),
      images: adapter.descriptor.capabilities.images === true,
      skills: adapter.descriptor.capabilities.skills === true,
      search: false,
      prepareInput: adapter.descriptor.capabilities.preparedLane === true,
      onlyWithoutAsking: adapter.descriptor.onlyWithoutAsking === true,
    }),
    probe: async (launch: Launch): Promise<Found> => {
      const detected = await adapter.detect(launch.signal);
      if (detected.kind === 'available') {
        return { executable: detected.executablePath ?? `/stub/${adapter.descriptor.id}`, ...(detected.version === undefined ? {} : { version: detected.version }) };
      }
      throw OpenError.unavailable(detected.kind === 'timeout' ? 'timed_out' : detected.kind === 'not-found' ? 'not_installed' : detected.kind === 'not-executable' ? 'not_executable' : 'unrecognized', detected.kind);
    },
    start: async () => { throw OpenError.failed('stub brain cannot start sessions'); },
  };
  return host;
}
