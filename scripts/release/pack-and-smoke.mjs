import { assertNpmKernelClosure, assertSingleVersionSet, smokeInstallDependencies } from './install-graph.mjs';
import { readRegistryExpectations, runtimeDependencyMetadata } from './registry-contract.mjs';
import { nodeNextConsumerProbe, typesBearingEntries } from './node-next-consumer-probe.mjs';
import { assertNoStorePaths } from './published-store-paths.mjs';
import { runtimeSmokeImports } from '../api-surface/entry-closure.mjs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assertInstalledPiRuntime, iterateTarballFiles, parsePiRuntimeIdentity, PI_DEPENDENCY_SPECIFIER, readLockedPiClosure,
} from './pi-runtime-identity.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

// Version authority: the manifests, never a constant here. The release train
// version is whatever packages/kernel ships, every packed package carries it,
// and the pi pin comes from packages/worker, parsed by the one shared Pi
// runtime identity reader. Every assertion below compares against these derived values.
const exactReleaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const releaseVersion = JSON.parse(readFileSync(path.join(repoRoot, 'packages/kernel/package.json'), 'utf8')).version;
const piRuntime = parsePiRuntimeIdentity(
  JSON.parse(readFileSync(path.join(repoRoot, 'packages/worker/package.json'), 'utf8')),
  'packages/worker/package.json',
);
if (typeof releaseVersion !== 'string' || !exactReleaseVersion.test(releaseVersion)) {
  throw new Error('packages/kernel/package.json: version must be an exact SemVer release train version');
}
const packages = [
  { name: '@byok-sdk/kernel', directory: 'packages/kernel' },
  { name: '@byok-sdk/wire', directory: 'packages/wire' },
  { name: '@byok-sdk/platform', directory: 'packages/platform' },
  { name: '@byok-sdk/runtime', directory: 'packages/runtime' },
  { name: '@byok-sdk/store', directory: 'packages/store' },
  { name: '@byok-sdk/worker', directory: 'packages/worker' },
  { name: '@byok-sdk/device', directory: 'packages/device' },
  { name: '@byok-sdk/host', directory: 'packages/host' },
  { name: '@byok-sdk/cli', directory: 'packages/cli' },
  { name: '@byok-sdk/bot-collaboration', directory: 'packages/bot-collaboration' },
  { name: '@byok-sdk/market-data', directory: 'packages/market-data' },
  { name: '@byok-sdk/watch-worker', directory: 'packages/watch-worker' },
];
const cliClosurePackageNames = new Set([
  '@byok-sdk/cli',
  '@byok-sdk/device',
  '@byok-sdk/host',
  '@byok-sdk/kernel',
  '@byok-sdk/platform',
  '@byok-sdk/runtime',
  '@byok-sdk/store',
  '@byok-sdk/wire',
  '@byok-sdk/worker',
]);
const registryExpectations = readRegistryExpectations(repoRoot, packages.map(({ name }) => name));
const expectedPackageVersions = Object.fromEntries(
  packages.map(({ name }) => [name, releaseVersion]),
);
const nodeBin = process.execPath;
const bunBin = process.platform === 'win32' ? 'bun.exe' : 'bun';
const npmCliPath = path.join(path.dirname(nodeBin), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npmInvocation = process.platform === 'win32'
  ? { command: nodeBin, prefix: [npmCliPath] }
  : { command: 'npm', prefix: [] };
if (process.platform === 'win32' && !existsSync(npmCliPath)) {
  throw new Error(`Windows npm CLI entrypoint is missing: ${npmCliPath}`);
}
const outArgIndex = process.argv.indexOf('--out-dir');
const requestedOut = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined;
if (outArgIndex >= 0 && (!requestedOut || requestedOut.startsWith('--'))) {
  throw new Error('--out-dir requires a path');
}
// The Linux job of the packed examples needs only the tarballs. It has no Agent memory helper inputs: the helper has no
// Linux binary, so its client tarball lacks only the macOS and Windows ones. It is not a release artifact.
const packOnly = process.argv.includes('--pack-only');
if (packOnly && !requestedOut) throw new Error('--pack-only requires --out-dir');
const ephemeralRoot = requestedOut ? undefined : mkdtempSync(path.join(os.tmpdir(), 'byok-release-pack-'));
const outDir = path.resolve(repoRoot, requestedOut ?? path.join(ephemeralRoot, 'artifacts'));

function run(command, args, cwd = repoRoot) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function sha512Integrity(filePath) {
  return `sha512-${createHash('sha512').update(readFileSync(filePath)).digest('base64')}`;
}

// --- Release asset guarantee: the migration SQL a runner needs must ship WITH
// the runner. `@byok-sdk/cloud-dataplane` exports `migrate(pool, directory)`, and
// until the build projected `deploy/sql` into `dist/sql` the tarball carried the
// runner and none of the files it runs — an install-time hole no import smoke
// can see. `deploy/sql` stays the only place migrations are authored; `dist/sql`
// is a generated copy, so the only thing that keeps them honest is this
// comparison. It is deliberately BIDIRECTIONAL and content-addressed: a missing
// file, an extra file, and an edited file each fail, and nothing here hardcodes
// how many migrations exist.

const deploySqlDir = path.join(repoRoot, 'deploy', 'sql');
const TARBALL_SQL_PREFIX = 'package/dist/sql/';

/** The authoring authority's current contents, keyed by filename. */
function readDeploySql() {
  const files = readdirSync(deploySqlDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  if (files.length === 0) throw new Error(`no .sql files found in ${deploySqlDir}`);
  return new Map(files.map((name) => [name, sha256(path.join(deploySqlDir, name))]));
}

function readTarballDigests(tarballPath) {
  const digests = new Map();
  for (const [name, body] of iterateTarballFiles(tarballPath)) {
    digests.set(name, createHash('sha256').update(body).digest('hex'));
  }
  return digests;
}

function readTarballEntry(tarballPath, entryName) {
  for (const [name, body] of iterateTarballFiles(tarballPath)) {
    if (name === entryName) return body;
  }
  return undefined;
}

function assertTarballCarriesMigrations(tarballPath) {
  const expected = readDeploySql();
  const digests = readTarballDigests(tarballPath);
  const actual = new Map(
    [...digests]
      .filter(([entry]) => entry.startsWith(TARBALL_SQL_PREFIX))
      .map(([entry, digest]) => [entry.slice(TARBALL_SQL_PREFIX.length), digest]),
  );

  const missing = [...expected.keys()].filter((name) => !actual.has(name));
  const extra = [...actual.keys()].filter((name) => !expected.has(name));
  const modified = [...expected]
    .filter(([name, digest]) => actual.has(name) && actual.get(name) !== digest)
    .map(([name]) => name);
  if (missing.length > 0 || extra.length > 0 || modified.length > 0) {
    throw new Error(
      `${path.basename(tarballPath)} does not carry deploy/sql byte-for-byte under dist/sql/:\n` +
        `  missing: ${missing.join(', ') || '(none)'}\n` +
        `  extra: ${extra.join(', ') || '(none)'}\n` +
        `  modified: ${modified.join(', ') || '(none)'}`,
    );
  }
  console.log(`[release-pack] ${path.basename(tarballPath)} carries ${expected.size} migration(s) matching deploy/sql`);
  return [...expected.keys()];
}

// --- Frozen-artifact dependency edge guard: `bun pm pack` rewrites
// `workspace:*` edges from bun.lock's workspace records, not from the
// manifests, so a stale lockfile publishes tarballs whose internal @byok-sdk
// edges point at the previous train — the split registry graph v0.4.1 shipped
// with. The packed package.json is the only artifact that proves what npm will
// actually resolve, so every internal edge is asserted at pack time.
function assertTarballInternalEdges(tarballPath, packageName, expectedPackageVersion) {
  const entry = readTarballEntry(tarballPath, 'package/package.json');
  if (entry === undefined) throw new Error(`${path.basename(tarballPath)}: carries no package/package.json`);
  const packed = JSON.parse(entry.toString('utf8'));
  if (packed.name !== packageName) {
    throw new Error(`${path.basename(tarballPath)}: packed name is ${packed.name}, expected ${packageName}`);
  }
  if (packed.version !== expectedPackageVersion) {
    throw new Error(`${path.basename(tarballPath)}: packed version is ${packed.version}, expected ${expectedPackageVersion}`);
  }
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [dependency, range] of Object.entries(packed[field] ?? {})) {
      if (dependency.startsWith('@byok-sdk/')) {
        if (range !== releaseVersion) {
          throw new Error(
            `${path.basename(tarballPath)}: ${field}.${dependency} is ${range}, expected ${releaseVersion} — ` +
              'bun.lock workspace records were stale when this tarball was packed',
          );
        }
      }
    }
  }
  console.log(`[release-pack] ${path.basename(tarballPath)} internal @byok-sdk edges all pin ${releaseVersion}`);
}

