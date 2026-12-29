import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseBunLock } from '../release/pi-runtime-identity.mjs';
import { dependencyLockImpact, normalizeDependencyVersions } from './dependency-impact.mjs';
import { admitDocumentationScripts } from './documentation-checks.mjs';

// The published manifests. A contract test keeps this list equal to the
// non-private packages/*/package.json files.
export const publicManifests = Object.freeze([
  'bot-collaboration', 'cli', 'device', 'host', 'kernel', 'market-data', 'platform', 'runtime', 'store', 'watch-worker', 'wire', 'worker',
].map(name => `packages/${name}/package.json`));

const version = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value);
const exactNodeVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\n?$/;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function readNodeEngineFloor(cwd) {
  const file = resolve(cwd, '.node-version');
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, 'utf8');
  if (!exactNodeVersion.test(raw)) {
    throw new Error('Reviewed CI mapping required: .node-version must hold one exact X.Y.Z version');
  }
  return `>=${raw.trimEnd()}`;
}

function admitNodeEngineFloor(before, after, cwd) {
  const expected = readNodeEngineFloor(cwd);
  if (expected === undefined || !plain(after.engines) || after.engines.node !== expected) return;
  if (before.engines === undefined) {
    if (Object.keys(after.engines).length === 1) delete after.engines;
    return;
  }
  if (plain(before.engines) && before.engines.node !== expected) {
    if (before.engines.node === undefined) delete after.engines.node;
    else after.engines.node = before.engines.node;
  }
}
const privateImportConditions = new Set(['types', 'node', 'import', 'require', 'default']);
const safeSegment = segment => /^[a-z0-9._-]+$/i.test(segment)
  && !segment.endsWith('.') && segment.toLowerCase() !== 'node_modules';

function privateDistTarget(value) {
  if (typeof value === 'string') {
    return value.startsWith('./dist/') && value.slice('./dist/'.length).split('/').every(safeSegment);
  }
  if (!plain(value)) return false;
  const conditions = Object.entries(value);
  return conditions.length > 0 && conditions.every(([condition, target]) =>
    privateImportConditions.has(condition) && privateDistTarget(target));
}

const privateDistKey = key => key.startsWith('#byok-') && key.slice('#byok-'.length).split('/').every(safeSegment);

// Built outputs need not exist during selection. Admit adding or removing exact
// `#byok-*` aliases whose targets stay lexically in dist, never retargeting one.
// The build gate resolves remaining targets.
function admitPrivateDistImports(before, after) {
  if ((before.imports !== undefined && !plain(before.imports))
    || (after.imports !== undefined && !plain(after.imports))) return false;
  let admitted = false;
  if (after.imports !== undefined) {
    for (const [key, value] of Object.entries(after.imports)) {
      if (privateDistKey(key) && !Object.hasOwn(before.imports ?? {}, key) && privateDistTarget(value)) {
        delete after.imports[key];
        admitted = true;
      }
    }
  }
  if (before.imports !== undefined) {
    for (const [key, value] of Object.entries(before.imports)) {
      if (privateDistKey(key) && !Object.hasOwn(after.imports ?? {}, key) && privateDistTarget(value)) {
        delete before.imports[key];
        admitted = true;
      }
    }
  }
  if (admitted && before.imports === undefined && after.imports !== undefined && Object.keys(after.imports).length === 0) {
    delete after.imports;
  }
  if (admitted && after.imports === undefined && before.imports !== undefined && Object.keys(before.imports).length === 0) {
    delete before.imports;
  }
  return admitted;
}

// #793 D2 (owner O8): the private hosted (H) example. Its manifest has a fixed
// shape. It may only reuse workspaces and dependency specs that another
// workspace manifest already declares, so it adds no package and moves no version.
// #794 D3: the private Worker composition of H follows the same rule.
const HOSTED = Object.freeze({ dir: 'examples/hosted-bot-collaboration', name: '@byok-sdk/example-hosted-bot-collaboration' });
const HOSTED_WORKER = Object.freeze({ dir: 'examples/hosted-bot-collaboration-worker', name: '@byok-sdk/example-hosted-bot-collaboration-worker' });
const PRIVATE_HOSTED = Object.freeze([HOSTED, HOSTED_WORKER]);
const HOSTED_FIELDS = new Set(['name', 'version', 'private', 'type', 'description', 'engines', 'scripts', 'dependencies', 'devDependencies']);
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies'];

function repositoryMetadata(directory, owner = 'aimpact-inc') {
  const url = `https://github.com/${owner}/byok-sdk`;
  return {
    repository: { type: 'git', url: `git+${url}.git`, directory },
    bugs: { url: `${url}/issues` },
    homepage: `${url}#readme`,
  };
}

// #1845: K8 is the published package @byok-sdk/bot-collaboration. Its manifest
// has one reviewed shape: the five built entries, the published files, and a
// runtime closure of published packages only. A private example such as the K4
// demo Host may be a devDependency, never a runtime or peer dependency, so an
// install never needs a package that is not on npm.
const K8 = Object.freeze({ dir: 'packages/bot-collaboration', name: '@byok-sdk/bot-collaboration' });
const K8_FIELDS = new Set(['name', 'version', 'type', 'description', 'license', 'repository', 'bugs', 'homepage', 'engines', 'sideEffects',
  'main', 'module', 'types', 'exports', 'files', 'publishConfig', 'scripts', 'dependencies', 'peerDependencies', 'peerDependenciesMeta', 'devDependencies']);
