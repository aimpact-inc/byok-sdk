import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  alignGeneratedWorkspaceNshLock,
  assertNshVersion,
  buildCliFromSourceEnv,
  DECLARED_CAPABILITIES,
  loadPin,
  packageConfig,
  pinnedInstallRoot,
  readBundleSourceMap,
  readPinnedRustToolchain,
  runCargoGuard,
  verifyAppConfig,
  verifyAppIcon,
  verifyBundle,
  verifyBundleSources,
  verifyBundleSpecifiers,
  verifyCapabilitiesAgainstGolden,
  verifyCargoMetadataNshProvenance,
  verifyFileSha256,
  verifyNoUpdaterPackages,
  verifyPackagedBundle,
  verifyPackagedUpdater,
  verifyReleaseRunners,
} from './nsh.mjs';

const pin = loadPin();
/** Git-rev provenance fixture: the same pin as if it tracked a nightly rev. */
const nightlyPin = { ...pin, channel: 'nightly', date: '2026-12-04' };

test('assertNshVersion accepts matching pinned CLI output and rejects channel or version drift', () => {
  const stablePin = { ...pin, channel: 'stable' };
  assert.equal(
    assertNshVersion(`nsh ${pin.version} (${pin.shortCommit})\n`, stablePin),
    `nsh ${pin.version} (${pin.shortCommit})`,
  );
  // A stable pin must reject a nightly-stamped CLI at the same commit.
  assert.throws(
    () => assertNshVersion(`nsh ${pin.version} (${pin.shortCommit} nightly 2026-12-04)`, stablePin),
    /mismatch/i,
  );
  assert.equal(
    assertNshVersion(`nsh ${pin.version} (${pin.shortCommit} nightly ${nightlyPin.date})`, nightlyPin),
    `nsh ${pin.version} (${pin.shortCommit} nightly ${nightlyPin.date})`,
  );
  // A nightly pin must reject a CLI built without NSH_CHANNEL=nightly (which stamps stable).
  assert.throws(
    () => assertNshVersion(`nsh ${pin.version} (${pin.shortCommit})`, nightlyPin),
    /mismatch/i,
  );
  assert.throws(() => assertNshVersion('nsh 0.4.0 (abcdef0)', pin), /mismatch/i);
  assert.throws(() => assertNshVersion('nsh 0.6.0 (2964346 nightly 2026-11-24)', pin), /mismatch/i);
});

test('buildCliFromSourceEnv stamps NSH_CHANNEL, SOURCE_DATE_EPOCH, fast release profile, and full-commit root', () => {
  const nightlyEnv = buildCliFromSourceEnv(nightlyPin, {});
  assert.equal(nightlyEnv.NSH_CHANNEL, 'nightly');
  assert.equal(nightlyEnv.SOURCE_DATE_EPOCH, String(Date.parse(`${nightlyPin.date}T00:00:00Z`) / 1000));
  assert.equal(nightlyEnv.CARGO_PROFILE_RELEASE_LTO, 'off');
  assert.equal(nightlyEnv.CARGO_PROFILE_RELEASE_OPT_LEVEL, '2');
  assert.equal(nightlyEnv.CARGO_PROFILE_RELEASE_CODEGEN_UNITS, '16');
  assert.equal(nightlyEnv.RUSTUP_TOOLCHAIN, readPinnedRustToolchain());

  const stableEnv = buildCliFromSourceEnv({ ...pin, channel: 'stable' }, {});
  assert.equal(stableEnv.NSH_CHANNEL, 'stable');
  assert.equal(stableEnv.SOURCE_DATE_EPOCH, undefined);

  assert.equal(
    pinnedInstallRoot(pin).replaceAll('\\', '/').endsWith(`/_ops/nsh-pinned/${pin.commit}`),
    true,
  );
});

