import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readArchitecture, rustArchitecture } from '../architecture/dependency-graph.mjs';
import { inventoryFailures, PACKAGES } from './check-api-surface.mjs';
import {
  buildRustOnlyRows,
  checkPublicNameMap,
  formatPublicNameMap,
  mapFile,
  readRustApi,
  rustApi,
  sha256Lf,
  summarizePublicNameMap,
  syncRustOnlyRows,
} from './public-name-map.mjs';
import { publicPackageDirectories } from '../public-packages.mjs';
import { manifestEntries } from './entry-closure.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-api-surface.mjs');

function makeRoot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'api-surface-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// Writes packages/<pkg>/package.json plus a dist/ tree from a {relPath: content} map.
function writePackage(root, pkg, { exports: exportsField, dist }) {
  const packageDir = path.join(root, 'packages', pkg);
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    path.join(packageDir, 'package.json'),
    `${JSON.stringify({ name: `@byok-sdk/${pkg}`, version: '0.0.0', exports: exportsField }, null, 2)}\n`,
  );
  for (const [relative, content] of Object.entries(dist ?? {})) {
    const file = path.join(packageDir, 'dist', relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return packageDir;
}

const singleEntry = { '.': { types: './dist/index.d.ts', import: './dist/index.js' } };

function runCheck(root, args = []) {
  const scoped = args.includes('--package') ? args : ['--package', 'kernel', ...args];
  return spawnSync(process.execPath, [script, '--root', root, ...scoped], { encoding: 'utf8' });
}

const goldenPath = (root, pkg) => path.join(root, 'api-surface', `${pkg}.d.ts`);

test('full CLI reports raw and normalized bytes and refuses normalized overflow under --update', t => {
  const root = makeRoot(t), source = 'const path99=0; use(path99);\n';
  const raw = Buffer.byteLength(source), budget = raw - 2;
  for (const pkg of PACKAGES) writePackage(root, pkg, { exports: singleEntry,
    dist: { 'index.js': source, 'index.d.ts': 'export declare const value: number;\n' } });
  mkdirSync(path.join(root, 'api-surface'));
  mkdirSync(path.join(root, 'docs'));
  const entriesPath = path.join(root, 'api-surface/entries.json'), surfaceDocPath = path.join(root, 'docs/api-surface.md');
  writeFileSync(entriesPath, JSON.stringify(Object.fromEntries(manifestEntries(root).map(entry => [entry.id, {
    kind: entry.kind, policy: { purpose: entry.id, budgetBytes: budget, thirdParty: [], zod: false, codegen: false,
      nodeBuiltins: { workspace: false, thirdParty: false } }, facts: {},
  }]))));
  writeFileSync(surfaceDocPath, '<!-- BEGIN generated: api-surface/entries.json -->\n<!-- END generated: api-surface/entries.json -->\n');
  // Seed the pinned byok-rust-api.tsv and matching public-name-map.tsv so the
  // full CLI exercises the real fail-closed public name map gate.
  const rustApiText = readFileSync(path.join(repoRoot, rustApi.file), 'utf8');
  const rustIndex = readRustApi(rustApiText);
  mkdirSync(path.join(root, 'scripts/api-surface'), { recursive: true });
  writeFileSync(path.join(root, rustApi.file), rustApiText);
  const fixtureTsRows = PACKAGES.map(pkg => ({
    entry: `@byok-sdk/${pkg}`, name: 'value', kind: 'const', target_package: 'kernel',
    rust_path: '-', rust_os: '-', rust_features: '-', decision: 'TypeScript only', state: '-', evidence: '-', downstream: '-', notes: 'fixture export',
  }));
  const reasoned = (rows) => buildRustOnlyRows(rows, rustIndex.topLevel).map((row) => ({ ...row, notes: 'not in TypeScript' }));
  writeFileSync(path.join(root, mapFile), formatPublicNameMap(fixtureTsRows, reasoned(fixtureTsRows)));
  const full = args => spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
  const updated = full(['--update']);
  assert.equal(updated.status, 0, updated.stderr);
  const checked = full([]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.ok(checked.stdout.includes(`entry-closure: @byok-sdk/kernel: ${raw} raw bytes; ${budget}/${budget} normalized bytes/budget`));
  const entries = readFileSync(entriesPath, 'utf8'), surfaceDoc = readFileSync(surfaceDocPath, 'utf8');
  assert.match(surfaceDoc, /private top-level binding decimal suffixes cost one byte/);
  writeFileSync(path.join(root, 'packages/kernel/dist/index.js'), source + '\n');
  for (const args of [[], ['--update']]) {
    const failed = full(args);
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr.includes(`closure ${budget + 1} normalized bytes exceeds budget ${budget} (${raw + 1} raw bytes)`));
    assert.equal(readFileSync(entriesPath, 'utf8'), entries);
    assert.equal(readFileSync(surfaceDocPath, 'utf8'), surfaceDoc);
  }
  const calibrate = '--calibrate-release-budgets';
  for (const args of [[calibrate], ['--update', calibrate, '--package', 'kernel']]) {
    const failed = full(args);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /requires a full --update/);
    assert.equal(readFileSync(entriesPath, 'utf8'), entries);
  }
  const calibration = full(['--update', calibrate]);
  assert.equal(calibration.status, 0, calibration.stderr);
  const calibrated = readFileSync(entriesPath, 'utf8');
  const calibratedBudget = budget + 1 + Math.ceil((budget + 1) / 10);
  assert.equal(JSON.parse(calibrated)['@byok-sdk/kernel'].policy.budgetBytes, calibratedBudget);
  assert.match(readFileSync(surfaceDocPath, 'utf8'), new RegExp(`\\| ${calibratedBudget} B \\|`));
  writeFileSync(path.join(root, 'packages/kernel/dist/index.js'), source + '\n\n');
  for (const args of [[], ['--update']]) {
    const result = full(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(entriesPath, 'utf8'), calibrated);
  }
  // An example stands for a product: it cannot import what only sibling packages use.
  const example = path.join(root, 'examples/app/src/main.ts');
  mkdirSync(path.dirname(example), { recursive: true });
  writeFileSync(example, "import { value } from '@byok-sdk/kernel';\n");
  assert.equal(full([]).status, 0);
  writeFileSync(example, "import { hidden } from '@byok-sdk/kernel/internal';\n");
  const internalImport = full([]);
  assert.equal(internalImport.status, 1);
  assert.match(internalImport.stderr, /examples\/app\/src\/main\.ts: an example must not import @byok-sdk\/kernel\/internal/);
  rmSync(example);
  // Removing one mapping row makes the full check:api-surface CLI fail closed.
  const withoutKernel = fixtureTsRows.filter((row) => row.entry !== '@byok-sdk/kernel');
  writeFileSync(path.join(root, mapFile), formatPublicNameMap(withoutKernel, reasoned(withoutKernel)));
  const missingRow = full([]);
  assert.equal(missingRow.status, 1);
  assert.match(missingRow.stderr, /missing row for public export @byok-sdk\/kernel value/);
});

