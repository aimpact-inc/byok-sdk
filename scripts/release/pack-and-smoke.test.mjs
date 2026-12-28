import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  assertInstalledPiRuntime, parseBunLock, parseNpmPackFilename, parsePiRuntimeIdentity, PI_DEPENDENCY_SPECIFIER,
  PI_DIRECT_CLOSURE, PI_RUNTIME_CLOSURE, readInstalledPiClosure, assertRecordedPiClosureIntegrity,
  piCertificateIdentityPattern, readLockedPiClosure,
} from './pi-runtime-identity.mjs';
import { assertNoStorePaths } from './published-store-paths.mjs';
import { assertNpmKernelClosure, assertSingleVersionSet, smokeInstallDependencies } from './install-graph.mjs';
import { nodeNextConsumerProbe } from './node-next-consumer-probe.mjs';
import { checkArchcontextModuleParity } from './check-package-graph.mjs';
import { checkRetiredIdentities } from './check-retired-identities.mjs';
import { assertEveryCasePassed, assertInstalledFromTarballs, cleanInstallPlan, requiredCases } from './packed-examples.mjs';

const releasePackSource = readFileSync(
  fileURLToPath(new URL('./pack-and-smoke.mjs', import.meta.url)),
  'utf8',
);

test('the packed dependency check rejects the stale core edge that keys 0.2.0 was published with', () => {
  const script = fileURLToPath(new URL('./pack-and-smoke.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--self-test-stale-keys-edge'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /negative control detected the registry @byok-sdk\/keys@0\.2\.0 -> @byok-sdk\/core@0\.4\.2 stale edge/);
});

test('installed package graph rejects unexpected, nested, and missing versions', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'byok-install-graph-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'node_modules/@byok-sdk/kernel');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@byok-sdk/kernel', version: '1.0.0' }));
  assert.doesNotThrow(() => assertSingleVersionSet(root, { '@byok-sdk/kernel': '1.0.0' }, 'test'));
  assert.throws(() => assertSingleVersionSet(root, { '@byok-sdk/kernel': '2.0.0' }, 'test'), /expected 2.0.0/);
  assert.throws(() => assertSingleVersionSet(root, {}, 'test'), /unexpected/);
  assert.throws(() => assertSingleVersionSet(root, { '@byok-sdk/kernel': '1.0.0', '@byok-sdk/cli': '1.0.0' }, 'test'), /missing/);
  const nested = path.join(pkg, 'node_modules/@byok-sdk/kernel');
  mkdirSync(nested, { recursive: true });
  writeFileSync(path.join(nested, 'package.json'), JSON.stringify({ name: '@byok-sdk/kernel', version: '1.0.0' }));
  assert.throws(() => assertSingleVersionSet(root, { '@byok-sdk/kernel': '1.0.0' }, 'test'), /nested copies/);
  assert.doesNotThrow(() => assertNpmKernelClosure({ dependencies: { '@byok-sdk/kernel': { version: '1.0.0' } } }, '1.0.0', 'test'));
  assert.throws(() => assertNpmKernelClosure({ dependencies: { '@byok-sdk/kernel': { version: '2.0.0' } } }, '1.0.0', 'test'), /expected only/);
});

test('a packed peer is installed from the matching local artifact and external peers must agree', () => {
  const device = { package: '@byok-sdk/device', version: '1.0.0', file: 'device.tgz',
    runtimeDependencies: { peerDependencies: { external: '^2.0.0' } } };
  const bot = { package: '@byok-sdk/bot-collaboration', version: '1.0.0', file: 'bot.tgz',
    runtimeDependencies: { peerDependencies: { '@byok-sdk/device': '1.0.0', external: '^2.0.0' } } };
  assert.deepEqual(smokeInstallDependencies([bot, device]), {
    '@byok-sdk/device': 'file:./artifacts/device.tgz', '@byok-sdk/bot-collaboration': 'file:./artifacts/bot.tgz', external: '^2.0.0',
  });
  assert.throws(() => smokeInstallDependencies([bot]), /missing packed peer/);
  assert.throws(() => smokeInstallDependencies([bot, { ...device, version: '1.1.0' }]), /does not match/);
  assert.throws(() => smokeInstallDependencies([bot, { ...device, runtimeDependencies: {
    peerDependencies: { external: '^3.0.0' },
  } }]), /different peer specs/);
});

test('a clean example install names only packed versions and accepts only the packed tarballs', () => {
  const packed = { releaseVersion: '1.0.0', packages: [
    { package: '@byok-sdk/server', file: 'server.tgz', sha512Integrity: 'sha512-server', runtimeDependencies: { dependencies: { '@byok-sdk/core': '1.0.0', hono: '4' } } },
    { package: '@byok-sdk/core', file: 'core.tgz', sha512Integrity: 'sha512-core', runtimeDependencies: {} },
    { package: '@byok-sdk/keys', file: 'keys.tgz', sha512Integrity: 'sha512-keys', runtimeDependencies: {} },
  ] };
  const manifests = {
    'examples/a': { name: '@byok-sdk/example-a', version: '0.0.1', dependencies: { '@byok-sdk/example-b': 'workspace:*', hono: '^4' } },
    'examples/b': { name: '@byok-sdk/example-b', version: '0.0.2', devDependencies: { '@byok-sdk/server': 'workspace:*' } },
  };
  const { workspaces, tarballs } = cleanInstallPlan('examples/a', manifests, packed);
  assert.deepEqual(workspaces['examples/a'].dependencies, { '@byok-sdk/example-b': '0.0.2', hono: '^4' });
  assert.deepEqual(workspaces['examples/b'].devDependencies, { '@byok-sdk/server': '1.0.0' });
  assert.deepEqual(Object.keys(tarballs).sort(), ['@byok-sdk/core', '@byok-sdk/server']);
  assert.throws(() => cleanInstallPlan('examples/b', { 'examples/b': manifests['examples/b'] }, { ...packed, packages: [] }), /neither a packed package/);

  const lock = { packages: { '': {}, 'node_modules/@byok-sdk/example-a': { link: true, resolved: 'examples/a' },
    'node_modules/@byok-sdk/server': { resolved: 'file:artifacts/server.tgz', integrity: 'sha512-server' },
    'node_modules/@byok-sdk/core': { resolved: 'file:artifacts/core.tgz', integrity: 'sha512-core' } } };
  assert.doesNotThrow(() => assertInstalledFromTarballs(lock, tarballs));
  const published = structuredClone(lock);
  published.packages['node_modules/@byok-sdk/core'].resolved = 'https://registry.npmjs.org/@byok-sdk/core/-/core-1.0.0.tgz';
  assert.throws(() => assertInstalledFromTarballs(published, tarballs), /not from the packed tarball/);
  delete published.packages['node_modules/@byok-sdk/core'];
  assert.throws(() => assertInstalledFromTarballs(published, tarballs), /not installed: @byok-sdk\/core/);
});