const K8_PUBLISHED = Object.freeze({
  license: 'Apache-2.0',
  ...repositoryMetadata(K8.dir),
  engines: { node: '>=24.22.3' },
  files: ['dist', 'README.md', 'LICENSE'],
  publishConfig: { access: 'public' },
});
const K8_EXPORTS = Object.freeze({
  '.': { types: './dist/index.d.ts', import: './dist/index.js' },
  './host-kit': { types: './dist/host-kit.d.ts', import: './dist/host-kit.js' },
  './node': { types: './dist/node.d.ts', import: './dist/node.js' },
  './rules': { types: './dist/rules/index.d.ts', import: './dist/rules/index.js' },
  './testing': { types: './dist/testing.d.ts', import: './dist/testing.js' },
  './testing/host': { types: './dist/testing-host.d.ts', import: './dist/testing-host.js' },
  './package.json': './package.json',
});
const K8_NEXT_EXPORTS = Object.freeze({
  './next': { types: './dist/next/index.d.ts', import: './dist/next/index.js' },
  './next/rules': { types: './dist/next/rules/index.d.ts', import: './dist/next/rules/index.js' },
});
const K8_SCRIPTS = Object.freeze({ build: 'tsup && tsc -p tsconfig.build.json', typecheck: 'tsc --noEmit', test: 'vitest run', clean: 'rm -rf dist' });
const K8_CORE = '@byok-sdk/kernel';
const K8_RUNTIME = Object.freeze({ '@byok-sdk/store': 'workspace:*', [K8_CORE]: 'workspace:*', '@byok-sdk/wire': 'workspace:*', '@byok-sdk/host': 'workspace:*' });
// `./testing` imports these; a Host that installs only `.` or `./rules` does not need them.
const K8_OPTIONAL_PEERS = Object.freeze(['@hono/node-server']);
// ADR-059 D5/D12: the new public watch Worker template. A manifest that is new
// in this change has no base to compare with, so its whole reviewed shape is
// the check: the three built entries, the published files, @byok-sdk/wire and
// @byok-sdk/wire as the runtime edges, and the Cloudflare dev tools at the
// exact specs the base lock already resolves (wrangler as cloud-dataplane
// declares it, and the miniflare that wrangler pins). One-time: once a release
// that ships watch-worker is the comparison base, its manifest exists there,
// every later change takes the generic comparison below, and this admission is
// removed.
const WATCH_WORKER = Object.freeze({ dir: 'packages/watch-worker', name: '@byok-sdk/watch-worker' });
const WATCH_WORKER_SHAPE = Object.freeze({
  name: WATCH_WORKER.name, type: 'module', license: 'Apache-2.0',
  ...repositoryMetadata(WATCH_WORKER.dir),
  engines: { node: '>=24.22.3' }, sideEffects: false,
  main: './dist/index.js', module: './dist/index.js', types: './dist/index.d.ts',
  exports: {
    '.': { types: './dist/index.d.ts', import: './dist/index.js' },
    './inbox': { types: './dist/inbox.d.ts', import: './dist/inbox.js' },
    './custody': { types: './dist/custody.d.ts', import: './dist/custody.js' },
    './package.json': './package.json',
  },
  files: ['dist', 'README.md', 'LICENSE'],
  publishConfig: { access: 'public' },
  scripts: {
    build: 'rm -rf dist && tsup && tsc -p tsconfig.build.json', dev: 'rm -rf dist && tsup --watch',
    test: 'vitest run', 'test:watch': 'vitest', typecheck: 'tsc --noEmit', clean: 'rm -rf dist',
  },
  dependencies: { '@byok-sdk/store': 'workspace:*', '@byok-sdk/wire': 'workspace:*' },
  devDependencies: { miniflare: '5.20261104.0-beta', wrangler: '4.158.0' },
});
function verifyNewWatchWorkerManifest(manifest, workspaceGraph) {
  const { version: manifestVersion, description, ...shape } = plain(manifest) ? manifest : {};
  if (!version(manifestVersion) || typeof description !== 'string' || !isDeepStrictEqual(shape, WATCH_WORKER_SHAPE)) {
    throw new Error('Reviewed CI mapping required: the new watch-worker manifest has an unreviewed shape');
  }
  if (!isDeepStrictEqual([...(workspaceGraph?.[WATCH_WORKER.dir]?.dependencies ?? [])].sort(), Object.keys(WATCH_WORKER_SHAPE.dependencies))) {
    throw new Error('Reviewed CI mapping required: the new watch-worker edges differ from the reviewed graph');
  }
  return manifest;
}
const MARKET_DATA = Object.freeze({ dir: 'packages/market-data', name: '@byok-sdk/market-data' });

function verifyNewMarketDataManifest(manifest, workspaceGraph) {
  const { version: release, description, ...shape } = plain(manifest) ? manifest : {};
  const expected = {
    name: MARKET_DATA.name, type: 'module', license: 'Apache-2.0', ...repositoryMetadata(MARKET_DATA.dir),
    engines: { node: '>=24.22.3' }, sideEffects: false,
    main: './dist/index.js', module: './dist/index.js', types: './dist/index.d.ts',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './package.json': './package.json' },
    files: ['dist', 'README.md', 'LICENSE'], publishConfig: { access: 'public' },
    scripts: { ...K8_SCRIPTS, dev: 'tsup --watch', 'test:watch': 'vitest', 'smoke:live': 'bun scripts/smoke-live.ts' },
    dependencies: {
      '@aimpact-inc/fin-ui-spec': '0.5.0',
      // ISC with zero runtime dependencies. Desktop packaging inventories the installed LICENSE.
      'stock-sdk': '2.5.0',
      zod: '^4.6.6',
    },
  };
  const graph = workspaceGraph?.[MARKET_DATA.dir];
  if (!version(release) || typeof description !== 'string' || !isDeepStrictEqual(shape, expected)
    || graph?.name !== MARKET_DATA.name || graph.dependencies.length !== 0) {
    throw new Error('Reviewed CI mapping required: the new market data manifest has an unreviewed shape or edge');
  }
  return manifest;
}

/** Admits the new public workspace lock rows when they match its reviewed manifest; returns the record whose specs declare its rows. */
function admitNewPublicLock(before, after, cwd, workspaceGraph, workspace, verify) {
  const manifest = verify(JSON.parse(readFileSync(resolve(cwd, workspace.dir, 'package.json'), 'utf8')), workspaceGraph);
  const record = after.workspaces[workspace.dir];
  const expected = { name: manifest.name, version: manifest.version };
  for (const field of DEPENDENCY_FIELDS) if (manifest[field] !== undefined) expected[field] = manifest[field];
  if (!isDeepStrictEqual(record, expected) || before.packages?.[manifest.name] !== undefined
    || !isDeepStrictEqual(after.packages?.[manifest.name], [`${manifest.name}@workspace:${workspace.dir}`])) {
    throw new Error(`Reviewed CI mapping required: ${workspace.name} lock rows differ from its manifest`);
  }
  delete after.workspaces[workspace.dir]; delete after.packages[manifest.name];
  return record;
}

