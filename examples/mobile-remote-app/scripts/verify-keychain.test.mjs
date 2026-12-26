import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(SCRIPT_DIR, '..');
const CRATE_DIR = join(APP_DIR, 'ext', 'byok-keychain');
const REPO_ROOT = join(APP_DIR, '..', '..');
const NSH_PIN = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', 'desktop-bot-app', 'scripts', 'nsh-pin.json'), 'utf8'));

const FORBIDDEN_BUNDLE_MARKERS = [
  '/node_modules/react/',
  '/node_modules/react-dom/',
  '/node_modules/hono/',
  '/node_modules/electron/',
  '/node_modules/@byok-sdk/device/',
  '/packages/device/',
  '/node_modules/@byok-sdk/worker/',
  '/packages/worker/',
  '/node_modules/@byok-sdk/cli/',
  '/packages/cli/',
  '/node_modules/@byok-sdk/host/',
  '/packages/host/',
  '/node_modules/@byok-sdk/store/',
  '/packages/store/',
  '/node_modules/@byok-sdk/platform/',
  '/packages/platform/',
  '/node_modules/@byok-sdk/runtime/',
  '/packages/runtime/',
  '/sqlite-node.',
  '/sqlite.',
  '/system-tool.',
  '/src/testing/',
];

const FORBIDDEN_RUNTIME_SPECIFIER = /['"](?:node:[a-z0-9_/-]+|@byok-sdk\/(?:device|worker|cli|host|store|platform|runtime)(?:\/[^'"]*)?|nsh\/updater)['"]/;
const DEVELOPMENT_POLICY_PATTERN = /\bPolicy::development\b|\bharden\s*[:=]\s*false\b|\.with_policy\s*\(/;

function rustToolEnv(baseEnv = process.env) {
  const toolchainFile = join(CRATE_DIR, 'rust-toolchain.toml');
  const channelMatch = existsSync(toolchainFile)
    ? /^channel\s*=\s*"([^"]+)"$/m.exec(readFileSync(toolchainFile, 'utf8'))
    : null;
  if (!channelMatch) return { ...baseEnv };

  const rustupHome = baseEnv.RUSTUP_HOME?.trim() || join(homedir(), '.rustup');
  const toolchainsDir = join(rustupHome, 'toolchains');
  if (!existsSync(toolchainsDir)) return { ...baseEnv };
  const prefix = `${channelMatch[1]}-`;
  const matchDir = readdirSync(toolchainsDir).find(name => name.startsWith(prefix));
  if (!matchDir) return { ...baseEnv };
  const binDir = join(toolchainsDir, matchDir, 'bin');
  if (!existsSync(binDir)) return { ...baseEnv };
  return {
    ...baseEnv,
    PATH: `${binDir}${delimiter}${baseEnv.PATH ?? ''}`,
  };
}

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

function verifyMobileBundleOutput(outDir) {
  const builtCapsPath = join(outDir, 'capabilities.json');
  const expectedCapsPath = join(APP_DIR, 'capabilities.expected.json');
  assert.ok(existsSync(builtCapsPath), `Missing built capabilities.json at ${builtCapsPath}`);
  assert.ok(existsSync(expectedCapsPath), `Missing golden capabilities.expected.json at ${expectedCapsPath}`);
  const actualCaps = JSON.parse(readFileSync(builtCapsPath, 'utf8'));
  const expectedCaps = JSON.parse(readFileSync(expectedCapsPath, 'utf8'));
  assert.deepEqual(actualCaps, expectedCaps, 'Built capabilities.json differs from capabilities.expected.json golden');

  for (const updaterFile of ['nsh-updater.json', '.nsh-updater.json']) {
    const candidate = join(outDir, updaterFile);
    if (existsSync(candidate)) {
      const cfg = JSON.parse(readFileSync(candidate, 'utf8'));
      assert.equal(cfg.packages?.roots?.length ?? 0, 0, `Forbidden updater.packages in ${candidate}`);
    }
  }

  const bundlePath = join(outDir, 'bundle.js');
  const mapPath = join(outDir, 'bundle.js.map');
  assert.ok(existsSync(bundlePath), `Missing built bundle.js at ${bundlePath}`);
  assert.ok(existsSync(mapPath), `Missing built bundle.js.map at ${mapPath}`);

  const bundleCode = readFileSync(bundlePath, 'utf8');
  assert.ok(bundleCode.trim().length > 0, 'bundle.js must not be empty');
  const map = JSON.parse(readFileSync(mapPath, 'utf8'));
  assert.ok(Array.isArray(map.sources) && map.sources.length > 0, 'bundle.js.map must list sources');
  assertBundleSourcesClean(map.sources, bundleCode, outDir);
}

