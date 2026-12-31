import { spawn, type ChildProcess } from 'node:child_process';
import { runSdkReservedHelperCommand } from '@byok-sdk/cli';
import { DeviceCredentialStore, exportPrivateKeyPem, generateDeviceKeyPair, stored } from '@byok-sdk/device';
import { createOwnedLineProcessSpawn } from '@byok-sdk/platform';

/** One Credential Manager round trip of the packaged Host, through its own native asset root. */
async function credentialRoundTrip(nativeAssetRoot: string, storeDir: string): Promise<void> {
  const productId = `native-assets-sea-${process.pid}-${Date.now()}`;
  const key = await generateDeviceKeyPair();
  const record = { deviceId: 'device-sea', tenantId: 'tenant-sea', devicePublicKey: key.publicKeyBase64Url,
    devicePrivateKeyPem: await exportPrivateKeyPem(key.privateKey) };
  const store = new DeviceCredentialStore({ productId, storeDir, nativeAssetRoot });
  try {
    const status = await stored({ origin: '', productId, rootPath: storeDir, credentials: store });
    await store.replace(record);
    const readBack = await new DeviceCredentialStore({ productId, storeDir, nativeAssetRoot }).read();
    process.stdout.write(`${JSON.stringify({ status: status.paired === undefined ? 'unpaired' : 'paired', roundTrip: readBack?.devicePrivateKeyPem === record.devicePrivateKeyPem, cleared: await store.clear() })}\n`);
  } catch (error) {
    const reported = error instanceof Error && error.name === 'IdentityError' && error.cause instanceof Error
      ? error.cause
      : error;
    process.stdout.write(`${JSON.stringify({ failed: reported instanceof Error ? reported.name : String(reported) })}\n`);
  }
}

async function main() {
  if (await runSdkReservedHelperCommand(process.argv.slice(2))) return;
  const mode = process.argv[2];
  if (mode === '--descendant') { setInterval(() => {}, 1000); return; }
  if (mode === '--runtime') {
    const descendant = spawn(process.execPath, ['--descendant'], { stdio: 'ignore' });
    process.stdout.write(`${JSON.stringify({ runtime: process.pid, descendant: descendant.pid })}\n`);
    setInterval(() => {}, 1000); return;
  }
  const nativeAssetRoot = process.argv[3]!;
  if (mode === '--credentials') { await credentialRoundTrip(nativeAssetRoot, process.argv[4]!); return; }
  let child: ChildProcess | undefined;
  const owned = createOwnedLineProcessSpawn({ nativeAssetRoot,
    spawnFn: (command, args, options) => { child = spawn(command, args, options); return child; },
  })(process.execPath, ['--runtime'], { env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) }, cwd: nativeAssetRoot });
  try {
    await owned.spawned;
    owned.onLine(line => process.stdout.write(`${line}\n`));
    setInterval(() => {}, 1000);
  } catch (error) {
    await owned.dispose();
    // Do not publish a runtime handle; require disposal before reporting refusal.
    let alive = false;
    if (child?.pid) { try { process.kill(child.pid, 0); alive = true; } catch {} }
    process.stdout.write(`${JSON.stringify({ failed: String(error), alive })}\n`);
    process.exitCode = alive ? 2 : 1;
  }
}
main().catch(error => { process.stderr.write(`${error}\n`); process.exitCode = 1; });
