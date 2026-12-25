import type { RuntimeVersionPolicy } from '../../types.js';
import { compareRuntimeSemver } from '../../runtime/compare-runtime-semver.js';

export { opencodeVersionToken } from '../../runtime-contract/runtime-version-tokens.js';

/** Each supported OpenCode major has its own native ACP compatibility floor. */
export function opencodeVersionUnsupported(version: string): { installedVersion: string; requiredVersion: string } | undefined {
  const requiredVersion = version.startsWith('1.') ? '1.18.35' : '2.0.26';
  return (compareRuntimeSemver(version, requiredVersion) ?? -1) < 0 ? { installedVersion: version, requiredVersion } : undefined;
}

/**
 * Minimum OpenCode release accepted by the default version policy (#1593, #2772): the 1.x release the opencode1
 * runtime contract leg installs. Both supported lines are at or above it; the native floors above refuse older builds.
 */
export const MINIMUM_OPENCODE_VERSION = '1.19.5';

/** The 2.x release the opencode2 runtime contract leg installs (#1972). */
export const CONTRACT_OPENCODE_V2_VERSION = '2.3.0';

/** The adapter's default policy (#2772): accept any version >= the minimum; block is Host-only. */
export const OPENCODE_VERSION_POLICY: RuntimeVersionPolicy = Object.freeze({
  minimumVersion: MINIMUM_OPENCODE_VERSION,
});
