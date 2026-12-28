// The one Host build, for dev and packaged runs: the SDK assets
// (copySdkPackagingAssets) and src/host/supervise.ts bundled beside them, so the
// Host's own directory is its asset root in both. Dev runs the CommonJS bundle
// under Node; a package gets the same bundle inside a Node SEA, the recipe of
// examples/packaging/embedded-host-smoke.mjs.
//
//   node scripts/package/bundle-host.mjs --format cjs|sea   (writes dist/host/)
//
// The assets of macOS and Windows include the Agent memory helper, built with
// `bun run --filter @byok-sdk/platform build:agent-memory-helper` from verified native inputs. SEA_NODE
// names the official Node >= 25.5 binary (`--build-sea`) a SEA is made from (default: this Node);
// some package-manager builds omit the SEA fuse or LIEF.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { PI_PACKAGE_NAME, sdkNativeAssetTargets, sdkPackagingAssetLayout } from '@byok-sdk/worker';
import {
  byokSdkPackaging,
  copySdkPackagingAssets,
  sdkBundleImportMetaExemptions,
} from '@byok-sdk/cli/packaging';
import packaging from '../../extensions/packaging.mjs';
import { licenseInventory } from './license-gate.mjs';
import { rewriteMachoLcUuidFile } from './macho-uuid.mjs';
import { movePackageDirectory } from './nsh-package.mjs';
import { watchTemplateDefine } from './watch-template.mjs';

const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const GEN_UI_HOST_PACKAGE = '@aimpact-inc/gen-ui-host';
export const GEN_UI_HOST_WASM = 'gen_ui_wasm_bg.wasm';
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
const BUILD_SEA_WRITE_ERROR = "Couldn't write output executable";
const WINDOWS_RETRYABLE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const WINDOWS_RETRYABLE_UV_MESSAGES = /(?:resource busy or locked|operation not permitted|permission denied)/i;
const root = fileURLToPath(new URL('../../', import.meta.url));

/** The Host executable a bundle of `format` runs as: the CommonJS file under Node, or the SEA itself. */
export const hostFile = format => format === 'sea' ? (process.platform === 'win32' ? 'host.exe' : 'host') : 'host.cjs';

/** Copies @aimpact-inc/gen-ui-host's compiled WASM module beside the bundled Host executable (cjs or sea). */
export function copyGenUiHostWasm(outDir) {
  const manifest = manifestOf(import.meta.url, GEN_UI_HOST_PACKAGE);
  const source = path.join(path.dirname(manifest), GEN_UI_HOST_WASM);
  const bytes = readFileSync(source);
  if (bytes.length < WASM_MAGIC.length || !bytes.subarray(0, WASM_MAGIC.length).equals(WASM_MAGIC)) {
    throw new Error(`Invalid WASM binary at ${source}`);
  }
  const destination = path.join(outDir, GEN_UI_HOST_WASM);
  copyFileSync(source, destination, constants.COPYFILE_EXCL);
  return destination;
}

/** Writes this platform's Host into the new or empty `outDir`: the SDK assets, then the app's Host beside them. Returns the bundle's esbuild metafile. */
export async function bundleHost({ format, outDir }) {
  if (format !== 'cjs' && format !== 'sea') throw new Error(`Host bundle format must be cjs or sea, not ${JSON.stringify(format)}`);
  await copySdkPackagingAssets({ outDir, platform: process.platform, arch: process.arch }).catch(error => {
    if (error.code !== 'ENOENT' || !String(error.path).includes('agent-memory-fs')) throw error;
    throw new Error('The Agent memory helper is not built: run `bun run --filter @byok-sdk/platform build:agent-memory-helper` with verified native inputs, then build:host again', { cause: error });
  });
  copyGenUiHostWasm(outDir);
  return buildHostExecutable({ entry: path.join(root, 'src', 'host', 'supervise.ts'), format, executable: path.join(outDir, hostFile(format)) });
}

// Resolve the source packages as the SDK does, including packages that do not export package.json.
function manifestOf(from, name) {
  const found = createRequire(from).resolve.paths(name).map(dir => path.join(dir, name, 'package.json')).find(file => existsSync(file));
  if (!found) throw new Error(`License gate: ${name} is not resolvable from ${from}`);
  return realpathSync(found);
}

