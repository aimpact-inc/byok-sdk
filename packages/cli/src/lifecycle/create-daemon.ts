import { createPiInputPreparationCompiler, resolvePinnedPiRuntimeIdentity } from '@byok-sdk/worker/internal';
import { buildRuntimeAdapters } from '@byok-sdk/worker/internal';
import {
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from '@byok-sdk/device';
import { buildSdkDaemon } from '@byok-sdk/device/internal';
import { assertCodexSandboxSetting } from '@byok-sdk/runtime';
import { assertRuntimeEnvironmentPolicies } from '@byok-sdk/runtime/internal';

/**
 * Public white-label entry point (M0-M3): composes the device daemon with
 * SDK-built runtime adapters and the worker input-preparation compiler. Lives in `cli` so `device` never imports `worker`.
 */
export function createDaemon(config: DaemonConfig, overrides: DaemonOverrides = {}): Daemon {
  if (config.codexSandbox !== undefined) assertCodexSandboxSetting(config.codexSandbox, 'DaemonConfig.codexSandbox');
  assertRuntimeEnvironmentPolicies(config);
  return buildSdkDaemon(
    config,
    (piByokLauncher) => buildRuntimeAdapters(config, piByokLauncher),
    {
      ...overrides,
      inputPreparationCompiler: overrides.inputPreparationCompiler
        ?? (() => createPiInputPreparationCompiler(resolvePinnedPiRuntimeIdentity())),
    },
  );
}
