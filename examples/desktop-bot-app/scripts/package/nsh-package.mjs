// Invoke through ../nsh.mjs package [--out <new-directory>] [--sign | --smoke-sign].
// Linux builders supply --runtime-file <Type 2 runtime> and --runtime-notice <license and notices>.
// Build on the target OS with the SDK built, Node's official SEA_NODE, and the Agent memory helper on macOS/Windows.
// Windows also needs ISCC.exe on PATH. Linux needs binutils, desktop-file-utils, dpkg-deb and appimagetool,
// plus a reviewed static x86-64 AppImage Type 2 runtime, supplied via --runtime-file.
// Signed macOS builds use a Developer ID identity in CSC_NAME and an existing BYOK_NOTARY_PROFILE.
// Signed Windows builds use a certificate already in the user store, selected by BYOK_WINDOWS_CERT_SHA1.
// --smoke-sign uses a throwaway Windows certificate without a timestamp.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import brand from '../../brand.config.ts';
import { bundleHost, hostLicenseInventory, seaNodeLicense } from './bundle-host.mjs';
import { checkNshTsxLicenses, checkRustLicenses, licenseReport } from './license-gate.mjs';
import { auditLinuxLinks, buildAppImage, buildDeb, stageLinuxInstall } from './nsh-linux.mjs';
import { finishMac, finishWindows, injectHost, verifyKoffi } from './nsh-sign.mjs';
import { noticeHeading, noticesText } from './notices.mjs';
import { embeddedNshPackageNotices, embeddedRustNotices } from './rust-embedded-notices.mjs';

const TARGETS = { darwin: 'macos', win32: 'windows', linux: 'linux' };

function run(tool, args, { capture = false, env } = {}) {
  const platformEnv = process.platform === 'linux' ? { LC_ALL: 'C' } : {};
  return execFileSync(tool, args, {
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, ...platformEnv, ...env },
  });
}

function signingOptions(platform, { sign, 'smoke-sign': smokeSign }, env) {
  assert.ok(!(sign && smokeSign), 'Use either --sign or --smoke-sign');
  assert.ok(!smokeSign || platform === 'win32', '--smoke-sign applies only to Windows packaging');
  if (!sign && !smokeSign) return undefined;
  if (platform === 'darwin') {
    assert.ok(env.CSC_NAME?.startsWith('Developer ID Application: ') && env.BYOK_NOTARY_PROFILE,
      'Set CSC_NAME to a Developer ID Application identity and BYOK_NOTARY_PROFILE to a notarytool keychain profile');
    return { identity: env.CSC_NAME, notaryProfile: env.BYOK_NOTARY_PROFILE };
  }
  if (platform === 'win32') {
    assert.match(env.BYOK_WINDOWS_CERT_SHA1 ?? '', /^[a-f0-9]{40}$/i, 'Set BYOK_WINDOWS_CERT_SHA1 to a certificate thumbprint in the user store');
    return { thumbprint: env.BYOK_WINDOWS_CERT_SHA1, timestamp: sign ? 'https://timestamp.digicert.com' : undefined };
  }
  throw new Error('OS signing is supported for macOS and Windows');
}