/** The other workspace manifests, each with its dir. */
function otherWorkspaceManifests(cwd, self) {
  const manifests = [];
  for (const prefix of ['packages', 'examples']) {
    if (!existsSync(resolve(cwd, prefix))) continue;
    for (const name of readdirSync(resolve(cwd, prefix))) {
      const dir = `${prefix}/${name}`, file = resolve(cwd, dir, 'package.json');
      if (dir !== self && existsSync(file)) manifests.push({ dir, manifest: JSON.parse(readFileSync(file, 'utf8')) });
    }
  }
  return manifests;
}
function verifyHostedManifest(manifest, cwd, example) {
  const expectedNodeEngine = readNodeEngineFloor(cwd);
  const validEngines = manifest.engines === undefined
    || (expectedNodeEngine !== undefined && plain(manifest.engines)
      && Object.keys(manifest.engines).length === 1 && manifest.engines.node === expectedNodeEngine);
  if (!plain(manifest) || Object.keys(manifest).some(key => !HOSTED_FIELDS.has(key))
    || manifest.name !== example.name || manifest.private !== true || manifest.type !== 'module' || !version(manifest.version)
    || (manifest.description !== undefined && typeof manifest.description !== 'string')
    || !validEngines
    || !isDeepStrictEqual(manifest.scripts, { typecheck: 'tsc --noEmit', test: 'vitest run' })) {
    throw new Error('Reviewed CI mapping required: the hosted example manifest has an unreviewed shape');
  }
  const others = otherWorkspaceManifests(cwd, example.dir);
  // A third-party spec must come from a workspace outside the private hosted examples, so they cannot vouch for each other.
  const declaring = others.filter(other => !PRIVATE_HOSTED.some(hosted => hosted.dir === other.dir));
  for (const field of DEPENDENCY_FIELDS) {
    if (manifest[field] === undefined) continue;
    if (!plain(manifest[field])) throw new Error('Reviewed CI mapping required: the hosted example manifest has an unreviewed shape');
    for (const [name, spec] of Object.entries(manifest[field])) {
      const reused = name.startsWith('@byok-sdk/')
        ? spec === 'workspace:*' && others.some(other => other.manifest.name === name)
        : declaring.some(other => DEPENDENCY_FIELDS.some(declared => other.manifest[declared]?.[name] === spec));
      if (!reused) throw new Error(`Reviewed CI mapping required: the hosted example may only reuse a declared dependency spec (${name})`);
    }
  }
  return manifest;
}
/** Admits a private hosted example's own lock rows when they match its reviewed manifest. Every other lock byte stays compared. */
function admitHostedLock(before, after, cwd, example) {
  const entry = after.workspaces?.[example.dir];
  if (entry === undefined) return;
  const manifest = verifyHostedManifest(JSON.parse(readFileSync(resolve(cwd, example.dir, 'package.json'), 'utf8')), cwd, example);
  const expected = { name: manifest.name, version: manifest.version };
  for (const field of DEPENDENCY_FIELDS) if (manifest[field] !== undefined) expected[field] = manifest[field];
  const row = [`${example.name}@workspace:${example.dir}`];
  if (!isDeepStrictEqual(entry, expected) || !isDeepStrictEqual(after.packages?.[example.name], row)
    || (before.packages?.[example.name] !== undefined && !isDeepStrictEqual(before.packages[example.name], row))) {
    throw new Error('Reviewed CI mapping required: the hosted example lock rows differ from its manifest');
  }
  delete before.workspaces[example.dir]; delete after.workspaces[example.dir];
  if (before.packages) delete before.packages[example.name];
  delete after.packages[example.name];
}

// #1804: the desktop example's reviewed additions to the checked shape, exact.
// #2462: after the Electron cutover it builds no renderer; its scripts bundle the
// Host and run or package the NSH Mixed app.
// #2286: the basic example keeps its dev script and the MCP example its source
// export, exact, so each can declare its @byok-sdk/wire edge.
const REGISTERED_PRIVATE_ADDITIONS = Object.freeze({
  'examples/basic': Object.freeze({ scripts: Object.freeze({ dev: 'tsx server.ts' }) }),
  'examples/byok-mcp-server': Object.freeze({ fields: Object.freeze({ exports: Object.freeze({ '.': './src/index.ts' }) }) }),
  'examples/packaging': Object.freeze({ scripts: Object.freeze({ start: 'tsx launcher.ts' }) }),
  'examples/desktop-bot-app': Object.freeze({
    fields: Object.freeze({ exports: Object.freeze({ './phone-contract': './src/host/connect/phone-contract.ts' }) }),
    scripts: Object.freeze({
      // #1811: the one Host bundle (CommonJS under Node in dev, a SEA when packaged); dev runs it.
      'build:host': 'node scripts/package/bundle-host.mjs --format cjs',
      dev: 'bun run build:host && node scripts/nsh.mjs run',
      // #2462: the NSH Mixed platform packages.
      package: 'node scripts/nsh.mjs package',
      // #2704: refreshes the vendored Lucide icons in nsh-app/assets/icons from lucide-static.
      'icons:sync': 'node scripts/sync-icons.mjs',
    }),
    dependencies: Object.freeze({
      // #2968: fin-ui's zero-dependency, Apache-2.0 finance snapshot contract; the Host validates finance snapshots with it.
      '@aimpact-inc/fin-ui-spec': '0.5.0',
      // #3226 (ADR-0089): gen-ui's zero-dependency, Apache-2.0 Rust/WASM Host admission and item store for generative UI.
      '@aimpact-inc/gen-ui-host': '0.9.0',
      // #2714 (ADR-058 D8): the pure-JS, BSD-3-Clause JPEG decoder the effects runner normalises screenshots with.
      'jpeg-js': '0.4.4',
      // #2896: the pure-JS, BSD-3-Clause TOML parser Settings › Tools reads Codex's config.toml with.
      'smol-toml': '1.9.1',
      [MARKET_DATA.name]: 'workspace:*',
    }),
    devDependencies: Object.freeze({
      // #2704: the ISC Lucide SVGs the app's icons are copied from (NSH ships only files inside the app); never bundled.
      'lucide-static': '1.88.0',
    }),
  }),
});

/** A new private workspace is admitted only by the reviewed graph, with
 * executable checks and dependencies already declared by a base workspace.
 */
function verifyRegisteredPrivateManifest(manifest, dir, { base, cwd, workspaceGraph }) {
  const registration = workspaceGraph?.[dir];
  const additions = REGISTERED_PRIVATE_ADDITIONS[dir];
  const allowed = new Set([...HOSTED_FIELDS, 'license', 'engines', ...Object.keys(additions?.fields ?? {})]);
  if (!dir.startsWith('examples/') || !registration || !plain(manifest)
    || Object.keys(manifest).some(key => !allowed.has(key))
    || Object.entries(additions?.fields ?? {}).some(([key, value]) => !isDeepStrictEqual(manifest[key], value))
    || manifest.name !== registration.name || manifest.private !== true
    || manifest.type !== 'module' || !version(manifest.version)
    || !isDeepStrictEqual(manifest.scripts, { typecheck: 'tsc --noEmit', test: 'vitest run', ...additions?.scripts })) {
    throw new Error('Reviewed CI mapping required: new private workspace must be graph-registered with checked manifest shape');
  }
  const localEdges = [...new Set(DEPENDENCY_FIELDS.flatMap(field => Object.keys(manifest[field] ?? {}).filter(name => name.startsWith('@byok-sdk/'))))].sort();
  if (!isDeepStrictEqual(localEdges, [...registration.dependencies].sort())) throw new Error('New workspace edges differ from reviewed graph');
  verifyDeclaredSpecs(manifest, DEPENDENCY_FIELDS, { base, cwd }, additions);
  return manifest;
}

