import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { API } from 'typescript/unstable/sync';
import { SyntaxKind as K } from 'typescript/unstable/ast';
import { homes as packageHomes } from './package-homes.mjs';

const typescriptSource = file => /\.(?:ts|tsx)$/.test(file) && !/\.(?:test|spec|d)\.(?:ts|tsx)$/.test(file);
export function sourceFiles(root, accepts = typescriptSource) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    if (['node_modules', 'dist', 'vendor', '__tests__'].includes(entry.name)) return [];
    const file = path.join(root, entry.name);
    return entry.isDirectory() ? sourceFiles(file, accepts) : accepts(file) ? [file] : [];
  }).sort();
}

/** Markers for an import that names no single symbol. */
export const WHOLE_MODULE = '*', SIDE_EFFECT = '(side effect)';
const importedName = member => member.propertyName?.text ?? member.name.text;
const bindingNames = name => name.kind === K.Identifier ? [name.text]
  : name.elements.filter(element => element.name).flatMap(element => bindingNames(element.name));

/** AST distinctions are deliberately tested against the installed TS API. */
export function extractModuleEdges(file) {
  const edges = [], builtins = [];
  const symbol = (name, type) => ({ name, kind: type ? 'type' : 'value' });
  const members = (elements, type) => elements.map(member => symbol(importedName(member), type || member.isTypeOnly));
  const importedSymbols = clause => {
    if (!clause) return [];
    const { isTypeOnly, name, namedBindings } = clause;
    return [
      ...name ? [symbol('default', isTypeOnly)] : [],
      ...namedBindings?.kind === K.NamespaceImport ? [symbol(WHOLE_MODULE, isTypeOnly)] : [],
      ...namedBindings?.kind === K.NamedImports ? members(namedBindings.elements, isTypeOnly) : [],
    ];
  };
  const exportedSymbols = ({ exportClause, isTypeOnly }) => exportClause?.kind === K.NamedExports
    ? members(exportClause.elements, isTypeOnly) : [symbol(WHOLE_MODULE, isTypeOnly)];
  // `const { a } = await import('x')` and `(await import('x')).a` name what they use.
  const dynamicSymbols = call => {
    let node = call.parent;
    while (node?.kind === K.AwaitExpression || node?.kind === K.ParenthesizedExpression) node = node.parent;
    const pattern = node?.kind === K.VariableDeclaration && node.name.kind === K.ObjectBindingPattern ? node.name : undefined;
    if (pattern && pattern.elements.every(element => !element.dotDotDotToken)) return members(pattern.elements, false);
    return [symbol(node?.kind === K.PropertyAccessExpression && call.parent.kind === K.AwaitExpression
      ? node.name.text : WHOLE_MODULE, false)];
  };
  const add = (node, literal, form, symbols, type) => {
    if (literal?.kind !== K.StringLiteral && literal?.kind !== K.NoSubstitutionTemplateLiteral) return;
    if (symbols.length === 0) symbols = [symbol(SIDE_EFFECT, type)];
    const kind = symbols.every(entry => entry.kind === 'type') ? 'type' : 'value';
    edges.push({ specifier: literal.text, kind, form, symbols, start: node.pos });
  };
  const visit = node => {
    if (node.kind === K.ImportDeclaration) {
      add(node, node.moduleSpecifier, 'import', importedSymbols(node.importClause), node.importClause?.isTypeOnly);
    } else if (node.kind === K.ExportDeclaration) {
      add(node, node.moduleSpecifier, 'export', exportedSymbols(node), node.isTypeOnly);
    } else if (node.kind === K.ImportType) {
      let name = node.qualifier;
      while (name?.left) name = name.left;
      add(node, node.argument?.literal, 'import-type', [symbol(name?.text ?? WHOLE_MODULE, true)]);
    } else if (node.kind === K.CallExpression && node.expression.kind === K.ImportKeyword) {
      add(node, node.arguments[0], 'dynamic-import', dynamicSymbols(node));
    } else if (node.kind === K.CallExpression && node.expression.kind === K.Identifier && node.expression.text === 'require') {
      add(node, node.arguments[0], 'require', [symbol(WHOLE_MODULE, false)]);
    } else if (node.kind === K.ImportEqualsDeclaration) {
      add(node, node.moduleReference?.expression, 'import-equals', [symbol(WHOLE_MODULE, node.isTypeOnly)]);
    } else if (node.kind === K.CallExpression && node.expression.kind === K.PropertyAccessExpression
      && node.expression.expression.kind === K.Identifier && node.expression.expression.text === 'process'
      && node.expression.name.kind === K.Identifier && node.expression.name.text === 'getBuiltinModule') {
      // `process.getBuiltinModule('node:sqlite')` loads a built-in without an
      // import statement, so the module graph records it as a value edge too.
      const literal = node.arguments[0];
      if (literal?.kind === K.StringLiteral) builtins.push({ specifier: literal.text, form: 'get-builtin-module', start: node.pos });
    }
    node.forEachChild(visit);
  };
  visit(file);
  return { edges, builtins, ...moduleExports(file), barrel: file.statements.length > 0 && file.statements.every(n => n.kind === K.ExportDeclaration) };
}