// Proves the guard above on a real registry artifact: keys 0.2.0 was published with a stale core edge.
function runStaleKeysEdgeNegativeControl() {
  const fixturePath = path.join(repoRoot, 'scripts', 'release', 'fixtures', 'keys-0.2.0-stale-core-edge.json');
  let fixture;
  try { fixture = JSON.parse(readFileSync(fixturePath, 'utf8')); }
  catch (cause) { throw new Error(`Invalid stale-edge fixture: ${fixturePath}`, { cause }); }
  const staleCoreVersion = fixture.dependencies?.['@byok-sdk/core'];
  if (
    fixture.schemaVersion !== 1 ||
    fixture.package !== '@byok-sdk/keys' ||
    fixture.version !== '0.2.0' ||
    staleCoreVersion !== '0.4.2'
  ) {
    throw new Error(`${fixturePath}: stale registry edge fixture identity is invalid`);
  }

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'byok-stale-keys-edge-'));
  try {
    const tarballDirectory = path.join(fixtureRoot, 'tarballs');
    mkdirSync(tarballDirectory);
    writeFileSync(
      path.join(fixtureRoot, 'package.json'),
      `${JSON.stringify({ name: fixture.package, version: fixture.version, dependencies: fixture.dependencies }, null, 2)}\n`,
    );
    run(npmInvocation.command, [...npmInvocation.prefix, 'pack', '--pack-destination', tarballDirectory], fixtureRoot);
    const tarballs = readdirSync(tarballDirectory).filter((entry) => entry.endsWith('.tgz'));
    if (tarballs.length !== 1) throw new Error(`${fixturePath}: expected one synthetic stale keys tarball, found ${tarballs.length}`);
    let rejection;
    try {
      assertTarballInternalEdges(path.join(tarballDirectory, tarballs[0]), fixture.package, fixture.version);
    } catch (error) {
      rejection = error instanceof Error ? error.message : String(error);
    }
    const expected = `dependencies.@byok-sdk/core is ${staleCoreVersion}, expected ${releaseVersion}`;
    if (!rejection?.includes(expected)) {
      throw new Error(`${fixturePath}: stale keys edge was not rejected as expected; got ${rejection ?? '(no rejection)'}`);
    }
    console.log(`[release-pack] negative control detected the registry ${fixture.package}@${fixture.version} -> @byok-sdk/core@${staleCoreVersion} stale edge`);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

if (process.argv.includes('--self-test-stale-keys-edge')) {
  try {
    runStaleKeysEdgeNegativeControl();
  } finally {
    if (ephemeralRoot) rmSync(ephemeralRoot, { recursive: true, force: true });
  }
  process.exit(0);
}

/**
 * Clean `@byok-sdk/cli` install leg: installs ONLY the `@byok-sdk/cli` tarball
 * closure (explicitly excluding `@byok-sdk/bot-collaboration`, `market-data`,
 * and `watch-worker`) and proves `byok-agent --version`, `config check`,
 * `runtimes`, and `start` work without `@byok-sdk/bot-collaboration` installed.
 */
async function runCleanCliInstallSmoke(tarballs) {
  // The default Darwin TMPDIR can exceed the socket budget before the daemon starts.
  const cliOnlyDir = mkdtempSync(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'byok-release-cli-only-'));
  try {
    const cliArtifactsDir = path.join(cliOnlyDir, 'artifacts');
    mkdirSync(cliArtifactsDir);
    const cliTarballs = tarballs.filter((entry) => cliClosurePackageNames.has(entry.package));
    for (const entry of cliTarballs) {
      copyFileSync(path.join(outDir, entry.file), path.join(cliArtifactsDir, entry.file));
    }
    const cliDependencies = Object.fromEntries(
      cliTarballs.map((entry) => [entry.package, `file:./artifacts/${entry.file}`]),
    );
    writeFileSync(
      path.join(cliOnlyDir, 'package.json'),
      `${JSON.stringify({ name: 'byok-release-cli-only-smoke', private: true, type: 'module', dependencies: cliDependencies }, null, 2)}\n`,
    );
    run(npmInvocation.command, [...npmInvocation.prefix, 'install', '--ignore-scripts', '--no-audit', '--no-fund'], cliOnlyDir);
    if (existsSync(path.join(cliOnlyDir, 'node_modules', '@byok-sdk', 'bot-collaboration'))) {
      throw new Error('clean @byok-sdk/cli install unexpectedly pulled in @byok-sdk/bot-collaboration');
    }
    const cliExpectedVersions = Object.fromEntries(cliTarballs.map((entry) => [entry.package, entry.version]));
    assertSingleVersionSet(cliOnlyDir, cliExpectedVersions, 'release-pack-cli-only');

    const installedCliBin = path.join(cliOnlyDir, 'node_modules', '@byok-sdk', 'cli', 'dist', 'bin', 'byok-agent.js');
    const cleanHome = path.join(cliOnlyDir, 'clean-home');
    const storeDir = path.join(cliOnlyDir, 'store');
    mkdirSync(cleanHome);
    const configPath = path.join(cliOnlyDir, 'agent-config.json');
    writeFileSync(
      configPath,
      `${JSON.stringify({
        productId: 'byok-clean-cli-smoke',
        productName: 'BYOK Clean CLI Smoke',
        deviceName: 'clean-cli-smoke',
        // The standalone install starts before its first pairing (docs/spec.md, service enrollment).
        serviceEnrollment: { enabled: true },
        serverUrl: 'http://127.0.0.1:1',
        storeDir,
        runtimeAllowlist: ['pi'],
        runtimeEnvironment: { base: 'allowlist' },
      }, null, 2)}\n`,
    );
    const baseEnv = {
      ...process.env,
      HOME: cleanHome,
      USERPROFILE: cleanHome,
      APPDATA: cleanHome,
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
    };

    const versionRun = spawnSync(nodeBin, [installedCliBin, '--version'], {
      cwd: cliOnlyDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...baseEnv, BYOK_CONFIG: path.join(cleanHome, 'must-not-be-read.json') },
    });
    if (versionRun.status !== 0 || versionRun.stdout !== `${releaseVersion}\n` || versionRun.stderr !== '') {
      throw new Error(
        `clean CLI byok-agent --version failed (${versionRun.status}): stdout=${JSON.stringify(versionRun.stdout)} stderr=${JSON.stringify(versionRun.stderr)}`,
      );
    }

    const configCheckRun = spawnSync(nodeBin, [installedCliBin, 'config', 'check', '--json', '--config', configPath], {
      cwd: cliOnlyDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: baseEnv,
    });
    if (configCheckRun.status !== 0) {
      throw new Error(`clean CLI byok-agent config check failed (${configCheckRun.status})\n${configCheckRun.stdout}${configCheckRun.stderr}`);
    }
    const configCheckReport = JSON.parse(configCheckRun.stdout);
    if (configCheckReport.ok !== true) {
      throw new Error(`clean CLI byok-agent config check returned ok !== true: ${configCheckRun.stdout}`);
    }

    const runtimesRun = spawnSync(nodeBin, [installedCliBin, 'runtimes', '--config', configPath], {
      cwd: cliOnlyDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: baseEnv,
    });
    if (runtimesRun.status !== 0) {
      throw new Error(`clean CLI byok-agent runtimes failed (${runtimesRun.status})\n${runtimesRun.stdout}${runtimesRun.stderr}`);
    }

    await new Promise((resolve, reject) => {
      const child = spawn(nodeBin, [installedCliBin, 'start', '--config', configPath], {
        cwd: cliOnlyDir,
        env: baseEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let stopping = false;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`clean CLI byok-agent start timed out waiting for daemon-started\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 20_000);
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        if (!stopping && stdout.includes('"kind":"daemon-started"')) {
          stopping = true;
          child.kill('SIGTERM');
        }
      });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (!stopping) {
          reject(new Error(`clean CLI byok-agent start exited (${code}/${signal}) before daemon-started\nstdout:\n${stdout}\nstderr:\n${stderr}`));
          return;
        }
        if (code !== 0 && !(process.platform === 'win32' && signal === 'SIGTERM')) {
          reject(new Error(`clean CLI byok-agent start exited (${code}/${signal}) after SIGTERM\nstdout:\n${stdout}\nstderr:\n${stderr}`));
          return;
        }
        resolve();
      });
    });
    console.log('[release-pack] clean @byok-sdk/cli install without @byok-sdk/bot-collaboration passed (--version, config check, runtimes, start)');
  } finally {
    rmSync(cliOnlyDir, { recursive: true, force: true });
  }
}

/**
 * An isolated linker gives each package only the dependencies that it declares.
 * The daemon and the adapters resolve the helper scripts of cli from platform,
 * so platform must reach cli in such an install too. Resolves; starts nothing.
 */
function runIsolatedHelperInstallSmoke(tarballs) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'byok-release-isolated-'));
  try {
    const files = Object.fromEntries(tarballs.filter((entry) => cliClosurePackageNames.has(entry.package))
      .map((entry) => [entry.package, `file:${path.join(outDir, entry.file)}`]));
    const direct = ['@byok-sdk/cli', '@byok-sdk/device', '@byok-sdk/worker'];
    writeFileSync(path.join(directory, 'package.json'), `${JSON.stringify({
      name: 'byok-release-isolated-smoke', private: true, workspaces: ['app'], overrides: files,
    }, null, 2)}\n`);
    // In a workspace app, no parent folder of the linked platform package holds cli.
    const app = path.join(directory, 'app');
    mkdirSync(app);
    writeFileSync(path.join(app, 'package.json'), `${JSON.stringify({
      name: 'app', private: true, type: 'module', dependencies: Object.fromEntries(direct.map((name) => [name, files[name]])),
    }, null, 2)}\n`);
    // Without this, bun also links every package into a shared directory, which hides an undeclared edge.
    writeFileSync(path.join(directory, 'bunfig.toml'), '[install]\nhoistPattern = []\n');
    run(bunBin, ['install', '--linker', 'isolated', '--ignore-scripts'], directory);
    writeFileSync(path.join(app, 'resolve.mjs'), `import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const worker = realpathSync('node_modules/@byok-sdk/worker/package.json');
assert.equal(existsSync('node_modules/@byok-sdk/platform'), false, 'the install is not isolated');
const platform = createRequire(worker).resolve('@byok-sdk/platform/package.json').replace(/package\\.json$/, 'dist/index.js');
const { resolveSdkReservedHelperBin } = await import(pathToFileURL(platform).href);
const { sdkReservedHelperKinds } = await import(new URL('./internal.js', pathToFileURL(platform)).href);
for (const kind of sdkReservedHelperKinds) {
  const { args } = resolveSdkReservedHelperBin(kind);
  assert.equal(existsSync(args[0]), true, kind + ': ' + args[0]);
}
console.log('[release-pack] isolated install resolves ' + sdkReservedHelperKinds.length + ' helper scripts');
`);
    console.log(run(nodeBin, ['resolve.mjs'], app));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// sourceGitSha must identify the exact artifact contents: refuse to pack a dirty worktree.
const worktreeStatus = run('git', [
  'status',
  '--porcelain=v1',
  '--untracked-files=all',
]);

if (worktreeStatus !== '') {
  throw new Error(
    'release pack requires a clean worktree so sourceGitSha identifies the exact artifact contents; commit or remove these changes before packing:\n' +
      worktreeStatus,
  );
}

try {
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(`release output directory must be empty: ${outDir}`);
  }
  mkdirSync(outDir, { recursive: true });
  if (packOnly) run(bunBin, ['run', 'build']);
  else run(bunBin, ['run', 'build:release']);
  run(nodeBin, ['scripts/release/check-package-graph.mjs']);
  run(nodeBin, ['scripts/api-surface/check-api-surface.mjs']);
  const smokeImports = await runtimeSmokeImports(repoRoot);

  const tarballs = [];
  let migrationFiles;
  for (const { name: packageName, directory } of packages) {
    const before = new Set(readdirSync(outDir));
    run(bunBin, ['pm', 'pack', '--destination', outDir], path.join(repoRoot, directory));
    const created = readdirSync(outDir).filter((entry) => entry.endsWith('.tgz') && !before.has(entry));
    if (created.length !== 1) throw new Error(`${packageName}: expected one tarball, created ${created.length}`);
    const file = created[0];
    const tarballPath = path.join(outDir, file);
    const expectedPackageVersion = expectedPackageVersions[packageName];
    assertTarballInternalEdges(tarballPath, packageName, expectedPackageVersion);
    assertNoStorePaths(packageName, iterateTarballFiles(tarballPath));
    if (packageName === '@byok-sdk/store') {
      migrationFiles = assertTarballCarriesMigrations(tarballPath);
    }
    tarballs.push({
      package: packageName,
      version: expectedPackageVersion,
      file,
      sha256: sha256(tarballPath),
      sha512Integrity: sha512Integrity(tarballPath),
      runtimeDependencies: runtimeDependencyMetadata(
        JSON.parse(readTarballEntry(tarballPath, 'package/package.json').toString('utf8')),
        `${packageName} packed manifest`,
      ),
    });
  }

  if (packOnly) {
    // publish.mjs reads only release-manifest.json, so it cannot take these tarballs.
    writeFileSync(path.join(outDir, 'pack-manifest.json'), `${JSON.stringify({ releaseVersion, packages: tarballs }, null, 2)}\n`);
    process.exit(0);
  }

  const smokeDir = mkdtempSync(path.join(os.tmpdir(), 'byok-release-install-'));
  try {
    const smokeArtifactsDir = path.join(smokeDir, 'artifacts');
    mkdirSync(smokeArtifactsDir);
    for (const entry of tarballs) {
      copyFileSync(path.join(outDir, entry.file), path.join(smokeArtifactsDir, entry.file));
    }
    const dependencies = smokeInstallDependencies(tarballs);
    writeFileSync(
      path.join(smokeDir, 'package.json'),
      `${JSON.stringify({ name: 'byok-release-smoke', private: true, type: 'module', dependencies }, null, 2)}\n`,
    );
    run(npmInvocation.command, [...npmInvocation.prefix, 'install', '--ignore-scripts', '--no-audit', '--no-fund'], smokeDir);
    writeFileSync(
      path.join(smokeDir, 'smoke.mjs'),
      `import assert from 'node:assert/strict';\n` +
        `import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';\n` +
        `import { createRequire } from 'node:module';\n` +
        `import { tmpdir } from 'node:os';\n` +
        `import path from 'node:path';\n` +
        `const require = createRequire(import.meta.url);\n` +
        `for (const name of ${JSON.stringify(smokeImports.node)}) await import(name);\n` +
        `const { buildRuntimeEnvironment } = await import('@byok-sdk/worker');\n` +
        `Object.assign(process.env, { CLAUDECODE: '1', BYOK_TEST: 'secret', NODE_OPTIONS: '--trace-warnings' });\n` +
        `const { env: smokeEnv } = await buildRuntimeEnvironment({ base: 'allowlist', allow: ['NODE_OPTIONS'] });\n` +
        `assert.equal(smokeEnv.NODE_OPTIONS, '--trace-warnings');\n` +
        `assert.equal('CLAUDECODE' in smokeEnv || 'BYOK_TEST' in smokeEnv, false);\n` +
        `for (const name of ['CLAUDECODE', 'BYOK_TEST', 'NODE_OPTIONS']) delete process.env[name];\n` +
        `const { AgentHomeBusyError, AgentHomeManager } = await import('@byok-sdk/device/internal');\n` +
        `const parallelRoot = mkdtempSync(path.join(tmpdir(), 'byok-packed-agent-session-'));\n` +
        `try {\n` +
        `  const manager = new AgentHomeManager({ hostStorageRoot: parallelRoot });\n` +
        `  const agentRef = { agentId: 'packed-parallel-agent', profileRevision: 'profile-1' };\n` +
        `  const first = await manager.acquireExecution(agentRef, { taskId: 'task-one', sessionRef: 'session-one' });\n` +
        `  const second = await manager.acquireExecution(agentRef, { taskId: 'task-two', sessionRef: 'session-two' });\n` +
        `  assert.equal(first.lease.canonicalHome, second.lease.canonicalHome);\n` +
        `  assert.equal(first.lease.homeIdentity, second.lease.homeIdentity);\n` +
        `  await assert.rejects(\n` +
        `    manager.acquireExecution(agentRef, { taskId: 'task-one-retry', sessionRef: 'session-one' }),\n` +
        `    AgentHomeBusyError,\n` +
        `  );\n` +
        `  await assert.rejects(first.lease.bindSession('session-one-mismatch'), AgentHomeBusyError);\n` +
        `  await assert.rejects(\n` +
        `    manager.acquireExecution(agentRef, { taskId: 'task-one-after-mismatch', sessionRef: 'session-one' }),\n` +
        `    AgentHomeBusyError,\n` +
        `  );\n` +
        `  await first.lease.release();\n` +
        `  await assert.rejects(manager.acquire(agentRef), AgentHomeBusyError);\n` +
        `  await second.lease.release();\n` +
        `  const quiescent = await manager.acquire(agentRef);\n` +
        `  await quiescent.lease.release();\n` +
        `} finally {\n` +
        `  rmSync(parallelRoot, { recursive: true, force: true });\n` +
        `}\n` +
        `console.log('[release-pack] installed Agent sessions parallelize by session and serialize duplicates');\n` +
        `const agentMemory = await import('@byok-sdk/device/agent-memory');\n` +
        `assert.equal(typeof agentMemory.AgentMemoryService, 'function');\n` +
        `assert.equal(typeof agentMemory.serveAgentMemoryMcpOverStdio, 'function');\n` +
        `assert.equal('connectControlClient' in agentMemory, false);\n` +
        `assert.equal('createDaemon' in agentMemory, false);\n` +
        `const assertionClient = await import('@byok-sdk/device/assertion-client');\n` +
        `assert.deepEqual(Object.keys(assertionClient).sort(), ['requestDeviceAssertion','requestTaskAssertion']);\n` +
        `const assertionEntry = path.join('node_modules','@byok-sdk','device','dist','assertion-client','index.js');\n` +
        `const assertionSource = readFileSync(assertionEntry, 'utf8');\n` +
        `for (const needle of ['ajv','pi-coding-agent','@earendil-works','@modelcontextprotocol/client','new Function']) {\n` +
        `  assert.equal(assertionSource.includes(needle), false, assertionEntry + ' carries ' + needle);\n` +
        `}\n` +
        `const mcpServer = await import('@byok-sdk/device/mcp-server');\n` +
        `assert.equal(typeof mcpServer.serveMcpOverStdio, 'function');\n` +
        `assert.deepEqual([...mcpServer.MCP_SERVER_SUPPORTED_PROTOCOL_VERSIONS], ['2025-11-25','2025-06-18','2024-11-05']);\n` +
        `const mcpServerEntry = path.join('node_modules','@byok-sdk','device','dist','mcp-server','index.js');\n` +
        `const mcpServerSource = readFileSync(mcpServerEntry, 'utf8');\n` +
        `for (const needle of ['ajv','pi-coding-agent','@earendil-works','@modelcontextprotocol/client','@modelcontextprotocol/sdk','new Function']) {\n` +
        `  assert.equal(mcpServerSource.includes(needle), false, mcpServerEntry + ' carries ' + needle);\n` +
        `}\n` +
        `const { copyPiRuntimeAssets } = await import('@byok-sdk/worker');\n` +
        `const piAssets = mkdtempSync(path.join(tmpdir(), 'byok-packed-pi-assets-'));\n` +
        `try {\n` +
        `  const files = await copyPiRuntimeAssets({ outDir: piAssets, form: 'interpreter+bundle' });\n` +
        `  for (const file of ['package.json','photon_rs_bg.wasm','dist/core/export-html/template.html','extensions/rpiv-todo/2.15.0/manifest.json']) assert.ok(files.includes(file), file);\n` +
        `  assert.equal(JSON.parse(readFileSync(path.join(piAssets, 'package.json'), 'utf8')).version, require('@byok-sdk/worker/package.json').byok.piRuntimePin);\n` +
        `} finally {\n` +
        `  rmSync(piAssets, { recursive: true, force: true });\n` +
        `}\n` +
        `console.log('[release-pack] installed copyPiRuntimeAssets builds a Pi asset root');\n` +
        `for (const [name, version] of ${JSON.stringify(packages.map(({ name }) => [name, releaseVersion]))}) {\n` +
        `  const manifest = require(name + '/package.json');\n` +
        `  assert.equal(manifest.version, version, name);\n` +
        `}\n` +
        `const { migrationsDir } = await import('@byok-sdk/store/postgres/migrate');\n` +
        `const migrations = migrationsDir();\n` +
        `assert.equal(statSync(migrations).isDirectory(), true, migrations);\n` +
        `assert.deepEqual(readdirSync(migrations).sort(), ${JSON.stringify([...migrationFiles].sort())});\n` +
        `const sealedPayload = await import('@byok-sdk/wire/sealed-payload');\n` +
        `const { isCoreError } = await import('@byok-sdk/kernel');\n` +
        `const sealedError = await new sealedPayload.Sealer({ binding: null }).seal({}, -1).catch((error) => error);\n` +
        `assert.equal(isCoreError(sealedError, 'sealed_secret_invalid'), true, String(sealedError));\n` +
        `console.log('[release-pack] @byok-sdk/wire/sealed-payload imports and throws the @byok-sdk/kernel ByokCoreError');\n` +
        `console.log('[release-pack] isolated imports OK');\n`,
    );
    run(nodeBin, ['smoke.mjs'], smokeDir);
    await nodeNextConsumerProbe(smokeDir, typesBearingEntries(repoRoot, smokeImports));
    // The multi-tenant smokes drive the installed cloud over the SQLite Host's stores, which no package exports.
    run(bunBin, ['build', '--target=node', '--external', '@byok-sdk/*',
      path.join(repoRoot, 'packages/host/src/__tests__/cloud/support/open-sqlite-app.ts'),
      '--outfile', path.join(smokeDir, 'sqlite-app.mjs')]);
    copyFileSync(path.join(repoRoot, 'scripts/release/execution-submit-smoke.mjs'), path.join(smokeDir, 'execution-submit-smoke.mjs'));
    run(nodeBin, ['execution-submit-smoke.mjs'], smokeDir);
    // #1104: the packaging plugin builds and runs single-file bundles from the installed tarballs.
    copyFileSync(path.join(repoRoot, 'scripts/release/packaging-plugin-smoke.mjs'), path.join(smokeDir, 'packaging-plugin-smoke.mjs'));
    const esbuildMain = createRequire(path.join(repoRoot, 'packages/cli/package.json')).resolve('esbuild');
    console.log(run(nodeBin, ['packaging-plugin-smoke.mjs', '--esbuild', esbuildMain], smokeDir));
    // Preserve the verifier's relative module graph in the isolated fixture.
    // These are test-oracle files, not a replacement runtime or mutable install evidence.
    for (const relative of [
      'scripts/release/pi-runtime-identity.mjs',
      'scripts/release/pi-launcher-smoke.mjs',
      'packages/worker/src/adapters/pi/official-pi-installation.mjs',
      'packages/worker/src/adapters/pi/official-pi-closure.json',
    ]) {
      const target = path.join(smokeDir, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(path.join(repoRoot, relative), target);
    }
    // This is the decisive installed-runtime proof (real RPC get_state against
    // the pinned Pi with extensions loaded); echo it instead of swallowing it.
    console.log(run(nodeBin, ['scripts/release/pi-launcher-smoke.mjs'], smokeDir));
    assertSingleVersionSet(smokeDir, expectedPackageVersions, 'release-pack');
    assertNpmKernelClosure(JSON.parse(run(npmInvocation.command, [...npmInvocation.prefix, 'ls', '@byok-sdk/kernel', '--all', '--json'], smokeDir)), releaseVersion, 'release-pack');
    const workerManifest = JSON.parse(readFileSync(path.join(smokeDir, 'node_modules', '@byok-sdk', 'worker', 'package.json'), 'utf8'));
    if (workerManifest.dependencies['@juicesharp/rpiv-todo'] !== undefined) throw new Error('packed worker retained a second npm todo authority');
    for (const bundledTodoInput of ['@juicesharp/rpiv-i18n', '@juicesharp/rpiv-config']) {
      if (workerManifest.dependencies[bundledTodoInput] !== undefined) {
        throw new Error(`packed worker retained bundled todo build input ${bundledTodoInput} in runtime dependencies`);
      }
    }
    console.log('[release-pack] worker dependencies=' + Object.keys(workerManifest.dependencies).length +
      '; official Pi closure pinned in @byok-sdk/worker');

    const cliManifest = JSON.parse(readFileSync(path.join(smokeDir, 'node_modules', '@byok-sdk', 'cli', 'package.json'), 'utf8'));
    const installedAgentBin = path.join(smokeDir, 'node_modules', '@byok-sdk', 'cli', 'dist', 'bin', 'byok-agent.js');
    const emptyAgentHome = path.join(smokeDir, 'empty-agent-home');
    mkdirSync(emptyAgentHome);
    const missingAgentConfig = path.join(emptyAgentHome, 'must-not-be-read.json');
    const installedAgentVersion = spawnSync(nodeBin, [installedAgentBin, '--version'], {
      cwd: smokeDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: emptyAgentHome,
        USERPROFILE: emptyAgentHome,
        APPDATA: emptyAgentHome,
        BYOK_CONFIG: missingAgentConfig,
        BYOK_PI_BIN: path.join(emptyAgentHome, 'missing-pi'),
        BYOK_CLAUDE_BIN: path.join(emptyAgentHome, 'missing-claude'),
        BYOK_CODEX_BIN: path.join(emptyAgentHome, 'missing-codex'),
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
      },
    });
    if (installedAgentVersion.status !== 0) {
      throw new Error(
        `installed byok-agent --version failed (${installedAgentVersion.status})\n` +
          `${installedAgentVersion.stdout}${installedAgentVersion.stderr}`,
      );
    }
    console.log(run(nodeBin, [path.join(repoRoot, 'packages/platform/scripts/packed-agent-memory-helper-smoke.mjs'), smokeDir]));
    console.log(run(nodeBin, [path.join(repoRoot, 'packages/cli/scripts/packed-cli-mcp-smoke.mjs'), '--install-root', smokeDir]));
    const expectedAgentVersionOutput = `${cliManifest.version}\n`;
    if (installedAgentVersion.stdout !== expectedAgentVersionOutput || installedAgentVersion.stderr !== '') {
      throw new Error(
        `installed byok-agent --version reported stdout=${JSON.stringify(installedAgentVersion.stdout)} ` +
          `stderr=${JSON.stringify(installedAgentVersion.stderr)}, expected exact stdout ` +
          `${JSON.stringify(expectedAgentVersionOutput)} and empty stderr`,
      );
    }
    if (readdirSync(emptyAgentHome).length !== 0) {
      throw new Error('installed byok-agent --version touched the empty HOME despite being a zero-state command');
    }
    if (workerManifest.dependencies?.[PI_DEPENDENCY_SPECIFIER] !== piRuntime.spec) {
      throw new Error(`isolated worker manifest must require pi ${piRuntime.spec}`);
    }
    if (workerManifest.optionalDependencies?.[PI_DEPENDENCY_SPECIFIER]) {
      throw new Error('isolated worker manifest must not make pi optional');
    }
    // The official package at the pinned version, and the isolated tree holds
    // exactly the direct Pi pins with the locked integrities. The indirect Pi
    // packages are read and reported, not gated.
    const piManifest = JSON.parse(readFileSync(path.join(smokeDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'), 'utf8'));
    if (piManifest.name !== piRuntime.packageName || piManifest.version !== piRuntime.version) {
      throw new Error(
        `isolated worker install resolved pi ${piManifest.name}@${piManifest.version}, expected ${piRuntime.packageName}@${piRuntime.version}`,
      );
    }
    const lockedPiClosure = readLockedPiClosure(readFileSync(path.join(repoRoot, 'bun.lock'), 'utf8'), piRuntime);
    assertInstalledPiRuntime(smokeDir, piRuntime, lockedPiClosure, 'release-pack', npmInvocation);
    // #1927: the packed worker carries the jiti seed of exactly the installed
    // pi-subagents and jiti, bound to bun.lock and the official Pi closure,
    // and a fresh execution from its copied asset root transforms nothing.
    console.log(run(nodeBin, [path.join(repoRoot, 'packages/worker/scripts/build-pi-jiti-seed.mjs'), '--verify-installed', smokeDir]));
  } finally {
    rmSync(smokeDir, { recursive: true, force: true });
  }
  await runCleanCliInstallSmoke(tarballs);
  runIsolatedHelperInstallSmoke(tarballs);

  const manifest = {
    schemaVersion: 3,
    registryExpectations,
    releaseVersion,
    sourceGitSha: run('git', ['rev-parse', 'HEAD']),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    packages: tarballs,
  };
  writeFileSync(path.join(outDir, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify(manifest));
} finally {
  if (ephemeralRoot) rmSync(ephemeralRoot, { recursive: true, force: true });
}
