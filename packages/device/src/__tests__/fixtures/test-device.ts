import type { Runtime } from '@byok-sdk/runtime';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';
import {
  buildSdkDaemon,
  createDaemonWithAdapters,
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from '../../daemon/create-daemon.js';
import { driverAdapterFromRuntime } from '../../daemon/driver-adapter.js';

export function toDriverAdapter(entry: Runtime | RuntimeAdapter): RuntimeAdapter {
  if (typeof entry.descriptor === 'function') {
    const adapter = driverAdapterFromRuntime(entry as Runtime);
    if (adapter === undefined) {
      throw new TypeError(`runtime "${(entry as Runtime).descriptor().id}" lacks driverDescriptor`);
    }
    return adapter;
  }
  return entry as RuntimeAdapter;
}

/** Thin shared test factory over `createDaemonWithAdapters` preserving exact options, overrides, and types. */
export function createTestDaemonWithAdapters(
  config: DaemonConfig,
  adapters: readonly (Runtime | RuntimeAdapter)[],
  overrides: DaemonOverrides = {},
): Daemon {
  return createDaemonWithAdapters(config, adapters.map(toDriverAdapter), overrides);
}

/** Thin shared test factory over `buildSdkDaemon` preserving exact options, overrides, and types. */
export function buildTestSdkDaemon(
  config: DaemonConfig,
  buildAdapters: (piByokLauncher: DaemonConfig['piByokLauncher']) => readonly (Runtime | RuntimeAdapter)[],
  overrides: DaemonOverrides = {},
): Daemon {
  return buildSdkDaemon(config, (launcher) => buildAdapters(launcher).map(toDriverAdapter), overrides);
}
