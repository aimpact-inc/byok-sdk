import { createRequire } from 'node:module';
import { sdkReservedHelperKinds } from '@byok-sdk/platform/internal';
import type { SdkReservedHelperKind } from './sdk-reserved-helper-host.js';
import distributionBins from './sdk-distribution-bins.json';
import { byok, engines } from '../package.json';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { copyAgentMemoryHelperAssets } from '@byok-sdk/platform';

// Official npm archive integrity, also locked in bun.lock. Never fetched at runtime.
import { KOFFI } from '@byok-sdk/platform/internal';

/** The Agent memory helper directory inside the native asset root. */
const agentMemoryHelperDir = 'agent-memory-fs';
export const sdkNativeAssetTargets = Object.freeze({
  // Koffi must stay byte-identical; the Agent memory helper may be re-signed.
  'win32-x64': Object.freeze({ ...KOFFI, files: ['KOFFI-LICENSE.txt', 'manifest.json', 'win32-x64/koffi.node'] as readonly string[], signingPolicy: 'unmodified-official-addon',
    agentMemoryHelper: Object.freeze({ files: [`${agentMemoryHelperDir}/manifest.json`, `${agentMemoryHelperDir}/win32-x64.exe`] as readonly string[], signingPolicy: 'product-resigning-allowed' }) }),
  darwin: Object.freeze({ files: [`${agentMemoryHelperDir}/darwin-arm64`, `${agentMemoryHelperDir}/darwin-x64`, `${agentMemoryHelperDir}/manifest.json`] as readonly string[], signingPolicy: 'product-resigning-allowed' }),
});
export interface CopySdkNativeAssetsOptions {
  readonly outDir: string;
  readonly platform: 'win32' | 'darwin';
  readonly arch: 'x64' | 'arm64';
  /** Absolute path to a local copy of the pinned Koffi tgz (for example a CI cache). The same integrity and addon checks apply and nothing is fetched. */
  readonly archivePath?: string;
}
function absoluteRoot(root: string): string {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\0\r\n]/u.test(root)) throw new Error('SDK native asset root must be an absolute directory');
  return root;
}
const maxArchiveBytes = 8 * 1024 * 1024;
async function downloadArchive(): Promise<Buffer> {
  const response = await fetch(KOFFI.url, { signal: AbortSignal.timeout(30_000), redirect: 'error' });
  if (!response.ok) throw new Error(`SDK native asset download failed: ${response.status}`);
  if (Number(response.headers.get('content-length')) > maxArchiveBytes) {
    await response.body?.cancel(); throw new Error('SDK native asset archive exceeds size limit');
  }
  if (!response.body) throw new Error('SDK native asset archive body missing');
  const reader = response.body.getReader();
  const chunks: Buffer[] = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxArchiveBytes) { await reader.cancel(); throw new Error('SDK native asset archive exceeds size limit'); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, length);
}
async function readArchive(archivePath: string): Promise<Buffer> {
  if (typeof archivePath !== 'string' || !path.isAbsolute(archivePath)) throw new Error('SDK native asset archivePath must be an absolute file path');
  if ((await fs.stat(archivePath)).size > maxArchiveBytes) throw new Error('SDK native asset archive exceeds size limit');
  return fs.readFile(archivePath);
}
/** Build-time only. Fetches the integrity-pinned official Windows archive on any build host; never executes it. Both platforms copy the Agent memory helper through the release-helper copier. */
export async function copySdkNativeAssets(options: CopySdkNativeAssetsOptions): Promise<readonly string[]> {
  const root = absoluteRoot(options.outDir);
  if (!['win32', 'darwin'].includes(options.platform) || !['x64', 'arm64'].includes(options.arch)
    || (options.platform === 'win32' && options.arch !== 'x64')) throw new Error('SDK native assets: unsupported target');
  const present = await fs.readdir(root).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return []; });
  if (present.length) throw new Error('SDK native assets require a new or empty output directory');
  if (options.platform === 'darwin') {
    const files = await copyAgentMemoryHelperAssets({ outDir: path.join(root, agentMemoryHelperDir) });
    return Object.freeze(files.map(file => `${agentMemoryHelperDir}/${file}`));
  }
  const archive = options.archivePath === undefined ? await downloadArchive() : await readArchive(options.archivePath);
  if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== KOFFI.integrity) throw new Error('SDK native asset archive integrity mismatch');
  const tar = gunzipSync(archive, { maxOutputLength: 8 * 1024 * 1024 });
  const selected = new Map<string, Buffer>();
  // Read only two exact regular-file members; never extract archive paths.
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const name = header.subarray(0, 100).toString().split('\0')[0]!;
    const size = Number.parseInt(header.subarray(124, 136).toString().replace(/\0.*$/u, '').trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) throw new Error('Invalid SDK native asset archive');
    if (name === 'package/package.json' || name === 'package/win32_x64/koffi.node') {
      if ((header[156] !== 0 && header[156] !== 48) || selected.has(name)) throw new Error('Invalid SDK native asset member');
      selected.set(name, tar.subarray(offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  const metadata = JSON.parse(selected.get('package/package.json')?.toString() ?? '{}');
  const addon = selected.get('package/win32_x64/koffi.node');
  if (metadata.name !== KOFFI.package || metadata.version !== KOFFI.version || !addon || createHash('sha256').update(addon).digest('hex') !== KOFFI.sha256) throw new Error('SDK native asset package mismatch');
  const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
  let koffiEntry: string;
  try {
    koffiEntry = req.resolve('koffi');
  } catch {
    const platformPkg = req.resolve('@byok-sdk/platform/package.json');
    koffiEntry = createRequire(platformPkg).resolve('koffi');
  }
  const packageRoot = path.dirname(koffiEntry);
  const installed = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
  if (installed.version !== KOFFI.version) throw new Error('Koffi license source version mismatch');
  const license = await fs.readFile(path.join(packageRoot, 'LICENSE.txt'));
  const helperFiles = await copyAgentMemoryHelperAssets({ outDir: path.join(root, agentMemoryHelperDir), platform: 'win32' });
  const manifest = { version: 1, target: 'win32-x64', package: KOFFI.package, packageVersion: KOFFI.version,
    archiveIntegrity: KOFFI.integrity, sha256: createHash('sha256').update(addon).digest('hex') };
  await fs.mkdir(path.join(root, 'win32-x64'), { recursive: true });
  await fs.writeFile(path.join(root, 'win32-x64/koffi.node'), addon, { flag: 'wx' });
  await fs.writeFile(path.join(root, 'manifest.json'), `${JSON.stringify(manifest)}\n`, { flag: 'wx' });
  await fs.writeFile(path.join(root, 'KOFFI-LICENSE.txt'), license, { flag: 'wx' });
  return Object.freeze(['KOFFI-LICENSE.txt', 'manifest.json', 'win32-x64/koffi.node', ...helperFiles.map(file => `${agentMemoryHelperDir}/${file}`)].sort());
}
export { loadSdkKoffiAsset } from '@byok-sdk/platform';

/**
 * What a single-file product does with each published bin. `cli`: the daemon CLI, not shipped by an embedded Host.
 * `reserved-helper` and `pi-host`: re-entered through `sdkHelperHost` as `kind`. `provider-launcher`: the keys
 * custody launcher, which the product re-enters as its own command with `runPiProviderLauncher`.
 */
export type SdkDistributionBinRole = 'cli' | 'reserved-helper' | 'pi-host' | 'provider-launcher';
export interface SdkDistributionBin {
  readonly package: '@byok-sdk/cli';
  readonly role: SdkDistributionBinRole;
  readonly kind?: SdkReservedHelperKind;
}

/**
 * The supported single-file formats. Every format ships the same asset layout (`copySdkPackagingAssets` in
 * `@byok-sdk/client/packaging`): `pi` is `runtimes.pi.packageDir`, `native` is `nativeAssetRoot` and
 * `native/agent-memory-fs` is `agentMemoryHelperAssetRoot`, where the platform has native targets.
 */
export const sdkPackagingFormats = Object.freeze({
  esm: Object.freeze({ esbuildFormat: 'esm', helperHost: 'node-entry', piRuntimeForm: 'interpreter+bundle' }),
  cjs: Object.freeze({ esbuildFormat: 'cjs', helperHost: 'node-entry', piRuntimeForm: 'interpreter+bundle' }),
  sea: Object.freeze({ esbuildFormat: 'cjs', helperHost: 'executable', piRuntimeForm: 'interpreter+bundle' }),
} as const);
export type SdkPackagingFormat = keyof typeof sdkPackagingFormats;
export const sdkPackagingAssetLayout = Object.freeze({ pi: 'pi', native: 'native', agentMemoryHelper: `native/${agentMemoryHelperDir}` } as const);

/** One build target in `sdkPackagingAssetLayout`; every path is relative to the packaging output directory and `/`-separated. */
export interface SdkPackagingTarget {
  readonly piPackageDir: typeof sdkPackagingAssetLayout.pi;
  /** The `copySdkNativeAssets` target, written under `sdkPackagingAssetLayout.native`; absent on Linux. */
  readonly native?: { readonly platform: 'win32' | 'darwin'; readonly arch: 'x64' | 'arm64' };
  /** Windows x64 only. */
  readonly nativeAssetRoot?: typeof sdkPackagingAssetLayout.native;
  /** macOS and Windows x64. Linux memory needs no helper. */
  readonly agentMemoryHelperAssetRoot?: typeof sdkPackagingAssetLayout.agentMemoryHelper;
  /** The files every build of this target writes, sorted: the Pi package marker and the native files. */
  readonly requiredFiles: readonly string[];
}
/** The single source of the per-target packaging layout, for `copySdkPackagingAssets` and `resolveSdkHosting`. */
export function sdkPackagingTarget(platform: string, arch: string): SdkPackagingTarget {
  const layout = sdkPackagingAssetLayout;
  const pi = `${layout.pi}/package.json`;
  const nativeFiles = (files: readonly string[]) => files.map(file => `${layout.native}/${file}`);
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) return Object.freeze({ piPackageDir: layout.pi, requiredFiles: Object.freeze([pi]) });
  if (platform === 'darwin' && (arch === 'x64' || arch === 'arm64')) {
    return Object.freeze({ piPackageDir: layout.pi, native: Object.freeze({ platform, arch }), agentMemoryHelperAssetRoot: layout.agentMemoryHelper,
      requiredFiles: Object.freeze([...nativeFiles(sdkNativeAssetTargets.darwin.files), pi].sort()) });
  }
  if (platform === 'win32' && arch === 'x64') {
    const target = sdkNativeAssetTargets['win32-x64'];
    return Object.freeze({ piPackageDir: layout.pi, native: Object.freeze({ platform, arch }), nativeAssetRoot: layout.native,
      agentMemoryHelperAssetRoot: layout.agentMemoryHelper,
      requiredFiles: Object.freeze([...nativeFiles([...target.files, ...target.agentMemoryHelper.files]), pi].sort()) });
  }
  throw new Error(`SDK packaging assets: unsupported target ${platform}-${arch}`);
}

/** Machine-readable build inputs. Target presence is not runtime/platform qualification. */
export const sdkDistributionManifest = Object.freeze({ version: 1, piRuntimePin: byok.piRuntimePin, nodeEngine: engines.node,
  bins: Object.freeze(distributionBins as Readonly<Record<string, SdkDistributionBin>>), reservedHelperKinds: sdkReservedHelperKinds,
  nativeTargets: sdkNativeAssetTargets, formats: sdkPackagingFormats, assetLayout: sdkPackagingAssetLayout });