test('a packed example fails when a case is skipped or missing', () => {
  const report = statuses => ({ testResults: [{ assertionResults: Object.entries(statuses).map(([title, status]) => ({ title, status })) }] });
  const passed = Object.fromEntries(requiredCases.map(name => [name, 'passed']));
  assert.doesNotThrow(() => assertEveryCasePassed(report(passed), 'example'));
  assert.throws(() => assertEveryCasePassed(report({ ...passed, retry: 'skipped' }), 'example'), /retry=skipped/);
  const { cancel: _cancel, ...missing } = passed;
  assert.throws(() => assertEveryCasePassed(report(missing), 'example'), /every case must run and pass/);
  assert.throws(() => assertEveryCasePassed({ testResults: [] }, 'example'), /\(none\)/);
});

test('NodeNext probe accepts real declarations and rejects an any-typed consumer', async t => {
  for (const declaration of ['export declare function createDaemonWithAdapters(): void;', 'export declare const createDaemonWithAdapters: any;']) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'byok-node-next-probe-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const pkg = path.join(root, 'node_modules/@byok-sdk/device');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@byok-sdk/device', type: 'module', exports: { '.': { types: './index.d.ts' } } }));
    writeFileSync(path.join(pkg, 'index.d.ts'), declaration);
    const probe = () => nodeNextConsumerProbe(root, ['@byok-sdk/device']);
    if (declaration.includes(': any')) await assert.rejects(probe, /expected exactly the deliberate TS2322/);
    else await assert.doesNotReject(probe);
    const options = JSON.parse(readFileSync(path.join(root, 'node-next-consumer-node/tsconfig.json'), 'utf8')).compilerOptions;
    assert.equal(options.skipLibCheck, false);
    assert.deepEqual(options.types, ['node']);
  }
});

test('release pack includes all 12 Stage E packages and clean @byok-sdk/cli install smoke', () => {
  for (const name of ['kernel', 'wire', 'platform', 'runtime', 'store', 'worker', 'device', 'host', 'cli', 'bot-collaboration', 'market-data', 'watch-worker']) {
    assert.match(
      releasePackSource,
      new RegExp(`name:\\s*'@byok-sdk/${name}',\\s*directory:\\s*'packages/${name}'`),
      `the release pack must include @byok-sdk/${name}`,
    );
  }
  assert.match(releasePackSource, /runCleanCliInstallSmoke\(tarballs\)/);
  assert.match(releasePackSource, /packages\.map\(\(\{ name \}\) => \[name, releaseVersion\]\)/);
  assert.doesNotMatch(releasePackSource, /keysVersion/);
});


// #1927: the zero-transform gate itself is red/green-tested in the worker's pi-host-payload suite.
test('release pack gates the Pi jiti seed of the isolated install', () => {
  assert.match(releasePackSource, /'packages\/worker\/scripts\/build-pi-jiti-seed\.mjs'\), '--verify-installed', smokeDir\]/);
});

test('a published file that names the install store fails the release pack', () => {
  const tarball = (body) => [
    ['package/README.md', Buffer.from('# client\n')],
    ['package/dist/bin/pi-todo-runtime.js', Buffer.from(body)],
  ];
  assert.throws(
    () => assertNoStorePaths('@byok-sdk/client', tarball('__esm({"../../node_modules/.bun/typebox@1.3.27/node_modules/typebox/build/guard/string.mjs"(){}})')),
    { message: '@byok-sdk/client: published files name the install store (node_modules/.bun/): package/dist/bin/pi-todo-runtime.js' },
  );
  assert.throws(() => assertNoStorePaths('@byok-sdk/client', tarball('..\\node_modules\\.bun\\typebox@1.3.27')), /pi-todo-runtime\.js/);
  assertNoStorePaths('@byok-sdk/client', tarball('__esm({"node_modules/typebox/build/guard/string.mjs"(){}})'));
});

