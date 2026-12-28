import { beforeEach } from 'vitest';
import { setLoginShellSnapshotSource, setWindowsLogonRegistrySource } from '@byok-sdk/platform';

const sourceCallsKey = Symbol.for('byok.desktop-test.runtime-environment-source-calls');
/** @type {import('@byok-sdk/platform').LoginShellSnapshot} */
const snapshot = process.platform === 'win32'
  ? { status: { source: 'windows-session' } }
  : { status: { source: 'login-shell', shell: 'desktop-test', durationMs: 0 }, env: { PATH: '/byok-desktop-test/bin' } };
/** @type {import('@byok-sdk/platform').WindowsLogonRegistry} */
const registry = {
  source: 'registry',
  machine: new Map([
    ['PATH', { value: 'C:\\byok-desktop-test\\bin', expand: false }],
    ['PATHEXT', { value: '.EXE;.CMD', expand: false }],
  ]),
  user: new Map(),
};

beforeEach(() => {
  const sourceCalls = { loginShell: 0, windowsLogonRegistry: 0 };
  setLoginShellSnapshotSource(async () => {
    sourceCalls.loginShell += 1;
    return snapshot;
  });
  setWindowsLogonRegistrySource(async () => {
    sourceCalls.windowsLogonRegistry += 1;
    return registry;
  });
  globalThis[sourceCallsKey] = sourceCalls;
});
