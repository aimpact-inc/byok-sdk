import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as runtimeAdapters from '@byok-sdk/worker';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { fakeRuntimeAdapter } from '@byok-sdk/worker/testing';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeHost } from '../host/compose.ts';
import { offlineFetch } from '../host/effects/fake-tools.ts';

it.runIf(process.env.CI === 'true')('starts the Host daemon with the suite snapshot source', { timeout: 120_000 }, async () => {
  const sourceCalls = Reflect.get(globalThis, Symbol.for('byok.desktop-test.runtime-environment-source-calls'));
  expect(sourceCalls, 'The desktop runtime environment setup must run before the Host starts')
    .toEqual({ loginShell: 0, windowsLogonRegistry: 0 });

  const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters')
    .mockReturnValue([fakeRuntimeAdapter('pi'), fakeRuntimeAdapter('claude'), fakeRuntimeAdapter('codex')]);
  onTestFinished(() => adapters.mockRestore());

  // Keep the Unix root short enough for the daemon's control socket path.
  const temp = await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-desk-'));
  try {
    const root = await realpath(temp);
    const host = await composeHost({
      productId: 'byok-desktop-env-test',
      productName: 'BYOK Desktop Environment Test',
      releaseVersion: '0.0.1',
      effectsRunner: { command: process.execPath, args: ['-e', '0'] }, effectsToolsFetch: offlineFetch,
      storeDir: path.join(root, 'store'),
      hostStorageRoot: path.join(root, 'home'),
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      onChanged: () => {},
    });
    try {
      // Startup calls the snapshot source on macOS, Linux and Windows. Windows
      // gets a session snapshot. The fake adapters leave the registry source unused.
      expect(sourceCalls).toEqual({ loginShell: 1, windowsLogonRegistry: 0 });
    } finally {
      await host.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
