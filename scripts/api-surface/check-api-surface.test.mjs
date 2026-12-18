import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inventoryFailures, PACKAGES } from './check-api-surface.mjs';
import { publicPackageDirectories } from '../public-packages.mjs';
import { manifestEntries } from './entry-closure.mjs';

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
  const scoped = args.includes('--package') ? args : ['--package', 'core', ...args];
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
  const full = args => spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
  const updated = full(['--update']);
  assert.equal(updated.status, 0, updated.stderr);
  const checked = full([]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.ok(checked.stdout.includes(`entry-closure: @byok-sdk/core: ${raw} raw bytes; ${budget}/${budget} normalized bytes/budget`));
  const entries = readFileSync(entriesPath, 'utf8'), surfaceDoc = readFileSync(surfaceDocPath, 'utf8');
  assert.match(surfaceDoc, /private top-level binding decimal suffixes cost one byte/);
  writeFileSync(path.join(root, 'packages/core/dist/index.js'), source + '\n');
  for (const args of [[], ['--update']]) {
    const failed = full(args);
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr.includes(`closure ${budget + 1} normalized bytes exceeds budget ${budget} (${raw + 1} raw bytes)`));
    assert.equal(readFileSync(entriesPath, 'utf8'), entries);
    assert.equal(readFileSync(surfaceDocPath, 'utf8'), surfaceDoc);
  }
  const calibrate = '--calibrate-release-budgets';
  for (const args of [[calibrate], ['--update', calibrate, '--package', 'core']]) {
    const failed = full(args);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /requires a full --update/);
    assert.equal(readFileSync(entriesPath, 'utf8'), entries);
  }
  const calibration = full(['--update', calibrate]);
  assert.equal(calibration.status, 0, calibration.stderr);
  const calibrated = readFileSync(entriesPath, 'utf8');
  const calibratedBudget = budget + 1 + Math.ceil((budget + 1) / 10);
  assert.equal(JSON.parse(calibrated)['@byok-sdk/core'].policy.budgetBytes, calibratedBudget);
  assert.match(readFileSync(surfaceDocPath, 'utf8'), new RegExp(`\\| ${calibratedBudget} B \\|`));
  writeFileSync(path.join(root, 'packages/core/dist/index.js'), source + '\n\n');
  for (const args of [[], ['--update']]) {
    const result = full(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(entriesPath, 'utf8'), calibrated);
  }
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
  writePackage(root, 'core', { exports: singleEntry, dist });

  assert.equal(runCheck(root, ['--update']).status, 0);
  const golden = readFileSync(goldenPath(root, 'core'), 'utf8');

  assert.equal(
    fromIndex(golden),
    [
      '// entry @byok-sdk/core',
      '//   a -> dist/a.d.ts',
      '//   b -> dist/nested/b.d.ts',
      '//   entry -> dist/index.d.ts',
      '// ==== @byok-sdk/core dist/a.d.ts ====',
      "import { type Hidden } from './hidden.js';",
      'export declare const a: Hidden;',
      '// ==== @byok-sdk/core dist/hidden.d.ts ====',
      '// support',
      "export type Hidden = 'h';",
      '// ==== @byok-sdk/core dist/index.d.ts ====',
      "export * from './a.js';",
      "export { b } from './nested/b.js';",
      'export declare const entry: number;',
      '// ==== @byok-sdk/core dist/nested/b.d.ts ====',
      'export declare const b: boolean;',
      '',
    ].join('\n'),
  );

  // An unexported sibling is not surface; a support type a signature reaches is.
  const distFile = (relative) => path.join(root, 'packages', 'core', 'dist', relative);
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
  writePackage(root, 'core', {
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
    sections(readFileSync(goldenPath(root, 'core'), 'utf8')),
    [
      '// ==== @byok-sdk/core dist/empty.d.ts ====',
      '// ==== @byok-sdk/core dist/holder.d.ts ====',
      '// support',
      'export declare const holder: { ns: { Inner: number } };',
      '// ==== @byok-sdk/core dist/index.d.ts ====',
      "import * as ns from './ns.js';",
      "import { holder } from './holder.js';",
      "export * as Empty from './empty.js';",
      '// support',
      "type Hidden = 'h';",
      'export type Tag = `t-${Hidden}`;',
      'export type Member = ns.Used;',
      'export type Prop = typeof holder.ns.Inner;',
      '// ==== @byok-sdk/core dist/ns.d.ts ====',
      '// support',
      "export type Used = 'u';",
      '',
    ].join('\n'),
  );

  // A global augmentation changes consumers without exporting a name.
  writeFileSync(path.join(root, 'packages', 'core', 'dist', 'empty.d.ts'), 'export {};\ndeclare global { interface Window { api: number } }\n');
  const refused = runCheck(root);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /dist\/empty\.d\.ts: global statement is not supported/);
});

test('drift against the committed golden exits 1 with a diff', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', {
    exports: singleEntry,
    dist: { 'index.d.ts': 'export declare const entry: number;\n' },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);

  writeFileSync(
    path.join(root, 'packages', 'core', 'dist', 'index.d.ts'),
    'export declare const entry: string;\n',
  );
  const drifted = runCheck(root);
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /api-surface\/core\.d\.ts/);
  assert.match(drifted.stderr, /-export declare const entry: number;/);
  assert.match(drifted.stderr, /\+export declare const entry: string;/);

  const updated = runCheck(root, ['--update']);
  assert.equal(updated.status, 0);
  assert.match(updated.stdout, /updated 1 golden/);
  assert.equal(runCheck(root).status, 0);
});