test('release graph rejects dev-only declaration dependencies and off-train package versions', (t) => {
  // Run the real graph check on a copy of its inputs, so cli can move off the
  // train version without touching the checkout.
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const lockText = readFileSync(path.join(repoRoot, 'bun.lock'), 'utf8');
  const workspaces = Object.keys(parseBunLock(lockText).workspaces).filter((directory) => directory !== '');
  const manifestOf = (directory) => JSON.parse(readFileSync(path.join(repoRoot, directory, 'package.json'), 'utf8'));
  const publicDirectories = workspaces.filter((directory) => directory.startsWith('packages/') && manifestOf(directory).private !== true);
  const releaseVersion = manifestOf('packages/kernel').version;
  const cliRecord = /("packages\/cli": \{\r?\n\s+"name": "@byok-sdk\/cli",\r?\n\s+"version": ")[^"]+(")/;
  assert.match(lockText, cliRecord);
  const runGraph = (cliVersion, mutatePiRecord, referenceUndeclaredPkg = false, mutateFixture) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'byok-release-graph-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const copy = (relative) => {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      copyFileSync(path.join(repoRoot, relative), path.join(root, relative));
    };
    for (const name of readdirSync(path.join(repoRoot, 'scripts/release'))) {
      if (name.endsWith('.mjs')) copy(`scripts/release/${name}`);
    }
    for (const name of readdirSync(path.join(repoRoot, '.archcontext/model/nodes'))) {
      if (name.endsWith('.yaml')) copy(`.archcontext/model/nodes/${name}`);
    }
    for (const name of ['dependency-graph.mjs', 'package-directions.mjs', 'package-homes.mjs', 'byok-rust-architecture.toml']) copy(`scripts/architecture/${name}`);
    copy('scripts/api-surface/module-scan.mjs');
    for (const name of ['official-pi-installation.mjs', 'official-pi-closure.json']) copy(`packages/worker/src/adapters/pi/${name}`);
    copy('packages/cli/src/lifecycle/upgrade-from.ts');
    if (mutatePiRecord) {
      const recordPath = path.join(root, 'packages/worker/src/adapters/pi/official-pi-closure.json');
      const record = JSON.parse(readFileSync(recordPath, 'utf8'));
      mutatePiRecord(record);
      writeFileSync(recordPath, JSON.stringify(record));
    }
    for (const relative of ['.node-version', 'LICENSE', 'package.json', 'packages/platform/tsup.config.ts']) copy(relative);
    for (const directory of workspaces) copy(`${directory}/package.json`);
    for (const directory of publicDirectories) {
      for (const name of ['README.md', 'LICENSE']) copy(`${directory}/${name}`);
      mkdirSync(path.join(root, directory, 'dist'));
    }
    copy('packages/bot-collaboration/dist/store-compatibility.d.ts');
    if (referenceUndeclaredPkg) {
      const declaration = path.join(root, 'packages/bot-collaboration/dist/store-compatibility.d.ts');
      const contents = readFileSync(declaration, 'utf8');
      assert.match(contents, /@byok-sdk\/store/);
      writeFileSync(declaration, contents.replace('@byok-sdk/store', '@byok-sdk/watch-worker'));
    }
    // The purity audit resolves installed dependencies for the device/CLI packages.
    for (const directory of ['', 'packages/platform', 'packages/runtime', 'packages/worker', 'packages/device', 'packages/cli']) {
      const installed = path.join(repoRoot, directory, 'node_modules');
      if (existsSync(installed)) symlinkSync(installed, path.join(root, directory, 'node_modules'), 'junction');
    }
    const cliManifestPath = path.join(root, 'packages/cli/package.json');
    writeFileSync(cliManifestPath, `${JSON.stringify({ ...manifestOf('packages/cli'), version: cliVersion }, null, 2)}\n`);
    // Keep the lock record equal to the manifest, so only the version rule can fail.
    writeFileSync(path.join(root, 'bun.lock'), lockText.replace(cliRecord, `$1${cliVersion}$2`));
    if (mutateFixture) mutateFixture(root);
    // This synthetic manifest fixture has no Git history; CI_BASE belongs to
    // the real checkout, whose shrink-only history check runs separately.
    const env = { ...process.env };
    delete env.CI_BASE;
    return spawnSync(process.execPath, ['scripts/release/check-package-graph.mjs'], { cwd: root, encoding: 'utf8', env });
  };

  const aligned = runGraph(releaseVersion);
  assert.equal(aligned.status, 0, aligned.stderr);
  assert.match(aligned.stdout, /\[release-graph\] OK: published set is exactly 12 packages at /);

  const missingDep = runGraph(releaseVersion, undefined, true);
  assert.equal(missingDep.status, 1);
  assert.match(missingDep.stderr, /store-compatibility\.d\.ts: @byok-sdk\/watch-worker is referenced by a published declaration but missing from dependencies or peerDependencies/);

  const split = runGraph('0.13.1');
  assert.equal(split.status, 1);
  // `dependency-graph.mjs` uses `typescript/unstable/sync`, which spawns tsgo
  // with inherited stderr; on `api.close()`, tsgo can emit `context canceled`.
  assert.deepEqual(
    split.stderr.trim().split(/\r?\n/).filter((line) => line.startsWith('[release-graph]')),
    [`[release-graph] packages/cli/package.json: expected version ${releaseVersion}, got 0.13.1`],
  );
  const forgedPi = runGraph(releaseVersion, record => {
    record.packages.find(entry => entry.name === '@earendil-works/pi-mcp').tarballIntegrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
  });
  assert.equal(forgedPi.status, 1, 'release graph must reject recorded Pi integrity drift');
  assert.match(forgedPi.stderr, /pi-mcp.*recorded integrity differs from bun\.lock/);

  const floorDrift = runGraph(releaseVersion, undefined, false, (root) => {
    writeFileSync(path.join(root, '.node-version'), '24.25.0\n');
  });
  assert.equal(floorDrift.status, 1, 'release graph must derive engines.node from .node-version');
  for (const manifestPath of ['package.json', 'packages/kernel/package.json', 'packages/testkit/package.json', 'examples/desktop-bot-app/package.json']) {
    assert.match(floorDrift.stderr, new RegExp(`${manifestPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: engines\\.node must be >=24\\.25\\.0`));
  }

  const crlfNodePin = runGraph(releaseVersion, undefined, false, (root) => {
    const pin = path.join(root, '.node-version');
    writeFileSync(pin, `${readFileSync(pin, 'utf8').trimEnd()}\r\n`);
  });
  assert.equal(crlfNodePin.status, 0, crlfNodePin.stderr);

  const badNodePin = runGraph(releaseVersion, undefined, false, (root) => {
    writeFileSync(path.join(root, '.node-version'), 'v24.22.3\n');
  });
  assert.equal(badNodePin.status, 1, 'release graph must reject a non-exact .node-version');
  assert.match(badNodePin.stderr, /\.node-version: must hold one exact X\.Y\.Z version/);
});

