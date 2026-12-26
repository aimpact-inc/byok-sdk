import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

import {
  agentMemoryHelperSourceDigest, agentMemoryHelperSourceFiles, agentMemoryHelperTargets, artifactName,
  cargoFlags, darwinLinkFlags, deploymentTarget, helperFlags, helperOutput, helperSource, helperToolchain,
  remapDirectories, sha256, verifyCommittedHelperPin, windowsLibraryVersions, windowsLinkFlags, xcodeVersion,
} from './agent-memory-helper-source.mjs';
import { readVerifiedHelperInputs } from './check-agent-memory-helper-build.mjs';
import { agentMemoryHelperTargetDigest } from '../src/util/agent-memory-helper-digest.ts';

function run(binary, args, options = {}) {
  return execFileSync(binary, args, { encoding: 'utf8', ...options });
}

function cleanCargoEnv() {
  const build = /^(?:RUST(?:C|FLAGS|UP_TOOLCHAIN)|CARGO_(?:BUILD_|TARGET_|PROFILE_|ENCODED_RUSTFLAGS|INCREMENTAL)|MACOSX_DEPLOYMENT_TARGET|SDKROOT)/;
  const msvc = /^(?:LIB(?:PATH)?$|LINK$|_LINK_$|V(?:C|S)INSTALLDIR$|(?:__)?VSCMD_|VCTools|WindowsSDK|UniversalCRTSdkDir$|UCRTVersion$)/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !build.test(key) && (process.platform !== 'win32' || !msvc.test(key))));
}

