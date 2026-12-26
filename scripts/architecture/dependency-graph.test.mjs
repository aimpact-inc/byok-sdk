import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { appendFileSync, cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSources, inspectRepository, inspectExamplePortability, compareBaseline, compareBaselineHistory, cycleEdges, checkDependencyDirection, graphSourcePath, sourceOwner, directoryLayer } from './dependency-graph.mjs';
import { checkPackageDirections, inspectPackageDirections, baselineFile, rustArchitecture } from './package-directions.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'byok-direction-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => { const target = path.join(root, file); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, text); return target; };
  const pkg = (name, dependencies = {}) => write(`packages/${name}/package.json`, JSON.stringify({ name: `@byok-sdk/${name}`, dependencies, exports: { '.': { import: './dist/index.js' }, './leaf': { import: './dist/leaf.js' } } }));
  return { root, write, pkg };
}

const ciBase = process.env.CI_BASE;
/** The CI job sets CI_BASE for the real checkout; a fixture has its own base, or none. */
function setBase(t, base) {
  const set = value => { if (value === undefined) delete process.env.CI_BASE; else process.env.CI_BASE = value; };
  set(base);
  t.after(() => set(ciBase));
}

/** Commits the fixture and makes that commit the base of the CI comparison. */
function commitBase(t, root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init'); git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'baseline');
  setBase(t, git('rev-parse', 'HEAD'));
}

/** A workspace with the real `byok-rust-architecture.toml` and sources in the homes that `homes` gives them. */
function directionFixture(t, homes, sources) {
  const f = fixture(t);
  setBase(t, undefined);
  f.write(rustArchitecture.file, readFileSync(path.resolve(import.meta.dirname, '../..', rustArchitecture.file)));
  for (const pkg of Object.keys(homes)) f.pkg(pkg);
  for (const [file, text] of Object.entries(sources)) f.write(`packages/${file}`, text);
  const violations = () => [...inspectPackageDirections(f.root, homes).violations.keys()].map(entry => entry.replaceAll('packages/', '').replaceAll('/src/', '/'));
  return { ...f, violations, check: () => checkPackageDirections(f.root, homes) };
}