test('a missing golden fails closed instead of silently passing', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', {
    exports: singleEntry,
    dist: { 'index.d.ts': 'export declare const entry: number;\n' },
  });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /api-surface\/core\.d\.ts is missing/);
});

test('normalises CRLF, sourceMappingURL comments, and trailing blank lines', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', {
    exports: singleEntry,
    dist: {
      'index.d.ts':
        'export declare const entry: number;\r\nexport declare const other: string;\r\n//# sourceMappingURL=index.d.ts.map\r\n\r\n',
    },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  assert.equal(
    sections(readFileSync(goldenPath(root, 'core'), 'utf8')),
    [
      '// ==== @byok-sdk/core dist/index.d.ts ====',
      'export declare const entry: number;',
      'export declare const other: string;',
      '',
    ].join('\n'),
  );

  // The same declarations written with LF must produce the identical golden.
  writeFileSync(
    path.join(root, 'packages', 'core', 'dist', 'index.d.ts'),
    'export declare const entry: number;\nexport declare const other: string;\n//# sourceMappingURL=index.d.ts.map\n',
  );
  assert.equal(runCheck(root).status, 0);
});

test('a package with several exports entries walks every entry exactly once', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'cloud-dataplane', {
    exports: {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './runtime': { types: './dist/runtime.d.ts', import: './dist/runtime.js' },
      './package.json': './package.json',
    },
    dist: {
      'index.d.ts': "export * from './shared.js';\nexport declare const index: number;\n",
      'runtime.d.ts': "export * from './shared.js';\nexport declare const runtime: number;\n",
      'shared.d.ts': 'export declare const shared: number;\n',
    },
  });
  assert.equal(runCheck(root, ['--update', '--package', 'cloud-dataplane']).status, 0);

  const golden = readFileSync(goldenPath(root, 'cloud-dataplane'), 'utf8');
  const headers = golden.split('\n').filter((line) => line.startsWith('// ===='));
  assert.deepEqual(headers, [
    '// ==== @byok-sdk/cloud-dataplane dist/index.d.ts ====',
    '// ==== @byok-sdk/cloud-dataplane dist/runtime.d.ts ====',
    '// ==== @byok-sdk/cloud-dataplane dist/shared.d.ts ====',
  ]);
  assert.equal(golden.split('dist/shared.d.ts ====').length - 1, 1);
});

test('directory specifiers resolve to index.d.ts and bare specifiers are skipped', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', {
    exports: singleEntry,
    dist: {
      'index.d.ts':
        "import type { Wire } from '@byok-sdk/protocol';\nexport * from './adapters';\nexport declare const entry: Wire;\n",
      'adapters/index.d.ts': 'export declare const adapter: number;\n',
    },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  const golden = readFileSync(goldenPath(root, 'core'), 'utf8');
  assert.match(golden, /dist\/adapters\/index\.d\.ts ====/);
  assert.match(golden, /@byok-sdk\/protocol/);
});

test('a missing dist tells the reader to build first', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', { exports: singleEntry });
  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/core\/dist is missing/);
  assert.match(result.stderr, /bun run build/);
});

test('an unresolvable relative dynamic import is refused, not skipped', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', {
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
  const packageDir = writePackage(root, 'core', {
    exports: singleEntry,
    dist: {
      'index.d.ts': "export * from '../outside.js';\nexport declare const entry: number;\n",
    },
  });
  writeFileSync(path.join(packageDir, 'outside.d.ts'), 'export declare const outside: number;\n');

  const result = runCheck(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/core\/dist\/index\.d\.ts/);
  assert.match(result.stderr, /"\.\.\/outside\.js"/);
  assert.match(result.stderr, /outside packages\/core\/dist/);
});

test('a resolvable relative dynamic import is part of the closure', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', {
    exports: singleEntry,
    dist: {
      'index.d.ts': "export declare const lazy: typeof import('./lazy.js');\n",
      'lazy.d.ts': 'export declare const lazy: number;\n',
    },
  });
  assert.equal(runCheck(root, ['--update']).status, 0);
  assert.match(readFileSync(goldenPath(root, 'core'), 'utf8'), /dist\/lazy\.d\.ts ====/);
});

test('--package rejects a name outside the publishable set', (t) => {
  const root = makeRoot(t);
  const result = runCheck(root, ['--package', 'not-a-package']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unknown package: not-a-package/);
});

test('a full run discovers every public package and rejects orphan goldens', (t) => {
  const root = makeRoot(t);
  writePackage(root, 'core', { exports: singleEntry, dist: { 'index.d.ts': 'export declare const a: 1;\n' } });
  writePackage(root, 'retired', { exports: singleEntry, dist: { 'index.d.ts': 'export declare const r: 1;\n' } });
  mkdirSync(path.join(root, 'api-surface'), { recursive: true });
  writeFileSync(goldenPath(root, 'testkit'), 'export declare const t: 1;\n');
  const result = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.deepEqual(publicPackageDirectories(root), ['core', 'retired']);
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
