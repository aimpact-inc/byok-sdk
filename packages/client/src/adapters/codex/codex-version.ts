import type { RuntimeVersionPolicy } from '../../types.js';
import { compareRuntimeSemver } from '../../runtime/compare-runtime-semver.js';
import { codexVersionToken } from '../../runtime-contract/runtime-version-tokens.js';

export { codexVersionToken };

export const CODEX_TOOLSET_MINIMUM_VERSION = '0.48.0';

/**
 * Minimum Codex CLI version accepted by default (#2772). Any version >= this
 * floor is accepted without a notice; a known-bad release block is Host-only.
 */
export const MINIMUM_CODEX_VERSION = '0.175.0';

/** The adapter's default policy (#2772). A block is Host-only, so none is declared here. */
export const CODEX_VERSION_POLICY: RuntimeVersionPolicy = Object.freeze({
  minimumVersion: MINIMUM_CODEX_VERSION,
});

export function supportsCodexToolsetSelection(output: string | undefined): boolean {
  if (output === undefined) return false;
  return (compareRuntimeSemver(codexVersionToken(output), CODEX_TOOLSET_MINIMUM_VERSION) ?? -1) >= 0;
}
