import {
  createDaemonWithAdapters,
  type Daemon,
  type DaemonConfig,
  type DaemonOverrides,
} from '@byok-sdk/device';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import { createDaemon } from '../../lifecycle/create-daemon.js';

/** Thin shared test factory over `createDaemon` preserving exact options, overrides, and types. */
export function createTestDaemon(config: DaemonConfig, overrides: DaemonOverrides = {}): Daemon {
  return createDaemon(config, overrides);
}

/** Thin shared test factory over `createDaemonWithAdapters` preserving exact options, overrides, and types. */
export function createTestDaemonWithAdapters(
  config: DaemonConfig,
  adapters: RuntimeAdapter[],
  overrides: DaemonOverrides = {},
): Daemon {
  return createDaemonWithAdapters(config, adapters, overrides);
}