/** Inventory the Host and any additional npm code shipped by its shell. */
export function hostLicenseInventory({ root, host, metafiles, manifests = [] }) {
  const hostDir = path.relative(root, host).split(path.sep).join('/');
  const { native, pi } = sdkPackagingAssetLayout;
  const win32 = sdkNativeAssetTargets['win32-x64'];
  const worker = manifestOf(import.meta.url, '@byok-sdk/worker');
  const platform = manifestOf(import.meta.url, '@byok-sdk/platform');
  const piManifest = manifestOf(worker, PI_PACKAGE_NAME);
  const genUiHostManifest = manifestOf(import.meta.url, GEN_UI_HOST_PACKAGE);
  const unpackaged = Object.fromEntries([
    [hostFile('sea'), { provenance: "the app's Host: the bundled inputs above inside the official Node binary" }],
    [GEN_UI_HOST_WASM, { provenance: "@aimpact-inc/gen-ui-host's wasm, which bundleHost copies beside the Host executable", source: genUiHostManifest }],
    [`${pi}/photon_rs_bg.wasm`, { provenance: "photon-node's wasm, which copyPiRuntimeAssets adds to the Pi root", source: manifestOf(piManifest, '@silvia-odwyer/photon-node') }],
    ...win32.files.map(file => [`${native}/${file}`, { provenance: `${win32.package} ${win32.version}, the official koffi addon @byok-sdk/platform pins`, source: manifestOf(platform, 'koffi') }]),
    ...[...sdkNativeAssetTargets.darwin.files, ...win32.agentMemoryHelper.files].map(file => [`${native}/${file}`, { provenance: 'the Agent memory helper of @byok-sdk/platform (this repository, Apache-2.0)' }]),
  ].map(([file, entry]) => [`${hostDir}/${file}`, entry]));
  return licenseInventory({ root, metafiles, manifests, copiedRoots: [host], unpackaged, firstPartyPackages: packaging.firstPartyPackages });
}

/**
 * Bundles `entry` to `executable` (CommonJS, or that bundle inside a SEA); the executable's directory must hold the SDK assets.
 * Returns the esbuild metafile (input paths relative to the app root).
 */
