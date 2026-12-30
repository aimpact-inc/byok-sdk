import type { RuntimeAdapter } from '@byok-sdk/runtime';
import {
  buildSdkDaemon,
  createDaemonWithAdapters,
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from '../../daemon/create-daemon.js';

/** Thin shared test factory over `createDaemonWithAdapters` preserving exact options, overrides, and types. */
export function createTestDaemonWithAdapters(
  config: DaemonConfig,
  adapters: RuntimeAdapter[],
  overrides: DaemonOverrides = {},
): Daemon {
  return createDaemonWithAdapters(config, adapters, overrides);
}

/** Thin shared test factory over `buildSdkDaemon` preserving exact options, overrides, and types. */
export function buildTestSdkDaemon(
  config: DaemonConfig,
  buildAdapters: (piByokLauncher: DaemonConfig['piByokLauncher']) => RuntimeAdapter[],
  overrides: DaemonOverrides = {},
): Daemon {
  return buildSdkDaemon(config, buildAdapters, overrides);
}