test('verifyFileSha256 accepts matching digest and rejects tampered files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'byok-nsh-pin-test-'));
  try {
    const file = join(dir, 'sample.bin');
    const bytes = Buffer.from('byok-nsh-pinned-payload');
    writeFileSync(file, bytes);
    const expected = createHash('sha256').update(bytes).digest('hex');
    assert.equal(verifyFileSha256(file, expected.toUpperCase()), expected);
    assert.throws(() => verifyFileSha256(file, '0'.repeat(64)), /SHA-256 mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyCargoMetadataNshProvenance requires exact crates.io versions for a stable pin', () => {
  const stablePin = { ...pin, channel: 'stable' };
  const registry = 'registry+https://github.com/rust-lang/crates.io-index';
  assert.deepStrictEqual(
    verifyCargoMetadataNshProvenance({
      packages: [
        { name: 'nsh-core', version: stablePin.version, source: registry },
        { name: 'nsh-updater', version: stablePin.version, source: registry },
      ],
    }, stablePin),
    { count: 2, source: registry },
  );
  assert.throws(
    () => verifyCargoMetadataNshProvenance({
      packages: [{ name: 'nsh-core', version: '0.8.0', source: registry }],
    }, stablePin),
    /version 0\.8\.0 !== pinned/,
  );
  assert.throws(
    () => verifyCargoMetadataNshProvenance({
      packages: [{ name: 'nsh-core', version: stablePin.version, source: `git+${pin.sourceRepo}?rev=${pin.commit}#${pin.commit}` }],
    }, stablePin),
    /must come from crates\.io in stable mode/,
  );
});

test('verifyCargoMetadataNshProvenance enforces a single pinned git source', () => {
  const source = `git+${pin.sourceRepo}?rev=${pin.commit}#${pin.commit}`;
  assert.deepStrictEqual(
    verifyCargoMetadataNshProvenance({
      packages: [
        { name: 'byok-nsh-adapter', version: '0.1.0', source: null },
        {
          name: 'nsh-app-byok-nsh-adapter-macos-host',
          version: '0.1.0',
          source: null,
          manifest_path: '/tmp/repo/examples/desktop-bot-app/nsh-app/.nsh/rust/macos-host/Cargo.toml',
        },
        {
          name: 'nsh-app-byok-nsh-adapter-windows-app',
          version: '0.0.0',
          source: null,
          manifest_path: String.raw`C:\repo\nsh-app\.nsh\rust-describe\windows-app\Cargo.toml`,
        },
        { name: 'fin-ui', version: '0.0.0', source: null },
        { name: 'nsh-core', version: '0.6.0', source },
        { name: 'nsh-base', version: '0.6.0', source },
      ],
    }, nightlyPin),
    { count: 2, source },
  );

  assert.throws(
    () => verifyCargoMetadataNshProvenance({ packages: [{ name: 'nsh-core', version: '0.6.0', source: null }] }, nightlyPin),
    /unpinned path dependency/i,
  );
  assert.throws(
    () => verifyCargoMetadataNshProvenance({
      packages: [{ name: 'nsh-core', version: '0.6.1', source: 'registry+https://github.com/rust-lang/crates.io-index' }],
    }, nightlyPin),
    /expected git\+/i,
  );
  assert.throws(
    () => verifyCargoMetadataNshProvenance({
      packages: [
        { name: 'nsh-core', version: '0.6.0', source },
        { name: 'nsh-base', version: '0.6.0', source: `git+${pin.sourceRepo}?rev=deadbeef#deadbeef` },
      ],
    }, nightlyPin),
    /expected git\+/i,
  );
  assert.throws(
    () => verifyCargoMetadataNshProvenance({
      packages: [
        { name: 'nsh-core', version: '0.6.0', source },
        { name: 'nsh-core', version: '0.6.0', source: 'registry+https://github.com/rust-lang/crates.io-index' },
      ],
    }, nightlyPin),
    /nsh-core resolved from multiple sources:.*git\+.*registry\+/i,
  );
  assert.throws(
    () => verifyCargoMetadataNshProvenance({ packages: [{ name: 'serde', version: '1.0.0', source: 'registry+x' }] }, nightlyPin),
    /no nsh/i,
  );
});

test('verifyCargoMetadataNshProvenance exempts only locked third-party nsh-* nshms in nshmsRoot and fails closed otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'byok-nsh-third-party-'));
  try {
    const nshmsRoot = join(dir, 'nshms');
    const genUiDir = join(nshmsRoot, 'github.com/aimpact-inc/gen-ui/0.4.0');
    const designDir = join(nshmsRoot, 'nsh-design/0.4.1');
    const cratesGenUiDir = join(nshmsRoot, 'nsh-gen-ui/0.5.1');
    const evilDir = join(dir, 'evil/nsh-gen-ui');
    mkdirSync(genUiDir, { recursive: true });
    mkdirSync(designDir, { recursive: true });
    mkdirSync(cratesGenUiDir, { recursive: true });
    mkdirSync(evilDir, { recursive: true });
    const genUiManifest = join(genUiDir, 'Cargo.toml');
    const designManifest = join(designDir, 'Cargo.toml');
    const cratesGenUiManifest = join(cratesGenUiDir, 'Cargo.toml');
    const evilManifest = join(evilDir, 'Cargo.toml');
    writeFileSync(genUiManifest, '[package]\nname = "nsh-gen-ui"\nversion = "0.4.0"\n');
    writeFileSync(designManifest, '[package]\nname = "nsh-design"\nversion = "0.4.1"\n');
    writeFileSync(cratesGenUiManifest, '[package]\nname = "nsh-gen-ui"\nversion = "0.5.1"\n');
    writeFileSync(evilManifest, '[package]\nname = "nsh-gen-ui"\nversion = "0.4.0"\n');
    const lockPath = join(dir, 'nsh.lock');
    writeFileSync(lockPath, JSON.stringify({
      version: 2,
      packages: [
        {
          name: 'nsh-gen-ui',
          version: '0.4.0',
          source: 'git+https://github.com/aimpact-inc/gen-ui?tag=v0.4.0',
          dir: 'github.com/aimpact-inc/gen-ui/0.4.0',
          module: 'nsh-gen-ui/native',
        },
        {
          name: 'nsh-extra',
          version: pin.version,
          source: 'crates.io',
          dir: `nsh-extra/${pin.version}`,
          module: 'nsh-extra',
        },
      ],
    }));
    const cratesLockPath = join(dir, 'nsh-crates.lock');
    writeFileSync(cratesLockPath, JSON.stringify({
      version: 2,
      packages: [
        {
          name: 'nsh-design',
          version: '0.4.1',
          source: 'crates.io',
          dir: 'nsh-design/0.4.1',
          module: 'nsh-design/native',
        },
        {
          name: 'nsh-gen-ui',
          version: '0.5.1',
          source: 'crates.io',
          dir: 'nsh-gen-ui/0.5.1',
          module: 'nsh-gen-ui/native',
        },
        {
          name: 'nsh-extra',
          version: pin.version,
          source: 'crates.io',
          dir: `nsh-extra/${pin.version}`,
          module: 'nsh-extra',
        },
      ],
    }));
    const stablePin = { ...pin, channel: 'stable' };
    const registry = 'registry+https://github.com/rust-lang/crates.io-index';
    const nshCore = { name: 'nsh-core', version: stablePin.version, source: registry, repository: stablePin.sourceRepo };
    const validGenUi = {
      name: 'nsh-gen-ui',
      version: '0.4.0',
      source: null,
      manifest_path: genUiManifest,
      repository: 'https://github.com/aimpact-inc/gen-ui',
    };
    const validDesign = {
      name: 'nsh-design',
      version: '0.4.1',
      source: null,
      manifest_path: designManifest,
      repository: 'https://github.com/aimpact-inc/nsh-design',
    };
    const validCratesGenUi = {
      name: 'nsh-gen-ui',
      version: '0.5.1',
      source: null,
      manifest_path: cratesGenUiManifest,
      repository: 'https://github.com/aimpact-inc/gen-ui',
    };
    const opts = { lockPath, nshmsRoot };
    const cratesOpts = { lockPath: cratesLockPath, nshmsRoot };

    assert.deepStrictEqual(
      verifyCargoMetadataNshProvenance({ packages: [nshCore, validGenUi] }, stablePin, opts),
      { count: 1, source: registry },
    );
    assert.deepStrictEqual(
      verifyCargoMetadataNshProvenance({ packages: [nshCore, validDesign, validCratesGenUi] }, stablePin, cratesOpts),
      { count: 1, source: registry },
    );
    // A stray registry+crates.io copy of nsh-design outside nshmsRoot (e.g. unpatched dual dependency) must fail closed.
    assert.throws(
      () => verifyCargoMetadataNshProvenance({
        packages: [
          nshCore,
          validDesign,
          {
            name: 'nsh-design',
            version: '0.4.1',
            source: registry,
            manifest_path: join(dir, 'cargo-registry/nsh-design-0.4.1/Cargo.toml'),
            repository: 'https://github.com/aimpact-inc/nsh-design',
          },
        ],
      }, stablePin, cratesOpts),
      /nsh-design.*version 0\.4\.1 !== pinned/i,
    );

    // Version mismatch against nsh.lock must fail closed.
    assert.throws(
      () => verifyCargoMetadataNshProvenance({ packages: [nshCore, { ...validGenUi, version: '0.3.9' }] }, stablePin, opts),
      /nsh-gen-ui.*unpinned path dependency/i,
    );
    // Arbitrary local path outside nshmsRoot must fail closed.
    assert.throws(
      () => verifyCargoMetadataNshProvenance({ packages: [nshCore, { ...validGenUi, manifest_path: evilManifest }] }, stablePin, opts),
      /nsh-gen-ui.*unpinned path dependency/i,
    );
    // Missing repository or repository matching longbridge/nsh must never be exempted (e.g. nsh-extra / spoofed core).
    assert.throws(
      () => verifyCargoMetadataNshProvenance({ packages: [nshCore, { ...validGenUi, repository: null }] }, stablePin, opts),
      /nsh-gen-ui.*unpinned path dependency/i,
    );
    assert.throws(
      () => verifyCargoMetadataNshProvenance({ packages: [nshCore, { ...validGenUi, repository: stablePin.sourceRepo }] }, stablePin, opts),
      /nsh-gen-ui.*unpinned path dependency/i,
    );
    // Unlocked third-party nsh-* crate must fail closed.
    assert.throws(
      () => verifyCargoMetadataNshProvenance({
        packages: [nshCore, { ...validGenUi, name: 'nsh-rogue' }],
      }, stablePin, opts),
      /nsh-rogue.*unpinned path dependency/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runCargoGuard fails closed naming nsh-core before cargo compiles when a generated runner mixes crates.io and git', () => {
  const gitSource = `git+${pin.sourceRepo}?rev=${pin.commit}#${pin.commit}`;
  const runnerManifest = resolve('/repo/examples/desktop-bot-app/nsh-app/.nsh/rust/Cargo.toml');
  let compiled = false;

  assert.throws(
    () => runCargoGuard(
      ['build', '--manifest-path', runnerManifest, '-p', 'nsh-app-byok-nsh-adapter-describe'],
      {
        pin: nightlyPin,
        realCargo: 'cargo',
        realCargoWasSet: false,
        env: { CARGO: '/tmp/fake-guard', BYOK_REAL_CARGO: 'cargo', BYOK_REAL_CARGO_SET: '0' },
        verifyManifest: () => verifyCargoMetadataNshProvenance({
          packages: [
            { name: 'nsh-core', version: '0.6.0', source: gitSource },
            { name: 'nsh-core', version: '0.6.0', source: 'registry+https://github.com/rust-lang/crates.io-index' },
          ],
        }, nightlyPin),
        spawn: () => {
          compiled = true;
          return { status: 0 };
        },
      },
    ),
    /nsh-core resolved from multiple sources/i,
  );
  assert.equal(compiled, false, 'cargo build must never run when generated runner provenance fails');

  // A valid generated runner passes provenance and delegates to real cargo without recursive CARGO env.
  let spawnedArgs = null;
  let spawnedEnv = null;
  const status = runCargoGuard(
    ['build', '--manifest-path', runnerManifest, '-p', 'nsh-app-byok-nsh-adapter-describe'],
    {
      pin: nightlyPin,
      realCargo: 'cargo',
      realCargoWasSet: false,
      env: { CARGO: '/tmp/fake-guard', BYOK_REAL_CARGO: 'cargo', BYOK_REAL_CARGO_SET: '0' },
      verifyManifest: () => verifyCargoMetadataNshProvenance({
        packages: [{ name: 'nsh-core', version: '0.6.0', source: gitSource }],
      }, nightlyPin),
      spawn: (_cmd, args, opts) => {
        spawnedArgs = args;
        spawnedEnv = opts.env;
        return { status: 0 };
      },
    },
  );
  assert.equal(status, 0);
  assert.deepEqual(spawnedArgs, ['build', '--manifest-path', runnerManifest, '-p', 'nsh-app-byok-nsh-adapter-describe']);
  assert.equal(spawnedEnv.CARGO, undefined);
  assert.equal(spawnedEnv.BYOK_REAL_CARGO, undefined);

  // Non-compile subcommands (metadata) pass directly without re-running provenance.
  let metadataVerified = false;
  const metaStatus = runCargoGuard(
    ['metadata', '--format-version', '1', '--manifest-path', runnerManifest],
    {
      pin,
      realCargo: 'cargo',
      realCargoWasSet: false,
      env: {},
      verifyManifest: () => {
        metadataVerified = true;
      },
      spawn: () => ({ status: 0 }),
    },
  );
  assert.equal(metaStatus, 0);
  assert.equal(metadataVerified, false);
});

test('alignGeneratedWorkspaceNshLock pins drifted registry nsh-* crates back to the stable pin without touching third-party nshms', () => {
  const dir = mkdtempSync(join(tmpdir(), 'byok-nsh-align-lock-'));
  try {
    const nshmsRoot = join(dir, 'nshms');
    const designDir = join(nshmsRoot, 'nsh-design/0.5.0');
    mkdirSync(designDir, { recursive: true });
    const designManifest = join(designDir, 'Cargo.toml');
    writeFileSync(designManifest, '[package]\nname = "nsh-design"\nversion = "0.5.0"\n');
    const lockPath = join(dir, 'nsh.lock');
    writeFileSync(lockPath, JSON.stringify({
      version: 2,
      packages: [{
        name: 'nsh-design',
        version: '0.5.0',
        source: 'crates.io',
        dir: 'nsh-design/0.5.0',
        module: 'nsh-design/native',
      }],
    }));

    const runnerManifest = join(dir, '.nsh', 'rust', 'Cargo.toml');
    const registry = 'registry+https://github.com/rust-lang/crates.io-index';
    const stablePin = { ...pin, channel: 'stable' };
    const driftedVersion = `${stablePin.version}.99`;
    const updates = [];
    const drifted = alignGeneratedWorkspaceNshLock(runnerManifest, stablePin, {
      cargoBin: 'cargo',
      env: {},
      lockPath,
      nshmsRoot,
      readMetadata: () => ({
        packages: [
          { name: 'nsh-core', version: stablePin.version, source: registry },
          { name: 'nsh-dev', version: driftedVersion, source: registry },
          { name: 'nsh-macros', version: driftedVersion, source: registry },
          {
            name: 'nsh-design',
            version: '0.5.0',
            source: null,
            manifest_path: designManifest,
            repository: 'https://github.com/aimpact-inc/nsh-design',
          },
        ],
      }),
      execCargo: (_bin, args) => {
        updates.push(args);
      },
    });
    assert.deepEqual(drifted, [
      { name: 'nsh-dev', version: driftedVersion },
      { name: 'nsh-macros', version: driftedVersion },
    ]);
    assert.deepEqual(updates, [
      ['update', '--manifest-path', runnerManifest, '-p', `nsh-dev@${driftedVersion}`, '--precise', stablePin.version],
      ['update', '--manifest-path', runnerManifest, '-p', `nsh-macros@${driftedVersion}`, '--precise', stablePin.version],
    ]);

    // Non-generated manifests and nightly pins are never rewritten.
    assert.deepEqual(alignGeneratedWorkspaceNshLock(join(dir, 'Cargo.toml'), stablePin, {
      readMetadata: () => assert.fail('non-generated manifest must not be aligned'),
    }), []);
    assert.deepEqual(alignGeneratedWorkspaceNshLock(runnerManifest, nightlyPin, {
      readMetadata: () => assert.fail('nightly pin must not be aligned'),
    }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the packaging guard locks the release runner build and records compiled crate IDs', () => {
  const root = mkdtempSync(join(tmpdir(), 'byok-nsh-package-cargo-'));
  try {
    const receipt = join(root, 'cargo-artifacts.json');
    const runnerManifest = join(root, '.nsh', 'rust-describe', 'Cargo.toml');
    const manifests = ['build', '--manifest-path', runnerManifest, '-p',
      'nsh-app-byok-nsh-adapter-linux-app', '--no-default-features', '--features', 'js', '--profile', 'runner'];
    const options = {
      pin,
      realCargo: 'cargo',
      env: { BYOK_NSH_PACKAGE_CARGO_RECEIPT: receipt },
      verifyManifest: manifest => assert.equal(manifest, runnerManifest),
      spawn(_cargo, args) {
        assert.deepEqual(args, [...manifests, '--locked', '--message-format=json-render-diagnostics']);
        return { status: 0, stdout: [
          { reason: 'compiler-artifact', package_id: 'built' },
          { reason: 'build-finished', success: true },
        ].map(item => JSON.stringify(item)).join('\n') };
      },
    };
    assert.equal(runCargoGuard(manifests, options), 0);
    assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), ['built']);

    const testManifest = join(root, '.nsh', 'rust', 'Cargo.toml');
    const wrongWorkspace = manifests.map(arg => arg === runnerManifest ? testManifest : arg);
    assert.throws(
      () => runCargoGuard(wrongWorkspace, { ...options, verifyManifest: manifest => assert.equal(manifest, testManifest) }),
      /NSH package runner must build in .*rust-describe/,
    );

    // A release build in Cargo's own `release` profile (a development host's) is not the packaged runner.
    rmSync(receipt);
    const host = manifests.map(arg => (arg === 'runner' ? 'release' : arg));
    let passedThrough = null;
    assert.equal(runCargoGuard(host, { ...options, spawn: (_cargo, args) => { passedThrough = args; return { status: 0 }; } }), 0);
    assert.deepEqual(passedThrough, host);
    assert.equal(readdirSync(root).includes('cargo-artifacts.json'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyCapabilitiesAgainstGolden validates the ADR-055 D1 / ADR-0073 D2 golden and rejects widened or missing permissions', () => {
  const golden = {
    network: { hosts: [], http: [] },
    process: { execute: [], exit: false, env: [] },
    fs: { read: [], write: [] },
    webview: { hosts: [], runtimeOrigin: true },
    statusBar: false,
    clipboard: true,
    picker: false,
    notifications: true,
    speech: true,
    application: true,
    openUrl: { schemes: ['https'] },
  };
  verifyCapabilitiesAgainstGolden(structuredClone(golden), golden);

  // ADR-0073 D2: the WebView shows the Host's loopback viewer page only, never a web host, without trusted input or media.
  const webHost = { ...structuredClone(golden), webview: { hosts: ['*'], runtimeOrigin: true } };
  assert.throws(() => verifyCapabilitiesAgainstGolden(webHost, webHost), /webview no host/);
  for (const key of ['input', 'media']) {
    const widened = { ...structuredClone(golden), webview: { hosts: [], runtimeOrigin: true, [key]: true } };
    assert.throws(() => verifyCapabilitiesAgainstGolden(widened, widened), new RegExp(`forbids webview.${key}`));
  }
  const noViewer = { ...structuredClone(golden), webview: undefined };
  assert.throws(() => verifyCapabilitiesAgainstGolden(noViewer, noViewer), /webview no host/);

  const widenedFs = structuredClone(golden);
  widenedFs.fs.read.push('/tmp');
  assert.throws(() => verifyCapabilitiesAgainstGolden(widenedFs, golden), /golden/i);

  const widenedUrl = { ...structuredClone(golden), openUrl: { schemes: ['https', 'http'] } };
  assert.throws(
    () => verifyCapabilitiesAgainstGolden(widenedUrl, widenedUrl),
    /https only/i,
  );

  const missingApp = { ...structuredClone(golden), application: false };
  assert.throws(
    () => verifyCapabilitiesAgainstGolden(missingApp, missingApp),
    /application: true/i,
  );

  const widenedHost = { ...structuredClone(golden), host: ['*'] };
  assert.throws(
    () => verifyCapabilitiesAgainstGolden(widenedHost, widenedHost),
    /forbids host/i,
  );

  // ADR-055: the badge and the Copy button need their capabilities; the other device capabilities stay off.
  const noBadge = { ...structuredClone(golden), notifications: false };
  assert.throws(() => verifyCapabilitiesAgainstGolden(noBadge, noBadge), /notifications: true/);
  const noClipboard = { ...structuredClone(golden), clipboard: false };
  assert.throws(() => verifyCapabilitiesAgainstGolden(noClipboard, noClipboard), /clipboard: true/);
  // ADR-0074: the voice input needs speech.
  const noSpeech = { ...structuredClone(golden), speech: false };
  assert.throws(() => verifyCapabilitiesAgainstGolden(noSpeech, noSpeech), /speech: true/);
  for (const key of ['picker', 'share', 'audio', 'statusBar']) {
    const widened = { ...structuredClone(golden), [key]: true };
    assert.throws(() => verifyCapabilitiesAgainstGolden(widened, widened), new RegExp(`forbids ${key}`));
  }
});

test('verifyBundleSources rejects a source map module from a forbidden package root', () => {
  const sourceBase = '/repo/examples/desktop-bot-app/nsh-app';
  const repoRoot = '/repo';
  const check = (entry) => verifyBundleSources({ sources: ['App.tsx', entry] }, { sourceBase, repoRoot });
  check('../../../node_modules/.bun/zod@4.6.7/node_modules/zod/v4/core/core.js');
  check('../../../packages/wire/dist/index.js');
  check('../../../packages/kernel/dist/index.js');
  check('../../../packages/runtime/dist/provider-profile-entry.js');
  check('../../../packages/runtime/dist/chunk-CR7GZQ3H.js');
  check('../../../node_modules/@byok-sdk/runtime/dist/provider-profile-entry.js');
  assert.throws(
    () => check('../../../node_modules/.bun/react@19.0.0/node_modules/react/index.js'),
    /under node_modules\/react\//,
  );
  assert.throws(
    () => check('../../../node_modules/@byok-sdk/device/dist/index.js'),
    /under node_modules\/@byok-sdk\/device\//,
  );
  assert.throws(() => check('../../../packages/host/src/index.ts'), /under packages\/host\//);
  assert.throws(() => check('../../../packages/runtime/dist/index.js'), /under packages\/runtime\//);
  assert.throws(() => check('../../../packages/platform/dist/index.js'), /under packages\/platform\//);
});

test('readBundleSourceMap fails closed on a missing or unparsable map and names its path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'byok-nsh-bundle-map-test-'));
  try {
    const missing = join(dir, 'bundle.js.map');
    assert.throws(() => readBundleSourceMap(missing), (error) => error.message.includes(missing));
    writeFileSync(missing, '{not json');
    assert.throws(() => readBundleSourceMap(missing), (error) => error.message.includes(missing));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyBundleSpecifiers parses AST import, export, dynamic import() and require() and fails closed on syntax errors', () => {
  verifyBundleSpecifiers('import{a as b}from"nsh";import"nsh/base";export*from"byok-nsh-adapter";import("@byok-sdk/wire");import("@byok-sdk/runtime/provider-profile");');
  assert.throws(() => verifyBundleSpecifiers('   '), /empty/i);
  assert.throws(() => verifyBundleSpecifiers('import { from "broken";'), /failed to parse/i);
  for (const code of [
    'import{version as v}from"react";',
    'import x from"@byok-sdk/device";',
    'export*from"@byok-sdk/host/node";',
    'import y from"@byok-sdk/runtime";',
    'import z from"@byok-sdk/platform";',
    'export{a}from"hono";',
    'import"node:path";',
    'const fs=require("fs");',
    'const fs=(require)(`fs/promises`);',
    'await import("electron");',
    'await import(`electron`);',
  ]) {
    assert.throws(() => verifyBundleSpecifiers(code), /Forbidden module specifier/, code);
  }
});

test('verifyBundleSpecifiers ignores import/require text inside string literals, templates, comments, and member calls', () => {
  verifyBundleSpecifiers([
    'const example = \'Example: import "electron"\';',
    'const tmpl = `export * from "@byok-sdk/host"; require("fs")`;',
    '// import "react"\n/* await import("electron") */',
    'const note = "Runs without electron; see electron.md";',
    'const custom = { require: (x) => x }; custom.require("fs");',
    'import { a } from "nsh";',
    'console.log(example, tmpl, note, a);',
  ].join('\n'));
});

/** A version 3 source map naming `sources` (path -> original text) with their `sourcesContent`. */
function sourceMap(sources) {
  return JSON.stringify({ version: 3, sources: Object.keys(sources), sourcesContent: Object.values(sources) });
}

test('verifyBundle checks every split chunk and map and resolves map sources against dirname(bundlePath)', () => {
  const root = mkdtempSync(join(tmpdir(), 'byok-nsh-split-bundle-test-'));
  try {
    const outDir = join(root, 'out-split');
    mkdirSync(join(outDir, 'assets'), { recursive: true });
    writeFileSync(join(outDir, 'assets', 'ignore.js'), 'import "electron";');
    writeFileSync(join(outDir, 'bundle.js'), 'import{a}from"nsh";export const entry=a;');
    writeFileSync(join(outDir, 'bundle.js.map'), sourceMap({ 'App.tsx': 'export {};' }));
    writeFileSync(join(outDir, 'Settings.js'), 'import{entry}from"./bundle.js";export const s=\'Example: import "electron"\'+entry;');
    writeFileSync(join(outDir, 'Settings.js.map'), sourceMap({ 'src/Settings.tsx': 'export {};' }));

    const ok = verifyBundle(join(outDir, 'bundle.js'), { repoRoot: root, appDir: root });
    assert.equal(ok.files.length, 2);
    assert.equal(ok.totalMapSources, 2);

    // Forbidden specifier in a split chunk fails naming the chunk.
    writeFileSync(join(outDir, 'Settings.js'), 'await import("electron");');
    assert.throws(
      () => verifyBundle(join(outDir, 'bundle.js'), { repoRoot: root, appDir: root }),
      /Settings\.js.*electron/i,
    );

    // Restore clean JS; forbidden source in a split chunk map fails.
    writeFileSync(join(outDir, 'Settings.js'), 'export const s=1;');
    writeFileSync(
      join(outDir, 'Settings.js.map'),
      sourceMap({ '../node_modules/react/index.js': 'export {};' }),
    );
    assert.throws(
      () => verifyBundle(join(outDir, 'bundle.js'), { repoRoot: root, appDir: root }),
      /under node_modules\/react\//,
    );

    // Missing source map for a split chunk fails closed.
    rmSync(join(outDir, 'Settings.js.map'));
    assert.throws(
      () => verifyBundle(join(outDir, 'bundle.js'), { repoRoot: root, appDir: root }),
      /Settings\.js\.map/,
    );

    // Orphan source map without a matching JS chunk fails closed.
    writeFileSync(join(outDir, 'Settings.js.map'), sourceMap({ 'src/Settings.tsx': 'export {};' }));
    writeFileSync(join(outDir, 'Orphan.js.map'), sourceMap({ 'src/Orphan.tsx': 'export {};' }));
    assert.throws(
      () => verifyBundle(join(outDir, 'bundle.js'), { repoRoot: root, appDir: root }),
      /Orphan\.js\.map/,
    );
    rmSync(join(outDir, 'Orphan.js.map'));

    // Map sources resolve against dirname(bundlePath), not a hardcoded app directory.
    const nestedDir = join(root, 'packages', 'host', 'dist');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, 'bundle.js'), 'import{a}from"nsh";export{a};');
    writeFileSync(join(nestedDir, 'bundle.js.map'), sourceMap({ '../src/index.ts': 'export {};' }));
    assert.throws(
      () => verifyBundle(join(nestedDir, 'bundle.js'), { repoRoot: root, appDir: root }),
      /under packages\/host\//,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyBundle rejects Gallery modules and text, openUrl outside src/links.ts, links="open", Clipboard and Notifications beyond ADR-055, and maps without sourcesContent', () => {
  const root = mkdtempSync(join(tmpdir(), 'byok-nsh-isolation-test-'));
  try {
    const bundle = join(root, 'bundle.js');
    const write = (code, sources) => {
      writeFileSync(bundle, code);
      writeFileSync(`${bundle}.map`, sources === null ? JSON.stringify({ version: 3, sources: ['App.tsx'] }) : sourceMap(sources));
    };
    const linksSource = 'import { openUrl } from "nsh";\nexport const open = (url: string) => openUrl(url);';
    const markdown = 'export const M = () => <TextView links="report" onLinkPress={open} />;';
    write('import{openUrl as o}from"nsh";export const a=o;', { 'src/links.ts': linksSource, 'src/components/markdown-view.tsx': markdown });
    verifyBundle(bundle, { repoRoot: root, appDir: root });

    write('export {};', {
      'src/ui/index.ts': 'export * from "nsh-design";',
      'src/features/Settings.tsx': 'import { Button } from "../ui/index.ts";',
    });
    verifyBundle(bundle, { repoRoot: root, appDir: root });
    for (const [file, code] of [
      ['App.tsx', 'import { Button } from "nsh-design";'],
      ['src/components/mark.tsx', 'export { Icon } from "nsh-design/icons";'],
      ['src/features/Settings.tsx', 'const kit = import("nsh-design");'],
      ['src/store/example.ts', 'import { cn } from "nsh-design";'],
    ]) {
      write('export {};', { [file]: code });
      assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /Import NSH Design through src\/ui\/index\.ts/);
    }

    write('export const t="Foundations Gallery";', { 'App.tsx': 'export {};' });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /Gallery-only text "Foundations Gallery"/);
    write('export {};', { 'src/features/gallery/GalleryScreen.tsx': 'export {};' });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /Gallery module: src\/features\/gallery\/GalleryScreen\.tsx/);
    write('export {};', { 'App.tsx': 'import { installOnQuit } from "nsh/updater";' });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /forbids importing nsh\/updater in App\.tsx/);
    write('export {};', null);
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /no sourcesContent/);
    write('export {};', { 'src/features/conversation/Composer.tsx': 'import { openUrl as go } from "nsh";\nexport const x = go;' });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /openUrl in src\/features\/conversation\/Composer\.tsx/);
    write('export {};', { 'src/components/markdown-view.tsx': markdown.replace('"report"', '"open"') });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /links="open" in src\/components\/markdown-view\.tsx/);

    // ADR-055: the Copy button only writes the clipboard, and only desktop.ts uses Notifications, each in its one module.
    const copyButton = 'import { Clipboard } from "nsh";\nexport const copy = (text: string) => Clipboard.writeText(text);';
    const badge = 'import { Notifications } from "nsh";\nexport const badge = (n: number) => Notifications.setBadge(n);';
    write('export {};', { 'src/components/copy-button.tsx': copyButton, 'src/desktop.ts': badge });
    verifyBundle(bundle, { repoRoot: root, appDir: root });
    const rejects = (sources, pattern) => {
      write('export {};', sources);
      assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), pattern);
    };
    rejects({ 'src/features/settings/AgentsPanel.tsx': copyButton }, /import Clipboard in src\/features\/settings\/AgentsPanel\.tsx/);
    rejects({ 'src/components/copy-button.tsx': copyButton.replace('writeText(text)', 'readText()') }, /Clipboard\.readText in src\/components\/copy-button\.tsx/);
    rejects({ 'src/components/copy-button.tsx': copyButton.replace('{ Clipboard }', '{ Clipboard as C }') }, /: Clipboard in src\/components\/copy-button\.tsx/);
    rejects({ 'src/components/copy-button.tsx': `${copyButton}\nexport const board = Clipboard;` }, /: Clipboard in src\/components\/copy-button\.tsx/);
    rejects({ 'src/store.ts': 'import * as nsh from "nsh";\nexport const x = nsh["Clipboard"];' }, /: Clipboard in src\/store\.ts/);
    // ADR-0069: desktop.ts may also show notifications; closing them all is not part of the grant.
    write('export {};', { 'src/desktop.ts': badge.replace('setBadge(n)', 'show({ id: "a", title: "b" })') });
    verifyBundle(bundle, { repoRoot: root, appDir: root });
    rejects({ 'src/desktop.ts': badge.replace('setBadge(n)', 'closeAll()') }, /Notifications\.closeAll in src\/desktop\.ts/);
    rejects({ 'App.tsx': badge }, /import Notifications in App\.tsx/);
    // ADR-0074: only the voice input reaches Speech, and only to ask and to start.
    const voice = 'import { Speech } from "nsh-extra";\nexport const ok = () => Speech.available();\nexport const go = () => Speech.start();';
    write('export {};', { 'src/features/conversation/voice.ts': voice });
    verifyBundle(bundle, { repoRoot: root, appDir: root });
    rejects({ 'src/features/conversation/Composer.tsx': voice }, /import Speech in src\/features\/conversation\/Composer\.tsx/);
    rejects({ 'src/features/conversation/voice.ts': voice.replace('{ Speech }', '{ Speech as S }') }, /: Speech in src\/features\/conversation\/voice\.ts/);
    write('export {};', { 'src/components/markdown-view.tsx': markdown.replace('"report"', '{mode}') });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /links prop without a static value/);
    // A spread can supply links, alone or after links="report": a TextView needs links="report" after its last spread.
    const spreadOpen = 'import { TextView as T } from "nsh/base";\nexport const M = () => <T {...{ links: "open" as const }} />;';
    write('export {};', { 'src/components/markdown-view.tsx': spreadOpen });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /TextView spread without a later links="report"/);
    write('export {};', { 'src/components/markdown-view.tsx': markdown.replace('links="report"', 'links="report" {...{ links: "open" as const }}') });
    assert.throws(() => verifyBundle(bundle, { repoRoot: root, appDir: root }), /TextView spread without a later links="report"/);
    write('export {};', { 'src/components/markdown-view.tsx': markdown.replace('links="report"', '{...rest} links="report"') });
    verifyBundle(bundle, { repoRoot: root, appDir: root });

    // A map's sourcesContent must be the file on disk under the app: lowered output cannot stand in for the source.
    mkdirSync(join(root, 'app', 'src', 'components'), { recursive: true });
    writeFileSync(join(root, 'app', 'src', 'components', 'markdown-view.tsx'), markdown.replace('"report"', '"open"'));
    write('export {};', { 'src/components/markdown-view.tsx': 'export const M = (p) => h(TextView, { links: p.mode });' });
    assert.throws(
      () => verifyBundle(bundle, { repoRoot: root, appDir: join(root, 'app') }),
      /sourcesContent for src\/components\/markdown-view\.tsx differs from .*markdown-view\.tsx/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyAppConfig requires the exact ADR-055 D1 capabilities and no updater.packages', () => {
  verifyAppConfig({ name: 'BYOK Bots', capabilities: structuredClone(DECLARED_CAPABILITIES) });
  verifyAppConfig(JSON.parse(readFileSync(new URL('../nsh-app/nsh.json', import.meta.url), 'utf8')));
  assert.throws(
    () => verifyAppConfig({ capabilities: { ...structuredClone(DECLARED_CAPABILITIES), picker: true } }),
    /ADR-055 D1 set exactly/,
  );
  assert.throws(
    () => verifyAppConfig({
      capabilities: structuredClone(DECLARED_CAPABILITIES),
      updater: { url: 'https://example.com/latest.json', packages: { roots: [] } },
    }),
    /forbids updater\.packages/,
  );
  assert.throws(
    () => verifyAppConfig({
      capabilities: structuredClone(DECLARED_CAPABILITIES),
      extensions: { api: '1.0', roots: ['cm9vdA'] },
    }),
    /forbids extensions/,
  );
});

