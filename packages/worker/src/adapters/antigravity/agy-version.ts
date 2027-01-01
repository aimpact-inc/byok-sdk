import type { BrainVersionPolicy } from '@byok-sdk/brain';

/**
 * Minimum Antigravity CLI version accepted by default (#2772). Any CLI >= this
 * version is accepted without a notice; a known-bad release block is Host-only.
 */
export const MINIMUM_AGY_VERSION = '1.6.1';

/** The adapter's default policy (#2772). */
export const AGY_VERSION_POLICY: BrainVersionPolicy = Object.freeze({
  minimumVersion: MINIMUM_AGY_VERSION,
});

export { agyVersionToken } from '@byok-sdk/brain/internal';