test('release pack accepts exact prerelease versions while Pi remains a stable pin', () => {
  assert.match(
    releasePackSource,
    /const exactReleaseVersion = \/\^\(0\|\[1-9\]\\d\*\)/,
    'SDK artifact versions must admit canonical SemVer prereleases',
  );
  assert.match(
    releasePackSource,
    /exactReleaseVersion\.test\(releaseVersion\)/,
    'the release train must use the prerelease-aware validator',
  );
  assert.match(
    releasePackSource,
    /parsePiRuntimeIdentity\(/,
    'Pi must stay pinned through the one shared runtime identity authority',
  );
  assert.match(
    releasePackSource,
    /assertInstalledPiRuntime\(smokeDir, piRuntime, lockedPiClosure, 'release-pack', npmInvocation\)/,
    'the isolated install must be proven to hold exactly the locked official Pi closure',
  );
});

const PI_INDIRECT = ['@earendil-works/pi-tui', '@earendil-works/pi-telemetry', '@earendil-works/pi-schema', '@earendil-works/pi-codemode', '@earendil-works/pi-mcp'];
const PI_DIRECT = PI_RUNTIME_CLOSURE.filter((name) => !PI_INDIRECT.includes(name));
assert.deepEqual(PI_DIRECT_CLOSURE, PI_DIRECT);
const exactClosure = (version) => Object.fromEntries(PI_DIRECT.map((name) => [name, version]));

test('the Pi runtime identity authority admits only an exact official closure', () => {
  assert.deepEqual(parsePiRuntimeIdentity({ dependencies: exactClosure('1.9.1') }), {
    specifier: PI_DEPENDENCY_SPECIFIER,
    spec: '1.9.1',
    packageName: PI_DEPENDENCY_SPECIFIER,
    version: '1.9.1',
    closure: PI_RUNTIME_CLOSURE,
  });
  for (const rejected of ['npm:@byok-sdk/pi-coding-agent@0.86.1001', 'npm:@earendil-works/pi-coding-agent@1.9.1', '^1.9.1', '0.99', 'latest', '']) {
    assert.throws(
      () => parsePiRuntimeIdentity({ dependencies: { ...exactClosure('1.9.1'), [PI_DEPENDENCY_SPECIFIER]: rejected } }),
      /must be pinned to one exact official x\.y\.z version/,
      `${rejected} must be rejected`,
    );
  }
  assert.throws(() => parsePiRuntimeIdentity({ dependencies: {} }), /must be a required dependency/);
  for (const name of PI_INDIRECT) {
    assert.throws(
      () => parsePiRuntimeIdentity({ dependencies: { ...exactClosure('1.9.1'), [name]: '1.9.1' } }),
      new RegExp(`${name.replace('/', '\\/')} is not a direct worker dependency; it must reach the install only through`),
      `${name} must not be a direct dependency`,
    );
  }
  for (const name of PI_DIRECT.slice(1)) {
    for (const drift of [undefined, '^1.9.1', '0.99.1']) {
      assert.throws(
        () => parsePiRuntimeIdentity({ dependencies: { ...exactClosure('1.9.1'), [name]: drift } }),
        new RegExp(`${name.replace('/', '\\/')} must be a required dependency pinned exactly to 1\\.9\\.1`),
      );
    }
  }
});

test('the locked closure is exact, integrity-bearing and fork-free', () => {
  const entry = (name, version, integrity = `sha512-${'A'.repeat(86)}==`) => `    "${name}": ["${name}@${version}", "", {}, "${integrity}"],\n`;
  const lock = (body) => `{\n  "lockfileVersion": 1,\n  "packages": {\n${body}  },\n}\n`;
  const identity = { version: '1.9.1' };
  const good = PI_RUNTIME_CLOSURE.map((name) => entry(name, '1.9.1')).join('');
  assert.equal(readLockedPiClosure(lock(good), identity).size, PI_RUNTIME_CLOSURE.length);
  assert.throws(() => readLockedPiClosure(lock(good + entry('pi-subagents/@earendil-works/pi-tui', '0.85.1').replace('"pi-subagents/@earendil-works/pi-tui@0.85.1"', '"@earendil-works/pi-tui@0.85.1"')), identity),
    /resolves to @earendil-works\/pi-tui@0\.85\.1, but the Pi closure is pinned to 1\.9\.1/);
  assert.throws(() => readLockedPiClosure(lock(good + `    "@earendil-works/pi-agent-core": ["@byok-sdk/pi-agent-core@0.86.1001", "", {}, "sha512-${'B'.repeat(86)}=="],\n`), identity),
    /retired fork/);
  assert.throws(() => readLockedPiClosure(lock(good.replace(`sha512-${'A'.repeat(86)}==`, '')), identity), /carries no sha512 integrity/);
  for (const name of ['@earendil-works/chord', '@earendil-works/pi-codemode', '@earendil-works/pi-mcp']) {
    assert.throws(() => readLockedPiClosure(lock(good.replace(entry(name, '1.9.1'), '')), identity),
      new RegExp(`${name.replace('/', '\\/')}@1\\.9\\.1 is not locked`));
  }
});

test('the repo pins the official Pi closure the release gates verify', () => {
  const workerManifest = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../packages/worker/package.json', import.meta.url)), 'utf8'),
  );
  const identity = parsePiRuntimeIdentity(workerManifest);
  assert.equal(identity.packageName, '@earendil-works/pi-coding-agent');
  assert.equal(identity.version, '1.9.1');
  assert.deepEqual(
    [...identity.closure].sort(),
    ['chord', 'pi-agent-core', 'pi-ai', 'pi-codemode', 'pi-coding-agent', 'pi-durable', 'pi-mcp', 'pi-schema', 'pi-telemetry', 'pi-tui'].map((name) => `@earendil-works/${name}`),
  );
  const locked = readLockedPiClosure(readFileSync(fileURLToPath(new URL('../../bun.lock', import.meta.url)), 'utf8'), identity);
  assert.equal(locked.get(PI_DEPENDENCY_SPECIFIER), 'sha512-IAzHs+gTRro5W8vYKXeiP2MX6XgfjcTdTO/bflQQRRdlYz5j3cQHAS1wpJne1/kBCOyTxnGMxqmk5DpQHZkmLw==');
  assert.equal(workerManifest.optionalDependencies?.[PI_DEPENDENCY_SPECIFIER], undefined);
});