function selectWindowsLibraries() {
  const programFiles = process.env['ProgramFiles(x86)'];
  assert.ok(programFiles && path.isAbsolute(programFiles), 'Missing the Visual Studio Installer root');
  const vswhere = path.join(programFiles, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const env = cleanCargoEnv();
  const installation = run(vswhere, [
    '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath',
  ], { env }).trim();
  assert.ok(path.isAbsolute(installation), 'Visual Studio x64 C++ toolset is unavailable');

  const keys = ['VSCMD_ARG_TGT_ARCH', 'VCToolsInstallDir', 'VCToolsVersion', 'WindowsSdkDir', 'WindowsSDKLibVersion', 'UniversalCRTSdkDir', 'UCRTVersion'];
  // Read only the values that vcvars64 selected for the native linker search.
  const command = ['call vcvars64.bat >nul', ...keys.map(key => `set ${key}`)].join(' && ');
  const output = run('cmd.exe', ['/d', '/s', '/c', command], { cwd: path.join(installation, 'VC', 'Auxiliary', 'Build'), env });
  const values = Object.fromEntries(keys.map(key => [key, new RegExp(`^${key}=([^\\r\\n]+)`, 'im').exec(output)?.[1].trim()]));
  assert.equal(values.VSCMD_ARG_TGT_ARCH, 'x64', 'Visual Studio did not select x64 libraries');
  const versions = windowsLibraryVersions({
    msvcToolsetVersion: values.VCToolsVersion,
    windowsSdkVersion: values.WindowsSDKLibVersion?.replace(/[\\/]+$/, ''),
    ucrtSdkVersion: values.UCRTVersion,
  });
  for (const key of ['VCToolsInstallDir', 'WindowsSdkDir', 'UniversalCRTSdkDir']) {
    assert.ok(values[key] && path.isAbsolute(values[key]), `Visual Studio did not select ${key}`);
  }
  assert.equal(path.basename(path.resolve(values.VCToolsInstallDir)), versions.msvcToolsetVersion, 'MSVC library directory does not match the reported toolset');
  const candidates = [
    [path.join(values.VCToolsInstallDir, 'lib', 'x64'), 'msvcrt.lib'],
    [path.join(values.WindowsSdkDir, 'Lib', versions.windowsSdkVersion, 'um', 'x64'), 'kernel32.lib'],
    [path.join(values.UniversalCRTSdkDir, 'Lib', versions.ucrtSdkVersion, 'ucrt', 'x64'), 'ucrt.lib'],
  ];
  const directories = candidates.map(([directory, library]) => {
    assert.ok(statSync(path.join(directory, library)).isFile(), `Missing ${library} in the selected x64 library directory`);
    return realpathSync(directory);
  });
  return { versions, directories };
}

function reproduce(root, target, toolchain, windowsLibraries) {
  const env = cleanCargoEnv();
  const cargoHome = path.resolve(env.CARGO_HOME || path.join(homedir(), '.cargo'));
  mkdirSync(cargoHome, { recursive: true });
  env.CARGO_HOME = realpathSync(cargoHome);
  const settings = run('rustc', [`+${toolchain}`, '-vV'], { cwd: root, env });
  assert.equal(/^release: (.+)$/m.exec(settings)?.[1], toolchain, 'Agent memory helper rustc version differs from the pin');
  assert.equal(/^host: (.+)$/m.exec(settings)?.[1], target.triple, 'Agent memory helper must build on its native runner');
  const targetDir = path.join(root, 'target');
  const prefixes = { source: root, target: targetDir, cargo: env.CARGO_HOME };
  let linker;
  let flags;
  if (process.platform === 'darwin') {
    env.MACOSX_DEPLOYMENT_TARGET = deploymentTarget;
    env.DEVELOPER_DIR = `/Applications/Xcode_${xcodeVersion}.app/Contents/Developer`;
    env.SDKROOT = run('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { env }).trim();
    linker = {
      xcode: run('xcodebuild', ['-version'], { env }).trim(),
      sdk: path.basename(env.SDKROOT),
      ld: execFileSync('xcrun', ['ld', '-version_details'], { env, encoding: 'utf8' }).trim(),
    };
    flags = darwinLinkFlags;
  } else {
    const sysroot = run('rustc', [`+${toolchain}`, '--print', 'sysroot'], { cwd: root, env }).trim();
    const lld = path.join(sysroot, 'lib', 'rustlib', target.triple, 'bin', 'rust-lld.exe');
    const { versions, directories } = windowsLibraries;
    env.LIB = directories.join(path.delimiter);
    linker = { lld: run(lld, ['-flavor', 'link', '--version'], { env }).trim(), libraryVersions: versions };
    flags = [...windowsLinkFlags, '-C', `linker=${lld}`, ...directories.flatMap(directory => ['-C', `link-arg=/LIBPATH:${directory}`])];
  }
  env.CARGO_ENCODED_RUSTFLAGS = [...remapDirectories.map(([key, destination]) => `--remap-path-prefix=${prefixes[key]}=${destination}`), ...flags].join('\x1f');
  env.CARGO_TARGET_DIR = targetDir;
  run('cargo', [`+${toolchain}`, 'build', ...cargoFlags, '--target', target.triple], { cwd: root, env, stdio: 'inherit' });
  const binary = path.join(targetDir, target.triple, 'release', process.platform === 'win32' ? 'byok-agent-memory-fs.exe' : 'byok-agent-memory-fs');
  return { bytes: readFileSync(binary), helperVersion: run(binary, ['--version'], { env: {} }).trim(), settings: settings.trim(), linker };
}

function describeMachO(bytes) {
  const result = { commands: bytes.readUInt32LE(16), commandBytes: bytes.readUInt32LE(20), bytes: bytes.length };
  for (let offset = 32, end = offset + result.commandBytes; offset < end; offset += bytes.readUInt32LE(offset + 4)) {
    const command = bytes.readUInt32LE(offset);
    if (command === 0x1d) result.signature = { start: bytes.readUInt32LE(offset + 8), length: bytes.readUInt32LE(offset + 12) };
    if (command === 0x19 && bytes.subarray(offset + 8, offset + 24).toString('ascii').startsWith('__LINKEDIT\0')) {
      result.linkedit = { vmSize: Number(bytes.readBigUInt64LE(offset + 32)), fileSize: Number(bytes.readBigUInt64LE(offset + 48)) };
    }
  }
  return { ...result, sha256: sha256(bytes) };
}

function peSectionAt(bytes, offset) {
  if (offset >= bytes.length) return 'EOF';
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return 'unknown PE region';
  const coff = bytes.readUInt32LE(0x3c) + 4;
  if (coff + 20 > bytes.length || bytes.readUInt32LE(coff - 4) !== 0x4550) return 'unknown PE region';
  const count = bytes.readUInt16LE(coff + 2);
  const table = coff + 20 + bytes.readUInt16LE(coff + 16);
  const end = table + count * 40;
  if (end > bytes.length) return 'unknown PE region';
  if (offset < end) return 'PE headers';
  for (let section = table; section < end; section += 40) {
    const start = bytes.readUInt32LE(section + 20);
    const size = bytes.readUInt32LE(section + 16);
    if (offset >= start && offset < start + size) {
      return bytes.toString('ascii', section, section + 8).split('\0', 1)[0];
    }
  }
  return 'outside PE sections';
}

function describeDifferences(left, right, isPe) {
  const offsets = [];
  const end = Math.max(left.length, right.length);
  for (let offset = 0; offset < end && offsets.length < 12; offset += 1) {
    if (left[offset] === right[offset]) continue;
    const position = `0x${offset.toString(16)}`;
    if (isPe) {
      offsets.push(`${position} (${peSectionAt(left, offset)} / ${peSectionAt(right, offset)})`);
    } else {
      offsets.push(position);
    }
  }
  return `${left.length} / ${right.length} bytes, first differences at ${offsets.join(', ')}`;
}

function produce(outDir) {
  assert.ok(path.isAbsolute(outDir), 'Use an absolute native helper output directory');
  const target = agentMemoryHelperTargets.find(target => target.name === `${process.platform}-${process.arch}`);
  assert.ok(target, 'Agent memory helper producer needs macOS arm64/x64 or Windows x64');
  if (process.env.BYOK_HELPER_TARGET) assert.equal(target.name, process.env.BYOK_HELPER_TARGET);
  const toolchain = helperToolchain();
  const sourceDigest = agentMemoryHelperSourceDigest();
  const inputs = agentMemoryHelperSourceFiles(helperSource);
  const windowsLibraries = process.platform === 'win32' ? selectWindowsLibraries() : undefined;
  if (windowsLibraries) console.log(`Windows x64 import libraries ${JSON.stringify(windowsLibraries.versions)}`);
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-helper-build-')));
  try {
    const buildPaths = ['checkout', 'first build path', 'second build path'];
    const builds = buildPaths.map(label => {
      const root = path.join(scratch, label);
      for (const input of inputs) {
        const destination = path.join(root, input);
        mkdirSync(path.dirname(destination), { recursive: true });
        copyFileSync(path.join(helperSource, input), destination);
      }
      return reproduce(root, target, toolchain, windowsLibraries);
    });
    const [asset, first, second] = builds;
    const different = builds.findIndex(build => !asset.bytes.equals(build.bytes));
    if (different !== -1) {
      const details = describeDifferences(asset.bytes, builds[different].bytes, target.name === 'win32-x64');
      assert.fail(`${target.name}: independent native build paths changed executable bytes (checkout / ${buildPaths[different]}). ${details}`);
    }
    assert.ok(/^\d+$/.test(asset.helperVersion), 'Agent memory helper --version is invalid');
    assert.equal(first.helperVersion, asset.helperVersion);
    assert.equal(second.helperVersion, asset.helperVersion);
    const digest = agentMemoryHelperTargetDigest(target.name, asset.bytes);
    const entry = { file: target.file, digestAlgorithm: target.digestAlgorithm, digest };
    const directory = path.join(outDir, artifactName(target.name));
    mkdirSync(outDir, { recursive: true });
    mkdirSync(directory);
    writeFileSync(path.join(directory, target.file), asset.bytes, { mode: 0o755 });
    let reSigning;
    if (process.platform === 'darwin') {
      const signed = path.join(scratch, target.file);
      writeFileSync(signed, asset.bytes, { mode: 0o755 });
      run('codesign', ['--force', '--sign', '-', '--identifier', 'test.byok.rust.helper', '--options', 'runtime', signed]);
      run('codesign', ['--verify', '--strict', signed]);
      const bytes = readFileSync(signed);
      assert.equal(agentMemoryHelperTargetDigest(target.name, bytes), digest);
      assert.notEqual(sha256(bytes), sha256(asset.bytes));
      reSigning = { original: describeMachO(asset.bytes), signed: describeMachO(bytes), digest };
    }
    const receipt = {
      version: 1, target: target.name, triple: target.triple, helperVersion: asset.helperVersion,
      sourceDigest, rustToolchain: toolchain, flags: helperFlags, entry, sha256: sha256(asset.bytes),
      gitSha: process.env.GITHUB_SHA ?? null, runId: process.env.GITHUB_RUN_ID ?? null,
      threeBuildsIdentical: true, compiler: asset.settings, linker: asset.linker, reSigning,
    };
    writeFileSync(path.join(directory, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
    console.log(JSON.stringify(receipt, null, 2));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args[0] === '--produce' && args.length === 2) {
  produce(args[1]);
} else if (args.length === 0) {
  const { assets, manifest } = readVerifiedHelperInputs();
  verifyCommittedHelperPin(manifest);
  mkdirSync(helperOutput, { recursive: true });
  for (const [file, bytes] of assets) {
    const binary = path.join(helperOutput, file);
    writeFileSync(binary, bytes, { mode: 0o755 });
    if (process.platform !== 'win32') chmodSync(binary, 0o755);
  }
  writeFileSync(path.join(helperOutput, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
} else {
  throw new Error('Use --produce <absolute-output-directory> or stage the verified helper input directory');
}