test('verifyAppIcon takes the 1024 px app icon nsh.json names, never the tray image (#2997)', () => {
  const appDir = new URL('../nsh-app/', import.meta.url).pathname;
  const config = JSON.parse(readFileSync(join(appDir, 'nsh.json'), 'utf8'));
  verifyAppIcon(config, appDir);
  assert.throws(() => verifyAppIcon({ ...config, icon: undefined }, appDir), /needs an icon/);
  assert.throws(() => verifyAppIcon({ ...config, icon: 'assets/tray/tray.png' }, appDir), /1024 x 1024/);
  assert.throws(() => verifyAppIcon({ ...config, icon: 'assets/tray/trayTemplate.svg' }, appDir), /not a PNG/);
});

test('NSH package updater config comes from the env pair', () => {
  const source = { capabilities: DECLARED_CAPABILITIES, features: ['plot'] };
  const publicKey = 'fixture-public-key';
  const feed = BYOK_UPDATE_FEED_URL => ({ BYOK_UPDATE_FEED_URL, BYOK_UPDATE_PUBLIC_KEY: publicKey });
  assert.strictEqual(packageConfig(source, {}), source);
  for (const env of [
    { BYOK_UPDATE_FEED_URL: 'https://example.test/' },
    { BYOK_UPDATE_PUBLIC_KEY: publicKey },
    { ...feed('https://example.test/'), BYOK_UPDATE_PUBLIC_KEY: ' ' },
  ]) {
    assert.throws(() => packageConfig(source, env), /both BYOK_UPDATE_FEED_URL and BYOK_UPDATE_PUBLIC_KEY/);
  }
  for (const url of ['http://example.test', 'https:///', 'https:///example.test', 'https://example.test/?', 'https://example.test/#']) {
    assert.throws(() => packageConfig(source, feed(url)), /BYOK_UPDATE_FEED_URL must be an absolute/);
  }
  assert.throws(() => packageConfig(source, feed('https://@example.test/updates')),
    /BYOK_UPDATE_FEED_URL.*without userinfo/);
  assert.throws(() => packageConfig(source, feed(' https://example.test/updates')),
    /BYOK_UPDATE_FEED_URL.*without.*whitespace/);
  assert.throws(() => packageConfig(source, feed('https://example.test/updates\u0085')),
    /BYOK_UPDATE_FEED_URL.*without.*whitespace/);
  assert.deepStrictEqual(packageConfig(source, feed('https://example.test/updates///')), {
    ...source,
    features: ['plot', 'updater'],
    updater: { url: 'https://example.test/updates/latest.json', publicKey },
  });
  const explicit = 'https://example.test/updates/latest.json';
  assert.equal(packageConfig(source, feed(explicit)).updater.url, explicit);
  assert.deepStrictEqual(source.features, ['plot']);
  assert.throws(() => packageConfig({ ...source, updater: { packages: null } }, feed(explicit)), /forbids updater\.packages/);
  assert.throws(() => packageConfig({ ...source, updater: { url: explicit } }, {}), /updater inputs through BYOK_UPDATE_FEED_URL/);
});

