import type { RuntimeEnvironment } from '@byok-sdk/runtime';
import { composeRuntimeEnvironment } from '../../../../worker/src/runtime/environment.js';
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

/** The default runtime environment, with its report, an adapter builds over {@link TEST_LOGIN_SHELL_SNAPSHOT}, from `live`. */
export function testRuntimeEnvironment(live: Readonly<Record<string, string | undefined>> = process.env, platform?: NodeJS.Platform): RuntimeEnvironment {
  return composeRuntimeEnvironment({ policy: {}, snapshot: { status: TEST_LOGIN_SHELL_SNAPSHOT.status, env: live }, windowsLogon: testWindowsLogonRegistry(live), live, ...(platform === undefined ? {} : { platform }) });
}

/** The `env` of {@link testRuntimeEnvironment}. */
export function testRuntimeEnv(live: Readonly<Record<string, string | undefined>> = process.env, platform?: NodeJS.Platform): Record<string, string> {
  return testRuntimeEnvironment(live, platform).env;
}
