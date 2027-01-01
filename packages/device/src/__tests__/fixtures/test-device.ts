import type { Brain } from '@byok-sdk/brain';
import type { BrainAdapter } from '@byok-sdk/brain/internal';
import {
  buildSdkDaemon,
  createDaemonWithAdapters,
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from '../../daemon/create-daemon.js';
import { driverAdapterFromBrain } from '../../daemon/driver-adapter.js';

export function toDriverAdapter(entry: Brain | BrainAdapter): BrainAdapter {
  if (typeof entry.descriptor === 'function') {
    const adapter = driverAdapterFromBrain(entry as Brain);
    if (adapter === undefined) {
      throw new TypeError(`brain "${(entry as Brain).descriptor().id}" lacks driverDescriptor`);
    }
    return adapter;
  }
  return entry as BrainAdapter;
}

/** Thin shared test factory over `createDaemonWithAdapters` preserving exact options, overrides, and types. */
export function createTestDaemonWithAdapters(
  config: DaemonConfig,
  adapters: readonly (Brain | BrainAdapter)[],
  overrides: DaemonOverrides = {},
): Daemon {
  return createDaemonWithAdapters(config, adapters.map(toDriverAdapter), overrides);
}

/** Thin shared test factory over `buildSdkDaemon` preserving exact options, overrides, and types. */
export function buildTestSdkDaemon(
  config: DaemonConfig,
  buildAdapters: (piByokLauncher: DaemonConfig['piByokLauncher']) => readonly (Brain | BrainAdapter)[],
  overrides: DaemonOverrides = {},
): Daemon {
  return buildSdkDaemon(config, (launcher) => buildAdapters(launcher).map(toDriverAdapter), overrides);
}