/** A temporary copy of the real workspace sources, so the portability regression exercises the shipped K4/K8 graph, not a mock. */
function repositorySubset(t) {
  const repo = path.resolve(import.meta.dirname, '../..');
  const root = mkdtempSync(path.join(tmpdir(), 'byok-portability-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const skipGenerated = source => !source.split(path.sep).some(part => part === 'node_modules' || part === 'dist');
  cpSync(path.join(repo, 'packages'), path.join(root, 'packages'), { recursive: true, filter: skipGenerated });
  cpSync(path.join(repo, 'packages/bot-collaboration'), path.join(root, 'packages/bot-collaboration'), { recursive: true, filter: skipGenerated });
  return root;
}

test('installed TypeScript AST distinguishes type syntax from runtime expressions (API drift sentinel)', t => {
  const f = fixture(t);
  const file = f.write('input.ts', `
    import type { A } from 'type-clause';
    import { type A, type B as C } from 'type-members';
    import { type A, b } from 'mixed';
    import type from 'default-named-type';
    import {} from 'empty';
    import 'side-effect';
    export type * from 'export-type';
    export { type A } from 'export-members';
    export * from 'export-value';
    type T = import('type-query').T;
    type Q = typeof import('typeof-query');
    const promise = import('dynamic-assignment');
    const promises = [import('dynamic-array')];
    const object = { load: import('dynamic-property') };
    const templated = import(\`dynamic-template\`);
    const required = require('commonjs');
    import equals = require('equals');
    const sqlite = process.getBuiltinModule('node:sqlite');
    // import('comment')
    const text = "import('string')";
  `);
  const parsed = parseSources(f.root, [file]).get(file);
  assert.deepEqual(parsed.edges.map(({ specifier, kind }) => [specifier, kind]), [
    ['type-clause', 'type'], ['type-members', 'type'], ['mixed', 'value'],
    ['default-named-type', 'value'], ['empty', 'value'], ['side-effect', 'value'],
    ['export-type', 'type'], ['export-members', 'type'], ['export-value', 'value'],
    ['type-query', 'type'], ['typeof-query', 'type'], ['dynamic-assignment', 'value'],
    ['dynamic-array', 'value'], ['dynamic-property', 'value'], ['dynamic-template', 'value'],
    ['commonjs', 'value'], ['equals', 'value'],
  ]);
  // `process.getBuiltinModule` is a runtime load with no import statement.
  assert.deepEqual(parsed.builtins.map(({ specifier, form }) => [specifier, form]), [['node:sqlite', 'get-builtin-module']]);
});

test('workspace values must be declared and lower-layer; type-only imports do not create runtime edges', t => {
  const f = fixture(t);
  f.pkg('core', { '@byok-sdk/cloud': 'workspace:*' }); f.pkg('cloud'); f.pkg('client');
  const core = JSON.parse(readFileSync(path.join(f.root, 'packages/core/package.json'), 'utf8'));
  core.exports['./leaf'] = {
    types: './dist/leaf.d.ts', node: { import: './dist/leaf.js' }, default: './dist/missing.js',
  };
  f.write('packages/core/package.json', JSON.stringify(core));
  f.write('packages/core/src/index.ts', 'export const core = 1;');
  f.write('packages/core/src/leaf.ts', 'export const leaf = 1;');
  f.write('packages/cloud/src/index.ts', 'export const cloud = 1;');
  f.write('packages/client/src/index.ts', "import type { cloud } from '@byok-sdk/cloud'; import { leaf } from '@byok-sdk/core/leaf';");
  assert.deepEqual(inspectRepository(f.root), [
    'manifest: packages/client/src/index.ts -> @byok-sdk/core',
    'package: packages/core/package.json#dependencies -> @byok-sdk/cloud',
  ]);
  f.write('packages/core/src/leaf.ts', "export { cloud } from '@byok-sdk/cloud';");
  assert.ok(inspectRepository(f.root).includes('source-package: packages/core/src/leaf.ts -> @byok-sdk/cloud'));
});

test('directory inversion, cloud composition separation and cycles through public barrels are enforced', t => {
  const f = fixture(t); f.pkg('client'); f.pkg('cloud');
  f.write('packages/client/src/index.ts', "export * from './daemon/runner';");
  f.write('packages/client/src/daemon/runner.ts', "import { x } from '../adapters/a'; export const run = x;");
  f.write('packages/client/src/adapters/a.ts', "import { run } from '../index'; export const x = run;");
  f.write('packages/cloud/src/index.ts', "export * from './cloud';");
  f.write('packages/cloud/src/cloud.ts', "import { api } from './api/entry'; export const cloud = api;");
  f.write('packages/cloud/src/api/entry.ts', "import { cloud } from '../cloud'; export const api = cloud;");
  const violations = inspectRepository(f.root);
  assert.ok(violations.includes('directory: packages/cloud/src/api/entry.ts -> packages/cloud/src/cloud.ts'));
  assert.ok(violations.includes('directory: packages/client/src/adapters/a.ts -> packages/client/src/daemon/runner.ts'));
  assert.ok(violations.includes('cycle: packages/client/src/adapters/a.ts -> packages/client/src/index.ts'));
  assert.ok(violations.includes('cycle: packages/client/src/index.ts -> packages/client/src/daemon/runner.ts'));
  assert.ok(!violations.some(v => v.startsWith('directory: packages/client/src/index.ts')));
});

test('baseline rejects new/stale/duplicate entries and cannot grow relative to the CI base', () => {
  assert.deepEqual(compareBaseline(['old'], ['old']), []);
  assert.deepEqual(compareBaseline(['new'], ['old']), ['new new', 'stale baseline (remove): old']);
  assert.throws(() => compareBaseline([], ['old', 'old']), /unique/);
  assert.deepEqual(compareBaselineHistory(['old'], ['old', 'removed']), []);
  assert.deepEqual(compareBaselineHistory(['old', 'new'], ['old']), ['baseline must shrink: new']);
  assert.deepEqual(compareBaseline([], []), []);
});

test('cycle edge identities detect a new edge even inside an existing strongly connected component', () => {
  const before = new Map([['a', new Set(['b'])], ['b', new Set(['c'])], ['c', new Set(['a'])]]);
  const baseline = cycleEdges(before).map(edge => edge.join(' -> '));
  before.get('a').add('c');
  assert.deepEqual(compareBaseline(cycleEdges(before).map(edge => edge.join(' -> ')), baseline), ['new a -> c']);
});

test('scope excludes vendor, declarations and tests; unresolved workspace imports fail loudly', t => {
  const f = fixture(t); f.pkg('core');
  f.write('packages/core/src/index.ts', 'export const x = 1;');
  for (const file of ['vendor/x.ts', '__tests__/x.ts', 'x.test.ts', 'x.spec.ts', 'x.d.ts']) {
    f.write(`packages/core/src/${file}`, "import '@byok-sdk/unknown';");
  }
  assert.deepEqual(inspectRepository(f.root), []);
  f.write('packages/core/src/index.ts', "import '@byok-sdk/unknown';");
  assert.throws(() => inspectRepository(f.root), /unknown workspace/);
});

test('checked-in dependency-baseline.json equals the actual source graph', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const baseline = JSON.parse(readFileSync(path.join(root, 'scripts/architecture/dependency-baseline.json'), 'utf8'));
  assert.deepEqual(compareBaseline(inspectRepository(root), baseline), []);
});


test('CI comparison rejects baseline expansion even when the candidate source matches it', t => {
  const f = fixture(t); f.pkg('core'); f.pkg('cloud');
  f.write('packages/core/src/index.ts', 'export const x = 1;');
  f.write('packages/cloud/src/index.ts', 'export const x = 1;');
  f.write('scripts/architecture/dependency-graph.mjs', '// checker already installed; debt cleared');
  commitBase(t, f.root);
  f.pkg('core', { '@byok-sdk/cloud': 'workspace:*' });
  const actual = inspectRepository(f.root);
  f.write('scripts/architecture/dependency-baseline.json', JSON.stringify(actual));
  assert.deepEqual(checkDependencyDirection(f.root), actual.map(edge => `baseline must shrink: ${edge}`));
});

test('package directions read every form of import, with the symbol and its kind', t => {
  const forms = {
    named: ["import { read as get, type Row } from '../inbound.js';", ['type Row', 'value read']],
    'side-effect': ["import '../inbound.js';", ['value (side effect)']],
    'type-only': ["import type { Row } from '../inbound.js';", ['type Row']],
    'import-type': ["export type Local = import('../inbound.js').Row;", ['type Row']],
    're-export': ["export { read } from '../inbound.js'; export const own = 1;", ['value read']],
    're-export-all': ["export * from '../inbound.js';", ['value *']],
    namespace: ["import * as inbound from '../inbound.js';", ['value *']],
    dynamic: ["export const load = () => import('../inbound.js');", ['value *']],
    'dynamic-named': ["const { read } = await import('../inbound.js');", ['value read']],
    private: ["import { read } from '#inbound';", ['value read']],
  };
  const f = directionFixture(t, { cloud: { store: ['stores/'], host: ['inbound.ts'] } }, {
    'cloud/src/inbound.ts': 'export interface Row {} export const read = 1;',
    ...Object.fromEntries(Object.entries(forms).map(([form, [text]]) => [`cloud/src/stores/${form}.ts`, text])),
    'cloud/src/stores/script.mjs': "import { read } from '../inbound.js';",
    'cloud/src/stores/skipped.test.ts': "import { read } from '../inbound.js';",
  });
  f.write('packages/cloud/package.json', JSON.stringify({ name: '@byok-sdk/cloud', imports: { '#inbound': './dist/inbound.js' } }));
  assert.deepEqual(f.violations(), [...Object.entries(forms).flatMap(([form, [, symbols]]) => symbols.map(symbol => `cloud/stores/${form}.ts -> cloud/inbound.ts: ${symbol}`)),
    'cloud/stores/script.mjs -> cloud/inbound.ts: value read'].sort());
});

test('package directions follow architecture.toml, the TypeScript exceptions and the file behind an entry', t => {
  const f = directionFixture(t, {
    core: { entry: ['index.ts'], kernel: ['tenant.ts'], wire: ['wire.ts'] },
    client: { worker: ['worker.ts'], device: ['device.ts'], cli: ['cli.ts'] },
    plugin: { product: [''] },
  }, {
    'core/src/index.ts': "export * from './tenant.js'; export { frame } from './wire.js';",
    'core/src/tenant.ts': 'export type TenantId = string; export const isTenantId = 1, other = 2;',
    'core/src/wire.ts': "import { isTenantId, other, type TenantId } from './tenant.js'; export const frame = 1;",
    'client/src/worker.ts': "import { frame, isTenantId } from '@byok-sdk/core'; export const drive = 1;",
    'client/src/device.ts': "import { frame, isTenantId } from '@byok-sdk/core'; import { drive } from './worker.js'; import { watch } from '@byok-sdk/plugin';",
    'client/src/cli.ts': "import { frame } from '@byok-sdk/core'; import { drive } from './worker.js'; import './device.js';",
    'plugin/src/index.ts': "import { frame } from '@byok-sdk/core'; export const watch = frame;",
  });
  assert.deepEqual(f.violations(), [
    'client/device.ts -> client/worker.ts: value drive',
    'client/device.ts -> plugin/index.ts: value watch',
    'client/worker.ts -> core/wire.ts: value frame',
    'core/wire.ts -> core/tenant.ts: value other',
  ]);
});

test('renamed barrel re-exports check symbol exceptions by resolved name and cyclic star barrels terminate', t => {
  const renamed = directionFixture(t, {
    core: { entry: ['index.ts'], kernel: ['tenant.ts'], wire: ['wire.ts'] },
  }, {
    'core/src/tenant.ts': 'export type TenantId = string; export const isTenantId = 1, other = 2;',
    'core/src/index.ts': "export { other as TenantId, TenantId as AliasTenantId, isTenantId as checkTenant } from './tenant.js';",
    'core/src/wire.ts': "import { TenantId, checkTenant, type AliasTenantId } from './index.js'; export const ok = [TenantId, checkTenant];",
  });
  assert.deepEqual(renamed.violations(), ['core/wire.ts -> core/tenant.ts: value other']);

  const cyclic = directionFixture(t, {
    cloud: { entry: ['a.ts', 'b.ts'], host: ['leaf.ts'], store: ['from-a.ts', 'from-b.ts'] },
  }, {
    'cloud/src/a.ts': "export * from './b.js';",
    'cloud/src/b.ts': "export * from './a.js'; export * from './leaf.js';",
    'cloud/src/leaf.ts': 'export const read = 1;',
    'cloud/src/from-a.ts': "import { read } from './a.js'; export const a = read;",
    'cloud/src/from-b.ts': "import { read } from './b.js'; export const b = read;",
  });
  assert.deepEqual(cyclic.violations(), [
    'cloud/from-a.ts -> cloud/leaf.ts: value read',
    'cloud/from-b.ts -> cloud/leaf.ts: value read',
  ]);
  cyclic.write('packages/cloud/src/from-a.ts', "import { missing } from './a.js'; export const a = missing;");
  assert.throws(() => cyclic.violations(), /does not export missing/);
});

test('the package directions baseline never grows, and every source has a home', t => {
  const f = directionFixture(t, { cloud: { store: ['stores/'], host: ['inbound.ts'] } }, {
    'cloud/src/inbound.ts': 'export const read = 1, write = 2;',
    'cloud/src/stores/row.ts': 'export const row = 1;',
  });
  const store = symbols => f.write('packages/cloud/src/stores/row.ts', `import { ${symbols} } from '../inbound.js';`);
  const record = symbols => f.write(baselineFile, JSON.stringify(symbols.map(entry)));
  const entry = symbol => `packages/cloud/src/stores/row.ts -> packages/cloud/src/inbound.ts: value ${symbol}`;
  assert.deepEqual(f.check(), []);
  store('read');
  assert.deepEqual(f.check(), [`store must not import host: new ${entry('read')}`]);
  record(['read']);
  assert.deepEqual(f.check(), []);
  f.write('scripts/architecture/package-directions.mjs', '// installed');
  commitBase(t, f.root);
  store('read, write');
  assert.deepEqual(f.check(), [`store must not import host: new ${entry('write')}`]);
  record(['read', 'write']);
  assert.deepEqual(f.check(), [`${baselineFile}: grew from 1 to 2 entries`, `not in the base commit: ${entry('write')}`]);
  // A moved or renamed import is a new entry, and the number stays.
  store('write');
  record(['write']);
  assert.deepEqual(f.check(), []);
  record(['read']);
  store('read');
  f.write('packages/cloud/src/stores/row.ts', 'export const row = 1;');
  assert.deepEqual(f.check(), [`stale baseline (remove): ${entry('read')}`]);
  record([]);
  assert.deepEqual(f.check(), []);
  f.write('packages/cloud/src/new.ts', 'export const added = 1;');
  assert.deepEqual(f.check(), ['packages/cloud/src/new.ts: belongs to no target package; add it to scripts/architecture/package-homes.mjs']);
  f.write('scripts/architecture/byok-rust-architecture.toml', '[crates.byok-cloud]\n');
  assert.match(f.check().join(), /^scripts\/architecture\/byok-rust-architecture\.toml: is not the file of byok-rust /);
});

test('the checked-in package-homes.mjs and package-directions-baseline.json equal the actual sources', () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const { homeless, violations } = inspectPackageDirections(root);
  assert.deepEqual(homeless, []);
  assert.deepEqual(compareBaseline([...violations.keys()], JSON.parse(readFileSync(path.join(root, baselineFile), 'utf8'))), []);
});