// The golden after its generated header: the entry index and the sections.
const fromIndex = (golden) => golden.slice(golden.indexOf('// entry '));
const sections = (golden) => golden.slice(golden.indexOf('// ==== '));

test('renders only exported names and the declarations their signatures reach', (t) => {
  const root = makeRoot(t);
  const dist = {
    'index.d.ts':
      "/** Entry. */\nexport * from './a.js';\nexport { b } from './nested/b.js';\nexport declare const entry: number;\n",
    'a.d.ts': "import { type Hidden, type Unused } from './hidden.js';\nexport declare const a: Hidden;\n",
    'hidden.d.ts': "export type Hidden = 'h';\nexport type Unused = 'u';\n",
    'nested/b.d.ts': 'export declare const b: boolean;\nexport declare const internalB: never;\n',
    'unreachable.d.ts': 'export declare const unreachable: never;\n',
  };
  writePackage(root, 'kernel', { exports: singleEntry, dist });

  assert.equal(runCheck(root, ['--update']).status, 0);
  const golden = readFileSync(goldenPath(root, 'kernel'), 'utf8');

  assert.equal(
    fromIndex(golden),
    [
      '// entry @byok-sdk/kernel',
      '//   a -> dist/a.d.ts',
      '//   b -> dist/nested/b.d.ts',
      '//   entry -> dist/index.d.ts',
      '// ==== @byok-sdk/kernel dist/a.d.ts ====',
      "import { type Hidden } from './hidden.js';",
      'export declare const a: Hidden;',
      '// ==== @byok-sdk/kernel dist/hidden.d.ts ====',
      '// support',
      "export type Hidden = 'h';",
      '// ==== @byok-sdk/kernel dist/index.d.ts ====',
      "export * from './a.js';",
      "export { b } from './nested/b.js';",
      'export declare const entry: number;',
      '// ==== @byok-sdk/kernel dist/nested/b.d.ts ====',
      'export declare const b: boolean;',
      '',
    ].join('\n'),
  );

  // An unexported sibling is not surface; a support type a signature reaches is.
  const distFile = (relative) => path.join(root, 'packages', 'kernel', 'dist', relative);
  writeFileSync(distFile('nested/b.d.ts'), 'export declare const b: boolean;\nexport declare const internalB: string;\n');
  writeFileSync(distFile('hidden.d.ts'), "export type Hidden = 'h';\nexport type Unused = 'v';\n");
  assert.equal(runCheck(root).status, 0);
  writeFileSync(distFile('hidden.d.ts'), "export type Hidden = 'H';\nexport type Unused = 'v';\n");
  const drifted = runCheck(root);
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /\+export type Hidden = 'H';/);
});