/** Each local edge names a base workspace by `workspace:*`; each external spec is one a base workspace already declares, or an exact registered addition. */
function verifyDeclaredSpecs(manifest, fields, { base, cwd }, additions) {
  const basePaths = execFileSync('git', ['ls-tree', '-r', '--name-only', base, '--', 'packages', 'examples'], { cwd, encoding: 'utf8' })
    .split('\n').filter(path => /^(packages|examples)\/[^/]+\/package\.json$/.test(path));
  const declarations = basePaths.map(path => JSON.parse(execFileSync('git', ['show', `${base}:${path}`], { cwd, encoding: 'utf8' })));
  for (const field of fields) {
    if (manifest[field] !== undefined && !plain(manifest[field])) throw new Error('Invalid new workspace dependencies');
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      const valid = name.startsWith('@byok-sdk/')
        ? spec === 'workspace:*' && (declarations.some(other => other.name === name) || additions?.[field]?.[name] === spec)
        : declarations.some(other => DEPENDENCY_FIELDS.some(key => other[key]?.[name] === spec)) || additions?.[field]?.[name] === spec;
      if (!valid) throw new Error(`New workspace must reuse a base dependency spec (${name})`);
    }
  }
}

/** Parse only a stable registry version, optionally prefixed by ^ or ~. */
function stableRegistryFloor(spec) {
  if (typeof spec !== 'string') return undefined;
  const match = /^[~^]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(spec);
  // `$` also matches before a final newline; dependency specs must match in full.
  return match?.[0] === spec ? match.slice(1).map(BigInt) : undefined;
}

/**
 * Supply-chain gate for an already published K8 workspace. Same-field package
 * names must stay fixed so an update cannot add, remove or rename a dependency;
 * workspace edges stay byte-identical so it cannot redirect local authority.
 * Both old and new external specs must be single stable registry ranges (^X.Y.Z,
 * ~X.Y.Z or X.Y.Z): this excludes source/alias switches, prereleases, tags,
 * whitespace and composite ranges that could hide a different package or floor.
 * Compare numeric version components, ignoring ^/~, to prevent lowering the
 * CI_BASE floor and re-admitting versions an earlier dependency update excluded.
 * Unchanged specs (including existing abbreviated ranges) remain unchanged;
 * first publication still uses the original base-declaration admission below.
 */
function verifyK8DependencyUpdates(before, after) {
  // #2420 promotes the existing workspace dependency for SQLite snapshot reads.
  if (plain(before.dependencies) && !Object.hasOwn(before.dependencies, K8_CORE)
    && before.devDependencies?.[K8_CORE] === K8_RUNTIME[K8_CORE]
    && after.dependencies[K8_CORE] === K8_RUNTIME[K8_CORE]
    && plain(after.devDependencies) && !Object.hasOwn(after.devDependencies, K8_CORE)) {
    const { [K8_CORE]: core, ...devDependencies } = before.devDependencies;
    before = { ...before, dependencies: { ...before.dependencies, [K8_CORE]: core }, devDependencies };
  }
  for (const field of [...DEPENDENCY_FIELDS, 'peerDependencies']) {
    const previousNames = Object.keys(before[field] ?? {}).filter(name => !(field === 'peerDependencies' && name === 'vitest' && !Object.hasOwn(after[field] ?? {}, name))).sort();
    if (!plain(before[field]) || !plain(after[field])
      || !isDeepStrictEqual(previousNames, Object.keys(after[field]).sort())) {
      throw new Error(`Reviewed CI mapping required: K8 ${field} dependency names must not change`);
    }
    for (const [name, spec] of Object.entries(after[field])) {
      const previous = before[field][name];
      if (previous === spec) continue;
      if (name.startsWith('@byok-sdk/')) throw new Error(`Reviewed CI mapping required: K8 workspace dependency must not change (${name})`);
      const oldFloor = stableRegistryFloor(previous), newFloor = stableRegistryFloor(spec);
      const difference = newFloor && oldFloor ? newFloor.findIndex((part, index) => part !== oldFloor[index]) : -1;
      if (!oldFloor || !newFloor || (difference !== -1 && newFloor[difference] < oldFloor[difference])) {
        throw new Error(`Reviewed CI mapping required: K8 ${field}.${name} must retain a stable registry range with a nondecreasing floor`);
      }
    }
  }
}

/** #1845: the whole K8 manifest against its reviewed shape (see K8 above). */
function verifyK8Manifest(manifest, { base, cwd, workspaceGraph, before }) {
  const refuse = reason => { throw new Error(`Reviewed CI mapping required: the K8 manifest ${reason}`); };
  if (!plain(manifest) || Object.keys(manifest).some(key => !K8_FIELDS.has(key))) refuse('has an unreviewed field');
  if (manifest.name !== K8.name || manifest.type !== 'module' || !version(manifest.version) || typeof manifest.description !== 'string'
    || manifest.main !== K8_EXPORTS['.'].import || manifest.module !== K8_EXPORTS['.'].import || manifest.types !== K8_EXPORTS['.'].types
    || manifest.sideEffects !== false || Object.entries(K8_PUBLISHED).some(([key, value]) => !isDeepStrictEqual(manifest[key], value))
    || !isDeepStrictEqual(manifest.exports, K8_EXPORTS) || !isDeepStrictEqual(manifest.scripts, K8_SCRIPTS)) {
    refuse('has an unreviewed shape');
  }
  if (!isDeepStrictEqual(manifest.dependencies, K8_RUNTIME)) refuse('runtime dependencies must be exactly host, kernel, store and wire');
  const peers = manifest.peerDependencies, meta = manifest.peerDependenciesMeta;
  if (!plain(peers) || !isDeepStrictEqual(Object.keys(peers).sort(), K8_OPTIONAL_PEERS)
    || !isDeepStrictEqual(meta, Object.fromEntries(K8_OPTIONAL_PEERS.map(name => [name, { optional: true }])))
    || K8_OPTIONAL_PEERS.some(name => peers[name] !== manifest.devDependencies?.[name])) {
    refuse('peers must be the optional testing peers at the tested devDependency specs');
  }
  if (before?.name === K8.name && before.private !== true) verifyK8DependencyUpdates(before, manifest);
  else verifyDeclaredSpecs(manifest, ['devDependencies'], { base, cwd });
  const edges = [...new Set(DEPENDENCY_FIELDS.flatMap(field => Object.keys(manifest[field] ?? {}).filter(name => name.startsWith('@byok-sdk/'))))].sort();
  if (!isDeepStrictEqual(edges, [...(workspaceGraph?.[K8.dir]?.dependencies ?? [])].sort())) refuse('edges differ from the reviewed graph');
  return manifest;
}

/**
 * #1805: an existing graph-registered private example may change its scripts
 * and dependencies, and nothing else, when the whole new manifest passes the
 * registered-workspace check: edges equal the reviewed graph, and every script
 * and external spec is a base declaration or an exact registered addition.
 * The final comparison still refuses any other field.
 */
function admitRegisteredPrivateManifest(before, after, path, context) {
  const dir = path.slice(0, -'/package.json'.length);
  if (!/^examples\/[^/]+\/package\.json$/.test(path) || !context.workspaceGraph?.[dir]
    || PRIVATE_HOSTED.some(example => example.dir === dir) || before.private !== true) return [];
  // The description is free text: a registered example may reword it with its scripts or dependencies.
  const fields = ['description', 'scripts', ...DEPENDENCY_FIELDS];
  if (fields.every(field => isDeepStrictEqual(before[field], after[field]))) return [];
  const rest = manifest => Object.fromEntries(Object.entries(manifest).filter(([key]) => !fields.includes(key)));
  if (!isDeepStrictEqual(rest(before), rest(after))) return [];
  try {
    verifyRegisteredPrivateManifest(JSON.parse(readFileSync(resolve(context.cwd, path), 'utf8')), dir, context);
  } catch (error) {
    throw new Error(`Reviewed CI mapping required: ${path} changes more than the reviewed fields (${error.message})`);
  }
  for (const field of fields) {
    if (before[field] === undefined) delete after[field];
    else after[field] = before[field];
  }
  return [dir];
}