function assertBundleSourcesClean(sources, bundleCode, sourceBase) {
  for (const entry of sources) {
    const resolved = resolve(sourceBase, entry).replaceAll('\\', '/');
    const repoRel = relative(REPO_ROOT, resolved).replaceAll('\\', '/');
    const candidate = `/${repoRel.startsWith('..') ? resolved : repoRel}`;
    const hit = FORBIDDEN_BUNDLE_MARKERS.find(marker => candidate.includes(marker));
    assert.equal(hit, undefined, `Forbidden module in mobile release bundle: ${entry} (matched ${hit})`);
  }
  assert.doesNotMatch(bundleCode, FORBIDDEN_RUNTIME_SPECIFIER, 'Forbidden runtime import specifier left in bundle.js');
}

function assertKeychainRustHardened() {
  const srcDir = join(CRATE_DIR, 'src');
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.rs')) continue;
    const text = readFileSync(join(srcDir, entry.name), 'utf8');
    assert.doesNotMatch(text, DEVELOPMENT_POLICY_PATTERN, `byok-keychain must never disable Policy::harden (${entry.name})`);
  }
}

test('byok-keychain Rust crate compiles with -D warnings, keeps Policy::harden, and passes cargo test --locked', () => {
  assertKeychainRustHardened();
  runChecked('cargo', ['test', '--locked'], {
    cwd: CRATE_DIR,
    env: { ...rustToolEnv(), RUSTFLAGS: '-D warnings' },
  });
});

function listHeadlessTests(dir, relPrefix = 'src') {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = `${relPrefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listHeadlessTests(full, rel));
    } else if (/\.test\.tsx?$/.test(entry.name)) {
      files.push(rel);
    }
  }
  return files.sort();
}

test('mobile-remote-app passes pinned nsh check, release bundle & golden capability checks, and hardened nsh test', async () => {
  const nshBin = await ensurePinnedNsh();
  const env = rustToolEnv();

  runChecked(nshBin, ['check'], { cwd: APP_DIR, env });
  runChecked(nshBin, ['build', '--release', 'App.tsx'], { cwd: APP_DIR, env });
  verifyMobileBundleOutput(join(APP_DIR, '.nsh', 'out'));

  // Negative bundle provenance checks: non-portable Stage E packages, Node-only store subpaths, node:* builtins, and test harness fail closed.
  assert.throws(() => assertBundleSourcesClean(['../../../../packages/host/dist/index.js'], '', join(APP_DIR, '.nsh', 'out')));
  assert.throws(() => assertBundleSourcesClean(['../../../../packages/store/dist/sqlite.js'], '', join(APP_DIR, '.nsh', 'out')));
  assert.throws(() => assertBundleSourcesClean(['../../src/testing/MockHostApp.tsx'], '', join(APP_DIR, '.nsh', 'out')));
  assert.throws(() => assertBundleSourcesClean([], 'import "node:crypto";', join(APP_DIR, '.nsh', 'out')));

  const headlessTests = listHeadlessTests(join(APP_DIR, 'src'));
  assert.ok(headlessTests.length >= 3, `Expected headless test files under src/, got ${headlessTests.join(', ')}`);
  for (const testFile of headlessTests) {
    runChecked(nshBin, ['test', testFile], { cwd: APP_DIR, env });
  }
});
