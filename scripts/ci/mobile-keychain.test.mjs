import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { rustPermissive } from '../../examples/desktop-bot-app/scripts/package/license-gate.mjs';

const root = new URL('../../', import.meta.url);
const rootDir = fileURLToPath(root);
const readText = relative => readFileSync(new URL(relative, root), 'utf8');

const FORBIDDEN_CRATE_PATTERN = /(?:^|[-_])(?:hpke|p256|ecdsa|elliptic|hkdf|aes|chacha|ring|openssl|rustls|byok-shell|byok-nsh-adapter|nsh-updater)(?:$|[-_])/i;
const EXACT_GIT_REV = /^[0-9a-f]{40}$/;

const FORBIDDEN_IMPORT_PATTERNS = [
  /^\s*(?:import|export)\b[^'"\n]*['"](?:node:[^'"]+|@byok-sdk\/cloud(?:\/[^'"]*)?|@byok-sdk\/server(?:\/[^'"]*)?|@byok-sdk\/client(?:\/[^'"]*)?|@byok-sdk\/core\/(?:sqlite-node|system-tool)(?:\/[^'"]*)?|nsh\/updater)['"]/m,
  /\b(?:import|require)\s*\(\s*['"](?:node:[^'"]+|@byok-sdk\/cloud(?:\/[^'"]*)?|@byok-sdk\/server(?:\/[^'"]*)?|@byok-sdk\/client(?:\/[^'"]*)?|@byok-sdk\/core\/(?:sqlite-node|system-tool)(?:\/[^'"]*)?|nsh\/updater)['"]\s*\)/,
  /ShintoKosei|nsh-miuix/i,
];

function assertExactGitRevPins(manifest, lock) {
  const lockByName = new Map((lock.packages ?? []).map(pkg => [pkg.name, pkg]));
  for (const [name, dep] of Object.entries(manifest.dependencies ?? {})) {
    if (typeof dep === 'string') {
      throw new Error(`Dependency ${name} uses a floating version string (${dep}); pin by path or exact 40-char git rev`);
    }
    if ('path' in dep) continue;
    if (!('github' in dep || 'git' in dep)) {
      throw new Error(`Dependency ${name} must be pinned by exact 40-char git rev`);
    }
    for (const floatingKey of ['tag', 'branch', 'version']) {
      if (Object.hasOwn(dep, floatingKey)) {
        throw new Error(`Dependency ${name} uses forbidden floating ref "${floatingKey}"`);
      }
    }
    assert.match(dep.rev ?? '', EXACT_GIT_REV, `Dependency ${name} rev must be an exact 40-character lowercase hex SHA`);
    const locked = lockByName.get(name);
    assert.ok(locked, `nsh.lock is missing pinned entry for ${name}`);
    assert.equal(locked.commit, dep.rev, `nsh.lock commit for ${name} differs from nsh.json rev`);
    assert.ok(
      typeof locked.source === 'string' && locked.source.includes(`?rev=${dep.rev}`),
      `nsh.lock source for ${name} must pin ?rev=${dep.rev}, got ${locked.source}`,
    );
  }
}

function assertPortableMobileSource(source, label) {
  for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
    assert.doesNotMatch(source, pattern, `Forbidden import or dependency in ${label}`);
  }
}

function listMobileProdSources(dir, relPrefix = '') {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'testing' || entry.name === 'node_modules' || entry.name === '.nsh') continue;
      files.push(...listMobileProdSources(full, rel));
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      files.push({ full, rel });
    }
  }
  return files;
}

test('byok-keychain pins NSH 0.9 version, Rust toolchain, permissive license, and zero crypto protocol crates', () => {
  const nshPin = JSON.parse(readText('examples/desktop-bot-app/scripts/nsh-pin.json'));
  const cargoToml = readText('examples/mobile-remote-app/ext/byok-keychain/Cargo.toml');
  const cargoLock = readText('examples/mobile-remote-app/ext/byok-keychain/Cargo.lock');
  const mobileToolchain = readText('examples/mobile-remote-app/ext/byok-keychain/rust-toolchain.toml');
  const desktopToolchain = readText('examples/desktop-bot-app/nsh-app/ext/byok-nsh-adapter/rust-toolchain.toml');

  assert.equal(mobileToolchain.trim(), desktopToolchain.trim());
  assert.match(cargoToml, /^edition = "2024"$/m);
  assert.match(cargoToml, /^publish = false$/m);
  const licenseMatch = /^license = "([^"]+)"$/m.exec(cargoToml);
  assert.ok(licenseMatch, 'byok-keychain Cargo.toml must declare an SPDX license');
  assert.equal(rustPermissive(licenseMatch[1]), true, `license ${licenseMatch[1]} must satisfy Rust license gate`);

  assert.match(cargoToml, new RegExp(`^nsh-core = "=${nshPin.version.replaceAll('.', '\\.')}"$`, 'm'));
  assert.match(cargoToml, new RegExp(`^nsh-platform-android = \\{ version = "=${nshPin.version.replaceAll('.', '\\.')}", default-features = false \\}$`, 'm'));

  const lockNames = [...cargoLock.matchAll(/^name = "([^"]+)"$/gm)].map(match => match[1]);
  assert.ok(lockNames.includes('byok-keychain'));
  assert.ok(lockNames.includes('nsh-core'));
  assert.ok(lockNames.includes('zeroize'));
  const forbidden = lockNames.filter(name => FORBIDDEN_CRATE_PATTERN.test(name));
  assert.deepEqual(forbidden, [], `forbidden crypto or desktop crates found in Cargo.lock: ${forbidden.join(', ')}`);
});