test('the checked-in K8 rules stay clear of the K4 Node-only closure', () => {
  const repo = path.resolve(import.meta.dirname, '../..');
  assert.deepEqual(inspectExamplePortability(repo), []);
});

test('K8 rules importing the K4 root entry reach node:sqlite and fail the check', t => {
  const root = repositorySubset(t);
  assert.deepEqual(inspectExamplePortability(root), []);
  appendFileSync(
    path.join(root, 'packages/bot-collaboration/src/rules/outcome.ts'),
    "\nimport { HostLedger } from '@byok-sdk/server/execution-core';\nvoid HostLedger;\n",
  );
  const violations = inspectExamplePortability(root);
  assert.ok(violations.includes('portability: packages/bot-collaboration/src/rules/outcome.ts -> node:sqlite'), violations.join('\n'));
  assert.ok(violations.includes('portability: packages/bot-collaboration/src/rules/outcome.ts -> node:async_hooks'), violations.join('\n'));
  const baselineFile = path.join(root, 'scripts/architecture/dependency-baseline.json');
  mkdirSync(path.dirname(baselineFile), { recursive: true });
  writeFileSync(baselineFile, JSON.stringify(inspectRepository(root)));
  setBase(t, undefined);
  assert.ok(checkDependencyDirection(root).some(error => error.includes('node:sqlite')), 'the repository check must go RED');
});