/** What a module declares, what it forwards by name, and the modules it forwards as a whole. */
function moduleExports(file) {
  const declared = new Set(), forwards = new Map(), stars = [];
  for (const node of file.statements) {
    if (node.kind === K.ExportDeclaration) {
      const specifier = node.moduleSpecifier?.text, clause = node.exportClause;
      if (!clause) stars.push(specifier);
      else if (clause.kind !== K.NamedExports) forwards.set(clause.name.text, { specifier, name: WHOLE_MODULE });
      else for (const member of clause.elements) {
        if (specifier === undefined) declared.add(member.name.text);
        else forwards.set(member.name.text, { specifier, name: importedName(member) });
      }
    } else if (node.kind === K.ExportAssignment) declared.add('default');
    else if (node.modifiers?.some(modifier => modifier.kind === K.ExportKeyword)) {
      if (node.modifiers.some(modifier => modifier.kind === K.DefaultKeyword)) declared.add('default');
      else if (node.kind === K.VariableStatement) for (const { name } of node.declarationList.declarations) bindingNames(name).forEach(entry => declared.add(entry));
      else declared.add(node.name.text);
    }
  }
  return { declared, forwards, stars };
}

/** One virtual project avoids changing package tsconfigs or depending on dist output. */
export function parseSources(root, files) {
  const config = path.join(root, '.dependency-graph.tsconfig.json').split(path.sep).join('/');
  const api = new API({ cwd: root, fs: {
    readFile: file => file === config ? JSON.stringify({ compilerOptions: { noResolve: true, noLib: true, allowJs: true }, files }) : undefined,
    fileExists: file => file === config ? true : undefined,
  } });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;
    if (!program) throw new Error('TypeScript did not open the dependency graph project');
    return new Map(files.map(file => {
      const ast = program.getSourceFile(file);
      if (!ast) throw new Error(`TypeScript did not parse ${file}`);
      return [file, extractModuleEdges(ast)];
    }));
  } finally { api.close(); }
}

/**
 * The target packages of this repository are the crates of byok-rust, and its `architecture.toml` says
 * which of them may import which. To follow a newer version, copy the whole file and update both values.
 */
export const rustArchitecture = {
  file: 'scripts/architecture/byok-rust-architecture.toml',
  commit: '7b8d53736a5bdd725ce811db6bd07d11d9ae24d6',
  sha256: 'e5a50923d1aae0524ed9a55b5d775f4e381ad46aab927c6a1ca61716917e7c61',
};

/** What TypeScript allows on top of `byok-rust-architecture.toml`. */
export const typescriptDirections = [
  { from: 'cli', to: 'worker', reason: 'The drivers run in the process of the daemon, so the executable creates them. In Rust they are a program of their own.' },
  { from: 'cli', to: 'runtime', reason: 'The executable hands these drivers to the device as implementations of the runtime contract.' },
  { from: 'cli', to: 'wire', reason: 'The commands show what the device returns, and that names types of the wire.' },
  { from: 'wire', to: 'kernel', symbols: ['TenantId', 'isTenantId', 'ByokCoreError', 'CoreErrorCode'],
    reason: 'The tenant and the base error have one definition for every package.' },
];