test('mobile-remote-app manifest pins UI kit by exact 40-char rev, restricts capabilities to https/wss, and stays isolated', () => {
  const manifest = JSON.parse(readText('examples/mobile-remote-app/nsh.json'));
  const lock = JSON.parse(readText('examples/mobile-remote-app/nsh.lock'));

  assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(), ['byok-keychain', 'nsh-design']);
  assert.deepEqual(manifest.dependencies['byok-keychain'], { path: 'ext/byok-keychain' });
  assert.equal(manifest.dependencies['nsh-design'].github, 'aimpact-inc/nsh-design');
  assertExactGitRevPins(manifest, lock);

  // Negative pin checks: floating tags, branches, version ranges, and short revs must be rejected.
  assert.throws(
    () => assertExactGitRevPins({ dependencies: { 'nsh-design': { github: 'aimpact-inc/nsh-design', tag: 'v0.3.2' } } }, lock),
    /floating ref "tag"/,
  );
  assert.throws(
    () => assertExactGitRevPins({ dependencies: { 'nsh-design': { github: 'aimpact-inc/nsh-design', branch: 'main' } } }, lock),
    /floating ref "branch"/,
  );
  assert.throws(
    () => assertExactGitRevPins({ dependencies: { 'nsh-design': { github: 'aimpact-inc/nsh-design', version: '^0.3.2' } } }, lock),
    /floating ref "version"/,
  );
  assert.throws(
    () => assertExactGitRevPins({ dependencies: { 'nsh-design': { github: 'aimpact-inc/nsh-design', rev: 'd764f8d2da8c' } } }, lock),
    /exact 40-character/,
  );

  // Capabilities: https/wss-only network.http; no hosts wildcard, no raw TCP sockets, no process/fs/host/updater.
  assert.deepEqual(manifest.capabilities, {
    network: {
      http: [{ host: '*', schemes: ['https', 'wss'] }],
    },
  });
  assert.equal(manifest.updater, undefined, 'mobile-remote-app must not configure updater.packages');
  for (const forbiddenCap of ['process', 'fs', 'host', 'updater']) {
    assert.equal(Object.hasOwn(manifest.capabilities ?? {}, forbiddenCap), false, forbiddenCap);
  }

  // Golden capabilities.expected.json checks.
  const expectedCaps = JSON.parse(readText('examples/mobile-remote-app/capabilities.expected.json'));
  assert.deepEqual(expectedCaps.network?.hosts, []);
  assert.deepEqual(expectedCaps.network?.http, [{ host: '*', schemes: ['https', 'wss'] }]);
  assert.equal(expectedCaps.network?.sockets?.length ?? 0, 0);
  assert.deepEqual(expectedCaps.process, { execute: [], exit: false, env: [] });
  assert.deepEqual(expectedCaps.fs, { read: [], write: [] });
  assert.equal(Object.hasOwn(expectedCaps, 'host'), false);
  assert.equal(Object.hasOwn(expectedCaps, 'updater'), false);
});

test('mobile-remote-app sources stay free of Node-only subpaths, @byok-sdk/cloud, and forbidden kits', () => {
  const appSource = readText('examples/mobile-remote-app/App.tsx');
  assertPortableMobileSource(appSource, 'examples/mobile-remote-app/App.tsx');

  const srcFiles = listMobileProdSources(join(rootDir, 'examples/mobile-remote-app/src'));
  assert.ok(srcFiles.length >= 10, 'expected mobile app source files under examples/mobile-remote-app/src');
  for (const file of srcFiles) {
    assertPortableMobileSource(readFileSync(file.full, 'utf8'), `examples/mobile-remote-app/src/${file.rel}`);
  }

  // Negative checks proving the portability guard catches forbidden imports.
  assert.throws(() => assertPortableMobileSource("import { createByokCloud } from '@byok-sdk/cloud';", 'neg-cloud'));
  assert.throws(() => assertPortableMobileSource("import { x } from '@byok-sdk/core/sqlite-node';", 'neg-sqlite'));
  assert.throws(() => assertPortableMobileSource("import crypto from 'node:crypto';", 'neg-node'));
});

test('iOS, Android, and host backends preserve device-only, non-synced, and fail-closed invariants', () => {
  const libRs = readText('examples/mobile-remote-app/ext/byok-keychain/src/lib.rs');
  const iosRs = readText('examples/mobile-remote-app/ext/byok-keychain/src/ios.rs');
  const androidRs = readText('examples/mobile-remote-app/ext/byok-keychain/src/android.rs');

  assert.match(iosRs, /kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly/);
  assert.match(iosRs, /kSecAttrSynchronizable\.cast\(\), kCFBooleanFalse\.cast\(\)/);

  assert.match(androidRs, /"AndroidKeyStore"/);
  assert.match(androidRs, /"AES\/GCM\/NoPadding"/);
  assert.match(androidRs, /"setRandomizedEncryptionRequired"/);
  assert.match(androidRs, /"updateAAD"/);
  assert.match(androidRs, /"getNoBackupFilesDir"/);

  // Mobile targets must never compile the headless fake or memory backend fallback.
  assert.match(libRs, /#\[cfg\(not\(any\(target_os = "ios", target_os = "android"\)\)\)\]\s*pub\(crate\) mod fake;/);
});