test('native Windows paths enter the rule graph as POSIX repo-relative paths', () => {
  const root = path.win32.join('C:\\', 'repo');
  const packages = new Map(['client', 'cloud'].map(dir => [dir, {
    dir, root: graphSourcePath(root, path.win32.join(root, 'packages', dir), path.win32),
  }]));
  for (const [pkg, source, layer] of [
    ['client', ['daemon', 'runner.ts'], 2],
    ['client', ['adapters', 'a.ts'], 1],
    ['cloud', ['cloud.ts'], 4],
    ['cloud', ['api', 'entry.ts'], 3],
  ]) {
    const file = graphSourcePath(root, path.win32.join(root, 'packages', pkg, 'src', ...source), path.win32);
    const owner = sourceOwner(file, packages);
    assert.equal(file, `packages/${pkg}/src/${source.join('/')}`);
    assert.equal(owner, packages.get(pkg));
    assert.equal(directoryLayer(owner.dir, path.posix.relative(`${owner.root}/src`, file)), layer);
  }
  assert.equal(sourceOwner('packages/client-extra/src/x.ts', packages), undefined);
});

test('task state moves once, splits mixed imports and handles new consumers after a rebase', t => {
  const { root, write } = fixture(t);
  const names = ['TASK_STATES', 'TASK_TRANSITIONS', 'TaskState'];
  const map = 'scripts/api-surface/public-name-map.tsv';
  const header = readFileSync(path.resolve(import.meta.dirname, '../..', map), 'utf8').split('\n')[0];
  write(map, [header, ...names.map(name => ['@byok-sdk/protocol', name, name === 'TaskState' ? 'type' : 'const',
    'kernel', 'byok_kernel::attempt::Phase', 'all', '-', 'behavior first', '-', 'fixture'].join('\t')), ''].join('\n'));
  write('packages/protocol/src/task-state.ts', 'export const TASK_STATES = [];');
  write('packages/protocol/src/__tests__/task-state.test.ts', "import { TASK_STATES } from '../index';");
  const barrel = write('packages/protocol/src/index.ts', "export { TASK_STATES } from './task-state.js';\n");
  const client = write('packages/client/src/a.ts', "import { OTHER, type TaskState as State } from '@byok-sdk/protocol';\n");
  commitBase(t, root);
  const run = () => execFileSync(process.execPath, [path.join(import.meta.dirname, 'move-task-state.mjs')], { cwd: root });
  const diff = () => execFileSync('git', ['diff', 'HEAD'], { cwd: root, encoding: 'utf8' });
  run();
  assert.equal(readFileSync(barrel, 'utf8'), '');
  const kernel = path.join(root, 'packages/kernel/src');
  assert.equal(readFileSync(path.join(kernel, 'task-state.ts'), 'utf8'), 'export const TASK_STATES = [];');
  const index = path.join(kernel, 'index.ts');
  const parsed = parseSources(root, [index]).get(index);
  assert.equal(parsed.barrel, true);
  assert.deepEqual([...parsed.forwards.keys()].sort(), names);
  assert.match(readFileSync(client, 'utf8'), /import \{ OTHER \} from '@byok-sdk\/protocol';\nimport \{ type TaskState as State \} from '@byok-sdk\/kernel'/);
  const first = diff();
  run();
  assert.equal(diff(), first);
  appendFileSync(client, "import { TASK_STATES } from '@byok-sdk/protocol/constants';\n");
  run();
  assert.match(readFileSync(client, 'utf8'), /import \{ TASK_STATES \} from '@byok-sdk\/kernel'/);
});