/** Returns the admitted workspace records too: their dependencies declare the lock rows they add. */
function admitRegisteredPrivateLock(before, after, context) {
  const added = [], records = [];
  for (const dir of Object.keys(after.workspaces ?? {})) {
    if (Object.hasOwn(before.workspaces ?? {}, dir)) continue;
    const manifest = verifyRegisteredPrivateManifest(JSON.parse(readFileSync(resolve(context.cwd, dir, 'package.json'), 'utf8')), dir, context);
    const expected = { name: manifest.name, version: manifest.version };
    for (const field of DEPENDENCY_FIELDS) if (manifest[field] !== undefined) expected[field] = manifest[field];
    if (!isDeepStrictEqual(after.workspaces[dir], expected)
      || !isDeepStrictEqual(after.packages?.[manifest.name], [`${manifest.name}@workspace:${dir}`])
      || before.packages?.[manifest.name] !== undefined) throw new Error('New workspace lock rows differ from its manifest');
    records.push(after.workspaces[dir]);
    delete after.workspaces[dir]; delete after.packages[manifest.name];
    added.push(dir);
  }
  return { added, records };
}

/** Returns qualifying workspaces and any verified lock-format full-matrix reason. */
export function verifyReviewedContent(path, { base, cwd = process.cwd(), workspaceGraph } = {}) {
  if (!/^[a-f0-9]{40}$/.test(base ?? '') || /^0+$/.test(base)) throw new Error('Content-sensitive impact requires exact CI_BASE');
  const hosted = PRIVATE_HOSTED.find(example => path === `${example.dir}/package.json`);
  const existed = execFileSync('git', ['ls-tree', '--name-only', base, '--', path], { cwd, encoding: 'utf8' }).trim() !== '';
  if (hosted && !existed) {
    // A new file has no base content, so the reviewed shape is the whole check.
    verifyHostedManifest(JSON.parse(readFileSync(resolve(cwd, path), 'utf8')), cwd, hosted);
    return { dirs: [] };
  }
  if (path === `${K8.dir}/package.json`) {
    const before = existed ? JSON.parse(execFileSync('git', ['show', `${base}:${path}`], { cwd, encoding: 'utf8' })) : undefined;
    let after;
    try {
      after = JSON.parse(readFileSync(resolve(cwd, path), 'utf8'));
    } catch (error) {
      throw new Error(`Reviewed CI mapping required: could not read ${path}`, { cause: error });
    }
    // #3612: admit exactly the entries of the new rules until they take the place of the old ones and these entries go.
    if (before !== undefined) {
      for (const [key, entry] of Object.entries(K8_NEXT_EXPORTS)) {
        if (!Object.hasOwn(before.exports ?? {}, key) && isDeepStrictEqual(after.exports?.[key], entry)) delete after.exports[key];
      }
      if (isDeepStrictEqual(before, after)) return { dirs: [K8.dir] };
    }
    if (before?.name === K8.name && before.private !== true) {
      admitPrivateDistImports(before, after);
      if (!isDeepStrictEqual(before.imports, after.imports)) {
        throw new Error('Reviewed CI mapping required: the K8 manifest has unreviewed imports');
      }
      delete after.imports;
    }
    verifyK8Manifest(after, { base, cwd, workspaceGraph, before });
    return { dirs: [K8.dir] };
  }
  if (path === `${MARKET_DATA.dir}/package.json` && !existed) {
    verifyNewMarketDataManifest(JSON.parse(readFileSync(resolve(cwd, path), 'utf8')), workspaceGraph);
    return { dirs: [MARKET_DATA.dir] };
  }
  if (path === `${WATCH_WORKER.dir}/package.json` && !existed) {
    verifyNewWatchWorkerManifest(JSON.parse(readFileSync(resolve(cwd, path), 'utf8')), workspaceGraph);
    return { dirs: [WATCH_WORKER.dir] };
  }
  if (!existed && /^examples\/[^/]+\/package\.json$/.test(path)) {
    const dir = path.slice(0, -'/package.json'.length);
    verifyRegisteredPrivateManifest(JSON.parse(readFileSync(resolve(cwd, path), 'utf8')), dir, { base, cwd, workspaceGraph });
    return { dirs: [dir] };
  }
  const beforeText = execFileSync('git', ['show', `${base}:${path}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const afterText = readFileSync(resolve(cwd, path), 'utf8');
  if (path === '.gitattributes') {
    const before = '/README.md text eol=lf\n';
    const after = '/README.md text eol=lf\n/docs/api-surface.md text eol=lf\n';
    const normalizedAfter = afterText.replace(/\r\n/g, '\n');
    const moved = beforeText.replaceAll('packages/client/native/agent-memory-fs/', 'packages/platform/native/agent-memory-fs/')
      .replace('packages/client/vendor/', 'packages/worker/vendor/')
      .replaceAll('packages/client/src/adapters/pi/', 'packages/worker/src/adapters/pi/')
      .replace('packages/client/src/util/agent-memory-helper-release-pin.ts', 'packages/platform/src/util/agent-memory-helper-release-pin.ts');
    if (beforeText !== moved && moved === normalizedAfter) return { dirs: ['packages/platform'] };
    if (!beforeText.includes(before) || beforeText.replace(before, after) !== normalizedAfter) {
      throw new Error('Reviewed CI mapping required: .gitattributes changes need a new reviewed mapping');
    }
    return { dirs: [] };
  }
  if (path === '.node-version') {
    // #702: every CI and release setup-node step reads this pin. Admit only one
    // exact X.Y.Z line: no range, alias, prefix, prerelease or second line.
    if (!exactNodeVersion.test(afterText)) {
      throw new Error('Reviewed CI mapping required: .node-version must hold one exact X.Y.Z version');
    }
    return { dirs: [] };
  }
  const parse = path === 'bun.lock' ? parseBunLock : JSON.parse;
  const qualify = [];
  const before = parse(beforeText), after = parse(afterText);
  if (path.startsWith('examples/') && (before.private !== true || after.private !== true)) throw new Error('Example workspaces must stay private');
  if (path === 'packages/wire/package.json') {
    // Keep the released decoder pins outside generic dependency version normalization.
    const oracle = 'byok-protocol-previous';
    const baseline = 'byok-protocol-v8-baseline';
    const beforeDev = before.devDependencies ?? {};
    const afterDev = after.devDependencies ?? {};
    if (beforeDev[oracle] !== afterDev[oracle] || beforeDev[baseline] !== afterDev[baseline]) {
      const tarball = version => `https://registry.npmjs.org/@byok-sdk/protocol/-/protocol-${version}.tgz`;
      if (beforeDev[oracle] !== tarball('0.44.1') || beforeDev[baseline] !== tarball('0.45.0')
        || afterDev[oracle] !== tarball('0.48.0') || Object.hasOwn(afterDev, baseline)) {
        throw new Error('Reviewed CI mapping required: #2780 admits only the exact published v8 rejection oracle cutover');
      }
      afterDev[oracle] = beforeDev[oracle];
      afterDev[baseline] = beforeDev[baseline];
      qualify.push('packages/wire');
    }
  }
  if (path !== 'bun.lock') qualify.push(...normalizeDependencyVersions(before, after, path, cwd));
  if (path === 'bun.lock') {
    // Newly introduced hosted workspaces retain their shape/ownership gate.
    for (const example of PRIVATE_HOSTED) {
      if (!before.workspaces?.[example.dir] && after.workspaces?.[example.dir]) admitHostedLock(before, after, cwd, example);
    }
    const newPublic = [[WATCH_WORKER, verifyNewWatchWorkerManifest], [MARKET_DATA, verifyNewMarketDataManifest]]
      .filter(([workspace]) => !before.workspaces?.[workspace.dir] && after.workspaces?.[workspace.dir]);
    const publicRecords = newPublic.map(([workspace, verify]) =>
      admitNewPublicLock(before, after, cwd, workspaceGraph, workspace, verify));
    const { added, records } = admitRegisteredPrivateLock(before, after, { base, cwd, workspaceGraph });
    const impact = dependencyLockImpact(before, after, { cwd, admitted: [...records, ...publicRecords] });
    return { ...impact, dirs: [...new Set([...newPublic.map(([workspace]) => workspace.dir), ...added, ...impact.dirs])] };
  } else if (path === 'examples/byok-mcp-server/package.json') {
    if (before.private !== true || after.private !== true) throw new Error('The MCP server example must stay private');
  } else if (path === 'examples/packaging/package.json') {
    if (before.private !== true || after.private !== true) throw new Error('The packaging example must stay private');
  } else if (path === 'examples/host-execution-core/package.json') {
    if (before.private !== true || after.private !== true) throw new Error('The host execution core example must stay private');
  } else if (path === 'package.json') {
    if (before.packageManager !== after.packageManager) {
      // #2347: every setup-bun step and the pinned Bun archive checksums follow
      // this pin. As with .node-version (#702), admit only one exact bun@X.Y.Z
      // replacing another, with every other byte of the manifest unchanged.
      const pin = /^bun@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
      const from = JSON.stringify(before.packageManager), to = JSON.stringify(after.packageManager);
      const exact = value => typeof value === 'string' && pin.test(value);
      if (!exact(before.packageManager) || !exact(after.packageManager)
        || beforeText.split(from).length !== 2 || beforeText.replace(from, to) !== afterText) {
        throw new Error('Reviewed CI mapping required: package.json may change only packageManager, from one exact bun@X.Y.Z to another');
      }
      return { dirs: [], toolchain: true };
    }
    // Reserve the CI helper before generic script normalization can erase it.
    // Only this exact composition may wrap the existing ordered test list.
    const ciHelper = 'test:scripts:ci';
    const ciCommand = 'node --test scripts/ci/*.test.mjs';
    const ciPrefix = 'bun run test:scripts:ci && ';
    if (before.scripts?.[ciHelper] !== undefined || after.scripts?.[ciHelper] !== undefined
      || after.scripts?.['test:scripts']?.startsWith(ciPrefix)) {
      if (after.scripts?.[ciHelper] !== ciCommand || !after.scripts?.['test:scripts']?.startsWith(ciPrefix)) {
        throw new Error('Unreviewed CI test composition');
      }
      if (before.scripts?.[ciHelper] !== undefined) {
        if (before.scripts[ciHelper] !== ciCommand || !before.scripts['test:scripts']?.startsWith(ciPrefix)) {
          throw new Error('Unreviewed CI test composition');
        }
        before.scripts['test:scripts'] = before.scripts['test:scripts'].slice(ciPrefix.length);
        delete before.scripts[ciHelper];
      }
      after.scripts['test:scripts'] = after.scripts['test:scripts'].slice(ciPrefix.length);
      delete after.scripts[ciHelper];
    }
    // Admit rh script changes when both values invoke rh; every other
    // script and field stays in the deep comparison below.
    const harnessScript = value => typeof value === 'string' && value.startsWith('rh ');
    for (const name of new Set([...Object.keys(before.scripts ?? {}), ...Object.keys(after.scripts ?? {})])) {
      const oldValue = before.scripts?.[name], newValue = after.scripts?.[name];
      if ((oldValue === undefined || harnessScript(oldValue)) && (newValue === undefined || harnessScript(newValue))) {
        delete before.scripts?.[name]; delete after.scripts?.[name];
      }
    }
    const documentationTests = admitDocumentationScripts(before, after, cwd);
    const oldCommand = before.scripts?.['test:scripts'], newCommand = after.scripts?.['test:scripts'];
    const prefix = 'node --test --test-concurrency=1 ';
    if (!oldCommand?.startsWith(prefix) || !newCommand?.startsWith(prefix)) throw new Error('Unreviewed test command');
    const newTests = newCommand.slice(prefix.length).split(' ');
    // Admit the exact removal of the retired provisioning check while the previous command is the comparison base.
    const retired = 'scripts/api-surface/check-provisioning-code-alignment.test.mjs';
    const oldTests = oldCommand.slice(prefix.length).split(' ')
      .filter(test => test !== retired || newTests.includes(test) || existsSync(resolve(cwd, test)));
    let index = 0;
    for (const test of newTests) {
      if (test === oldTests[index]) { index++; continue; }
      if (!(/^scripts\/ci\/[a-z0-9-]+\.test\.mjs$/.test(test) || documentationTests.has(test))
        || oldTests.includes(test) || !existsSync(resolve(cwd, test))) throw new Error('Only existing CI contract tests may be added');
    }
    if (index !== oldTests.length || new Set(newTests).size !== newTests.length) throw new Error('Existing tests must remain in order without duplicates');
    delete before.scripts['test:scripts']; delete after.scripts['test:scripts'];
  } else {
    if (!version(before.version) || !version(after.version)) throw new Error('Invalid package version');
    delete before.version; delete after.version;
    // Admit the GitHub org move only while the old metadata is in the comparison base.
    if (publicManifests.includes(path)) {
      const directory = path.slice(0, -'/package.json'.length);
      const previous = repositoryMetadata(directory, 'Ancienttwo');
      const canonical = repositoryMetadata(directory);
      if (Object.keys(canonical).every(key => isDeepStrictEqual(before[key], previous[key])
        && isDeepStrictEqual(after[key], canonical[key]))) {
        Object.assign(after, previous);
      }
    }
    if (publicManifests.includes(path) && admitPrivateDistImports(before, after)) {
      qualify.push(path.slice(0, -'/package.json'.length));
    }
    // Admit the exact MCP hub bin removal while the previous manifest is the comparison base.
    if (path === 'packages/device/package.json'
      && before.bin?.['byok-mcp-hub'] === './dist/bin/byok-mcp-hub.js'
      && !Object.hasOwn(after.bin ?? {}, 'byok-mcp-hub')) {
      delete before.bin['byok-mcp-hub'];
      qualify.push('packages/device');
    }
    // Admit moving the bundled todo TS build inputs from client dependencies to devDependencies
    // while the previous manifest is the comparison base.
    const bundledTodoInputs = ['@juicesharp/rpiv-i18n', '@juicesharp/rpiv-config'];
    if (path === 'packages/device/package.json'
      && bundledTodoInputs.every(name => typeof before.dependencies?.[name] === 'string'
        && !Object.hasOwn(after.dependencies ?? {}, name)
        && !Object.hasOwn(before.devDependencies ?? {}, name)
        && after.devDependencies?.[name] === before.dependencies[name])) {
      for (const name of bundledTodoInputs) {
        delete before.dependencies[name];
        delete after.devDependencies[name];
      }
      if (after.dependencies === undefined && Object.keys(before.dependencies).length === 0) delete before.dependencies;
      if (before.devDependencies === undefined && Object.keys(after.devDependencies).length === 0) delete after.devDependencies;
      qualify.push('packages/device');
    }
    // The first published OpenCode driver dependency qualifies the client and its consumers.
    // Subsequent upgrades use the existing external dependency version rule.
    if (path === 'packages/device/package.json' && before.dependencies
      && !Object.hasOwn(before.dependencies, '@botiverse/oar')
      && after.dependencies?.['@botiverse/oar'] === '0.155.4') {
      delete after.dependencies['@botiverse/oar'];
      qualify.push('packages/device');
    }
    // #3166: admit adding @types/node to client dependencies so published .d.ts files resolve standalone.
    if (path === 'packages/device/package.json'
      && !Object.hasOwn(before.dependencies ?? {}, '@types/node')
      && after.dependencies?.['@types/node'] === '^24') {
      delete after.dependencies['@types/node'];
      if (before.dependencies === undefined && Object.keys(after.dependencies).length === 0) delete after.dependencies;
      qualify.push('packages/device');
    }
    // #3524: admit adding the private conformance workspace to client devDependencies for device.json rules tests.
    if (path === 'packages/device/package.json'
      && !Object.hasOwn(before.devDependencies ?? {}, '@byok-sdk/conformance')
      && after.devDependencies?.['@byok-sdk/conformance'] === 'workspace:*') {
      delete after.devDependencies['@byok-sdk/conformance'];
      if (before.devDependencies === undefined && Object.keys(after.devDependencies).length === 0) delete after.devDependencies;
      qualify.push('packages/device');
    }
    // Admit per-runtime client adapter subpaths until the release containing them becomes the comparison base.
    const newClientAdapterEntries = {
      './adapters/claude': { types: './dist/adapters/claude/claude-adapter.d.ts', import: './dist/adapters/claude/claude-adapter.js' },
      './adapters/codex': { types: './dist/adapters/codex/codex-adapter.d.ts', import: './dist/adapters/codex/codex-adapter.js' },
      './adapters/pi': { types: './dist/adapters/pi/pi-adapter.d.ts', import: './dist/adapters/pi/pi-adapter.js' },
      './adapters/agy': { types: './dist/adapters/antigravity/agy-adapter.d.ts', import: './dist/adapters/antigravity/agy-adapter.js' },
      './adapters/opencode': { types: './dist/adapters/opencode/opencode-adapter.d.ts', import: './dist/adapters/opencode/opencode-adapter.js' },
      './adapters/dsh': { types: './dist/adapters/dsh/dsh-adapter.d.ts', import: './dist/adapters/dsh/dsh-adapter.js' },
      './adapters/grok': { types: './dist/adapters/grok/grok-adapter.d.ts', import: './dist/adapters/grok/grok-adapter.js' },
    };
    if (path === 'packages/device/package.json') {
      let admitted = false;
      // #3438: qualify the client when the base still exports the retired Cursor adapter.
      const cursor = './adapters/cursor';
      if (!Object.hasOwn(after.exports ?? {}, cursor) && isDeepStrictEqual(before.exports?.[cursor], {
        types: './dist/adapters/cursor/cursor-adapter.d.ts', import: './dist/adapters/cursor/cursor-adapter.js',
      })) {
        delete before.exports[cursor];
        admitted = true;
      }
      for (const [key, entry] of Object.entries(newClientAdapterEntries)) {
        if (!Object.hasOwn(before.exports ?? {}, key) && isDeepStrictEqual(after.exports?.[key], entry)) {
          delete after.exports[key];
          admitted = true;
        }
      }
      if (admitted) qualify.push('packages/device');
    }
    // #2286: core gains exactly its sqlite-node entry, from none or from part A's node-only shape. One-time: remove
    // this admission in the release that ships #2286, once that release's core manifest is the base (as #2218 did).
    const sqliteNode = { types: './dist/sqlite-node.d.ts', default: './dist/sqlite-node.js' };
    const partA = { types: './dist/sqlite-node.d.ts', node: { import: './dist/sqlite-node.js' } };
    const prior = before.exports?.['./sqlite-node'];
    if (path === 'packages/wire/package.json' && (prior === undefined || isDeepStrictEqual(prior, partA))
      && isDeepStrictEqual(after.exports?.['./sqlite-node'], sqliteNode)) {
      if (prior === undefined) delete after.exports['./sqlite-node']; else after.exports['./sqlite-node'] = prior;
    }
    // Admit each exact core export only while the comparison base lacks it.
    if (path === 'packages/wire/package.json') {
      const newEntries = {
        './provider-model': { types: './dist/provider-model.d.ts', import: './dist/provider-model.js' },
        './crypto': { types: './dist/crypto.d.ts', import: './dist/crypto.js' },
        './direct-channel': { types: './dist/direct-channel/index.d.ts', import: './dist/direct-channel/index.js' },
      };
      for (const [key, entry] of Object.entries(newEntries)) {
        if (!Object.hasOwn(before.exports ?? {}, key) && isDeepStrictEqual(after.exports?.[key], entry)) {
          delete after.exports[key];
          qualify.push('packages/wire');
        }
      }
    }
    if (path === 'packages/watch-worker/package.json') {
      let admitted = false;
      if (!Object.hasOwn(before.dependencies ?? {}, '@byok-sdk/store')
        && after.dependencies?.['@byok-sdk/store'] === 'workspace:*') {
        delete after.dependencies['@byok-sdk/store'];
        admitted = true;
      }
      // #3525: admit the watch plugin's neutral contract and Node Host entries until the base includes them.
      const newWatchWorkerEntries = {
        './contract': { types: './dist/contract.d.ts', import: './dist/contract.js' },
        './host': { types: './dist/host.d.ts', import: './dist/host.js' },
      };
      for (const [key, entry] of Object.entries(newWatchWorkerEntries)) {
        if (!Object.hasOwn(before.exports ?? {}, key) && isDeepStrictEqual(after.exports?.[key], entry)) {
          delete after.exports[key];
          admitted = true;
        }
      }
      if (admitted) qualify.push('packages/watch-worker');
    }
    // #2704: admit exactly protocol's report-layout entry and its test-only fixtures entry, and
    // #3525: admit removing protocol's retired ./watch entry (moved to @byok-sdk/watch-worker/contract),
    // until the release containing the move becomes the base.
    const newProtocolEntries = {
      './extension-preview': { types: './dist/extension-preview.d.ts', import: './dist/extension-preview.js' },
      './report-layout': { types: './dist/report-layout.d.ts', import: './dist/report-layout.js' },
      './report-layout/testing': { types: './dist/report-layout-testing.d.ts', import: './dist/report-layout-testing.js' },
    };
    const retiredProtocolWatch = { types: './dist/watch.d.ts', import: './dist/watch.js' };
    if (path === 'packages/wire/package.json') {
      let admitted = false;
      if (!Object.hasOwn(after.exports ?? {}, './watch')
        && isDeepStrictEqual(before.exports?.['./watch'], retiredProtocolWatch)) {
        delete before.exports['./watch'];
        admitted = true;
      }
      for (const [key, entry] of Object.entries(newProtocolEntries)) {
        if (!Object.hasOwn(before.exports ?? {}, key) && isDeepStrictEqual(after.exports?.[key], entry)) {
          delete after.exports[key];
          admitted = true;
        }
      }
      if (admitted) qualify.push('packages/wire');
    }
    // #3611: admit exactly the entry of the Host's extensions until the comparison base has it.
    const hostExtensions = { types: './dist/extensions/index.d.ts', import: './dist/extensions/index.js' };
    if (path === 'packages/host/package.json' && !Object.hasOwn(before.exports ?? {}, './extensions')
      && isDeepStrictEqual(after.exports?.['./extensions'], hostExtensions)) {
      delete after.exports['./extensions'];
      qualify.push('packages/host');
    }
  }
  // Names that only SDK packages share live in one `./internal` entry. Admit its first addition, never a change of it.
  if (publicManifests.includes(path) && !Object.hasOwn(before.exports ?? {}, './internal')
    && isDeepStrictEqual(after.exports?.['./internal'], { types: './dist/internal.d.ts', import: './dist/internal.js' })) {
    delete after.exports['./internal'];
    qualify.push(path.slice(0, -'/package.json'.length));
  }
  // #3166: hosted-bot-collaboration imports the shared @byok-sdk/wire/extension-preview entry directly.
  if (path === `${HOSTED.dir}/package.json`
    && !Object.hasOwn(before.dependencies ?? {}, '@byok-sdk/wire')
    && after.dependencies?.['@byok-sdk/wire'] === 'workspace:*') {
    delete after.dependencies['@byok-sdk/wire'];
    qualify.push(HOSTED.dir);
  }
  // #3612: the Worker example stands alone. Admit exactly the removal of these three together, until the base has it.
  const standalone = ['@byok-sdk/cli', '@byok-sdk/example-host-execution-core', '@byok-sdk/example-hosted-bot-collaboration'];
  if (path === `${HOSTED_WORKER.dir}/package.json`
    && standalone.every(name => before.dependencies?.[name] === 'workspace:*' && !Object.hasOwn(after.dependencies ?? {}, name))) {
    for (const name of standalone) delete before.dependencies[name];
    qualify.push(HOSTED_WORKER.dir);
  }
  // ADR-0079 D5: admit just the first addition of the private phone entry, never a redirect or extra entry.
  const desktop = 'examples/desktop-bot-app';
  if (path === desktop + '/package.json' && before.private === true && !Object.hasOwn(before, 'exports')
    && isDeepStrictEqual(after.exports, REGISTERED_PRIVATE_ADDITIONS[desktop].fields.exports)) {
    delete after.exports;
    qualify.push(desktop);
  }
  // Admit aligning engines.node to the single `.node-version` floor.
  if (path !== 'bun.lock') admitNodeEngineFloor(before, after, cwd);
  // Admit the Apache-2.0 relicense only while MIT is in the comparison base.
  if (before.license === 'MIT' && after.license === 'Apache-2.0') {
    after.license = before.license;
  }
  // After every dedicated admission, so an edge a branch above already reviewed is not taken here.
  qualify.push(...admitRegisteredPrivateManifest(before, after, path, { base, cwd, workspaceGraph }));
  if (!isDeepStrictEqual(before, after)) throw new Error(`Reviewed CI mapping required: ${path} changes more than the reviewed fields`);
  return { dirs: qualify };
}