function piIntegrityFixture() {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const record = JSON.parse(readFileSync(path.join(root, 'packages/worker/src/adapters/pi/official-pi-closure.json'), 'utf8'));
  const identity = parsePiRuntimeIdentity(JSON.parse(readFileSync(path.join(root, 'packages/worker/package.json'), 'utf8')));
  return { record, identity, locked: readLockedPiClosure(readFileSync(path.join(root, 'bun.lock'), 'utf8'), identity) };
}
const checkPiIntegrity = ({ record, locked, identity }) => assertRecordedPiClosureIntegrity(record, locked, identity);
const rehashPiBundle = entry => { entry.provenanceDigest = createHash('sha256').update(JSON.stringify(entry.provenanceBundle)).digest('hex'); };
test('recorded Pi integrity matches the complete real lock and provenance subjects', () => {
  assert.doesNotThrow(() => checkPiIntegrity(piIntegrityFixture()));
});
for (const name of PI_RUNTIME_CLOSURE) for (const changed of ['record', 'lock', 'both']) {
  test(`${name}: rejects ${changed} integrity drift`, () => {
    const f = piIntegrityFixture(), wrong = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
    if (changed !== 'lock') f.record.packages.find(entry => entry.name === name).tarballIntegrity = wrong;
    if (changed !== 'record') f.locked.set(name, wrong);
    assert.throws(() => checkPiIntegrity(f), changed === 'both' ? /provenance subject SHA-512/ : /recorded integrity differs from bun\.lock/);
  });
}
// @sigstore/verify tests the certificate SAN with String#match against this pattern.
for (const [ref, accepted] of [['v1.9.1', true], ['v1.9.10', false], ['v1.9.1-rc.1', false], ['v1x9x1', false]]) {
  test(`Pi certificate identity for 1.9.1 ${accepted ? 'accepts' : 'rejects'} refs/tags/${ref}`, () => {
    const san = `https://github.com/earendil-works/pi/.github/workflows/build-binaries.yml@refs/tags/${ref}`;
    assert.equal(san.match(piCertificateIdentityPattern('1.9.1')) !== null, accepted);
  });
}
// Review forgeries: each keeps the bundle well formed and its digest recomputed, so only signature verification can refuse it.
for (const [label, forge] of [
  ['forged subject with matching record and lock', f => {
    const entry = f.record.packages[0], envelope = entry.provenanceBundle.dsseEnvelope;
    const statement = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
    const forged = Buffer.alloc(64, 7);
    statement.subject[0].digest.sha512 = forged.toString('hex');
    envelope.payload = Buffer.from(JSON.stringify(statement)).toString('base64');
    entry.tarballIntegrity = `sha512-${forged.toString('base64')}`; f.locked.set(entry.name, entry.tarballIntegrity);
  }],
  ['placeholder signature', f => { f.record.packages[0].provenanceBundle.dsseEnvelope.signatures[0].sig = 'AAAA'; }],
  ['another package\'s verification material', f => {
    f.record.packages[0].provenanceBundle.verificationMaterial = structuredClone(f.record.packages[1].provenanceBundle.verificationMaterial);
  }],
]) test(`rejects Pi provenance with a ${label}`, () => {
  const f = piIntegrityFixture(); forge(f); rehashPiBundle(f.record.packages[0]);
  assert.throws(() => checkPiIntegrity(f), /provenance signature or certificate identity does not verify/);
});
for (const [label, mutate] of [
  ['subject name', statement => { statement.subject[0].name = 'pkg:npm/foreign@1.9.1'; }],
  ['subject version', statement => { statement.subject[0].name = statement.subject[0].name.replace('@1.9.1', '@9.0.0'); }],
  ['subject digest', statement => { statement.subject[0].digest.sha512 = '0'.repeat(128); }],
  ['missing digest', statement => { delete statement.subject[0].digest.sha512; }],
  ['malformed digest', statement => { statement.subject[0].digest.sha512 = 'not-a-digest'; }],
  ['missing subject', statement => { statement.subject = []; }],
  ['ambiguous subject', statement => { statement.subject.push(statement.subject[0]); }],
  ['statement type', statement => { statement._type = 'wrong'; }],
  ['predicate type', statement => { statement.predicateType = 'wrong'; }],
]) test(`rejects altered Pi ${label} even with a recomputed bundle digest`, () => {
  const f = piIntegrityFixture(), entry = f.record.packages[0], envelope = entry.provenanceBundle.dsseEnvelope;
  const statement = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
  mutate(statement); envelope.payload = Buffer.from(JSON.stringify(statement)).toString('base64'); rehashPiBundle(entry);
  assert.throws(() => checkPiIntegrity(f), /provenance subject/);
});
for (const [label, mutate] of [
  ['missing package', f => { f.record.packages.pop(); }],
  ['extra package', f => { f.record.packages.push(f.record.packages[0]); }],
  ['duplicate package', f => { f.record.packages[1] = f.record.packages[0]; }],
  ['foreign package', f => { f.record.packages[0].name = '@foreign/pi'; }],
  ['wrong version', f => { f.record.packages[0].version = '9.0.0'; }],
  ['wrong format', f => { f.record.format = 'wrong'; }],
  ['wrong record version', f => { f.record.version = 2; }],
  ['missing bundle', f => { delete f.record.packages[0].provenanceBundle; }],
  ['wrong bundle digest', f => { f.record.packages[0].provenanceDigest = '0'.repeat(64); }],
  ['invalid integrity', f => { const e = f.record.packages[0]; e.tarballIntegrity = 'sha512-AA=='; f.locked.set(e.name, e.tarballIntegrity); }],
  ['noncanonical integrity', f => { const e = f.record.packages[0]; e.tarballIntegrity = `${e.tarballIntegrity.slice(0, -3)}B==`; f.locked.set(e.name, e.tarballIntegrity); }],
]) test(`rejects malformed Pi closure evidence: ${label}`, () => {
  const f = piIntegrityFixture(); mutate(f);
  assert.throws(() => checkPiIntegrity(f), /official Pi closure/);
});
for (const [label, mutate] of [
  ['missing payload', envelope => { delete envelope.payload; }],
  ['wrong payload type', envelope => { envelope.payloadType = 'wrong'; }],
  ['malformed base64', envelope => { envelope.payload += '!'; }],
  ['invalid JSON', envelope => { envelope.payload = Buffer.from('{').toString('base64'); }],
]) test(`rejects Pi ${label} with a recomputed bundle digest`, () => {
  const f = piIntegrityFixture(), entry = f.record.packages[0]; mutate(entry.provenanceBundle.dsseEnvelope); rehashPiBundle(entry);
  assert.throws(() => checkPiIntegrity(f), /provenance (?:envelope|payload)/);
});

