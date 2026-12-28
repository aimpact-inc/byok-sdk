import { byok } from '../../../package.json';
import type { RuntimeVersionPolicy } from '@byok-sdk/runtime';

/**
 * The minimum Pi runtime version this client bundles and accepts (#1103, #2772).
 * The manifest's `byok.piRuntimePin` is the only author; `readClientPiRuntimePin`
 * projects it for detection, and this constant names it for the version policy.
 */
export const MINIMUM_PI_VERSION: string = byok.piRuntimePin;

/** The adapter's default policy (#2772): accept any version >= the bundled pin. */
export const PI_VERSION_POLICY: RuntimeVersionPolicy = Object.freeze({
  minimumVersion: MINIMUM_PI_VERSION,
});