/** Reads the subset of TOML that `byok-rust-architecture.toml` uses, and refuses the rest. */
export function readArchitecture(text) {
  const crates = new Map();
  let crate;
  for (const line of text.split(/\r?\n/)) {
    if (/^(?:#.*)?$/.test(line)) continue;
    const table = /^\[crates\.byok-([a-z-]+)\]$/.exec(line), pair = /^(status|owns|milestone|internal|external|wasm) = (.+)$/.exec(line);
    if (table) crates.set(table[1], crate = {});
    else if (pair && crate) crate[pair[1]] = JSON.parse(pair[2]);
    else throw new Error(`architecture.toml: unreadable line: ${line}`);
  }
  const directions = new Map([...crates].map(([name, { internal }]) => [name, internal.map(dependency => dependency.replace(/^byok-/, ''))]));
  for (const [name, internal] of directions) for (const dependency of internal) {
    if (!directions.has(dependency)) throw new Error(`architecture.toml: byok-${name} allows the unknown crate byok-${dependency}`);
  }
  return directions;
}

const NON_RUST_ALLOWED = {
  'market-data': [],
  // ADR-059 D5: the watch Worker runs in the end user's account and reads only
  // the watch contract in wire, portable store contracts, and kernel types.
  'watch-worker': ['kernel', 'wire', 'store'],
  conformance: ['kernel', 'wire', 'store', 'host', 'testkit'],
  testkit: ['kernel', 'wire', 'store'],
};

const defaultRepoRoot = path.resolve(import.meta.dirname, '../..');
const allowed = (() => {
  const rust = readArchitecture(readFileSync(path.join(defaultRepoRoot, rustArchitecture.file), 'utf8'));
  const map = Object.fromEntries([...rust.entries()].map(([name, deps]) => [name, [...deps]]));
  for (const { from, to } of typescriptDirections) {
    if (!map[from].includes(to)) map[from].push(to);
  }
  return { ...map, ...NON_RUST_ALLOWED };
})();

export function packageDirection(from, to) {
  return from === to || allowed[from]?.includes(to) === true;
}
export function directoryLayer(pkg, file) {
  const dir = file.split('/')[0];
  if (pkg === 'host') {
    if (dir === 'composition' || file === 'server.ts' || file === 'loopback.ts' || file === 'node.ts' || file === 'embedded.ts') return 5;
    if (file === 'cloud.ts' || dir === 'app') return 4;
    if (['api', 'handlers', 'router', 'runs', 'extensions'].includes(dir)) return 3;
    if (['stores', 'execution-core', 'wakes'].includes(dir)) return 2;
    if (!file.includes('/') || ['auth', 'timeline-fold'].includes(dir)) return 1;
    return 0;
  }
  if (pkg === 'device') {
    if (dir === 'daemon') return 2;
    if (['accounts', 'agent-memory', 'mcp', 'mcp-server'].includes(dir)) return 1;
    return 0;
  }
  return undefined;
}

function isChecksHomeSource(file) {
  const match = /^packages\/([^/]+)\/src\/(.+)$/.exec(file);
  if (!match) return false;
  const [, pkg, rel] = match;
  const entries = packageHomes[pkg]?.checks ?? [];
  return entries.some(entry => entry === '' || rel === entry || (entry.endsWith('/') && rel.startsWith(entry)));
}

/** SCCs identify cycles; baseline each internal edge so an enlarged SCC cannot hide an edge. */
export function cycleEdges(graph) {
  let next = 0;
  const indices = new Map(), low = new Map(), stack = [], active = new Set(), result = [];
  const visit = file => {
    indices.set(file, next); low.set(file, next++); stack.push(file); active.add(file);
    for (const target of graph.get(file) ?? []) {
      if (!indices.has(target)) { visit(target); low.set(file, Math.min(low.get(file), low.get(target))); }
      else if (active.has(target)) low.set(file, Math.min(low.get(file), indices.get(target)));
    }
    if (low.get(file) !== indices.get(file)) return;
    const component = new Set();
    let member;
    do { member = stack.pop(); active.delete(member); component.add(member); } while (member !== file);
    for (const from of component) for (const to of graph.get(from) ?? []) {
      if (component.has(to) && (component.size > 1 || from === to)) result.push([from, to]);
    }
  };
  for (const file of graph.keys()) if (!indices.has(file)) visit(file);
  return result;
}

function resolveSource(file, exists) {
  const stem = file.replace(/\.(?:d\.ts|js|mjs|cjs)$/, '');
  return [file, `${stem}.ts`, `${stem}.tsx`, `${file}/index.ts`, `${file}/index.tsx`].find(exists);
}
const runtimeConditions = ['node', 'import', 'default'];
export const typeConditions = ['types', ...runtimeConditions];
function exportTarget(value, conditions = runtimeConditions) {
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  // Node ESM selects the first matching condition in manifest insertion order.
  for (const [condition, target] of Object.entries(value)) {
    if (!conditions.includes(condition)) continue;
    const resolved = exportTarget(target, conditions);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}
/** Convert native filesystem paths once, before they enter the rule graph. */
export function graphSourcePath(root, file, nativePath = path) {
  return nativePath.relative(root, file).split(nativePath.sep).join('/');
}
export function sourceOwner(file, packages) {
  return [...packages.values()].find(pkg => file.startsWith(`${pkg.root}/src/`));
}
function packageSourcePath(pkg, file) {
  return path.posix.relative(`${pkg.root}/src`, file);
}
export function workspacePackages(root) {
  const packages = new Map();
  for (const dir of readdirSync(path.join(root, 'packages'))) {
    const manifestFile = path.join(root, 'packages', dir, 'package.json');
    if (!existsSync(manifestFile)) continue;
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    packages.set(manifest.name, { dir, manifest, root: graphSourcePath(root, path.dirname(manifestFile)) });
  }
  return packages;
}

const packageName = specifier => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');

/**
 * The source file that a specifier loads, as a repository path that `exists` accepts. Undefined for a
 * module outside the workspace, for vendored code and for a local asset, such as JSON.
 */
export function resolveSpecifier(root, packages, from, specifier, exists, conditions) {
  if (specifier.startsWith('.')) {
    const file = path.posix.join(path.posix.dirname(from), specifier);
    const target = resolveSource(file, exists);
    const outsideGraph = file.includes('/vendor/') || ['', '.js', '.mjs', '.cjs', '.json'].some(ext => existsSync(path.join(root, file + ext)));
    if (!target && !outsideGraph) throw new Error(`${from}: unresolved source ${specifier}`);
    return target;
  }
  const name = packageName(specifier);
  const target = specifier.startsWith('#') ? sourceOwner(from, packages) : packages.get(name);
  if (!target) {
    if (name.startsWith('@byok-sdk/')) throw new Error(`${from}: unknown workspace package ${name}`);
    return undefined;
  }
  const entry = exportTarget(specifier.startsWith('#') ? target.manifest.imports?.[specifier]
    : target.manifest.exports?.[`.${specifier.slice(name.length)}`], conditions);
  const file = entry && resolveSource(path.posix.join(target.root, entry.replace(/^\.\/dist\//, 'src/')), exists);
  if (!file && !entry?.endsWith('.json')) throw new Error(`${from}: unresolved workspace export ${specifier}`);
  return file;
}

export function inspectRepository(root) {
  const packages = workspacePackages(root);
  const files = [...packages.values()].flatMap(p => sourceFiles(path.join(root, p.root, 'src')));
  const sources = new Map([...parseSources(root, files)].map(([file, parsed]) => [graphSourcePath(root, file), parsed]));
  const violations = new Set(), graph = new Map();
  const publicEntries = new Set();
  for (const pkg of packages.values()) for (const value of Object.values(pkg.manifest.exports ?? {})) {
    const entry = exportTarget(value);
    if (entry?.startsWith('./dist/')) {
      const source = resolveSource(path.posix.join(pkg.root, 'src', entry.slice(7)), file => sources.has(file));
      if (source) publicEntries.add(source);
    }
  }
  const owner = file => sourceOwner(file, packages);
  const report = (rule, from, to) => violations.add(`${rule}: ${from} -> ${to}`);
  for (const pkg of packages.values()) {
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(pkg.manifest[field] ?? {})) {
        if (field === 'peerDependencies' && pkg.manifest.peerDependenciesMeta?.[name]?.optional === true) continue;
        const target = packages.get(name);
        if (target && !packageDirection(pkg.dir, target.dir)) report('package', `${pkg.root}/package.json#${field}`, name);
      }
    }
  }
  const hasRuntimeEdge = (pkg, name) => Boolean(
    pkg.manifest.dependencies?.[name]
    || (pkg.manifest.peerDependencies?.[name] && pkg.manifest.peerDependenciesMeta?.[name]?.optional === true),
  );
  for (const [file, parsed] of sources) {
    const pkg = owner(file), from = file;
    const isEmbeddedCheckHarness = pkg.dir === 'bot-collaboration' && isChecksHomeSource(file);
    graph.set(file, new Set());
    for (const edge of parsed.edges) {
      if (edge.kind !== 'value') continue;
      // The rules below are about the public packages; package-directions.mjs also reads private imports.
      if (edge.specifier.startsWith('#')) continue;
      const name = packageName(edge.specifier), targetPackage = packages.get(name);
      if (targetPackage && !isEmbeddedCheckHarness) {
        if (pkg !== targetPackage && !hasRuntimeEdge(pkg, name)) report('manifest', from, name);
        if (!packageDirection(pkg.dir, targetPackage.dir)) report('source-package', from, name);
      }
      const target = resolveSpecifier(root, packages, file, edge.specifier, candidate => sources.has(candidate));
      if (!target) continue;
      graph.get(file).add(target);
      const targetOwner = owner(target);
      if (targetOwner !== pkg && !isEmbeddedCheckHarness) {
        if (!hasRuntimeEdge(pkg, targetOwner.manifest.name)) report('manifest', from, targetOwner.manifest.name);
        if (!packageDirection(pkg.dir, targetOwner.dir)) report('source-package', from, targetOwner.manifest.name);
      }
    }
  }
  // Follow value re-exports when a lower layer imports an entry barrel; an
  // entry's directory must not conceal the layer of its runtime closure.
  const destinations = (file, seen = new Set()) => {
    if (seen.has(file)) return [];
    seen.add(file);
    if (!sources.get(file)?.barrel) return [file];
    return [...graph.get(file) ?? []].flatMap(target => destinations(target, seen));
  };
  for (const [file, targets] of graph) {
    if (publicEntries.has(file) && sources.get(file).barrel) continue;
    const pkg = owner(file);
    const sourceLayer = directoryLayer(pkg.dir, packageSourcePath(pkg, file));
    for (const target of targets) for (const resolved of destinations(target)) {
      if (owner(resolved) !== pkg) continue;
      const targetLayer = directoryLayer(pkg.dir, packageSourcePath(pkg, resolved));
      if (sourceLayer < targetLayer) report('directory', file, resolved);
    }
  }
  const cycleGatedPackages = new Set(['kernel', 'wire', 'platform', 'runtime', 'worker', 'device', 'host', 'bot-collaboration', 'cli']);
  for (const [from, to] of cycleEdges(graph)) {
    if (cycleGatedPackages.has(owner(from).dir)) report('cycle', from, to);
  }
  return [...violations].sort();
}

/**
 * Portable SDK roots that must load on Cloudflare Workers / QuickJS without
 * pulling Node-only modules (`node:sqlite`, `node:async_hooks`, `node:fs`,
 * `node:child_process`, `node:http`, `node:os`, `node:path`).
 */
export const NON_PORTABLE_MODULES = [
  'node:async_hooks', 'node:sqlite', 'node:fs', 'node:fs/promises',
  'node:child_process', 'node:http', 'node:os', 'node:path',
];
const NON_PORTABLE_BARE = new Set(NON_PORTABLE_MODULES.map(name => name.slice('node:'.length)));
const PORTABLE_EXAMPLE_ROOTS = [
  { root: 'packages/kernel/src' },
  { root: 'packages/wire/src' },
  { root: 'packages/runtime/src/provider-profile-entry.ts' },
  { root: 'packages/store/src/index.ts' },
  { root: 'packages/store/src/runtime.ts' },
  { root: 'packages/host/src/index.ts' },
  { root: 'packages/host/src/experimental/saas-host.ts' },
  { root: 'packages/bot-collaboration/src/index.ts' },
  { root: 'packages/bot-collaboration/src/host-kit.ts' },
  { root: 'packages/bot-collaboration/src/rules' },
  { root: 'packages/bot-collaboration/src/testing.ts' },
];

/** Follow value imports from portable SDK roots through workspace exports and report Node-only modules. */
export function inspectExamplePortability(root) {
  const packages = workspacePackages(root), violations = new Set();
  for (const example of PORTABLE_EXAMPLE_ROOTS) {
    const full = path.join(root, example.root);
    if (!existsSync(full)) continue;
    const start = statSync(full).isFile() ? [full] : sourceFiles(full);
    if (start.length === 0) continue;
    const parsed = new Map(), graph = new Map(), denied = new Map();
    let frontier = start;
    while (frontier.length > 0) {
      const batch = frontier.filter(file => !parsed.has(file));
      if (batch.length === 0) break;
      const next = new Set();
      for (const [file, source] of parseSources(root, batch)) {
        parsed.set(file, source);
        const targets = new Set(), modules = new Set();
        for (const edge of source.edges) {
          if (edge.kind !== 'value') continue;
          if (edge.specifier.startsWith('node:') || NON_PORTABLE_BARE.has(edge.specifier)) {
            const canonical = edge.specifier.startsWith('node:') ? edge.specifier : `node:${edge.specifier}`;
            if (NON_PORTABLE_MODULES.includes(canonical)) modules.add(canonical);
            continue;
          }
          if (edge.specifier.startsWith('#')) continue;
          const found = resolveSpecifier(root, packages, graphSourcePath(root, file), edge.specifier, candidate => existsSync(path.join(root, candidate)));
          const target = found && path.join(root, found);
          if (target) {
            targets.add(target);
            if (!parsed.has(target)) next.add(target);
          }
        }
        for (const builtin of source.builtins ?? []) {
          const canonical = builtin.specifier.startsWith('node:') ? builtin.specifier : `node:${builtin.specifier}`;
          if (NON_PORTABLE_MODULES.includes(canonical)) modules.add(canonical);
        }
        graph.set(file, targets);
        denied.set(file, modules);
      }
      frontier = [...next];
    }
    const relative = file => graphSourcePath(root, file);
    for (const file of start) {
      const seen = new Set(), stack = [file];
      while (stack.length > 0) {
        const current = stack.pop();
        if (seen.has(current)) continue;
        seen.add(current);
        for (const module of denied.get(current) ?? []) violations.add(`portability: ${relative(file)} -> ${module}`);
        for (const target of graph.get(current) ?? []) stack.push(target);
      }
    }
  }
  return [...violations].sort();
}

export function compareBaseline(actual, baseline) {
  if (!Array.isArray(baseline) || baseline.some(v => typeof v !== 'string') || new Set(baseline).size !== baseline.length) {
    throw new Error('dependency baseline must be an array of unique violation identities');
  }
  const current = new Set(actual), recorded = new Set(baseline);
  return [
    ...actual.filter(v => !recorded.has(v)).map(v => `new ${v}`),
    ...baseline.filter(v => !current.has(v)).map(v => `stale baseline (remove): ${v}`),
  ];
}
export function compareBaselineHistory(baseline, previous) {
  compareBaseline([], baseline); compareBaseline([], previous);
  const allowed = new Set(previous);
  return baseline.filter(edge => !allowed.has(edge)).map(edge => `baseline must shrink: ${edge}`);
}

/** A CI run may not record more than the base commit did, as `compare` reads that. A base without `checker` has no record to compare. */
export function compareBaselineWithBase(root, baseline, name, checker, compare = compareBaselineHistory) {
  const base = process.env.CI_BASE;
  if (!base) return [];
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('CI_BASE must be an exact commit');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('cat-file', '-e', `${base}^{commit}`);
  const tracked = file => git('ls-tree', '--name-only', base, '--', file) !== '';
  if (tracked(name)) return compare(baseline, JSON.parse(git('show', `${base}:${name}`)));
  return tracked(checker) ? compare(baseline, []) : [];
}

export function readBaseline(root, name) {
  const file = path.join(root, name);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
}

export function checkDependencyDirection(root) {
  const name = 'scripts/architecture/dependency-baseline.json';
  const baseline = readBaseline(root, name);
  return [
    ...compareBaseline(inspectRepository(root), baseline),
    ...inspectExamplePortability(root),
    ...compareBaselineWithBase(root, baseline, name, 'scripts/architecture/dependency-graph.mjs'),
  ];
}