test('template interpolations and namespace members are references, property names are not; a read module keeps its section', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: {
      'index.d.ts':
        "import * as ns from './ns.js';\nimport { holder } from './holder.js';\nexport * as Empty from './empty.js';\ntype Hidden = 'h';\nexport type Tag = `t-${Hidden}`;\nexport type Member = ns.Used;\nexport type Prop = typeof holder.ns.Inner;\n",
      'holder.d.ts': 'export declare const holder: { ns: { Inner: number } };\n',
      'ns.d.ts': "export type Used = 'u';\nexport type Unused = 'x';\n",
      'empty.d.ts': 'export {};\n',
    },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  assert.equal(
    sections(readFileSync(goldenPath(root, 'kernel'), 'utf8')),
    [
      '// ==== @byok-sdk/kernel dist/empty.d.ts ====',
      '// ==== @byok-sdk/kernel dist/holder.d.ts ====',
      '// support',
      'export declare const holder: { ns: { Inner: number } };',
      '// ==== @byok-sdk/kernel dist/index.d.ts ====',
      "import * as ns from './ns.js';",
      "import { holder } from './holder.js';",
      "export * as Empty from './empty.js';",
      '// support',
      "type Hidden = 'h';",
      'export type Tag = `t-${Hidden}`;',
      'export type Member = ns.Used;',
      'export type Prop = typeof holder.ns.Inner;',
      '// ==== @byok-sdk/kernel dist/ns.d.ts ====',
      '// support',
      "export type Used = 'u';",
      '',
    ].join('\n'),
  );

  // A global augmentation changes consumers without exporting a name.
  writeFileSync(path.join(root, 'packages', 'kernel', 'dist', 'empty.d.ts'), 'export {};\ndeclare global { interface Window { api: number } }\n');
  const refused = runCheck(root);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /dist\/empty\.d\.ts: global statement is not supported/);
});

test('drift against the committed golden exits 1 with a diff', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: { 'index.d.ts': 'export declare const entry: number;\n' },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);

  writeFileSync(
    path.join(root, 'packages', 'kernel', 'dist', 'index.d.ts'),
    'export declare const entry: string;\n',
  );
  const drifted = runCheck(root);
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /api-surface\/kernel\.d\.ts/);
  assert.match(drifted.stderr, /-export declare const entry: number;/);
  assert.match(drifted.stderr, /\+export declare const entry: string;/);

  const updated = runCheck(root, ['--update']);
  assert.equal(updated.status, 0);
  assert.match(updated.stdout, /updated 1 golden/);
  assert.equal(runCheck(root).status, 0);
});

test('a missing golden fails closed instead of silently passing', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: { 'index.d.ts': 'export declare const entry: number;\n' },
  });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /api-surface\/kernel\.d\.ts is missing/);
});

test('normalises CRLF, sourceMappingURL comments, and trailing blank lines', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: {
      'index.d.ts':
        'export declare const entry: number;\r\nexport declare const other: string;\r\n//# sourceMappingURL=index.d.ts.map\r\n\r\n',
    },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  assert.equal(
    sections(readFileSync(goldenPath(root, 'kernel'), 'utf8')),
    [
      '// ==== @byok-sdk/kernel dist/index.d.ts ====',
      'export declare const entry: number;',
      'export declare const other: string;',
      '',
    ].join('\n'),
  );

  // The same declarations written with LF must produce the identical golden.
  writeFileSync(
    path.join(root, 'packages', 'kernel', 'dist', 'index.d.ts'),
    'export declare const entry: number;\nexport declare const other: string;\n//# sourceMappingURL=index.d.ts.map\n',
  );
  assert.equal(runCheck(root).status, 0);
});

