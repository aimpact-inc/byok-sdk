import { byok } from '../../../package.json';
import type { BrainVersionPolicy } from '@byok-sdk/brain';

/**
 * The minimum Pi brain version this client bundles and accepts (#1103, #2772).
 * The manifest's `byok.piBrainPin` is the only author; `readClientPiBrainPin`
 * projects it for detection, and this constant names it for the version policy.
 */
export const MINIMUM_PI_VERSION: string = byok.piBrainPin;

/** The adapter's default policy (#2772): accept any version >= the bundled pin. */
export const PI_VERSION_POLICY: BrainVersionPolicy = Object.freeze({
  minimumVersion: MINIMUM_PI_VERSION,
});
