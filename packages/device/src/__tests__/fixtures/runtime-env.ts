import type { BrainEnvironment } from '@byok-sdk/brain';
import { composeBrainEnvironment } from '../../../../worker/src/runtime/environment.js';
import {
  installTestLeaseWriterProbe,
  TEST_LEASE_WRITER_IDENTITY,
  TEST_LOGIN_SHELL_SNAPSHOT,
  testWindowsLogonRegistry,
} from './runtime-env-setup';

export {
  installTestLeaseWriterProbe,
  TEST_LEASE_WRITER_IDENTITY,
  TEST_LOGIN_SHELL_SNAPSHOT,
  testWindowsLogonRegistry,
};

/** The default brain environment, with its report, an adapter builds over {@link TEST_LOGIN_SHELL_SNAPSHOT}, from `live`. */
export function testBrainEnvironment(live: Readonly<Record<string, string | undefined>> = process.env, platform?: NodeJS.Platform): BrainEnvironment {
  return composeBrainEnvironment({ policy: {}, snapshot: { status: TEST_LOGIN_SHELL_SNAPSHOT.status, env: live }, windowsLogon: testWindowsLogonRegistry(live), live, ...(platform === undefined ? {} : { platform }) });
}

/** The `env` of {@link testBrainEnvironment}. */
export function testBrainEnv(live: Readonly<Record<string, string | undefined>> = process.env, platform?: NodeJS.Platform): Record<string, string> {
  return testBrainEnvironment(live, platform).env;
}