export function packageLayout(platform, config, dir) {
  const { name, id, version } = config;
  assert.match(name, /^[^<>:"/\\|?*\r\n]+$/, 'nsh.json needs a portable desktop app name');
  assert.ok(name.trim() === name && !name.endsWith('.'), 'The app name cannot have surrounding whitespace or end in a dot');
  assert.match(id, /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/, 'nsh.json needs a reverse-DNS app ID');
  assert.match(version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/, 'nsh.json needs a desktop package version');
  const stem = name.replace(/[^a-zA-Z0-9]/g, '') || 'App';
  if (platform === 'darwin') {
    const app = path.join(dir, `${name}.app`);
    const resources = path.join(app, 'Contents', 'Resources');
    return { app, resources, nsh: path.join(resources, 'nsh'), runner: path.join(app, 'Contents', 'MacOS', stem), stem };
  }
  const app = path.join(dir, name);
  return { app, resources: path.join(app, 'resources'), nsh: path.join(app, 'nsh'),
    runner: path.join(app, platform === 'win32' ? `${name}.exe` : stem), stem };
}

export function updateArchiveName({ name, version }, platform = process.platform, arch = process.arch) {
  const stem = name.replace(/[^a-zA-Z0-9]/gu, '-');
  const processor = arch === 'arm64' ? 'aarch64' : 'x86_64';
  return `${stem}-${version}-${TARGETS[platform]}-${processor}.tar.gz`;
}

export function verifyShellMetadata(nsh, { id, name, version }) {
  const packaged = JSON.parse(readFileSync(path.join(nsh, 'app.json'), 'utf8'));
  assert.deepEqual({ id: packaged.id, name: packaged.name, version: packaged.version }, { id, name, version },
    `NSH package metadata differs from nsh.json at ${nsh}`);
}

export async function runDesktopPackage(args, { root, readConfig, packageShell, readNshPackages = () => [], verifyPackagedNsh, localLicenses, assemblePackage = assemble }) {
  const { values } = parseArgs({ args, options: {
    out: { type: 'string' }, sign: { type: 'boolean' }, 'smoke-sign': { type: 'boolean' },
    'runtime-file': { type: 'string' }, 'runtime-notice': { type: 'string' },
  } });
  const { platform, arch, env } = process;
  const target = TARGETS[platform];
  if (!target || (arch !== 'x64' && !(platform === 'darwin' && arch === 'arm64'))) {
    throw new Error(`Unsupported native desktop packaging target: ${platform}-${arch}`);
  }
  const runtime = values['runtime-file'];
  const runtimeNotice = values['runtime-notice'];
  if (platform === 'linux') {
    assert.ok(runtime?.trim() && runtimeNotice?.trim(), 'Linux packaging requires --runtime-file and --runtime-notice');
  } else {
    assert.ok(runtime === undefined && runtimeNotice === undefined, '--runtime-file and --runtime-notice apply to Linux packaging');
  }
  const signing = signingOptions(platform, values, env);
  const config = readConfig(env);
  const output = values.out ? path.resolve(values.out) : path.join(root, 'dist', 'nsh-package');
  if (existsSync(output)) throw new Error(`NSH package output already exists: ${output}`);
  mkdirSync(path.dirname(output), { recursive: true });
  const work = mkdtempSync(path.join(path.dirname(output), '.nsh-package-'));
  try {
    // The sibling project preserves relative imports and holds crate sources until assembly writes their notices.
    const project = config.updater ? mkdtempSync(path.join(root, '.nsh-package-project-')) : undefined;
    try {
      await assemblePackage({ root, config, target, platform, signing, runtime, runtimeNotice, work, output,
        packageShell: options => packageShell({ ...options, project }), readNshPackages, verifyPackagedNsh, localLicenses });
    } finally {
      if (project) rmSync(project, { recursive: true, force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`NSH Mixed ${target}-${arch} package: ${output}`);
}

// Windows can deny a directory rename briefly after signing. Keep both handoffs atomic.
// Never repeat signing, copy a partial tree or delete a competing destination.
export async function movePackageDirectory(platform, from, to, move = renameSync, wait = delay) {
  for (let retry = 1; ; retry++) {
    try {
      move(from, to);
      return;
    } catch (error) {
      if (platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error?.code) || retry > 5 || existsSync(to)) throw error;
      if (retry === 1) console.warn(`Retrying Windows package rename of ${path.basename(from)} after ${error.code}`);
      await wait(100 * retry);
      if (existsSync(to)) throw error;
    }
  }
}

async function assemble({ root, config, target, platform, signing, runtime, runtimeNotice, work, output, packageShell, readNshPackages = () => [], verifyPackagedNsh, localLicenses }) {
  const shellDir = path.join(work, 'shell');
  const deliverables = path.join(work, 'out');
  const stage = path.join(work, 'host');
  const layout = packageLayout(platform, config, shellDir);
  const { app, resources, nsh, runner, stem } = layout;
  const receipt = path.join(work, 'cargo-artifacts.json');
  const crates = await packageShell({ config, target, out: shellDir, receipt });
  assert.ok(statSync(runner).isFile(), `NSH release executable missing from ${app}`);
  verifyShellMetadata(nsh, config);
  verifyPackagedNsh(nsh, config.updater);
  checkRustLicenses(crates);
  const embedded = embeddedRustNotices(crates);
  const nshPackages = readNshPackages();
  checkNshTsxLicenses(nshPackages);
  const nshEmbedded = embeddedNshPackageNotices(nshPackages);

  const metafile = await bundleHost({ format: 'sea', outDir: stage });
  const inventory = hostLicenseInventory({ root, host: stage, metafiles: [metafile] });
  const { table, refused } = licenseReport(inventory);
  console.log(table);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### NSH Mixed Host licenses ${target}\n\n${table}\n\n`);
  if (refused.length > 0) {
    throw new Error(`License gate: refused Host npm packages: ${refused.map(pkg => `${noticeHeading(pkg)} ${JSON.stringify(pkg.license)}`).join(', ')}`);
  }
  const systemLibraries = platform === 'linux' ? auditLinuxLinks([runner, path.join(stage, 'host')], run) : [];
  const hostDir = path.relative(root, stage).split(path.sep).join('/');
  const notices = noticesText({ root, packages: inventory.packages, node: seaNodeLicense(),
    firstParty: inventory.reviewed.filter(entry => !entry.package).map(entry => path.posix.relative(hostDir, entry.file)),
    nsh: { crates, packages: nshPackages, systemLibraries, embedded: [...embedded, ...nshEmbedded, ...inventory.wasmNotices] }, localLicenses });
  const host = injectHost({ stage, resources, notices, verify: platform === 'win32' ? verifyKoffi : undefined });

  mkdirSync(deliverables);
  let appImageRuntime;
  if (platform === 'darwin') {
    const plist = path.join(shellDir, `${stem}.entitlements`);
    await finishMac({ app, host, runner, bundleId: config.id, dmg: path.join(deliverables, `${config.name}.dmg`), dmgRoot: path.join(work, 'dmg'),
      appZip: path.join(work, `${path.basename(app)}.zip`),
      appEntitlements: existsSync(plist) ? plist : undefined, signing, run });
  } else if (platform === 'win32') {
    const installer = path.join(deliverables, `${config.name}-setup.exe`);
    finishWindows({ runner, host, recipe: path.join(shellDir, `${config.name}.iss`), installer, signing, run });
    assert.ok(statSync(installer).isFile(), `Inno Setup did not produce ${installer}`);
  } else {
    const linuxStage = path.join(work, 'linux');
    stageLinuxInstall({ app, stage: linuxStage, id: config.id, executable: stem, run });
    appImageRuntime = buildAppImage({ stage: linuxStage, appDir: path.join(work, `${config.name}.AppDir`), runtime: path.resolve(runtime),
      runtimeNotice: path.resolve(runtimeNotice), output: path.join(deliverables, `${config.name}-x86_64.AppImage`),
      app: config, executable: stem, systemLibraries, run });
    buildDeb({ stage: linuxStage, output: path.join(deliverables, `${brand.productId}_${config.version}_amd64.deb`),
      app: config, packageName: brand.productId, systemLibraries, run });
  }
  if (platform !== 'win32') {
    const archive = path.join(deliverables, updateArchiveName(config));
    // Pinned NSH skips AppleDouble entries when it unpacks a macOS bundle.
    run('tar', ['-czf', archive, '-C', shellDir, '--', path.basename(app)], { env: { COPYFILE_DISABLE: '1' } });
  }
  await movePackageDirectory(platform, app, path.join(deliverables, path.basename(app)));
  writeFileSync(path.join(deliverables, 'license-inventory.json'), `${JSON.stringify({
    packages: inventory.packages,
    nshPackages: nshPackages.map(({ name, version, license, source, commit }) => ({ name, version, license, source, commit })),
    crates: crates.map(({ name, version, license, source }) => ({ name, version, license, source })), systemLibraries,
    embeddedComponents: [...embedded, ...nshEmbedded].map(({ owner, component, files }) => ({ owner, component, notices: files.map(({ file }) => file) })),
    appImageRuntime,
  }, null, 2)}\n`, { flag: 'wx' });
  await movePackageDirectory(platform, deliverables, output);
}