test('a package with several exports entries walks every entry exactly once', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'store', {
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './postgres': { types: './dist/runtime.d.ts', import: './dist/runtime.js' },
      './package.json': './package.json',
    },
    dist: {
      'index.d.ts': "export * from './shared.js';\nexport declare const index: number;\n",
      'runtime.d.ts': "export * from './shared.js';\nexport declare const runtime: number;\n",
      'shared.d.ts': 'export declare const shared: number;\n',
    },
  });
  assert.equal(runCheck(root, ['--update', '--package', 'store']).status, 0);

  const golden = readFileSync(goldenPath(root, 'store'), 'utf8');
  const headers = golden.split('\n').filter((line) => line.startsWith('// ===='));
  assert.deepEqual(headers, [
    '// ==== @byok-sdk/store dist/index.d.ts ====',
    '// ==== @byok-sdk/store dist/runtime.d.ts ====',
    '// ==== @byok-sdk/store dist/shared.d.ts ====',
  ]);
  assert.equal(golden.split('dist/shared.d.ts ====').length - 1, 1);
});

test('directory specifiers resolve to index.d.ts and bare specifiers are skipped', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: {
      'index.d.ts':
        "import type { Wire } from '@byok-sdk/wire';\nexport * from './adapters';\nexport declare const entry: Wire;\n",
      'adapters/index.d.ts': 'export declare const adapter: number;\n',
    },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  const golden = readFileSync(goldenPath(root, 'kernel'), 'utf8');
  assert.match(golden, /dist\/adapters\/index\.d\.ts ====/);
  assert.match(golden, /@byok-sdk\/wire/);
});

test('a missing dist tells the reader to build first', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', { exports: singleEntry });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/kernel\/dist is missing/);
  assert.match(result.stderr, /bun run build/);
});

test('an unresolvable relative dynamic import is refused, not skipped', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: {
      'index.d.ts': "export declare const lazy: typeof import('./gone.js');\n",
    },
  });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unresolvable relative dynamic import/);
  assert.match(result.stderr, /\.\/gone\.js/);
});

test('a relative specifier escaping the package dist is refused, not skipped', (t) => {
  const root = makeRoot(t);
  const packageDir = writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: {
      'index.d.ts': "export * from '../outside.js';\nexport declare const entry: number;\n",
    },
  });
  writeFileSync(path.join(packageDir, 'outside.d.ts'), 'export declare const outside: number;\n');

  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/kernel\/dist\/index\.d\.ts/);
  assert.match(result.stderr, /"\.\.\/outside\.js"/);
  assert.match(result.stderr, /outside packages\/kernel\/dist/);
});

test('a resolvable relative dynamic import is part of the closure', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: {
      'index.d.ts': "export declare const lazy: typeof import('./lazy.js');\n",
      'lazy.d.ts': 'export declare const lazy: number;\n',
    },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  assert.match(readFileSync(goldenPath(root, 'kernel'), 'utf8'), /dist\/lazy\.d\.ts ====/);
});

test('--package rejects a name outside the publishable set', (t) => {
  const root = makeRoot(t);
  const result = runCheck(root, ['--package', 'not-a-package']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown package: not-a-package/);
});

test('a full run discovers every public package and rejects orphan goldens', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', { exports: singleEntry, dist: { 'index.d.ts': 'export declare const a: 1;\n' } });
  writePackage(root, 'retired', { exports: singleEntry, dist: { 'index.d.ts': 'export declare const r: 1;\n' } });
  mkdirSync(path.join(root, 'api-surface'), { recursive: true });
  writeFileSync(goldenPath(root, 'testkit'), 'export declare const t: 1;\n');
  const result = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(publicPackageDirectories(root), ['kernel', 'retired']);
  assert.match(result.stderr, /retired/);
  assert.match(result.stderr, /inventory: api-surface\/testkit\.d\.ts is an orphan golden/);
});

test('a private workspace package is outside the gated inventory', (t) => {
  const root = makeRoot(t);
  const packageDir = writePackage(root, 'testkit', { exports: singleEntry });
  writeFileSync(
    path.join(packageDir, 'package.json'),
    `${JSON.stringify({ name: '@byok-sdk/testkit', version: '0.0.0', private: true, exports: singleEntry }, null, 2)}\n`,
  );
  assert.deepEqual(publicPackageDirectories(root), []);
  assert.deepEqual(inventoryFailures(root), []);
});

