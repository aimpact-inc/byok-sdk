import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(SCRIPT_DIR, '..');
const CRATE_DIR = join(APP_DIR, 'ext', 'byok-keychain');
const REPO_ROOT = join(APP_DIR, '..', '..');
const NSH_PIN = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', 'desktop-bot-app', 'scripts', 'nsh-pin.json'), 'utf8'));

function matchesPinVersion(binPath) {
  const probe = spawnSync(binPath, ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return false;
  const output = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  return output.includes(NSH_PIN.version) && output.includes(NSH_PIN.shortCommit);
}

function findInstalledBinary(root) {
  const exe = process.platform === 'win32' ? 'nsh.exe' : 'nsh';
  return [
    join(root, 'nsh', 'bin', exe),
    join(root, 'bin', exe),
    join(root, exe),
  ].find(candidate => existsSync(candidate));
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function ensurePinnedNsh() {
  const overrideBin = process.env.BYOK_NSH_BIN?.trim();
  if (overrideBin) {
    assert.ok(existsSync(overrideBin), `BYOK_NSH_BIN does not exist: ${overrideBin}`);
    assert.ok(matchesPinVersion(overrideBin), `BYOK_NSH_BIN does not match pinned NSH ${NSH_PIN.version} (${NSH_PIN.shortCommit})`);
    return overrideBin;
  }

  const installRoot = join(REPO_ROOT, '_ops', 'nsh-pinned', NSH_PIN.commit);
  const cached = findInstalledBinary(installRoot);
  if (cached && matchesPinVersion(cached)) return cached;

  const pathBin = process.platform === 'win32' ? 'nsh.exe' : 'nsh';
  if (matchesPinVersion(pathBin)) return pathBin;

  const key = `${process.platform}-${process.arch}`;
  const asset = NSH_PIN.assets[key];
  assert.ok(asset, `No pinned NSH CLI asset for platform ${key}`);

  const baseUrl = process.env.BYOK_NSH_RELEASE_BASE ?? `${NSH_PIN.sourceRepo}/releases/download/${NSH_PIN.releaseTag}`;
  const url = `${baseUrl}/${asset.file}`;
  const archivePath = join(REPO_ROOT, '_ops', 'nsh-pinned', 'downloads', `${NSH_PIN.shortCommit}-${asset.file}`);
  mkdirSync(dirname(archivePath), { recursive: true });
  try {
    const response = await fetch(url, { redirect: 'follow' });
    assert.ok(response.ok && response.body, `Failed to download ${url}: HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath));
    assert.equal(sha256File(archivePath), asset.sha256, `SHA-256 mismatch for ${asset.file}`);
  } catch (error) {
    rmSync(archivePath, { force: true });
    throw error;
  }

  rmSync(installRoot, { recursive: true, force: true });
  mkdirSync(installRoot, { recursive: true });
  if (archivePath.endsWith('.tar.gz')) {
    execFileSync('tar', ['-xzf', archivePath, '-C', installRoot], { stdio: 'inherit' });
  } else {
    execFileSync('unzip', ['-o', archivePath, '-d', installRoot], { stdio: 'inherit' });
  }
  const installed = findInstalledBinary(installRoot);
  assert.ok(installed, `Extracted ${archivePath} into ${installRoot} but found no nsh binary`);
  if (process.platform !== 'win32') chmodSync(installed, 0o755);
  assert.ok(matchesPinVersion(installed), `Extracted nsh binary does not match pinned ${NSH_PIN.version} (${NSH_PIN.shortCommit})`);
  return installed;
}

function runChecked(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} ${args.join(' ')} exited with ${result.status}`);
}

test('byok-keychain Rust crate compiles with -D warnings and passes cargo test --locked', () => {
  runChecked('cargo', ['test', '--locked'], {
    cwd: CRATE_DIR,
    env: { ...process.env, RUSTFLAGS: '-D warnings' },
  });
});

test('mobile-remote-app passes pinned nsh check and nsh test under Policy::harden', async () => {
  const nshBin = await ensurePinnedNsh();
  runChecked(nshBin, ['check'], { cwd: APP_DIR });
  runChecked(nshBin, ['test'], { cwd: APP_DIR });
});
