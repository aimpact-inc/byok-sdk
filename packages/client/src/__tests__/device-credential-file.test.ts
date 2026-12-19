import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonWithAdapters } from '../daemon/create-daemon';
import { createDeviceCredentialStore, createDeviceMemberCustody } from '../daemon/device-credential-provider';
import {
  DeviceCredentialCommandAbortedError,
  DeviceCredentialStore,
  DeviceCredentialStoreError,
} from '../daemon/device-credential-store';
import { exportPrivateKeyPem, generateDeviceKeyPair } from '../daemon/device-keys';
import { createStoredDeviceProofSigner, DeviceProofSignerError } from '../daemon/device-proof-signer';
import { clearDeviceEnrollment } from '../daemon/enrollment-clear';
import { readDeviceEnrollmentIdentity, readDeviceEnrollmentStatus } from '../daemon/store';
import { testScratchRoot } from './fixtures/execution-scratch';
import { TestServer } from './fixtures/test-server';

vi.unmock('../daemon/device-credential-provider');

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'byok-cred-file-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function sampleRecord() {
  const keys = await generateDeviceKeyPair();
  return {
    deviceId: 'file-custody-device',
    tenantId: 'file-custody-tenant',
    devicePublicKey: keys.publicKeyBase64Url,
    devicePrivateKeyPem: await exportPrivateKeyPem(keys.privateKey),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('private 0600 file device credential custody', () => {
  it('round-trips enrollment and member custody in one 0600 file across simulated restart and concurrent writes', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'nested', '..', 'device-credentials.json');
    const resolvedPath = path.resolve(filePath);
    const productId = 'file-custody-shared-product';
    const record = await sampleRecord();

    const store1 = new DeviceCredentialStore({ productId, storeDir: dir, filePath });
    const members1 = createDeviceMemberCustody({ productId, storeDir: dir, deviceCredentials: { filePath } });

    await Promise.all([
      store1.replace(record),
      members1.replace('member-keys', '{"k":1}'),
      members1.replace('pairing-verification', '{"pv":"abc"}'),
      members1.replace('member-state', '{"state":"ok"}'),
    ]);

    const stat = await fs.lstat(resolvedPath);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
      expect((await fs.lstat(path.dirname(resolvedPath))).mode & 0o777).toBe(0o700);
    }
    const raw = await fs.readFile(resolvedPath, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(raw) as { version: number; entries: Record<string, string> };
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.entries)).toHaveLength(4);
    expect(Object.keys(parsed.entries).every((key) => key.includes('/'))).toBe(true);

    // Fresh instances simulate a daemon restart reading the same file.
    const store2 = createDeviceCredentialStore({ productId, storeDir: dir, deviceCredentials: { filePath: resolvedPath } });
    const members2 = createDeviceMemberCustody({ productId, storeDir: dir, deviceCredentials: { filePath: resolvedPath } });
    expect(await store2.read()).toEqual(record);
    expect(await members2.read('member-keys')).toBe('{"k":1}');
    expect(await members2.read('pairing-verification')).toBe('{"pv":"abc"}');
    expect(await members2.read('member-state')).toBe('{"state":"ok"}');

    await members2.delete('pairing-verification');
    expect(await members2.read('pairing-verification')).toBeUndefined();
    expect(await store2.read()).toEqual(record);
    expect(await store2.clear()).toBe(true);
    expect(await store2.read()).toBeUndefined();
    expect(await members2.read('member-keys')).toBe('{"k":1}');
  });

  it('wires filePath across daemon pair, cold status/identity reads, proof signer, and clearDeviceEnrollment', async () => {
    const storeDir = await makeTempDir('byok-file-composition-');
    const credDir = await makeTempDir('byok-file-creds-');
    const filePath = path.join(credDir, 'device-credentials.json');
    const otherFilePath = path.join(credDir, 'other-credentials.json');
    const server = await TestServer.start();
    const config = {
      productId: randomUUID(),
      productName: 'File Custody Composition',
      localAgentRelease: { version: '0.0.0-test' },
      serverUrl: server.url,
      storeDir,
      storage: { scratchRoot: testScratchRoot() },
      deviceCredentials: { filePath },
    };
    const daemon = createDaemonWithAdapters(config, []);
    try {
      expect(await readDeviceEnrollmentStatus(config)).toEqual({ state: 'unpaired' });
      const paired = await daemon.pair('pairing-code');
      expect(await readDeviceEnrollmentStatus(config)).toEqual({ state: 'paired', deviceId: paired.deviceId });
      const identity = await readDeviceEnrollmentIdentity(config);
      expect(identity.state).toBe('paired');
      if (identity.state !== 'paired') throw new Error('missing paired identity');

      const signer = createStoredDeviceProofSigner({ ...config, identity, operations: ['test-operation'] });
      const proof = await signer.sign({
        method: 'POST',
        path: '/test',
        operation: 'test-operation',
        resource: 'test-resource',
        requestId: randomUUID(),
        body: new Uint8Array(),
      });
      expect(proof.protected.deviceId).toBe(paired.deviceId);
      expect(await readDeviceEnrollmentStatus({ ...config, deviceCredentials: { filePath: otherFilePath } })).toEqual({ state: 're_pair_required' });

      await daemon.stop();
      await clearDeviceEnrollment(config);
      expect(await readDeviceEnrollmentStatus(config)).toEqual({ state: 'unpaired' });
    } finally {
      await daemon.stop();
      await server.close();
    }
  });

  it.each(['', 'relative/creds.json', '/tmp/a\ncreds.json', '/tmp/a\0creds.json'])('rejects invalid filePath %j', (filePath) => {
    expect(() => new DeviceCredentialStore({ productId: 'isolated', storeDir: '/unused', filePath })).toThrow(DeviceCredentialStoreError);
  });

  it('rejects mutual exclusion, unknown signer keys, non-string values, and getter accessors', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'creds.json');
    const both = { macosKeychainPath: '/tmp/test.keychain-db', filePath };
    const identity = { tenantId: 'tenant-1', deviceId: 'device-1', proofKeyId: 'identity', proofKeyEpoch: 0 };

    expect(() => new DeviceCredentialStore({ productId: 'isolated', storeDir: dir, platform: 'darwin', ...both })).toThrow(DeviceCredentialStoreError);
    expect(() => createDeviceCredentialStore({ productId: 'isolated', storeDir: dir, deviceCredentials: both })).toThrow(DeviceCredentialStoreError);
    await expect(readDeviceEnrollmentStatus({ productId: 'isolated', storeDir: dir, deviceCredentials: both })).rejects.toBeInstanceOf(TypeError);

    expect(() => createStoredDeviceProofSigner({ productId: 'isolated', storeDir: dir, deviceCredentials: both, identity, operations: ['op'] }))
      .toThrow(DeviceProofSignerError);
    expect(() => createStoredDeviceProofSigner({ productId: 'isolated', storeDir: dir, deviceCredentials: { filePath, extra: true } as never, identity, operations: ['op'] }))
      .toThrow(DeviceProofSignerError);
    expect(() => createStoredDeviceProofSigner({ productId: 'isolated', storeDir: dir, deviceCredentials: { filePath: 123 } as never, identity, operations: ['op'] }))
      .toThrow(DeviceProofSignerError);

    const getter = vi.fn(() => filePath);
    const withGetter = Object.defineProperty({}, 'filePath', { get: getter, enumerable: true });
    await expect(readDeviceEnrollmentStatus({ productId: 'isolated', storeDir: dir, deviceCredentials: withGetter })).rejects.toBeInstanceOf(TypeError);
    expect(getter).not.toHaveBeenCalled();
  });

  it('refuses filePath inside hostStorageRoot/agents or storage.scratchRoot', async () => {
    const root = await makeTempDir('byok-file-forbidden-');
    const storeDir = path.join(root, 'store');
    const scratchRoot = path.join(root, 'scratch');
    const baseConfig = {
      productId: randomUUID(),
      productName: 'Forbidden Path Test',
      localAgentRelease: { version: '0.0.0-test' },
      serverUrl: 'http://127.0.0.1:1',
      storeDir,
      storage: { scratchRoot },
      agentHome: { hostStorageRoot: root },
    };

    expect(() => createDaemonWithAdapters({
      ...baseConfig,
      deviceCredentials: { filePath: path.join(root, 'agents', 'bot-1', 'creds.json') },
    }, [])).toThrow(DeviceCredentialStoreError);

    expect(() => createDaemonWithAdapters({
      ...baseConfig,
      deviceCredentials: { filePath: path.join(scratchRoot, 'creds.json') },
    }, [])).toThrow(DeviceCredentialStoreError);
  });

  it('rejects symlinks, symlink parents, non-regular files, permissive POSIX modes, malformed JSON without echoing secrets, and aborted signals', async () => {
    const dir = await makeTempDir();
    const realFile = path.join(dir, 'real.json');
    const linkFile = path.join(dir, 'link.json');
    const subDir = path.join(dir, 'real-parent');
    const linkParent = path.join(dir, 'link-parent');
    await fs.writeFile(realFile, '{"version":1,"entries":{}}\n', { mode: 0o600 });
    await fs.symlink(realFile, linkFile);
    await fs.mkdir(subDir, { mode: 0o700 });
    await fs.symlink(subDir, linkParent);

    const record = await sampleRecord();
    await expect(new DeviceCredentialStore({ productId: 'p', storeDir: dir, filePath: linkFile }).read()).rejects.toThrow(/symlink/i);
    await expect(new DeviceCredentialStore({ productId: 'p', storeDir: dir, filePath: linkFile }).replace(record)).rejects.toThrow(/symlink/i);
    await expect(new DeviceCredentialStore({ productId: 'p', storeDir: dir, filePath: path.join(linkParent, 'creds.json') }).replace(record)).rejects.toThrow(/symlink/i);
    await expect(new DeviceCredentialStore({ productId: 'p', storeDir: dir, filePath: subDir }).read()).rejects.toThrow(/regular file/i);

    if (process.platform !== 'win32') {
      const looseFile = path.join(dir, 'loose.json');
      await fs.writeFile(looseFile, '{"version":1,"entries":{}}\n', { mode: 0o644 });
      await fs.chmod(looseFile, 0o644);
      const looseStore = new DeviceCredentialStore({ productId: 'p', storeDir: dir, filePath: looseFile });
      await expect(looseStore.read()).rejects.toThrow(/0600|group or other/i);
      await expect(looseStore.replace(record)).rejects.toThrow(/0600|group or other/i);
    }

    const secret = 'SUPER_SECRET_CANARY_9f8e7d';
    const corruptFile = path.join(dir, 'corrupt.json');
    await fs.writeFile(corruptFile, `{not-json "${secret}"`, { mode: 0o600 });
    const corruptError = await new DeviceCredentialStore({ productId: 'p', storeDir: dir, filePath: corruptFile }).read().catch((err: unknown) => err);
    expect(corruptError).toBeInstanceOf(DeviceCredentialStoreError);
    expect(String(corruptError)).not.toContain(secret);

    const controller = new AbortController();
    controller.abort();
    await expect(new DeviceCredentialStore({ productId: 'p', storeDir: dir, filePath: path.join(dir, 'aborted.json') }).replace(record, controller.signal))
      .rejects.toBeInstanceOf(DeviceCredentialCommandAbortedError);
  });
});