/** A `bin:<name>` entry belongs to the one workspace package whose manifest declares that bin. */
function binOwner(name, cwd) {
  const owners = readdirSync(resolve(cwd, 'packages')).filter(dir => {
    const manifest = resolve(cwd, 'packages', dir, 'package.json');
    return existsSync(manifest) && Object.hasOwn(JSON.parse(readFileSync(manifest, 'utf8')).bin ?? {}, name);
  });
  if (owners.length !== 1) throw new Error(`Reviewed CI mapping required: unmapped API entry bin:${name}`);
  return `packages/${owners[0]}`;
}

export function changedApiOwners({ base, cwd = process.cwd() } = {}) {
  if (!/^[a-f0-9]{40}$/.test(base ?? '') || /^0+$/.test(base)) throw new Error('API impact requires exact CI_BASE');
  const before = JSON.parse(execFileSync('git', ['show', `${base}:api-surface/entries.json`], { cwd, encoding: 'utf8' }));
  const after = JSON.parse(readFileSync(resolve(cwd, 'api-surface/entries.json'), 'utf8'));
  const owners = new Set();
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (isDeepStrictEqual(before[key], after[key])) continue;
    const bin = /^bin:([a-z0-9-]+)$/.exec(key);
    if (bin) {
      // The removed MCP hub bin's owner is the manifest that declared it on the base.
      if (key === 'bin:byok-mcp-hub' && !Object.hasOwn(after, key)) {
        const manifest = JSON.parse(execFileSync('git', ['show', `${base}:packages/device/package.json`], { cwd, encoding: 'utf8' }));
        if (manifest.bin?.[bin[1]] === './dist/bin/byok-mcp-hub.js') {
          owners.add('packages/device');
          continue;
        }
      }
      owners.add(binOwner(bin[1], cwd));
      continue;
    }
    const match = /^@byok-sdk\/([a-z-]+)(?:[/#]|$)/.exec(key);
    if (!match) throw new Error(`Reviewed CI mapping required: unmapped API entry ${key}`);
    owners.add(`packages/${match[1]}`);
  }
  return [...owners];
}
