import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { sdkNativeAssetTargets, sdkPackagingAssetLayout } from '@byok-sdk/client';
import { rewriteMachoLcUuidFile } from './macho-uuid.mjs';
import { NOTICES_FILE } from './notices.mjs';

const win32 = sdkNativeAssetTargets['win32-x64'];
const native = sdkPackagingAssetLayout.native;
const koffi = win32.files.find(file => file.endsWith('/koffi.node'));
const entitlements = new URL('./entitlements-mac.plist', import.meta.url);

/** The embedded manifest cannot vouch for a mutated addon. Compare both to the SDK pin. */
export function verifyKoffi(host, pin = win32) {
  const file = path.join(host, native, koffi);
  if (!lstatSync(file).isFile()) throw new Error(`Expected a regular koffi.node at ${file}`);
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (actual !== pin.sha256) throw new Error(`koffi.node SHA-256 mismatch at ${file}: expected ${pin.sha256}, got ${actual}`);
  const manifest = JSON.parse(readFileSync(path.join(host, native, 'manifest.json'), 'utf8'));
  if (manifest.sha256 !== pin.sha256 || manifest.archiveIntegrity !== pin.integrity
    || manifest.package !== pin.package || manifest.packageVersion !== pin.version
    || manifest.version !== 1 || manifest.target !== 'win32-x64') {
    throw new Error(`koffi.node manifest differs from the SDK pin at ${host}`);
  }
}

export function injectHost({ stage, resources, notices, verify = () => {} }) {
  verify(stage);
  const host = path.join(resources, 'host');
  mkdirSync(resources, { recursive: true });
  cpSync(stage, host, { recursive: true, errorOnExist: true, force: false });
  verify(host);
  writeFileSync(path.join(resources, NOTICES_FILE), notices, { flag: 'wx' });
  return host;
}

const nativeTools = (host, files) => files.filter(file => !file.endsWith('/manifest.json'))
  .map(file => path.join(host, native, file));

async function notarizeAndStaple({ submission, target, notaryProfile, run, sleep }) {
  const response = run('xcrun', ['notarytool', 'submit', submission, '--keychain-profile', notaryProfile,
    '--wait', '--output-format', 'json'], { capture: true });
  const { status, id } = JSON.parse(response);
  if (status !== 'Accepted') throw new Error(`Notarization ${id} (${path.basename(target)}) returned ${status}`);
  for (let attempt = 0; ; attempt++) {
    try {
      run('xcrun', ['stapler', 'staple', target]);
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(15_000 * 2 ** attempt);
    }
  }
  run('xcrun', ['stapler', 'validate', target]);
}

/**
 * Sign the SEA and both SDK helpers before sealing the app. NSH 0.10 leaves macOS packages unsigned
 * without `--sign`; this app declares no macOS extensions, and `finishMac` signs the bundle inside-out.
 * Signed builds notarize and staple the app before copying it into the DMG (and before the caller tars
 * it for updates), then sign, notarize and staple the DMG.
 */
export async function finishMac({ app, host, runner, bundleId, dmg, dmgRoot, appZip, appEntitlements, signing, run, sleep = setTimeout }) {
  if (Boolean(runner) !== Boolean(bundleId)) {
    throw new Error('finishMac requires both runner and bundleId together when rewriting Mach-O LC_UUID');
  }
  const identity = signing?.identity ?? '-';
  const signingArgs = ['--force', '--sign', identity, ...(signing ? ['--options', 'runtime', '--timestamp'] : [])];
  const sign = (file, plist) => run('codesign', [...signingArgs, ...(plist ? ['--entitlements', plist] : []), file]);
  sign(path.join(host, 'host'), fileURLToPath(entitlements));
  for (const file of nativeTools(host, sdkNativeAssetTargets.darwin.files)) sign(file);
  if (runner && bundleId) {
    run('codesign', ['--remove-signature', runner]);
    rewriteMachoLcUuidFile(runner, { bundleId, executableName: path.basename(runner) });
  }
  sign(app, appEntitlements);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  if (signing) {
    if (!appZip) throw new Error('Signed macOS packaging requires an appZip path for notarization');
    try {
      run('ditto', ['-c', '-k', '--keepParent', app, appZip]);
      await notarizeAndStaple({ submission: appZip, target: app, notaryProfile: signing.notaryProfile, run, sleep });
    } finally {
      rmSync(appZip, { force: true });
    }
    run('codesign', ['--verify', '--deep', '--strict', app]);
    run('spctl', ['-a', '-vv', app]);
  }
  mkdirSync(dmgRoot);
  run('ditto', [app, path.join(dmgRoot, path.basename(app))]);
  run('ln', ['-s', '/Applications', path.join(dmgRoot, 'Applications')]);
  run('hdiutil', ['create', '-fs', 'HFS+', '-format', 'UDZO', '-volname', path.basename(app, '.app'), '-srcfolder', dmgRoot, dmg]);
  if (!signing) return;

  run('codesign', ['--sign', identity, '--timestamp', dmg]);
  await notarizeAndStaple({ submission: dmg, target: dmg, notaryProfile: signing.notaryProfile, run, sleep });
  run('codesign', ['--verify', '--strict', dmg]);
  run('spctl', ['-a', '-vv', '-t', 'open', '--context', 'context:primary-signature', dmg]);
}

/** Compile the installer from the final bundle. Its three executable inputs are the only signing targets. */
export function finishWindows({ runner, host, recipe, installer, signing, run, verify = verifyKoffi }) {
  const timestampArgs = signing?.timestamp ? ['/tr', signing.timestamp, '/td', 'SHA256'] : [];
  const signAndVerify = file => {
    run('signtool.exe', ['sign', '/sha1', signing.thumbprint, '/fd', 'SHA256', ...timestampArgs, file]);
    run('signtool.exe', ['verify', '/pa', file]);
  };
  if (signing) {
    for (const file of [path.join(host, 'host.exe'), ...nativeTools(host, win32.agentMemoryHelper.files), runner]) {
      signAndVerify(file);
    }
  }
  verify(host);
  run('ISCC.exe', ['/Q', `/O${path.dirname(installer)}`, recipe]);
  if (signing) signAndVerify(installer);
  verify(host);
}