for (const [label, mutate] of [
  ['stripped evidence', bundle => { delete bundle.dsseEnvelope.signatures; delete bundle.verificationMaterial; }],
  ['missing signatures', bundle => { delete bundle.dsseEnvelope.signatures; }],
  ['empty signatures', bundle => { bundle.dsseEnvelope.signatures = []; }],
  ['malformed signature', bundle => { bundle.dsseEnvelope.signatures[0].sig = '!'; }],
  ['missing key id', bundle => { delete bundle.dsseEnvelope.signatures[0].keyid; }],
  ['missing verification material', bundle => { delete bundle.verificationMaterial; }],
  ['missing certificate', bundle => { delete bundle.verificationMaterial.certificate; }],
  ['malformed certificate', bundle => { bundle.verificationMaterial.certificate.rawBytes = '!'; }],
  ['missing transparency entries', bundle => { bundle.verificationMaterial.tlogEntries = []; }],
  ['missing inclusion proof', bundle => { delete bundle.verificationMaterial.tlogEntries[0].inclusionProof; }],
  ['missing checkpoint', bundle => { delete bundle.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint; }],
  ['missing signed entry', bundle => { delete bundle.verificationMaterial.tlogEntries[0].inclusionPromise; }],
  ['malformed log body', bundle => { bundle.verificationMaterial.tlogEntries[0].canonicalizedBody = '!'; }],
  ['wrong media type', bundle => { bundle.mediaType = 'wrong'; }],
]) test(`rejects Pi ${label} after recomputing provenanceDigest`, () => {
  const f = piIntegrityFixture(), entry = f.record.packages[0]; mutate(entry.provenanceBundle); rehashPiBundle(entry);
  assert.throws(() => checkPiIntegrity(f), /malformed provenance (?:bundle|envelope)/);
});

/**
 * One isolated npm install: `node_modules/<name>/package.json` per installed
 * package and the `package-lock.json` npm writes beside it.
 */
function npmInstallFixture(packages) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'byok-pi-installed-closure-'));
  const lockPackages = { '': { name: 'fixture' } };
  for (const { name, version, integrity } of packages) {
    const dir = path.join(root, 'node_modules', ...name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }));
    lockPackages[`node_modules/${name}`] = { version, ...(integrity === undefined ? {} : { integrity }) };
  }
  writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: lockPackages }));
  return root;
}

test('the installed closure gates the direct pins and reports newer indirect packages', () => {
  const identity = { packageName: PI_DEPENDENCY_SPECIFIER, version: '1.1.0' };
  const integrityOf = (name) => `sha512-${Buffer.from(name).toString('base64')}`;
  const locked = new Map(PI_RUNTIME_CLOSURE.map((name) => [name, integrityOf(name)]));
  const direct = PI_DIRECT.map((name) => ({ name, version: '1.1.0', integrity: integrityOf(name) }));
  // A fresh install after upstream published 1.1.0: the caret ranges of the
  // coding agent and pi-ai take the newer indirect packages.
  const newerIndirect = PI_INDIRECT.map((name) => ({ name, version: '1.2.0', integrity: `sha512-${'C'.repeat(86)}==` }));
  const read = (packages) => {
    const root = npmInstallFixture(packages);
    try {
      return readInstalledPiClosure(root, identity, locked, 'fixture');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  const fresh = read([...direct, ...newerIndirect]);
  assert.equal(fresh.pi.manifest.name, PI_DEPENDENCY_SPECIFIER);
  assert.deepEqual(fresh.unproven, []);
  assert.deepEqual(fresh.indirect, PI_INDIRECT.map((name) => `${name}@1.2.0`));
  assert.deepEqual(read(direct).indirect, PI_INDIRECT.map((name) => `${name} absent`));

  // A wrong direct pin, as installed or as npm recorded it, still fails.
  for (const name of PI_DIRECT) {
    const drifted = direct.map((entry) => (entry.name === name ? { ...entry, version: '1.2.0' } : entry));
    assert.throws(() => read([...drifted, ...newerIndirect]),
      new RegExp(`expected (?:exactly one|only) installed ${name.replace('/', '\\/')}@1\\.1\\.0, found 1\\.2\\.0`));
    const forged = direct.map((entry) => (entry.name === name ? { ...entry, integrity: `sha512-${'D'.repeat(86)}==` } : entry));
    assert.throws(() => read([...forged, ...newerIndirect]), /with integrity sha512-D+==, bun\.lock records/);
  }
  assert.throws(() => read(direct.filter((entry) => entry.name !== '@earendil-works/chord')),
    /expected only installed @earendil-works\/chord@1\.1\.0, found none/);
  // A direct copy without a recorded npm integrity is left for the content proof.
  const withoutIntegrity = direct.map((entry) => (entry.name === '@earendil-works/pi-ai' ? { ...entry, integrity: undefined } : entry));
  assert.deepEqual(read(withoutIntegrity).unproven, [{ key: 'node_modules/@earendil-works/pi-ai', name: '@earendil-works/pi-ai' }]);
  // The retired fork scope is refused wherever it appears.
  assert.throws(() => read([...direct, { name: '@byok-sdk/pi-tui', version: '0.85.1' }]), /the retired Pi fork is installed/);
});


test('published manifests carry the same direct Pi pins without relying on workspace overrides', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const identity = parsePiRuntimeIdentity(JSON.parse(readFileSync(path.join(root, 'packages/worker/package.json'), 'utf8')));
  for (const directory of ['worker']) {
    const manifest = JSON.parse(readFileSync(path.join(root, 'packages', directory, 'package.json'), 'utf8'));
    for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
      if (PI_RUNTIME_CLOSURE.includes(name)) assert.equal(version, identity.version, `${directory}: ${name} must match the installed closure`);
    }
  }
});

