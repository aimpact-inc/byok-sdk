import { buildRuntimes, resolvePiByokLauncher } from '@byok-sdk/worker/internal';
import {
  DeviceStore,
  type DeviceEngineOptions,
  type DeviceEngineOverrides,
  type ModelProviderSecretName,
  type OpenedDevice,
  openDevice,
} from '@byok-sdk/device';
import { assertDaemonConfigValid } from '@byok-sdk/device/internal';
import { openKeyStore } from '@byok-sdk/platform';
import { assertCodexSandboxSetting } from '@byok-sdk/runtime';
import { assertRuntimeEnvironmentPolicies } from '@byok-sdk/runtime/internal';

/**
 * CLI composition helper over `openDevice` (`#3610`): constructs the SDK-built
 * `Runtime` instances in `cli` so `device` never imports `worker`.
 */
export async function openCliDevice(
  config: DeviceEngineOptions,
  overrides: DeviceEngineOverrides = {},
): Promise<OpenedDevice> {
  if (config.codexSandbox !== undefined) {
    assertCodexSandboxSetting(config.codexSandbox, 'DeviceEngineOptions.codexSandbox');
  }
  assertRuntimeEnvironmentPolicies(config);
  assertDaemonConfigValid(config);
  const runtimes = buildRuntimes(config, resolvePiByokLauncher(config));
  const storeDir = DeviceStore.resolveDir(config.productId, config.storeDir);
  const providerSecrets = openKeyStore<ModelProviderSecretName>({
    servicePrefix: `${config.productId}.provider`,
  });
  return openDevice({
    rootPath: storeDir,
    settings: {
      serverUrl: config.serverUrl,
      productId: config.productId,
      deviceName: config.deviceName ?? config.productName,
    },
    runtimes: runtimes.map((runtime) => ({ runtime })),
    providerSecrets,
    engine: config,
    engineOverrides: overrides,
    ...(overrides.deviceCredentials === undefined ? {} : { credentials: overrides.deviceCredentials }),
  });
}
