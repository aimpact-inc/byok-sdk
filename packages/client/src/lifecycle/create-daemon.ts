import { createDurableReplicaRetention } from '../adapters/pi-durable/replica.js';
import { createPiInputPreparationCompiler, resolvePinnedPiRuntimeIdentity } from '../adapters/pi/input-preparation.js';
import { buildRuntimeAdapters } from '../adapters/runtime-adapters.js';
import {
  buildSdkDaemon,
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from '../daemon/create-daemon.js';
import {
  assertCodexSandboxSetting,
  assertRuntimeEnvironmentPolicies,
} from '../runtime-contract/runtime-config.js';
import { sqliteFileProbe } from '../util/sqlite-support.js';

/**
 * Public white-label entry point (M0-M3): composes the device daemon with
 * SDK-built runtime adapters, worker input-preparation compiler, and
 * durable-replica retention hooks. Lives in `cli` so `device` never imports `worker`.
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
      durableReplicaRetention: overrides.durableReplicaRetention
        ?? createDurableReplicaRetention(sqliteFileProbe),
    },
  );
}
