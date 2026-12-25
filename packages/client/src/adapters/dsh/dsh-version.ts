import type { VersionRefusal } from '../../runtime/oar-reader-contract.js';
import { compareRuntimeSemver } from '../../runtime/compare-runtime-semver.js';
import type { RuntimeVersionPolicy } from '../../types.js';

/**
 * Minimum DeepSeek Harness version accepted by default (#1258, #2772).
 * PR CI tests this floor; any version >= this is accepted without a notice,
 * and a known-bad release block is Host-only.
 */
export const MINIMUM_DSH_VERSION = '0.2.2-rc.1';

/** The adapter's default policy (#2772). */
export const DSH_VERSION_POLICY: RuntimeVersionPolicy = Object.freeze({
  minimumVersion: MINIMUM_DSH_VERSION,
});

export { dshVersionToken } from '../../runtime-contract/runtime-version-tokens.js';

/** Structured refusal against npm OAR's `dshRuntime.minVersion`, never echoing untrusted native version text. */
export function dshVersionRefusalForFloor(version: string | undefined, requiredVersion: string): VersionRefusal | null {
  if (version === undefined || version.length === 0) {
    return {
      kind: 'unsupported',
      code: 'version_unsupported',
      reason: `DSH did not report a version; OAR requires ${requiredVersion} or later`,
      requiredVersion,
    };
  }
  const order = compareRuntimeSemver(version, requiredVersion);
  if (order === null) {
    return {
      kind: 'unsupported',
      code: 'version_unsupported',
      reason: `DSH reported an unreadable version; OAR requires ${requiredVersion} or later`,
      requiredVersion,
    };
  }
  if (order < 0) {
    return {
      kind: 'unsupported',
      code: 'version_unsupported',
      reason: `DSH ${version} is below the supported floor; OAR requires ${requiredVersion} or later`,
      installedVersion: version,
      requiredVersion,
    };
  }
  return null;
}
