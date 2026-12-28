import { afterEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => vi.fn(async (_command: string, _args: readonly string[], _stdin?: string) => ({ exitCode: 0, stdout: '', stderr: '' })));
vi.mock('./command-runner', async (original) => ({ ...await original<typeof import('./command-runner')>(), runCommand: spawned }));
vi.mock('./system-tool', async (original) => ({ ...await original<typeof import('./system-tool')>(), resolveSystemTool: (tool: string) => tool }));

import { openKeyStore } from './key-store';

const on = (platform: NodeJS.Platform) => vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);

afterEach(() => {
  vi.restoreAllMocks();
  spawned.mockClear();
});

// Released Hosts and launchers wrote these addresses. Another one loses the keys of every user.
describe('openKeyStore addresses', () => {
  it('macOS: service, account and keychain file', async () => {
    on('darwin');
    await openKeyStore({ servicePrefix: 'com.example', keychainPath: '/k/ci.keychain' }).scope('namespace1').write('model-a-api-key', 'secret');
    expect(spawned).toHaveBeenCalledExactlyOnceWith('/usr/bin/security', ['-i'],
      'add-generic-password -U -a "local-device" -s "com.example.scope.namespace1.model-a-api-key" -w "byok-b64-v1:c2VjcmV0" "/k/ci.keychain"\n');
  });

  it('Linux: service and account', async () => {
    on('linux');
    await openKeyStore().scope('namespace1').write('model-a-api-key', 'secret');
    const service = 'com.byok.keys.scope.namespace1.model-a-api-key';
    expect(spawned).toHaveBeenCalledExactlyOnceWith('secret-tool',
      ['store', `--label=${service}`, 'service', service, 'account', 'local-device'], 'byok-b64-v1:c2VjcmV0');
  });

  it('Windows: target, user and plain text', async () => {
    on('win32');
    const written: { TargetName: string; UserName: string; text: string }[] = [];
    const credWrite = Object.assign(() => 1, {
      async: (entry: { TargetName: string; UserName: string; CredentialBlob: Buffer }, _flags: number, done: (error: unknown, ok: number) => void) => {
        written.push({ TargetName: entry.TargetName, UserName: entry.UserName, text: entry.CredentialBlob.toString('utf8') });
        done(null, 1);
      },
    });
    const koffi = {
      decode: () => undefined, out: () => null, pointer: () => null, struct: () => null,
      load: () => ({ func: (_convention: string, name: string) => name === 'CredWriteW' ? credWrite : Object.assign(() => 0, { async: () => undefined }) }),
    };
    await openKeyStore({ servicePrefix: 'com.example', koffi }).scope('namespace1').write('model-a-api-key', 'secret');
    expect(written).toEqual([{ TargetName: 'com.example.scope.namespace1.model-a-api-key', UserName: 'local-device', text: 'secret' }]);
  });

  it('refuses a system without a key store', () => {
    on('freebsd');
    expect(() => openKeyStore()).toThrow(expect.objectContaining({ code: 'KEYCHAIN_UNAVAILABLE' }));
  });
});