function makeNameMapFixture(t) {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: singleEntry,
    dist: { 'index.d.ts': 'export declare const value: number;\nexport declare function verify(): void;\n' },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  writeFileSync(
    path.join(root, 'api-surface', 'entries.json'),
    JSON.stringify({
      '@byok-sdk/kernel': {
        kind: 'exports',
        facts: { types: ['packages/kernel/dist/index.d.ts'] },
      },
    }),
  );
  const rustTsv = [
    'crate\tpath\tkind\tname\tsignature\tos\tfeatures',
    'byok-kernel\tbyok_kernel::TenantId\tstruct\tTenantId\tpub struct byok_kernel::TenantId(_)\tall\t-',
    'byok-kernel\tbyok_kernel::TenantId::new\tmethod\tnew\tpub fn byok_kernel::TenantId::new(&str) -> Self\tall\t-',
    'byok-store\tbyok_store::SqliteStore\tstruct\tSqliteStore\tpub struct byok_store::SqliteStore\tall\tsqlite',
    'byok-platform\tbyok_platform::login_shell::environment\tfunction\tenvironment\tpub fn byok_platform::login_shell::environment()\tlinux,macos\t-',
  ].join('\n') + '\n';
  const pin = {
    file: 'scripts/api-surface/byok-rust-api.tsv',
    commit: '0000000000000000000000000000000000000001',
    sha256: sha256Lf(rustTsv),
    activeCrates: ['byok-kernel', 'byok-store', 'byok-platform'],
    requiredExports: [{ crate: 'byok-store', path: 'byok_store::SqliteStore', features: 'sqlite' }],
  };
  mkdirSync(path.join(root, 'scripts/api-surface'), { recursive: true });
  writeFileSync(path.join(root, pin.file), rustTsv);
  const rustIndex = readRustApi(rustTsv, pin);
  assert.deepEqual(rustIndex.errors, []);
  const tsRows = [
    {
      entry: '@byok-sdk/kernel', name: 'value', kind: 'const', target_package: 'kernel',
      rust_path: '-', rust_os: '-', rust_features: '-', decision: 'internal', state: '-', evidence: '-', downstream: '-', notes: '-',
    },
    {
      entry: '@byok-sdk/kernel', name: 'verify', kind: 'function', target_package: 'kernel',
      rust_path: 'byok_kernel::TenantId::new', rust_os: 'all', rust_features: '-',
      decision: 'new shape', state: 'open', evidence: '-', downstream: 'aiphabee', notes: 'constructor method',
    },
  ];
  const reasoned = (rows) => buildRustOnlyRows(rows, rustIndex.topLevel).map((row) => ({ ...row, notes: 'not in TypeScript' }));
  const writeMap = (rows, rustRows = reasoned(rows)) =>
    writeFileSync(path.join(root, mapFile), formatPublicNameMap(rows, rustRows));
  writeMap(tsRows);
  return { root, pin, rustIndex, rustTsv, tsRows, writeMap };
}

test('checked-in public-name-map.tsv and byok-rust-api.tsv match the repository surface', () => {
  assert.deepEqual(checkPublicNameMap(repoRoot), []);
  const summary = summarizePublicNameMap(repoRoot);
  assert.ok(summary.tsTotalRows > 0);
  assert.ok(summary.rustOnlyTotalRows > 0);
  assert.equal(summary.rustApiCommit, rustApi.commit);
  assert.equal(rustArchitecture.commit, rustApi.commit);
  const directions = readArchitecture(readFileSync(path.join(repoRoot, rustArchitecture.file), 'utf8'));
  assert.deepEqual(rustApi.activeCrates, [...directions.keys()].map(name => `byok-${name}`).sort());
});