test('NSH package has an updater asset exactly when configured, without a packages key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'byok-nsh-packaged-updater-'));
  const updater = { url: 'https://example.test/latest.json', publicKey: 'fixture-public-key' };
  try {
    verifyPackagedUpdater(dir);
    assert.throws(() => verifyPackagedUpdater(dir, updater), /missing its updater config/);
    mkdirSync(join(dir, 'assets'));
    const file = join(dir, 'assets', 'nsh-updater.json');
    const write = config => writeFileSync(file, JSON.stringify(config));
    write(updater);
    verifyPackagedUpdater(dir, updater);
    assert.throws(() => verifyPackagedUpdater(dir), /Feedless NSH package contains/);
    write({ ...updater, packages: { roots: [] } });
    assert.throws(() => verifyPackagedUpdater(dir, updater), /forbids packages/);
    write({ ...updater, extensions: { api: '1.0', roots: ['cm9vdA'] } });
    assert.throws(() => verifyPackagedUpdater(dir, updater), /forbids extensions/);
    write({ ...updater, publicKey: 'other-key' });
    assert.throws(() => verifyPackagedUpdater(dir, updater), /updater inputs differ/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the configured package must match the verified release bundle and have its source map', () => {
  const project = mkdtempSync(join(tmpdir(), 'byok-nsh-verify-packaged-bundle-'));
  try {
    const buildOut = join(project, '.nsh', 'out');
    const nsh = join(project, 'packaged', 'nsh');
    mkdirSync(buildOut, { recursive: true });
    mkdirSync(nsh, { recursive: true });
    const bytecode = join(nsh, 'bundle.nshc');
    writeFileSync(join(buildOut, 'bundle.js'), 'export {};');
    writeFileSync(join(buildOut, 'bundle.nshc'), 'checked bytes');
    writeFileSync(bytecode, 'checked bytes');
    assert.throws(() => verifyPackagedBundle(buildOut, nsh, project), /Bundle source map not found/);
    writeFileSync(join(buildOut, 'bundle.js.map'), sourceMap({ 'App.tsx': 'export {};' }));
    verifyPackagedBundle(buildOut, nsh, project);
    writeFileSync(bytecode, 'other bytes');
    assert.throws(() => verifyPackagedBundle(buildOut, nsh, project), /bytecode differs from the verified release build/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('verifyNoUpdaterPackages accepts no nsh-updater.json or one without packages and rejects package roots', () => {
  const out = mkdtempSync(join(tmpdir(), 'byok-nsh-updater-test-'));
  try {
    verifyNoUpdaterPackages(out);
    mkdirSync(join(out, 'assets'));
    const asset = join(out, 'assets', 'nsh-updater.json');
    writeFileSync(asset, JSON.stringify({ id: 'io.byok-sdk.byok-desktop-bots', version: '0.1.0', publicKey: 'k' }));
    verifyNoUpdaterPackages(out);
    writeFileSync(asset, JSON.stringify({ id: 'io.byok-sdk.byok-desktop-bots', version: '0.1.0', packages: { roots: ['cm9vdA'] } }));
    assert.throws(() => verifyNoUpdaterPackages(out), /forbids signed packages/);
    rmSync(asset);
    // `nsh package` stages `.nsh-updater.json` and ships `nsh/assets/nsh-updater.json` inside the app bundle.
    const resources = join(out, 'BYOK Bots.app', 'Contents', 'Resources');
    mkdirSync(join(resources, 'nsh', 'assets'), { recursive: true });
    const shipped = join(resources, 'nsh', 'assets', 'nsh-updater.json');
    writeFileSync(shipped, JSON.stringify({ id: 'io.byok-sdk.byok-desktop-bots', version: '0.1.0' }));
    verifyNoUpdaterPackages(out);
    writeFileSync(shipped, JSON.stringify({ id: 'io.byok-sdk.byok-desktop-bots', version: '0.1.0', packages: { roots: ['cm9vdA'] } }));
    assert.throws(() => verifyNoUpdaterPackages(out), /forbids signed packages: .*nsh[/\\]assets[/\\]nsh-updater\.json/);
    writeFileSync(shipped, JSON.stringify({ id: 'io.byok-sdk.byok-desktop-bots', version: '0.1.0', extensions: { api: '1.0', roots: ['cm9vdA'] } }));
    assert.throws(() => verifyNoUpdaterPackages(out), /forbids signed extensions: .*nsh[/\\]assets[/\\]nsh-updater\.json/);
    rmSync(shipped);
    writeFileSync(join(out, '.nsh-updater.json'), JSON.stringify({ id: 'x', version: '0.1.0', packages: { roots: ['cm9vdA'] } }));
    assert.throws(() => verifyNoUpdaterPackages(out), /forbids signed packages: .*\.nsh-updater\.json/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('verifyReleaseRunners requires each desktop runner to start nsh-<os>-app and rejects a development policy', () => {
  const root = mkdtempSync(join(tmpdir(), 'byok-nsh-runner-test-'));
  try {
    const rustDir = join(root, '.nsh', 'rust-describe');
    const appSrc = join(root, 'adapter', 'src');
    mkdirSync(join(appSrc, 'nested'), { recursive: true });
    writeFileSync(join(appSrc, 'nested', 'quit.rs'), 'pub fn quit() {}\n');
    const runner = (os, body = `nsh_${os}_app::main()`) => {
      mkdirSync(join(rustDir, `${os}-app`), { recursive: true });
      writeFileSync(join(rustDir, `${os}-app`, 'main.rs'), `fn main() -> std::process::ExitCode {\n    ${body}\n}\n`);
    };
    for (const os of ['macos', 'linux', 'windows']) runner(os);
    // `*-host` crates are NSH's development hosts: only the `*-app` release runners count.
    mkdirSync(join(rustDir, 'macos-host'));
    writeFileSync(join(rustDir, 'macos-host', 'main.rs'), 'Policy::development()\n');
    const check = () => verifyReleaseRunners({ appDir: root, appRustSources: [appSrc] });
    assert.equal(check().files.length, 4);

    runner('linux', 'nsh_platform_linux::run_dev()');
    assert.throws(check, /must start nsh_linux_app::main\(\)/);
    runner('linux', 'let _ = Bundle::source(String::new()).with_policy(Policy::development());\n    nsh_linux_app::main()');
    assert.throws(check, /turns off Policy::harden at .*linux-app[/\\]main\.rs:2/);
    runner('linux');
    writeFileSync(join(appSrc, 'nested', 'quit.rs'), 'const P: Policy = Policy { harden: false, ..DEFAULT };\n');
    assert.throws(check, /turns off Policy::harden at .*quit\.rs:1/);
    writeFileSync(join(appSrc, 'nested', 'quit.rs'), 'pub fn f(p: &mut Policy) {\n    p.harden = false;\n}\n');
    assert.throws(check, /turns off Policy::harden at .*quit\.rs:2/);

    writeFileSync(join(appSrc, 'nested', 'quit.rs'), 'pub fn quit() {}\n');
    renameSync(rustDir, join(root, '.nsh', 'rust'));
    assert.throws(check, /Release runner missing: .*rust-describe[/\\]macos-app[/\\]main\.rs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readPinnedRustToolchain parses adapter toolchain channel and fails closed when missing', () => {
  assert.equal(readPinnedRustToolchain(), '1.98.1');
  const dir = mkdtempSync(join(tmpdir(), 'byok-nsh-toolchain-test-'));
  try {
    const file = join(dir, 'rust-toolchain.toml');
    writeFileSync(file, '[toolchain]\nprofile = "minimal"\n');
    assert.throws(() => readPinnedRustToolchain(file), error => error.message.includes(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop CI workflow runs the full 3-OS S2.5 NSH verification and test lanes', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const desktop = workflow.split('\n  desktop:\n')[1]?.split('\n  ci-required:\n')[0];
  assert.ok(desktop, 'desktop job must exist before ci-required in ci.yml');
  assert.match(desktop, /libclang-dev/);
  assert.match(desktop, /LIBCLANG_PATH=C:\\Program Files\\LLVM\\bin/);
  assert.match(desktop, /RUST_MIN_STACK=268435456/);
  assert.match(desktop, /if \[ "\$channel" = nightly \][\s\S]*nsh\.mjs build-cli-from-source/);

  const stepSections = desktop.split('\n      - name: ').slice(1);
  const indexOfStep = name => stepSections.findIndex(section => section.startsWith(`${name}\n`));
  const restoreIdx = indexOfStep('Restore pinned NSH CLI cache');
  const ensureIdx = indexOfStep('Ensure pinned NSH CLI');
  const saveIdx = indexOfStep('Save pinned NSH CLI cache');
  assert.ok(restoreIdx >= 0 && ensureIdx > restoreIdx && saveIdx > ensureIdx, 'cache restore must run before ensure and save after ensure');

  const restoreStep = stepSections[restoreIdx];
  assert.match(restoreStep, /uses:\s*actions\/cache\/restore@[0-9a-f]{40}/);
  assert.match(restoreStep, /path:\s*_ops\/nsh-pinned\/\$\{\{\s*steps\.nsh-pin\.outputs\.commit\s*\}\}/);
  assert.match(
    restoreStep,
    /key:.*\$\{\{\s*runner\.os\s*\}\}.*\$\{\{\s*runner\.arch\s*\}\}.*\$\{\{\s*steps\.nsh-pin\.outputs\.commit\s*\}\}.*\$\{\{\s*hashFiles\('examples\/desktop-bot-app\/scripts\/nsh\.mjs'\)\s*\}\}/,
  );
  const saveStep = stepSections[saveIdx];
  assert.match(saveStep, /uses:\s*actions\/cache\/save@[0-9a-f]{40}/);
  assert.match(saveStep, /if:.*steps\.nsh-cli-cache\.outputs\.cache-hit != 'true'/);
  assert.match(saveStep, /path:\s*_ops\/nsh-pinned\/\$\{\{\s*steps\.nsh-pin\.outputs\.commit\s*\}\}/);

  // Each OS runs the app, package and nsh-test lanes in parallel; each NSH lane keeps its own target cache.
  assert.match(desktop, /\n\s+lane: \[app, package, nsh-test\]\n/);
  const targetRestoreIdx = indexOfStep('Restore the NSH Rust target cache');
  const targetSaveIdx = indexOfStep('Save the NSH Rust target cache');
  const firstBuildIdx = stepSections.findIndex(section => /nsh\.mjs (?:check|test)\b/.test(section));
  assert.ok(targetRestoreIdx > ensureIdx && targetRestoreIdx < firstBuildIdx && targetSaveIdx === stepSections.length - 1,
    'the target cache is restored before the first NSH build and saved as the last step');
  assert.match(stepSections[targetRestoreIdx], /path:\s*examples\/desktop-bot-app\/nsh-app\/target\n[\s\S]*key:\s*nsh-target-\$\{\{\s*matrix\.lane\s*\}\}-\$\{\{\s*runner\.os\s*\}\}-\$\{\{\s*steps\.runner-image\.outputs\.image\s*\}\}-\$\{\{\s*runner\.arch\s*\}\}-\$\{\{\s*steps\.nsh-pin\.outputs\.commit\s*\}\}-/);
  assert.match(stepSections[targetSaveIdx], /if:.*!cancelled\(\).*steps\.nsh-target-cache\.outputs\.cache-hit != 'true'/);
  // The app lane restores its Rust target cache and installs verified cargo-nextest before the first Rust test step.
  const appRestoreIdx = indexOfStep('Restore the app Rust target cache');
  const nextestInstallIdx = indexOfStep('Install verified cargo-nextest');
  const appSaveIdx = indexOfStep('Save the app Rust target cache');
  const firstCargoIdx = stepSections.findIndex(section => /^Rust [^\n]*\(cargo nextest run --locked\)\n/.test(section));
  assert.ok(
    appRestoreIdx >= 0 && appRestoreIdx < firstCargoIdx && nextestInstallIdx >= 0 && nextestInstallIdx < firstCargoIdx && appSaveIdx === stepSections.length - 2,
    'the app Rust target cache and verified cargo-nextest must precede the first Rust test and the cache must save just before the NSH target cache',
  );
  assert.match(stepSections[appSaveIdx], /if:.*!cancelled\(\).*matrix\.lane == 'app'.*steps\.rust-app-cache\.outputs\.cache-hit != 'true'/);
  // PRs skip the macOS and Windows package lanes, main pushes the macOS one; nightly and release validation run both.
  assert.match(desktop, /exclude: \$\{\{ github\.event_name == 'pull_request' && fromJSON\('\[\{"os":"macos-latest","lane":"package"\},\{"os":"windows-latest","lane":"package"\}\]'\) \|\| github\.event_name == 'push' && fromJSON\('\[\{"os":"macos-latest","lane":"package"\}\]'\)/);
  // Windows lanes turn off Defender real-time scanning before anything else runs.
  assert.match(stepSections[1], /^Disable Windows Defender real-time scanning\n\s+if: runner\.os == 'Windows'\n[\s\S]*Set-MpPreference -DisableRealtimeMonitoring \$true/);
  const laneOf = name => stepSections[indexOfStep(name)].match(/^\s*if: (?:\$\{\{ )?matrix\.lane == '([a-z-]+)'/m)?.[1];
  assert.equal(laneOf('NSH check, release build, and capability/bundle gates'), 'package');
  assert.equal(laneOf('NSH headless tests (QuickJS + Keys + 30-vector model-route parity)'), 'nsh-test');
  assert.equal(laneOf('Verify single pinned NSH crate provenance (adapter and generated runner)'), 'package');

  for (const requiredCmd of [
    'node examples/desktop-bot-app/scripts/nsh.mjs ensure',
    'node examples/desktop-bot-app/scripts/nsh.mjs check',
    'node examples/desktop-bot-app/scripts/nsh.mjs build --release',
    'node examples/desktop-bot-app/scripts/nsh.mjs verify-capabilities',
    'node examples/desktop-bot-app/scripts/nsh.mjs verify-bundle',
    'node examples/desktop-bot-app/scripts/nsh.mjs build --release --split',
    'node examples/desktop-bot-app/scripts/nsh.mjs test',
    'node examples/desktop-bot-app/scripts/nsh.mjs verify-lock --all',
  ]) {
    const step = stepSections.find(section => section.includes(requiredCmd));
    assert.ok(step, `desktop job missing S2.5 step: ${requiredCmd}`);
    assert.doesNotMatch(step, /^\s*if:\s*runner\.os\s*==/m, `step must run on all 3 OSes: ${requiredCmd}`);
  }
  const buildGateStep = stepSections.find(section => section.includes('nsh.mjs build --release --split'));
  assert.match(
    buildGateStep,
    /nsh\.mjs build --release --split\n\s+node examples\/desktop-bot-app\/scripts\/nsh\.mjs verify-bundle/,
    'split release build must be followed by verify-bundle',
  );
});

// ADR-052 D6: feature pages and app components read semantic tokens through the kit (src/ui) only.
const STYLE_LITERALS = [
  { what: 'hex color', pattern: /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|(?=[0-9]{0,2}[a-fA-F])[0-9a-fA-F]{3})\b/ },
  { what: 'color function', pattern: /\b(?:rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\(/ },
  {
    what: 'arbitrary color, radius or font-size class',
    pattern: /\b(?:rounded(?:-[a-z]{1,2})?|text|bg|border(?:-[a-z])?|ring|outline|fill|stroke|leading|shadow)-\[/,
  },
  {
    what: 'palette color class',
    pattern:
      /\b(?:bg|text|border|ring|outline|fill|stroke|from|via|to|divide|decoration|shadow|caret)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|black|white)\b/,
  },
];

function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

test('nsh-app feature pages and app components carry no color, radius or font-size literals', () => {
  const appDir = new URL('../nsh-app/', import.meta.url);
  const files = [
    'App.tsx',
    ...['features', 'components'].flatMap((dir) =>
      readdirSync(new URL(`src/${dir}/`, appDir), { recursive: true })
        .map((file) => `src/${dir}/${String(file).replaceAll('\\', '/')}`)
        .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file)),
    ),
  ];
  assert.ok(files.length > 10, 'expected the feature pages to be scanned');
  const found = [];
  for (const file of files) {
    const lines = withoutComments(readFileSync(new URL(file, appDir), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      for (const { what, pattern } of STYLE_LITERALS) {
        const match = pattern.exec(line);
        if (match) found.push(`${file}:${index + 1}: ${what} \`${match[0]}\``);
      }
    });
  }
  assert.deepEqual(found, []);
});

// One look on every platform (src/ui/README.md): the kit never reads `platform.os` (its fonts list each OS's Chinese
// sans, ADR-052 D4); src/desktop.ts picks the platform's menu roles, tray icon, keycaps and main window title bar. No
// component, page or App.tsx reads `platform.os`.
test('nsh-app reads platform.os only in src/desktop.ts', () => {
  const appDir = new URL('../nsh-app/', import.meta.url);
  const files = [
    'App.tsx',
    ...readdirSync(new URL('src/', appDir), { recursive: true })
      .map((file) => `src/${String(file).replaceAll('\\', '/')}`)
      .filter((file) => /\.tsx?$/.test(file) && !/\.(test|fixture)\.tsx?$/.test(file)),
  ];
  const readers = files.filter((file) => /\bplatform\s*\.\s*os\b/.test(withoutComments(readFileSync(new URL(file, appDir), 'utf8'))));
  assert.deepEqual(readers.sort(), ['src/desktop.ts']);
});

// ADR-056 D8 invariant 1 and D9: model-written text has one look, so only src/components/ai-narrative.tsx names the
// `ai-narrative*` tokens. A page shows model text by composing `AiNarrative`, never by borrowing its colors.
test('nsh-app names the ai-narrative tokens only in src/components/ai-narrative.tsx', () => {
  const appDir = new URL('../nsh-app/', import.meta.url);
  const files = [
    'App.tsx',
    ...readdirSync(new URL('src/', appDir), { recursive: true })
      .map((file) => `src/${String(file).replaceAll('\\', '/')}`)
      .filter((file) => /\.tsx?$/.test(file) && !/\.(test|fixture)\.tsx?$/.test(file)),
  ];
  const readers = files.filter((file) => /-ai-narrative/.test(withoutComments(readFileSync(new URL(file, appDir), 'utf8'))));
  assert.deepEqual(readers, ['src/components/ai-narrative.tsx']);
});

// ADR-0052 D6: screens, gallery pages, stores and app components import controls through src/ui/index.ts so
// the app's registered title font, card radius and progress token apply everywhere (including dev-only Gallery).
test('nsh-app imports nsh-design only inside src/ui/', () => {
  const appDir = new URL('../nsh-app/', import.meta.url);
  const files = [
    'App.tsx',
    ...readdirSync(new URL('src/', appDir), { recursive: true })
      .map((file) => `src/${String(file).replaceAll('\\', '/')}`)
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file)),
  ];
  const direct = files.filter((file) => !file.startsWith('src/ui/')
    && /(?:\bfrom\s*|\bimport\s*\(\s*)["']nsh-design(?:\/[^"']*)?["']/.test(withoutComments(readFileSync(new URL(file, appDir), 'utf8'))));
  assert.deepEqual(direct, []);
});
