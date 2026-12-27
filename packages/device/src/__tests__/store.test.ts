import { createTestDeviceStore } from './fixtures/device-credentials';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceStore, type DeviceMetadata } from '../daemon/store';
import { SecureDirHardeningError } from '../../../platform/src/util/secure-dir.js';
import type { Runner } from '../../../platform/src/util/exec-runner.js';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const record: DeviceMetadata = {
  deviceId: 'device-1',
  tenantId: 'tenant-store',
  devicePublicKey: 'pubkey-base64url',
};

/**
 * `DeviceStore.save` now goes through `atomicWriteFile` (see
 * `util/atomic-write.ts`) instead of a plain `fs.writeFile` + explicit
 * `chmod`. `daemon-auth.test.ts` already covers the end-to-end
 * pair()-writes-device.json-0600 path through `AuthManager`; these tests
 * exercise `DeviceStore` directly, in isolation, including the
 * mode-preserved-across-a-replace property the atomic rename depends on.
 */
describe('DeviceStore (atomic write path)', () => {
  let storeDir: string;

  afterEach(async () => {
    if (storeDir) await fs.rm(storeDir, { recursive: true, force: true });
  });

  it('round-trips a bounded non-secret DeviceMetadata projection through save()/load()', async () => {
    storeDir = await tmpDir('byok-device-store-');
    const store = createTestDeviceStore(storeDir);

    expect(await store.load()).toBeUndefined();

    await store.save(record);
    expect(await store.load()).toEqual(record);
  });

  it('persists device.json at 0600, including when a previous file existed with a different mode', async () => {
    storeDir = await tmpDir('byok-device-store-');
    const filePath = path.join(storeDir, 'device.json');
    // Simulate a pre-existing, permissively-moded file (e.g. left over from
    // before 0600 was load-bearing, or created under a permissive umask).
    // A plain `fs.writeFile({ mode: 0o600 })` would not have fixed this
    // retroactively, since `mode` on `open()` only governs permissions at
    // creation time.
    await fs.mkdir(storeDir, { recursive: true });
    await fs.writeFile(filePath, '{}', { mode: 0o644 });

    const store = createTestDeviceStore(storeDir);
    await store.save(record);

    const stat = await fs.stat(filePath);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await store.load()).toEqual(record);
  });

  it('M4 Fix 3: a pre-existing storeDir with a permissive mode gets tightened to 0700 on save() (mirrors daemon/audit-log.ts\'s identical fix for its own storeDir)', async () => {
    const parent = await tmpDir('byok-device-store-mode-parent-');
    storeDir = path.join(parent, 'permissive-store');
    // Simulate a pre-existing, permissively-moded storeDir (predates this
    // fix, or created by something else under a looser umask). `mkdir`'s own
    // `mode` argument only governs permissions at CREATION time, so the
    // pre-fix `fs.mkdir(dir, { recursive: true, mode: 0o700 })` alone never
    // retroactively tightened an already-existing, looser-moded directory —
    // only `audit-log.ts`'s own defensive `fs.chmod` (per-append) did, for
    // device.json's storeDir as a side effect. This is that same fix,
    // applied directly in `DeviceStore.save()` itself.
    await fs.mkdir(storeDir, { mode: 0o755 });
    const before = await fs.stat(storeDir);
    expect(before.mode & 0o777).toBe(0o755);

    const store = createTestDeviceStore(storeDir);
    await store.save(record);

    const after = await fs.stat(storeDir);
    expect(after.mode & 0o777).toBe(0o700);
    expect(await store.load()).toEqual(record);
  });

  it('leaves no leftover atomic-write temp file behind after save()', async () => {
    storeDir = await tmpDir('byok-device-store-');
    const store = createTestDeviceStore(storeDir);

    await store.save(record);

    const entries = await fs.readdir(storeDir);
    expect(entries).toEqual(['device.json']);
  });

  it('remove() removes device.json so a subsequent load() sees undefined again', async () => {
    storeDir = await tmpDir('byok-device-store-');
    const store = createTestDeviceStore(storeDir);

    await store.save(record);
    expect(await store.load()).toEqual(record);

    await store.remove();
    expect(await store.load()).toBeUndefined();
  });

  it('#1342: a metadata-only (ctime) change between the first lstat and open() still loads the record', async () => {
    storeDir = await tmpDir('byok-device-store-');
    const store = createTestDeviceStore(storeDir);
    await store.save(record);
    const filePath = path.join(storeDir, 'device.json');
    const realLstat = fs.lstat.bind(fs);
    let calls = 0;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const result = await realLstat(...args);
      if (++calls === 1) await fs.chmod(filePath, 0o600);
      return result;
    }) as typeof fs.lstat);
    try {
      expect(await store.load()).toEqual(record);
    } finally {
      spy.mockRestore();
    }
  });

  // Finding R4 (cross-model re-review — F7 residual): verifying the actual
  // claim ("DeviceStore.save -> pairing fails with a clear typed error"),
  // not just asserting it — `secureDirOptions` (a test-only DI seam, see
  // `store.ts`'s own doc comment) lets a real darwin/linux dev/CI machine
  // exercise the win32 fail-closed path deterministically.
  it('finding R4: on win32, an icacls failure makes save() reject with SecureDirHardeningError and device.json is never written', async () => {
    storeDir = await tmpDir('byok-device-store-r4-');
    const run = vi.fn<Runner>().mockResolvedValue({ code: 5, stdout: '', stderr: 'Access is denied.' });
    const store = createTestDeviceStore(storeDir, { platform: 'win32', run });

    await expect(store.save(record)).rejects.toBeInstanceOf(SecureDirHardeningError);
    expect(await store.load()).toBeUndefined(); // device.json was never persisted
    await expect(fs.stat(path.join(storeDir, 'device.json'))).rejects.toThrow();
  });

  it('finding R4: the storeDir itself still gets created even when the later icacls step fails (mkdir/chmod ran first)', async () => {
    storeDir = await tmpDir('byok-device-store-r4-mkdir-');
    const nestedStoreDir = path.join(storeDir, 'nested-product-id');
    const run = vi.fn<Runner>().mockRejectedValue(Object.assign(new Error('spawn icacls ENOENT'), { code: 'ENOENT' }));
    const store = createTestDeviceStore(nestedStoreDir, { platform: 'win32', run });

    await expect(store.save(record)).rejects.toBeInstanceOf(SecureDirHardeningError);
    const stat = await fs.stat(nestedStoreDir);
    expect(stat.isDirectory()).toBe(true);
  });
});