export async function buildHostExecutable({ entry, format, executable, rustWasm = packaging.rustWasm ?? [] }) {
  const binaries = new Set(rustWasm.map(file => realpathSync(path.resolve(root, file))));
  const work = mkdtempSync(path.join(tmpdir(), 'byok-desktop-host-'));
  try {
    const bundle = format === 'cjs' ? executable : path.join(work, 'host.cjs');
    // The watch Worker template the Host and its custody role deploy (ADR-059 D5), embedded as bytes.
    const template = await watchTemplateDefine();
    // The entry is the bundle's main module; esbuild empties import.meta in CommonJS,
    // and the plugin refuses every empty import.meta outside its reviewed exemptions.
    // One tsconfig for every Host input: the Host imports nsh-app/nsh.json, whose folder's tsconfig extends a generated file.
    const result = await build({ absWorkingDir: root, tsconfig: path.join(root, 'tsconfig.json'), metafile: true, entryPoints: [entry], bundle: true, platform: 'node',
      format: 'cjs', target: 'node24', outfile: bundle, logLevel: 'silent', define: { 'import.meta.main': 'true', ...template.define },
      plugins: [{
        name: 'product-rust-wasm',
        setup(build) {
          build.onLoad({ filter: /\.wasm$/ }, ({ path: file }) => {
            if (binaries.has(file)) return { contents: readFileSync(file), loader: 'binary' };
          });
        },
      }, {
        name: 'browser-viewer',
        setup(build) {
          build.onLoad({ filter: /[\\/]host[\\/]browser[\\/]viewer-html\.ts$/ }, () => {
            const file = path.join(root, 'src/host/browser/viewer.html');
            return { contents: `export const readViewerHtml = async () => ${JSON.stringify(readFileSync(file, 'utf8'))};`, watchFiles: [file] };
          });
        },
      }, byokSdkPackaging({ format })] });
    for (const warning of result.warnings) {
      const file = warning.location?.file.replaceAll('\\', '/') ?? '';
      const exempt = warning.id === 'empty-import-meta' && sdkBundleImportMetaExemptions.some(site => file.endsWith(`node_modules/${site.package}/${site.file}`));
      if (!exempt) throw new Error(`unexpected build warning: ${warning.id} ${file}: ${warning.text}`);
    }
    if (format === 'sea') await injectSea(bundle, work, executable);
    return { ...result.metafile, inputs: { ...template.metafile.inputs, ...result.metafile.inputs } };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The Node binary a SEA is made from: SEA_NODE, or this Node. */
export const seaNode = () => process.env.SEA_NODE ?? process.execPath;

const NODE_LICENSE_START = 'Node.js is licensed for use as follows:';

/**
 * The LICENSE of the Node install that `binary` belongs to: beside the real binary
 * (Windows) or one level up (Unix release layout). It must be Node's own LICENSE,
 * which also carries the licenses of the code Node bundles.
 */
export function nodeLicenseFile(binary) {
  const node = realpathSync(binary);
  const licenseFile = [path.dirname(node), path.dirname(path.dirname(node))].map(dir => path.join(dir, 'LICENSE')).find(file => existsSync(file));
  if (!licenseFile) throw new Error(`No LICENSE beside the SEA's Node ${node}; use an official Node release (SEA_NODE)`);
  if (!readFileSync(licenseFile, 'utf8').startsWith(NODE_LICENSE_START)) throw new Error(`${licenseFile} is not Node's LICENSE`);
  return licenseFile;
}

/** The SEA's Node runtime for the notices: its version and its install's LICENSE. */
export function seaNodeLicense() {
  const node = seaNode();
  return { version: execFileSync(node, ['--version'], { encoding: 'utf8' }).trim(), licenseFile: nodeLicenseFile(node) };
}

export function probeSeaStageAccess(file, { open = openSync, close = closeSync, stat = statSync } = {}) {
  try {
    const { size } = stat(file);
    const fd = open(file, 'r+');
    close(fd);
    return { writable: true, size };
  } catch (error) {
    return { writable: false, code: error?.code ?? error?.message ?? 'UNKNOWN' };
  }
}

function runBuildSea(node, config) {
  const result = spawnSync(node, ['--build-sea', config], { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'] });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr ?? '').trim();
    throw Object.assign(new Error(detail || `node --build-sea exited with ${result.status ?? result.signal}`), {
      stderr: result.stderr ?? '',
      status: result.status,
    });
  }
}

// Stage each Windows attempt under a fresh non-.exe name in a sibling directory
// on the same filesystem so a locked or truncated prior file cannot poison
// retries, probe errno on failure, and publish into host.exe with one atomic rename.
export async function injectSeaExecutable({
  platform = process.platform,
  node = seaNode(),
  bundle,
  baseExecutable,
  executable,
  buildSea = runBuildSea,
  move = movePackageDirectory,
  probe = probeSeaStageAccess,
  writeConfig = writeFileSync,
  wait = delay,
  signMacAdhoc = file => {
    const { id: bundleId } = JSON.parse(readFileSync(new URL('../../nsh-app/nsh.json', import.meta.url), 'utf8'));
    rewriteMachoLcUuidFile(file, { bundleId, executableName: path.basename(executable) });
    execFileSync('codesign', ['--sign', '-', file]);
  },
}) {
  const stageDir = mkdtempSync(path.join(path.dirname(executable), '.byok-sea-'));
  let published = false;
  try {
    const winStem = path.parse(executable).name;
    let staged;
    for (let retry = 1; ; retry++) {
      staged = path.join(stageDir, platform === 'win32' ? `${winStem}.sea-stage-${retry}` : path.basename(executable));
      const config = path.join(stageDir, `sea-config-${retry}.json`);
      try {
        writeConfig(config, JSON.stringify({
          main: bundle,
          output: staged,
          ...(baseExecutable ? { executable: baseExecutable } : {}),
          disableExperimentalSEAWarning: true,
          execArgvExtension: 'none',
        }));
        await buildSea(node, config, staged);
        // --build-sea copies the source Node's mode bits; ensure owner-write for LC_UUID rewrite and codesign.
        chmodSync(staged, 0o755);
        break;
      } catch (error) {
        if (platform !== 'win32') throw error;
        const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
        const writeDenied = text.includes(BUILD_SEA_WRITE_ERROR);
        const fsDenied = WINDOWS_RETRYABLE_CODES.has(error?.code);
        if (!writeDenied && !fsDenied) throw error;
        const access = writeDenied ? probe(staged) : { writable: false, code: error.code };
        const detail = access.writable ? `writable (size=${access.size})` : `code=${access.code}`;
        const uvRetryable = writeDenied && WINDOWS_RETRYABLE_UV_MESSAGES.test(text);
        const retryable = fsDenied || uvRetryable || access.writable || WINDOWS_RETRYABLE_CODES.has(access.code);
        if (!retryable || retry > 5) {
          throw new Error(`${error.message} (${path.basename(executable)}; Windows SEA stage probe: ${detail}, attempts=${retry})`, { cause: error });
        }
        console.warn(`Retrying Windows SEA build of ${path.basename(executable)} after write failure (attempt ${retry}/5, probe: ${detail})`);
        try {
          rmSync(staged, { force: true });
        } catch {
          // Best-effort cleanup of a locked attempt; finally enforces clean removal of stageDir.
        }
        await wait(250 * retry);
      }
    }
    // --build-sea strips Mach-O signatures via LIEF; rewrite LC_UUID and ad-hoc sign before packaging re-signs inside the app.
    if (platform === 'darwin') signMacAdhoc(staged);
    await move(platform, staged, executable);
    published = true;
  } finally {
    try {
      rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (cleanupError) {
      if (published) throw cleanupError;
    }
  }
}

async function injectSea(bundle, work, executable) {
  const node = seaNode();
  const rawNode = readFileSync(node);
  if (!rawNode.includes(SEA_FUSE)) throw new Error(`${node} has no SEA fuse; set SEA_NODE to an official Node binary`);
  let baseExecutable;
  if (process.platform === 'win32') {
    const stripped = stripAuthenticodeSignature(rawNode, node);
    if (stripped !== rawNode) {
      // Non-.exe name avoids Windows AV locking the temporary stripped PE before --build-sea reads it.
      baseExecutable = path.join(work, 'node-unsigned');
      writeFileSync(baseExecutable, stripped);
    }
  }
  await injectSeaExecutable({ node, bundle, baseExecutable, executable });
}

/**
 * Drops Node's own Authenticode signature from a PE buffer in memory, as
 * codesign --remove-signature does on macOS: injection leaves it stale, and
 * signtool then refuses the SEA (0x800700C1). The certificate table is the PE
 * security directory and sits at the end of the file.
 */
export function stripAuthenticodeSignature(image, label = 'PE image') {
  if (image.length < 0x40) throw new Error(`${label} is not a PE image`);
  const pe = image.readUInt32LE(0x3c);
  if (pe + 26 > image.length || image.toString('latin1', pe, pe + 4) !== 'PE\0\0') throw new Error(`${label} is not a PE image`);
  const optional = pe + 24;
  const magic = image.readUInt16LE(optional);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error(`${label} has an unknown PE optional header`);
  const security = optional + (magic === 0x20b ? 112 : 96) + 4 * 8;
  if (security + 8 > image.length) throw new Error(`${label} is truncated before the PE security directory`);
  const offset = image.readUInt32LE(security), size = image.readUInt32LE(security + 4);
  if (size === 0) return image;
  if (offset < security + 8 || offset + size !== image.length) throw new Error(`${label}: the certificate table is not at the end of the file`);
  const stripped = Buffer.from(image.subarray(0, offset));
  stripped.writeUInt32LE(0, security);
  stripped.writeUInt32LE(0, security + 4);
  return stripped;
}

if (import.meta.main) {
  const flag = process.argv.indexOf('--format');
  const outDir = path.join(root, 'dist', 'host');
  rmSync(outDir, { recursive: true, force: true });
  await bundleHost({ format: flag < 0 ? undefined : process.argv[flag + 1], outDir });
}
