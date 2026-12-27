import { checkDependencyDirection } from '../architecture/dependency-graph.mjs';
import { checkPackageDirections } from '../architecture/package-directions.mjs';
import { checkRetiredIdentities } from './check-retired-identities.mjs';
import { specifiers } from '../api-surface/module-scan.mjs';
import { builtinModules } from 'node:module';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRecordedPiClosureIntegrity, parseBunLock, parsePiRuntimeIdentity, PI_DEPENDENCY_SPECIFIER, PI_RUNTIME_CLOSURE, readLockedPiClosure } from './pi-runtime-identity.mjs';
import officialPiClosure from '../../packages/worker/src/adapters/pi/official-pi-closure.json' with { type: 'json' };

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const alignedPackages = [
  ['packages/kernel', '@byok-sdk/kernel'],
  ['packages/wire', '@byok-sdk/wire'],
  ['packages/platform', '@byok-sdk/platform'],
  ['packages/runtime', '@byok-sdk/runtime'],
  ['packages/store', '@byok-sdk/store'],
  ['packages/worker', '@byok-sdk/worker'],
  ['packages/device', '@byok-sdk/device'],
  ['packages/host', '@byok-sdk/host'],
  ['packages/cli', '@byok-sdk/cli'],
  ['packages/bot-collaboration', '@byok-sdk/bot-collaboration'],
  ['packages/market-data', '@byok-sdk/market-data'],
  ['packages/watch-worker', '@byok-sdk/watch-worker'],
];
// The published set is exactly these 12 packages, all on the one release
// version. Every other workspace manifest under packages/ must be private,
// because publish.mjs publishes every non-private manifest it finds there.
// Since 0.21.0 the `byok-sdk` umbrella is retired (ADR-035) and
// `@byok-sdk/testkit` is private, consumed only by the private conformance
// suite. Stage E (#3526) dissolves the 7 legacy split names
// (`core`, `protocol`, `keys`, `client`, `cloud`, `cloud-dataplane`, `server`)
// into the Rust-aligned packages above.
const publicPackages = [...alignedPackages];
const privatePackages = [
  ['packages/conformance', '@byok-sdk/conformance'],
  ['packages/testkit', '@byok-sdk/testkit'],
];
const retiredPublicNames = [
  'byok-sdk',
  '@byok-sdk/implementation-identity',
  '@byok-sdk/cloud-do',
  '@byok-sdk/ui-runtime',
  '@byok-sdk/core',
  '@byok-sdk/protocol',
  '@byok-sdk/keys',
  '@byok-sdk/client',
  '@byok-sdk/cloud',
  '@byok-sdk/cloud-dataplane',
  '@byok-sdk/server',
];
const expectedWorkspacePackages = new Set([...publicPackages, ...privatePackages].map(([directory]) => directory));
const archcontextModuleFilePattern = /^module\.sdk\..+\.yaml$/;
const archcontextPackageIncludePattern = /^packages\/([^/]+)\/\*\*$/;

/**
 * Verifies exact 1-to-1 parity between active `.archcontext/model/nodes/module.sdk.*.yaml`
 * package roots (`source.include` matching `packages/<dir>/**`) and the workspace package
 * directories declared in `publicPackages` + `privatePackages`.
 */