test('parseNpmPackFilename accepts npm 11 array and npm 12 package-keyed object shapes and fails closed on invalid output', (t) => {
  const pkg = PI_DEPENDENCY_SPECIFIER;
  const filename = 'earendil-works-pi-coding-agent-1.9.1.tgz';
  const entry = { id: `${pkg}@1.9.1`, name: pkg, version: '1.9.1', filename };

  assert.equal(parseNpmPackFilename(JSON.stringify([entry]), { expectedName: pkg, label: 'fixture' }), filename);
  assert.equal(parseNpmPackFilename(JSON.stringify([{ filename }]), { expectedName: pkg, label: 'fixture' }), filename);
  assert.equal(parseNpmPackFilename(JSON.stringify({ [pkg]: entry }), { expectedName: pkg, label: 'fixture' }), filename);
  assert.equal(parseNpmPackFilename(JSON.stringify({ [pkg]: { filename } }), { expectedName: pkg, label: 'fixture' }), filename);

  // Live check against the installed npm binary (works under both npm 11 and npm 12).
  const packRoot = mkdtempSync(path.join(os.tmpdir(), 'byok-npm-pack-json-'));
  t.after(() => rmSync(packRoot, { recursive: true, force: true }));
  const pkgDir = path.join(packRoot, 'pkg');
  const destDir = path.join(packRoot, 'dest');
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(destDir, { recursive: true });
  writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@byok-sdk/pack-json-probe', version: '0.0.0' }));
  writeFileSync(path.join(packRoot, 'userconfig'), '');
  writeFileSync(path.join(packRoot, 'globalconfig'), '');
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const npmInvocation = process.platform === 'win32'
    ? { command: process.execPath, prefix: [npmCli] }
    : { command: 'npm', prefix: [] };
  const livePack = spawnSync(
    npmInvocation.command,
    [...npmInvocation.prefix, 'pack', '.', '--pack-destination', destDir, '--json', '--ignore-scripts'],
    {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: packRoot,
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
        npm_config_userconfig: path.join(packRoot, 'userconfig'),
        npm_config_globalconfig: path.join(packRoot, 'globalconfig'),
        npm_config_cache: path.join(packRoot, 'cache'),
      },
    },
  );
  assert.equal(livePack.status, 0, livePack.stderr);
  assert.equal(
    parseNpmPackFilename(livePack.stdout, { expectedName: '@byok-sdk/pack-json-probe', label: 'live-npm' }),
    'byok-sdk-pack-json-probe-0.0.0.tgz',
  );

  for (const [stdout, expectedError] of [
    ['', /unreadable JSON/],
    ['{not-json', /unreadable JSON/],
    ['null', /single-element array or single-entry object/],
    ['42', /single-element array or single-entry object/],
    [JSON.stringify(filename), /single-element array or single-entry object/],
    ['[]', /returned 0 array entries, expected exactly 1/],
    [JSON.stringify([entry, entry]), /returned 2 array entries, expected exactly 1/],
    ['{}', /returned 0 package entries, expected exactly 1/],
    [JSON.stringify({ [pkg]: entry, '@earendil-works/pi-ai': entry }), /returned 2 package entries, expected exactly 1/],
    [JSON.stringify({ filename }), /returned package key "filename"/],
    [JSON.stringify({ '@earendil-works/pi-ai': entry }), /returned package key "@earendil-works\/pi-ai"/],
    [JSON.stringify({ [pkg]: { ...entry, name: '@earendil-works/pi-ai' } }), /does not match key/],
    [JSON.stringify([{ ...entry, name: '@earendil-works/pi-ai' }]), /reported name "@earendil-works\/pi-ai"/],
    ['[null]', /entry must be an object/],
    [JSON.stringify({ [pkg]: null }), /entry must be an object/],
    [JSON.stringify([{}]), /bare filename string/],
    [JSON.stringify([{ filename: 123 }]), /bare filename string/],
    [JSON.stringify([{ filename: '' }]), /bare filename string/],
    [JSON.stringify([{ filename: '.' }]), /bare filename string/],
    [JSON.stringify([{ filename: '..' }]), /bare filename string/],
    [JSON.stringify([{ filename: '../escape.tgz' }]), /bare filename string/],
    [JSON.stringify([{ filename: 'nested/pkg.tgz' }]), /bare filename string/],
    [JSON.stringify([{ filename: 'nested\\pkg.tgz' }]), /bare filename string/],
    [JSON.stringify({ [pkg]: { filename: null } }), /bare filename string/],
  ]) {
    assert.throws(
      () => parseNpmPackFilename(stdout, { expectedName: pkg, label: 'fixture' }),
      expectedError,
      `expected failure for ${stdout}`,
    );
  }
  // Even without expectedName, flat objects and mismatched key/name fail closed.
  assert.throws(() => parseNpmPackFilename(JSON.stringify({ filename })), /entry must be an object/);
  assert.throws(() => parseNpmPackFilename(JSON.stringify({ [pkg]: { name: '@other/pkg', filename } })), /does not match key/);
});

