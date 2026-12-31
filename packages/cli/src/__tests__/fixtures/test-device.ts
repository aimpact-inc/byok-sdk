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
  driverAdapterFromRuntime,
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
  type Runtime,
} from '@byok-sdk/runtime';
import { assertRuntimeEnvironmentPolicies, type RuntimeAdapter } from '@byok-sdk/runtime/internal';
import { buildRuntimes, resolvePiByokLauncher } from '@byok-sdk/worker/internal';
import { openCliDevice } from '../../lifecycle/create-daemon.js';

export interface StubRuntimeOptions {
  readonly descriptor?: Partial<Descriptor>;
  readonly probe?: (launch: Launch) => Promise<Found>;
}

/** Minimal test-only `Runtime` matching the flat Rust-aligned descriptor shape. */
export function stubRuntime(id = 'pi', options: StubRuntimeOptions = {}): Runtime {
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
      throw OpenError.failed(`stub runtime ${id} cannot start sessions`);
    },
  };
}

export interface OpenTestDeviceOptions {
  readonly runtimes?: readonly Runtime[];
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

/** Thin shared test factory over `openDevice` for CLI tests with injected runtimes. */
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
    runtimes: (options.runtimes ?? []).map((runtime) => ({ runtime })),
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
  assertRuntimeEnvironmentPolicies(config);
  assertDaemonConfigValid(config);
  return buildDaemonWithAdapters(
    config,
    buildRuntimes(config, resolvePiByokLauncher(config)).map((r) => driverAdapterFromRuntime(r)!),
    overrides,
    undefined,
    undefined,
    'sdk-built',
  );
}

/** Internal-engine test factory accepting explicit legacy adapters for CLI-resident engine suites. */
export function createTestEngineWithAdapters(
  config: DaemonConfig,
  adapters: RuntimeAdapter[],
  overrides: DaemonOverrides = {},
): Daemon {
  return createDaemonWithAdapters(config, adapters, overrides);
}

/** Projects a legacy `RuntimeAdapter` test stub onto `Runtime` + `driverHost` for CLI diagnostic tests. */
export function runtimeFromAdapter(adapter: RuntimeAdapter): Runtime {
  const host = {
    get driverDescriptor() { return adapter.descriptor; },
    detect: (signal?: AbortSignal) => adapter.detect(signal),
    prepare: (input: Parameters<RuntimeAdapter['prepare']>[0]) => adapter.prepare(input),
    runtimeEnvironment: () => adapter.runtimeEnvironment(),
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
    start: async () => { throw OpenError.failed('stub runtime cannot start sessions'); },
  };
  return host;
}