test('public-name-map fails closed on missing, stale, or kind-mismatched TS exports', (t) => {
  const { root, pin, tsRows, writeMap } = makeNameMapFixture(t);
  assert.deepEqual(checkPublicNameMap(root, { rustApiPin: pin }), []);

  // Adding a TS export without adding a row to public-name-map.tsv fails closed.
  writeFileSync(
    path.join(root, 'packages/kernel/dist/index.d.ts'),
    'export declare const value: number;\nexport declare function verify(): void;\nexport declare const added: string;\n',
  );
  assert.equal(runCheck(root, ['--update']).status, 0);
  const missing = checkPublicNameMap(root, { rustApiPin: pin });
  assert.ok(missing.some((e) => e.includes('missing row for public export @byok-sdk/kernel added (const)')), missing.join('\n'));

  // Stale row and kind mismatch fail closed.
  writeMap([
    { ...tsRows[0], kind: 'function' },
    tsRows[1],
    {
      entry: '@byok-sdk/kernel', name: 'added', kind: 'const', target_package: 'kernel',
      rust_path: '-', rust_os: '-', rust_features: '-', decision: 'internal', state: '-', evidence: '-', downstream: '-', notes: '-',
    },
    {
      entry: '@byok-sdk/kernel', name: 'ghost', kind: 'const', target_package: 'kernel',
      rust_path: '-', rust_os: '-', rust_features: '-', decision: 'internal', state: '-', evidence: '-', downstream: '-', notes: '-',
    },
  ]);
  const drifted = checkPublicNameMap(root, { rustApiPin: pin });
  assert.ok(drifted.some((e) => e.includes('kind mismatch for @byok-sdk/kernel value')), drifted.join('\n'));
  assert.ok(drifted.some((e) => e.includes('stale row for removed export @byok-sdk/kernel ghost')), drifted.join('\n'));
});

test('public-name-map fails closed on invalid Rust paths, crate/OS/feature drift, and tampered pin', (t) => {
  const { root, pin, rustTsv, tsRows, writeMap } = makeNameMapFixture(t);

  // Unknown rust_path
  writeMap([tsRows[0], { ...tsRows[1], rust_path: 'byok_kernel::DoesNotExist' }]);
  assert.ok(checkPublicNameMap(root, { rustApiPin: pin }).some((e) => e.includes('does not exist')));

  // Crate/target_package, OS, and features mismatches
  writeMap([
    tsRows[0],
    { ...tsRows[1], target_package: 'store', rust_path: 'byok_platform::login_shell::environment', rust_os: 'all', rust_features: 'sqlite' },
  ]);
  const mismatches = checkPublicNameMap(root, { rustApiPin: pin });
  assert.ok(mismatches.some((e) => e.includes('does not match Rust crate "byok-platform"')), mismatches.join('\n'));
  assert.ok(mismatches.some((e) => e.includes('rust_os "all" does not match')), mismatches.join('\n'));
  assert.ok(mismatches.some((e) => e.includes('rust_features "sqlite" does not match')), mismatches.join('\n'));

  // Tampered byok-rust-api.tsv fails SHA-256 pin check
  writeMap(tsRows);
  writeFileSync(path.join(root, pin.file), `${rustTsv}byok-kernel\tbyok_kernel::Extra\tstruct\tExtra\tpub struct Extra\tall\t-\n`);
  assert.ok(checkPublicNameMap(root, { rustApiPin: pin }).some((e) => e.includes('does not match pinned byok-rust')));
});