test('assertInstalledPiRuntime verifies tarballs under both npm 11 and npm 12 pack --json shapes', (t) => {
  const version = '1.1.0';
  const manifestBytes = Buffer.from(JSON.stringify({ name: PI_DEPENDENCY_SPECIFIER, version }));
  const header = Buffer.alloc(512);
  header.write('package/package.json');
  header.write(`${manifestBytes.length.toString(8).padStart(11, '0')}\0`, 124);
  header[156] = 48;
  const tarballBytes = gzipSync(Buffer.concat([
    header, manifestBytes, Buffer.alloc((512 - (manifestBytes.length % 512)) % 512), Buffer.alloc(1024),
  ]));
  const piIntegrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`;
  const integrityOf = (name) => (name === PI_DEPENDENCY_SPECIFIER ? piIntegrity : `sha512-${Buffer.from(name).toString('base64')}`);
  const locked = new Map(PI_RUNTIME_CLOSURE.map((name) => [name, integrityOf(name)]));
  const root = npmInstallFixture(PI_DIRECT.map((name) => ({ name, version, integrity: integrityOf(name) })));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const tarballName = 'earendil-works-pi-coding-agent-1.1.0.tgz';
  const tarballHex = tarballBytes.toString('hex');
  const fakeNpm = (payload) => ({
    command: process.execPath,
    prefix: [
      '-e',
      `const fs = require('node:fs'), path = require('node:path');
       const dest = process.argv[process.argv.indexOf('--pack-destination') + 1];
       fs.writeFileSync(path.join(dest, ${JSON.stringify(tarballName)}), Buffer.from(${JSON.stringify(tarballHex)}, 'hex'));
       process.stdout.write(${JSON.stringify(payload)});`,
      '--',
    ],
  });
  const entry = { id: `${PI_DEPENDENCY_SPECIFIER}@${version}`, name: PI_DEPENDENCY_SPECIFIER, version, filename: tarballName };
  const identity = { packageName: PI_DEPENDENCY_SPECIFIER, version };

  for (const payload of [JSON.stringify([entry]), JSON.stringify({ [PI_DEPENDENCY_SPECIFIER]: entry })]) {
    const installed = assertInstalledPiRuntime(root, identity, locked, 'fixture', fakeNpm(payload));
    assert.equal(installed.manifest.name, PI_DEPENDENCY_SPECIFIER);
  }
  assert.throws(
    () => assertInstalledPiRuntime(root, identity, locked, 'fixture', fakeNpm(JSON.stringify({}))),
    /returned 0 package entries, expected exactly 1/,
  );
});

test('checkArchcontextModuleParity enforces 1-to-1 active module.sdk.* parity with workspace packages', (t) => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  assert.deepEqual(checkArchcontextModuleParity(repoRoot), []);

  const makeFixture = (mutate) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'byok-archcontext-parity-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const nodesDir = path.join(root, '.archcontext/model/nodes');
    mkdirSync(nodesDir, { recursive: true });
    for (const name of readdirSync(path.join(repoRoot, '.archcontext/model/nodes'))) {
      if (/^module\.sdk\..+\.yaml$/.test(name)) {
        copyFileSync(path.join(repoRoot, '.archcontext/model/nodes', name), path.join(nodesDir, name));
      }
    }
    if (mutate) mutate(root, nodesDir);
    return checkArchcontextModuleParity(root);
  };

  assert.deepEqual(
    makeFixture((_, nodesDir) => {
      writeFileSync(
        path.join(nodesDir, 'module.sdk.retired-sample.yaml'),
        JSON.stringify({ id: 'module.sdk.retired-sample', status: 'retired', source: { include: ['packages/retired-sample/**'] } }),
      );
    }),
    [],
  );

  const missingDirRoot = mkdtempSync(path.join(os.tmpdir(), 'byok-archcontext-missing-'));
  t.after(() => rmSync(missingDirRoot, { recursive: true, force: true }));
  assert.match(checkArchcontextModuleParity(missingDirRoot).join('\n'), /\.archcontext\/model\/nodes: missing directory/);

  const extraActive = makeFixture((_, nodesDir) => {
    writeFileSync(
      path.join(nodesDir, 'module.sdk.cloud-do.yaml'),
      JSON.stringify({ id: 'module.sdk.cloud-do', status: 'active', source: { include: ['packages/cloud-do/**'] } }),
    );
  });
  assert.match(extraActive.join('\n'), /module\.sdk\.cloud-do\.yaml: active archcontext module owns packages\/cloud-do/);

  const missingActive = makeFixture((_, nodesDir) => {
    rmSync(path.join(nodesDir, 'module.sdk.cli.yaml'));
  });
  assert.match(missingActive.join('\n'), /packages\/cli: workspace package has no active/);

  const duplicateActive = makeFixture((_, nodesDir) => {
    writeFileSync(
      path.join(nodesDir, 'module.sdk.cli-dup.yaml'),
      JSON.stringify({ id: 'module.sdk.cli-dup', status: 'active', source: { include: ['packages/cli/**'] } }),
    );
  });
  assert.match(duplicateActive.join('\n'), /packages\/cli: claimed by multiple active archcontext module nodes/);

  const invalidInclude = makeFixture((_, nodesDir) => {
    writeFileSync(
      path.join(nodesDir, 'module.sdk.cli.yaml'),
      JSON.stringify({ id: 'module.sdk.cli', status: 'active', source: { include: ['packages/cli/src/**'] } }),
    );
  });
  assert.match(invalidInclude.join('\n'), /active module node must own exactly one packages\/<dir>\/\*\* root/);
});

test('checkRetiredIdentities rejects retired package and product identities while honoring exclusions', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'byok-retired-identities-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const retiredBrand = ['sales', 'ko'].join('');
  const retiredBrandCap = `${retiredBrand[0].toUpperCase()}${retiredBrand.slice(1)}`;
  const retiredBrandUpper = retiredBrand.toUpperCase();
  const write = (relativePath, content) => {
    const absolute = path.join(root, relativePath);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  };

  for (const cleanFile of [
    'docs/device-setup.md',
    'docs/host-im-adapter.md',
    'docs/host-local-storage-layout.md',
    'docs/host-runtime-isolation-matrix.md',
    'packages/device/src/index.ts',
    'packages/device/node_modules/pkg/index.js',
    'packages/device/dist/index.js',
    'deploy/sql/001.json',
    'docs/architecture/snapshots/old.md',
    'packages/wire/src/__tests__/golden/v2.json',
    'packages/cli/upgrade-history/0.42.0-0.43.0.json',
  ]) {
    write(cleanFile, 'clean content\n');
  }
  // Excluded paths may hold frozen historical identities without failing the gate.
  write('packages/device/node_modules/pkg/index.js', `${retiredBrandCap} @byok/core`);
  write('packages/device/dist/index.js', `${retiredBrandUpper} @byok/core`);
  write('deploy/sql/001.json', `${retiredBrand} @byok/core`);
  write('docs/architecture/snapshots/old.md', `${retiredBrandCap} @byok/core`);
  write('packages/wire/src/__tests__/golden/v2.json', `${retiredBrand} @byok/core`);
  write('packages/cli/upgrade-history/0.42.0-0.43.0.json', `${retiredBrandCap} @byok/core`);
  assert.deepEqual(checkRetiredIdentities(root), []);

  write('docs/device-setup.md', 'Use @byok/client here\n');
  write('docs/host-im-adapter.md', `Connect ${retiredBrandCap} host\n`);
  write('docs/host-local-storage-layout.md', `${retiredBrandUpper}_ROOT\n`);
  write('docs/host-runtime-isolation-matrix.md', 'clean\n');
  write('packages/device/src/index.ts', `const brand = "${retiredBrand}";\n`);

  const errors = checkRetiredIdentities(root).sort();
  assert.deepEqual(errors, [
    'docs/device-setup.md: contains retired @byok/ package identity',
    `docs/host-im-adapter.md: contains retired ${retiredBrand} product identity`,
    `docs/host-local-storage-layout.md: contains retired ${retiredBrand} product identity`,
    `packages/device/src/index.ts: contains retired ${retiredBrand} product identity`,
  ]);
});