export function checkArchcontextModuleParity(targetRoot) {
  const nodesDir = path.join(targetRoot, '.archcontext/model/nodes');
  if (!existsSync(nodesDir)) {
    return ['.archcontext/model/nodes: missing directory; cannot verify module.sdk.* parity with workspace packages'];
  }
  const parityErrors = [];
  const ownedBy = new Map();
  const entries = readdirSync(nodesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && archcontextModuleFilePattern.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const relativePath = `.archcontext/model/nodes/${entry.name}`;
    let node;
    try {
      node = JSON.parse(readFileSync(path.join(nodesDir, entry.name), 'utf8'));
    } catch (error) {
      parityErrors.push(`${relativePath}: failed to parse JSON-formatted YAML (${error.message})`);
      continue;
    }
    if (node?.status !== 'active') continue;
    const includes = Array.isArray(node.source?.include) ? node.source.include : [];
    const matchedPackages = new Set();
    for (const include of includes) {
      if (typeof include !== 'string') continue;
      const match = archcontextPackageIncludePattern.exec(include);
      if (match) matchedPackages.add(`packages/${match[1]}`);
    }
    if (matchedPackages.size !== 1) {
      parityErrors.push(
        `${relativePath}: active module node must own exactly one packages/<dir>/** root, found ${matchedPackages.size}`,
      );
      continue;
    }
    const [packageDir] = matchedPackages;
    const owners = ownedBy.get(packageDir) ?? [];
    owners.push(relativePath);
    ownedBy.set(packageDir, owners);
  }

  for (const [packageDir, owners] of [...ownedBy.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (owners.length > 1) {
      parityErrors.push(`${packageDir}: claimed by multiple active archcontext module nodes (${owners.join(', ')})`);
    }
    if (!expectedWorkspacePackages.has(packageDir)) {
      parityErrors.push(
        `${owners.join(', ')}: active archcontext module owns ${packageDir}, which is not in publicPackages or privatePackages`,
      );
    }
  }
  for (const packageDir of [...expectedWorkspacePackages].sort()) {
    if (!ownedBy.has(packageDir)) {
      parityErrors.push(`${packageDir}: workspace package has no active .archcontext/model/nodes/module.sdk.*.yaml node`);
    }
  }
  return parityErrors;
}

// @byok-sdk/client must install as pure JavaScript: a direct dependency that ships a prebuilt
// `.node` addon or runs an install script turns an end user's install into a compile/download step
// and breaks the SEA/bun single-file packagability invariant. Direct dependencies only — the
// transitive closure is deliberately out of scope, since scoping it would require an allowlist.
//
// `optionalDependencies` is the one narrow exception, and it is narrow on purpose. It may carry a
// native addon ONLY when a single platform genuinely requires it, that platform fails CLOSED on its
// absence (no degraded path, no silent skip), and no other platform ever loads the module. `koffi`
// is the only such entry today: the win32 kill-on-close Job Object that owns runtime process trees
// (packages/client/src/adapters/win32-job-object.ts) has no pure-JS equivalent, a Windows daemon
// refuses to start a runtime without it, and POSIX reaches the module through a win32-only dynamic
// import that never runs. npm has no per-platform install field other than this one, so the manifest
// field is a distribution mechanism; the runtime rule is what carries the hardness.
//
// The checks below keep that exception from widening. Every optional dependency stays exactly
// pinned, none may also be a hard dependency or be inlined into the bundle by tsup (`noExternal`)
// -- either of which would make a POSIX install load it after all -- and every optional dependency
// is run through the SAME purity audit as the direct ones (install scripts plus shipped `.node`
// addons). A purity violation is an error unless the package is named in
// `OPTIONAL_NATIVE_ALLOWLIST` below, and an allowlist entry that is not actually present in
// `optionalDependencies` is an error too, so a carve-out cannot outlive the dependency it was
// written for. koffi is the only entry today, and it does violate the audit: koffi 3.2.0 declares
// an `install` script (`node ./cnoke.cjs -P . -D src/koffi --prebuild --release`) and ships no
// `.node` file of its own, resolving its addon from the os/cpu-scoped `@koromix/koffi-<os>-<arch>`
// siblings instead. That is acceptable precisely because of those prebuilt siblings: the install
// script is a prebuild check that finds the addon already present and does nothing, bun never runs
// it, and POSIX never loads the module. A second native optional entry gets none of this silently
// -- it fails the gate until someone writes it into the allowlist with its own justification.
const OPTIONAL_NATIVE_ALLOWLIST = {
  koffi: 'win32 kill-on-close job object and Credential Manager; per-platform prebuilt from @koromix/koffi-* makes the install script a no-op, bun never runs it, and POSIX never loads the module',
};
const installScriptFields = ['preinstall', 'install', 'postinstall'];

/** Walks the node_modules chain upward, mirroring Node's own resolution; Bun's workspace links resolve to their real package location. */
function resolvePackageDir(fromDirectory, name) {
  let current = fromDirectory;
  for (;;) {
    const candidate = path.join(current, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Returns the first shipped `.node` addon path relative to the package directory, or undefined. Nested node_modules are another package's problem. */
function findNativeAddon(packageDirectory) {
  const stack = [packageDirectory];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.node')) return path.relative(packageDirectory, entryPath);
    }
  }
  return undefined;
}

/** Returns the purity violations of one installed package directory, prefixed with the caller's label. */
function auditPackagePurity(label, packageDirectory) {
  const violations = [];
  const manifest = JSON.parse(readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'));
  for (const field of installScriptFields) {
    if (manifest.scripts?.[field]) violations.push(`${label} declares a ${field} script`);
  }
  const addon = findNativeAddon(packageDirectory);
  if (addon) violations.push(`${label} ships a native addon (${addon})`);
  return violations;
}

function runReleaseGraphCheck() {
const errors = [];
// Negative control for the rule above: audit one installed package directory and nothing else, so
// the scan can be proven red against a known violating input instead of only green on today's graph.
const selfTestIndex = process.argv.indexOf('--self-test');
if (selfTestIndex !== -1) {
  const target = process.argv[selfTestIndex + 1];
  if (!target) {
    console.error('[release-graph] --self-test requires an installed package directory');
    process.exit(2);
  }
  const targetDirectory = path.resolve(target);
  const violations = auditPackagePurity(`self-test ${targetDirectory}`, targetDirectory);
  for (const violation of violations) console.error(`[release-graph] ${violation}`);
  if (violations.length > 0) process.exit(1);
  console.log(`[release-graph] self-test OK: ${targetDirectory} is pure JavaScript`);
  process.exit(0);
}

function readJson(relativePath) {
  return JSON.parse(readFileSync(path.join(repoRoot, relativePath), 'utf8'));
}

// Version authority: the manifests themselves, never a constant in this file.
// The release train version is whatever packages/kernel ships, every public
// package carries it, and the pi pin comes from packages/worker.
// Every check below compares against these derived values, so a train bump
// cannot desync the gate from the manifests it guards.
// Release packages may use an exact SemVer prerelease (for example
// 0.8.0-beta.0). The Pi runtime remains a stable, exact pin because it is not
// part of the SDK release channel; it is declared as an exact official version
// and read through the one shared `parsePiRuntimeIdentity` authority.
const exactStableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
// A Windows checkout with core.autocrlf rewrites the pin's line ending to CRLF.
const exactNodeVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\r?\n?$/;
const exactReleaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// Node floor authority: `.node-version` is the one source of truth for root,
// public packages, private packages, and examples.
const nodeVersionRaw = readFileSync(path.join(repoRoot, '.node-version'), 'utf8');
const expectedNodeEngine = exactNodeVersion.test(nodeVersionRaw) ? `>=${nodeVersionRaw.trimEnd()}` : undefined;
if (expectedNodeEngine === undefined) {
  errors.push('.node-version: must hold one exact X.Y.Z version');
}
const rootManifest = readJson('package.json');
if (expectedNodeEngine !== undefined && rootManifest.engines?.node !== expectedNodeEngine) {
  errors.push(`package.json: engines.node must be ${expectedNodeEngine}`);
}
const releaseVersion = readJson('packages/kernel/package.json').version;
let piRuntime;
try {
  piRuntime = parsePiRuntimeIdentity(readJson('packages/worker/package.json'), 'packages/worker/package.json');
} catch (error) {
  errors.push(error.message);
}
// Workspace overrides can conceal a stale published manifest. Every existing
// direct Pi edge must agree before npm packs independently installable packages.
if (piRuntime) for (const [directory] of publicPackages) {
  const manifest = readJson(`${directory}/package.json`);
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
    if (PI_RUNTIME_CLOSURE.includes(name) && version !== piRuntime.version) {
      errors.push(`${directory}/package.json: ${name} must pin the shared official Pi runtime ${piRuntime.version}, got ${version}`);
    }
  }
}
if (typeof releaseVersion !== 'string' || !exactReleaseVersion.test(releaseVersion)) {
  errors.push('packages/kernel/package.json: version must be an exact SemVer release train version');
}

const manifests = new Map();
for (const [directory, expectedName] of publicPackages) {
  const manifestPath = `${directory}/package.json`;
  const manifest = readJson(manifestPath);
  manifests.set(manifest.name, manifest);
  if (manifest.name !== expectedName) errors.push(`${manifestPath}: expected name ${expectedName}, got ${manifest.name}`);
  if (manifest.version !== releaseVersion) errors.push(`${manifestPath}: expected version ${releaseVersion}, got ${manifest.version}`);
  if (manifest.license !== 'Apache-2.0') errors.push(`${manifestPath}: license must be Apache-2.0`);
  if (manifest.publishConfig?.access !== 'public') errors.push(`${manifestPath}: publishConfig.access must be public`);
  if (expectedNodeEngine !== undefined && manifest.engines?.node !== expectedNodeEngine) {
    errors.push(`${manifestPath}: engines.node must be ${expectedNodeEngine}`);
  }
  if (manifest.repository?.url !== 'git+https://github.com/aimpact-inc/byok-sdk.git') {
    errors.push(`${manifestPath}: repository URL is not canonical`);
  }
  if (manifest.repository?.directory !== directory) errors.push(`${manifestPath}: repository.directory must be ${directory}`);
  for (const shipped of ['dist', 'README.md', 'LICENSE']) {
    if (!manifest.files?.includes(shipped)) errors.push(`${manifestPath}: files must include ${shipped}`);
  }
  if (manifest.exports?.['.']?.import !== './dist/index.js' || manifest.exports?.['.']?.types !== './dist/index.d.ts') {
    errors.push(`${manifestPath}: root import/types exports are incomplete`);
  }
  for (const shipped of ['README.md', 'LICENSE']) {
    if (!existsSync(path.join(repoRoot, directory, shipped))) errors.push(`${directory}/${shipped}: missing`);
  }
  if (readFileSync(path.join(repoRoot, directory, 'LICENSE'), 'utf8') !== readFileSync(path.join(repoRoot, 'LICENSE'), 'utf8')) {
    errors.push(`${directory}/LICENSE: must match the root license byte-for-byte`);
  }
}

// Every shipped declaration must resolve its external package from the consumer's
// install, including declarations reached through non-root entrypoints.
const builtins = new Set(builtinModules);
for (const [directory] of publicPackages) {
  const manifest = readJson(`${directory}/package.json`);
  const dist = path.join(repoRoot, directory, 'dist');
  if (!existsSync(dist)) {
    errors.push(`${directory}/dist: missing; build before checking published declarations`);
    continue;
  }
  for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.d\.(?:ts|mts|cts)$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      if (specifier.startsWith('.') || specifier.startsWith('#') || specifier.startsWith('node:') ||
          specifier.startsWith('cloudflare:') || builtins.has(specifier)) continue;
      const dependency = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
      if (dependency !== manifest.name && !manifest.dependencies?.[dependency] && !manifest.peerDependencies?.[dependency]) {
        errors.push(`${path.relative(repoRoot, file)}: ${dependency} is referenced by a published declaration but missing from dependencies or peerDependencies`);
      }
    }
  }
}

// --- bun.lock drift guard -------------------------------------------------
// `bun pm pack` resolves `workspace:*` edges from bun.lock's workspace
// records, not from the manifests, and `bun install` does NOT rewrite those
// records on version-only bumps. A stale record publishes tarballs whose
// internal @byok-sdk edges point at the previous train — the split registry
// graph v0.4.1 shipped with. The lockfile is therefore compared directly
// against every workspace manifest, and a mismatch is a hand-edit error:
// re-running bun install will not fix it.

const lockfileText = readFileSync(path.join(repoRoot, 'bun.lock'), 'utf8');
let workspaceRecords;
try {
  workspaceRecords = parseBunLock(lockfileText).workspaces ?? {};
} catch (error) {
  errors.push(`bun.lock: unparseable (${error.message})`);
  workspaceRecords = {};
}
for (const [directory, record] of Object.entries(workspaceRecords)) {
  if (directory === '') continue; // the workspace root record carries no version
  const manifestPath = `${directory}/package.json`;
  if (!existsSync(path.join(repoRoot, manifestPath))) {
    errors.push(`bun.lock: workspace record ${directory} has no ${manifestPath}`);
    continue;
  }
  const manifestVersion = readJson(manifestPath).version;
  if (record.version !== manifestVersion) {
    errors.push(
      `bun.lock: workspace record for ${directory} says version ${record.version}, but ${manifestPath} says ${manifestVersion} — ` +
        'correct the bun.lock record by hand; bun install will not fix it on version-only bumps',
    );
  }
}
// The official Pi closure is exact and integrity-locked, with no fork alias.
if (piRuntime !== undefined) {
  try {
    assertRecordedPiClosureIntegrity(officialPiClosure, readLockedPiClosure(lockfileText, piRuntime), piRuntime);
  } catch (error) {
    errors.push(error.message);
  }
}
for (const directory of publicPackages.map(([directory]) => directory)) {
  if (!workspaceRecords[directory]) {
    errors.push(`bun.lock: missing workspace record for ${directory} — bun pm pack cannot resolve its workspace edges without it`);
  }
}

// --- Published-set closure ------------------------------------------------
// publish.mjs derives its publish set from every non-private manifest under
// packages/, so the declared publicPackages list only binds publication if
// every other manifest there is private. A new public manifest, a retired
// name reappearing, or a private package drifting public fails here.
const declaredPublicDirectories = new Set(publicPackages.map(([directory]) => directory));
const declaredPrivate = new Map(privatePackages);
for (const entry of readdirSync(path.join(repoRoot, 'packages'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const directory = `packages/${entry.name}`;
  const manifestPath = `${directory}/package.json`;
  if (!existsSync(path.join(repoRoot, manifestPath))) continue;
  const manifest = readJson(manifestPath);
  if (retiredPublicNames.includes(manifest.name)) {
    errors.push(`${manifestPath}: ${manifest.name} is retired and must not exist as a workspace package`);
  }
  if (declaredPublicDirectories.has(directory)) {
    if (manifest.private === true) errors.push(`${manifestPath}: a published package must not be private`);
    continue;
  }
  const expectedPrivateName = declaredPrivate.get(directory);
  if (expectedPrivateName === undefined) {
    errors.push(`${manifestPath}: undeclared workspace package; add it to the published set or to privatePackages in scripts/release/check-package-graph.mjs`);
    continue;
  }
  if (manifest.name !== expectedPrivateName || manifest.private !== true) {
    errors.push(`${manifestPath}: must remain private ${expectedPrivateName}`);
  }
  if (manifest.version !== '0.0.0') {
    errors.push(`${manifestPath}: a private package carries version 0.0.0, not a release train version`);
  }
  if (manifest.publishConfig !== undefined) {
    errors.push(`${manifestPath}: a private package must not declare publishConfig`);
  }
  if (expectedNodeEngine !== undefined && manifest.engines?.node !== expectedNodeEngine) {
    errors.push(`${manifestPath}: engines.node must be ${expectedNodeEngine}`);
  }
}
for (const [directory] of privatePackages) {
  if (!existsSync(path.join(repoRoot, directory, 'package.json'))) errors.push(`${directory}/package.json: missing`);
}
for (const entry of readdirSync(path.join(repoRoot, 'examples'), { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const manifestPath = `examples/${entry.name}/package.json`;
  if (!existsSync(path.join(repoRoot, manifestPath))) continue;
  const manifest = readJson(manifestPath);
  if (expectedNodeEngine !== undefined && manifest.engines?.node !== expectedNodeEngine) {
    errors.push(`${manifestPath}: engines.node must be ${expectedNodeEngine}`);
  }
}

// `byok-agent upgrade check --from` resolves the train from a Host install and
// cannot read this script, so it keeps its own list of the published set.
const upgradeFromPath = 'packages/cli/src/lifecycle/upgrade-from.ts';
const upgradeTrainList = /const UPGRADE_TRAIN_PACKAGES = \[([^\]]*)\]/.exec(readFileSync(path.join(repoRoot, upgradeFromPath), 'utf8'))?.[1];
if (upgradeTrainList === undefined) {
  errors.push(`${upgradeFromPath}: UPGRADE_TRAIN_PACKAGES not found`);
} else {
  const upgradeTrain = [...upgradeTrainList.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const publishedNames = publicPackages.map(([, name]) => name).sort();
  if (upgradeTrain[0] !== '@byok-sdk/cli' || JSON.stringify([...upgradeTrain].sort()) !== JSON.stringify(publishedNames)) {
    errors.push(`${upgradeFromPath}: UPGRADE_TRAIN_PACKAGES must list exactly the published set (${publishedNames.join(', ')}), @byok-sdk/cli first`);
  }
}

const runtimeFields = ['dependencies', 'optionalDependencies', 'peerDependencies'];
function runtimeEdges(manifest) {
  return runtimeFields.flatMap((field) => Object.keys(manifest[field] ?? {}));
}

// Clean CLI / core-layer isolation invariant: no other public package may reach
// @byok-sdk/bot-collaboration through runtime dependencies.
for (const [, packageName] of publicPackages) {
  if (packageName === '@byok-sdk/bot-collaboration') continue;
  const seen = new Set();
  const queue = [packageName];
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    if (current === '@byok-sdk/bot-collaboration') {
      errors.push(`${packageName}: runtime dependency graph reaches @byok-sdk/bot-collaboration`);
    }
    const manifest = manifests.get(current);
    if (!manifest) continue;
    for (const dependency of runtimeEdges(manifest)) {
      if (manifests.has(dependency)) queue.push(dependency);
    }
  }
}

const workerManifest = manifests.get('@byok-sdk/worker');
if (workerManifest?.optionalDependencies?.[PI_DEPENDENCY_SPECIFIER]) {
  errors.push('packages/worker/package.json: pi must be required, not optional');
}

// packages/platform owns the `koffi` optional native carve-out.
const platformDirectory = path.join(repoRoot, 'packages/platform');
const platformManifest = manifests.get('@byok-sdk/platform');
const platformOptionalDependencies = Object.entries(platformManifest?.optionalDependencies ?? {});
const platformTsupConfig = readFileSync(path.join(repoRoot, 'packages/platform/tsup.config.ts'), 'utf8');
const platformNoExternal = /noExternal\s*:\s*\[([^\]]*)\]/.exec(platformTsupConfig)?.[1] ?? '';
for (const [dependency, range] of platformOptionalDependencies) {
  if (typeof range !== 'string' || !exactStableVersion.test(range)) {
    errors.push(`packages/platform/package.json: optional dependency ${dependency} must be pinned to an exact x.y.z version`);
  }
  if (platformManifest?.dependencies?.[dependency] !== undefined) {
    errors.push(`packages/platform/package.json: ${dependency} is both a dependency and an optionalDependency; the platform-required native exception applies to optionalDependencies only`);
  }
  if (platformNoExternal.includes(`'${dependency}'`) || platformNoExternal.includes(`"${dependency}"`)) {
    errors.push(`packages/platform/tsup.config.ts: optional dependency ${dependency} must not be inlined by noExternal; it has to stay a runtime resolution`);
  }
  const optionalLabel = `packages/platform/package.json: optional dependency ${dependency}`;
  const optionalDirectory = resolvePackageDir(platformDirectory, dependency);
  if (!optionalDirectory) {
    errors.push(`${optionalLabel} could not be resolved under node_modules`);
    continue;
  }
  const violations = auditPackagePurity(optionalLabel, optionalDirectory);
  if (violations.length === 0) continue;
  const justification = OPTIONAL_NATIVE_ALLOWLIST[dependency];
  if (justification === undefined) {
    errors.push(
      ...violations.map(
        (violation) =>
          `${violation} — optionalDependencies is not a free pass for native packages; add ${dependency} to OPTIONAL_NATIVE_ALLOWLIST in this script with a written justification, or drop the dependency`,
      ),
    );
  }
}
for (const dependency of Object.keys(OPTIONAL_NATIVE_ALLOWLIST)) {
  if (platformManifest?.optionalDependencies?.[dependency] === undefined) {
    errors.push(
      `scripts/release/check-package-graph.mjs: OPTIONAL_NATIVE_ALLOWLIST carves out ${dependency}, which is no longer an optionalDependency of packages/platform — remove the dead carve-out`,
    );
  }
}
// The Pi provider launcher in cli bundles the Credential Manager binding of platform, so it resolves the koffi that
// platform pins and audits above. A packaged Host injects one koffi into both: a second version is a mismatch.
const cliManifest = manifests.get('@byok-sdk/cli');
if (cliManifest?.optionalDependencies?.koffi !== platformManifest?.optionalDependencies?.koffi) {
  errors.push(`packages/cli/package.json: optional dependency koffi must pin ${platformManifest?.optionalDependencies?.koffi} exactly as packages/platform does, got ${cliManifest?.optionalDependencies?.koffi}`);
}
if (cliManifest?.dependencies?.koffi !== undefined) {
  errors.push('packages/cli/package.json: koffi is an optionalDependency; POSIX must never need it');
}
for (const [directory, packageName] of publicPackages) {
  if (packageName === '@byok-sdk/platform') continue;
  const manifest = manifests.get(packageName);
  for (const dependency of Object.keys(manifest?.optionalDependencies ?? {})) {
    if (packageName === '@byok-sdk/cli' && dependency === 'koffi') continue;
    errors.push(`${directory}/package.json: optional dependency ${dependency} is only allowed in packages/platform`);
  }
}

// Direct-dependency purity audit across all device/CLI packages.
for (const devicePackage of ['packages/platform', 'packages/runtime', 'packages/worker', 'packages/device', 'packages/cli']) {
  const pkgDirectory = path.join(repoRoot, devicePackage);
  const manifest = readJson(`${devicePackage}/package.json`);
  for (const dependency of Object.keys(manifest?.dependencies ?? {})) {
    if (dependency.startsWith('@byok-sdk/')) continue;
    const label = `${devicePackage}/package.json: direct dependency ${dependency}`;
    const dependencyDirectory = resolvePackageDir(pkgDirectory, dependency);
    if (!dependencyDirectory) {
      errors.push(`${label} could not be resolved under node_modules`);
      continue;
    }
    errors.push(...auditPackagePurity(label, dependencyDirectory));
  }
}

errors.push(...checkRetiredIdentities(repoRoot));
errors.push(...checkDependencyDirection(repoRoot));
errors.push(...checkPackageDirections(repoRoot));
errors.push(...checkArchcontextModuleParity(repoRoot));

if (errors.length > 0) {
  for (const error of errors) console.error(`[release-graph] ${error}`);
  process.exit(1);
}

console.log(`[release-graph] OK: published set is exactly ${publicPackages.length} packages at ${releaseVersion}; ${privatePackages.map(([, name]) => name).join(', ')} private; clean CLI/core isolation verified`);
}

if (import.meta.main) {
  runReleaseGraphCheck();
}