test('public-name-map enforces decision boundaries, Rust only completeness, and syncRustOnlyRows', (t) => {
  const { root, pin, rustIndex, tsRows, writeMap } = makeNameMapFixture(t);

  // rename without proof notes, internal with downstream usage, remove with wrong target_package
  writeMap([
    { ...tsRows[0], decision: 'internal', downstream: 'aiphabee' },
    { ...tsRows[1], decision: 'rename', state: '-', notes: '-' },
  ]);
  const boundaryErrors = checkPublicNameMap(root, { rustApiPin: pin });
  assert.ok(boundaryErrors.some((e) => e.includes('decision "internal" is forbidden when downstream')), boundaryErrors.join('\n'));
  assert.ok(boundaryErrors.some((e) => e.includes('decision "rename" requires non-empty notes')), boundaryErrors.join('\n'));

  // Missing Rust only row and redundant Rust only row (TenantId is already covered by TenantId::new)
  writeMap(tsRows, [
    {
      entry: '-', name: '-', kind: 'struct', target_package: 'kernel',
      rust_path: 'byok_kernel::TenantId', rust_os: 'all', rust_features: '-',
      decision: 'Rust only', state: '-', evidence: '-', downstream: '-', notes: 'language',
    },
  ]);
  const reverseErrors = checkPublicNameMap(root, { rustApiPin: pin });
  assert.ok(reverseErrors.some((e) => e.includes('byok_kernel::TenantId is already mapped')), reverseErrors.join('\n'));
  assert.ok(reverseErrors.some((e) => e.includes('missing Rust only row for unmapped byok-store struct byok_store::SqliteStore')), reverseErrors.join('\n'));

  // syncRustOnlyRows fixes Rust only rows and prunes removed exports without inventing rows for new ones
  writeMap([
    ...tsRows,
    {
      entry: '@byok-sdk/kernel', name: 'removed', kind: 'const', target_package: 'kernel',
      rust_path: '-', rust_os: '-', rust_features: '-', decision: 'internal', state: '-', evidence: '-', downstream: '-', notes: '-',
    },
  ], []);
  const synced = syncRustOnlyRows(root, { pruneRemoved: true, rustApiPin: pin });
  assert.equal(synced.pruned, 1);
  assert.equal(synced.rustOnlyCount, 2);
  const uncovered = buildRustOnlyRows(tsRows, rustIndex.topLevel);
  const store = uncovered.find(row => row.rust_path === 'byok_store::SqliteStore');
  store.notes = 'SQLite is composed through the host in this fixture.';
  uncovered.find(row => row.rust_path === 'byok_platform::login_shell::environment').notes = 'language';
  const annotated = formatPublicNameMap(tsRows, uncovered);
  writeMap(tsRows, uncovered);
  syncRustOnlyRows(root, { rustApiPin: pin });
  assert.equal(readFileSync(path.join(root, mapFile), 'utf8'), annotated);
  assert.deepEqual(checkPublicNameMap(root, { rustApiPin: pin }), []);
});

test('public-name-map says which Rust shapes are built and refuses an unfinished map on request', (t) => {
  const { root, pin, tsRows, writeMap } = makeNameMapFixture(t);
  const check = () => checkPublicNameMap(root, { rustApiPin: pin });
  const shape = (fields) => writeMap([tsRows[0], { ...tsRows[1], ...fields }]);

  assert.equal(summarizePublicNameMap(root, { rustApiPin: pin }).openByTargetPackage.kernel, 1);
  shape({ state: 'done', evidence: 'packages/kernel/dist/index.d.ts#verify' });
  assert.deepEqual(check(), []);
  assert.equal(summarizePublicNameMap(root, { rustApiPin: pin }).openByTargetPackage.kernel, 0);

  for (const [fields, message] of [
    [{ state: '-' }, 'requires state "open" or "done"'],
    [{ state: 'done' }, 'a done row requires evidence'],
    [{ state: 'done', evidence: 'packages/kernel/dist/index.d.ts#veri' }, 'does not exist'],
    [{ state: 'done', evidence: 'packages/kernel/dist/missing.ts#verify' }, 'does not exist'],
    [{ state: 'open', evidence: 'packages/kernel/dist/index.d.ts#verify' }, 'an open row must have "-" for evidence'],
  ]) {
    shape(fields);
    assert.ok(check().some((e) => e.includes(message)), `${JSON.stringify(fields)}: ${check().join('\n')}`);
  }

  writeMap(tsRows, buildRustOnlyRows(tsRows, readRustApi(readFileSync(path.join(root, pin.file), 'utf8'), pin).topLevel));
  assert.ok(check().some((e) => e.includes('byok_store::SqliteStore') && e.includes('notes must give the reason')));
});

test('public-name-map --require-complete exits 1 while the checked-in map has an open row', () => {
  const script = path.join(repoRoot, 'scripts/api-surface/public-name-map.mjs');
  const open = summarizePublicNameMap(repoRoot).shapesByState.open ?? 0;
  const { status, stderr } = spawnSync(process.execPath, [script, '--require-complete'], { encoding: 'utf8' });
  assert.equal(status, open > 0 ? 1 : 0, stderr);
  if (open > 0) assert.match(stderr, new RegExp(`${open} row\\(s\\) are open`));
});

test('an internal subpath stays out of the golden', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'kernel', {
    exports: { ...singleEntry, './internal': { types: './dist/internal.d.ts', import: './dist/internal.js' } },
    dist: { 'index.d.ts': 'export declare const value: number;\n', 'internal.d.ts': 'export declare const hidden: number;\n' },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  const golden = readFileSync(path.join(root, 'api-surface/kernel.d.ts'), 'utf8');
  assert.match(golden, /value/);
  assert.doesNotMatch(golden, /hidden/);
});
