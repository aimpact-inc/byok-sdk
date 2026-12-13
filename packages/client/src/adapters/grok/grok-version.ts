import type { RuntimeVersionPolicy } from '../../types.js';

/**
 * Minimum Grok CLI version accepted by default (#2772). 1.0.112 matches OAR
 * 0.152.0's native ACP floor and is the floor PR CI tests. Any version >= this
 * is accepted without a notice; a known-bad release block is Host-only.
 */
export const MINIMUM_GROK_VERSION = '1.0.112';

/** The adapter's default policy (#2772). A block is Host-only, so none is declared here. */
export const GROK_VERSION_POLICY: RuntimeVersionPolicy = Object.freeze({
  minimumVersion: MINIMUM_GROK_VERSION,
});

/** The normalized token the policy matches: `grok 1.0.100 (1474f9cbdd91)` -> `1.0.100`. */
export function grokVersionToken(output: string): string {
  return /^grok\s+(\S+)/.exec(output.trim())?.[1] ?? output.trim();
}
