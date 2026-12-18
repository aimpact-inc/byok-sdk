import { existsSync, globSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import { tokenizer } from 'acorn';
import { build } from 'esbuild';
import path from 'node:path';
import { normalizedModuleBytes, scanModule } from './module-scan.mjs';
import { publicPackages } from '../public-packages.mjs';
export { publicPackages } from '../public-packages.mjs';

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const posix = value => value.split(path.sep).join('/');
const sorted = values => [...new Set(values)].sort();
const inside = (directory, file) => file === directory || file.startsWith(directory + path.sep);
const packageName = specifier => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
const exactPackageName = /^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/;
const runtimeFields = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const START = '<!-- BEGIN generated: api-surface/entries.json -->';
const END = '<!-- END generated: api-surface/entries.json -->';

// Every conditional leaf remains visible in coverage. No guessed default
// target and no handwritten list of subpaths is used by either consumer.
function leaves(value, conditions = []) {
  if (typeof value === 'string') return [{ target: value, conditions }];
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('entry targets must be strings or conditional maps');
  return Object.entries(value).flatMap(([condition, target]) => leaves(target, [...conditions, condition]));
}

export function manifestEntries(root) {
  const entries = [];
  for (const pkg of publicPackages(root)) {
    const add = (kind, specifier, value) => {
      const targets = leaves(value), types = targets.filter(item => item.conditions.includes('types'));
      const runtime = targets.filter(item => !item.conditions.includes('types'));
      for (const item of runtime) {
        if (!item.target.startsWith('./')) throw new Error(`${pkg.manifest.name} ${specifier}: target must be package-relative`);
        const base = kind === 'bin' ? `bin:${specifier}` : kind === 'imports' ? `${pkg.manifest.name}${specifier}`
          : pkg.manifest.name + (specifier === '.' ? '' : specifier.slice(1));
        const id = runtime.length === 1 ? base : `${base}[${item.conditions.join('.')}]`;
        const target = path.resolve(pkg.directory, item.target);
        if (!inside(pkg.directory, target)) throw new Error(`${id}: target leaves package`);
        entries.push({ id, kind, specifier, pkg, target, conditions: item.conditions,
          types: sorted(types.map(item => posix(path.relative(root, path.resolve(pkg.directory, item.target))))) });
      }
      if (!runtime.length) throw new Error(`${pkg.manifest.name} ${specifier}: no runtime target`);
    };
    const exports = pkg.manifest.exports;
    if (typeof exports === 'string' || (exports && Object.keys(exports).every(key => !key.startsWith('.')))) add('exports', '.', exports);
    else for (const [specifier, value] of Object.entries(exports ?? {})) add('exports', specifier, value);
    const bins = typeof pkg.manifest.bin === 'string' ? { [packageName(pkg.manifest.name).split('/').at(-1)]: pkg.manifest.bin } : pkg.manifest.bin;
    for (const [specifier, value] of Object.entries(bins ?? {})) add('bin', specifier, value);
    for (const [specifier, value] of Object.entries(pkg.manifest.imports ?? {})) add('imports', specifier, value);
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}

// Project validated facts into the Node release-smoke consumer.
// A platform-specific entry needs a reviewed smoke before it can be released.
export async function runtimeSmokeImports(root) {
  root = realpathSync(root);
  const contract = readJson(path.join(root, 'api-surface', 'entries.json'));
  const imports = new Set(), entries = manifestEntries(root), exports = [];
  for (const entry of entries) {
    if (entry.kind === 'bin') continue;
    if (entry.conditions.some(condition => !['node', 'import', 'require', 'default'].includes(condition))) {
      throw new Error(`${entry.id}: non-Node ${entry.kind === 'exports' ? 'export' : 'imports'} conditions require a reviewed runtime smoke`);
    }
    if (entry.kind !== 'exports' || path.extname(entry.target) === '.json') continue;
    const facts = contract[entry.id]?.facts;
    if (facts?.target !== posix(path.relative(root, entry.target))
      || ['bareImports', 'lazyImports'].some(field => !Array.isArray(facts[field])
        || facts[field].some(specifier => typeof specifier !== 'string'))) throw new Error(`${entry.id}: validated entry facts are required for runtime smoke`);
    exports.push(entry);
    imports.add(entry.pkg.manifest.name + (entry.specifier === '.' ? '' : entry.specifier.slice(1)));
  }
  const boundaries = new Map();
  const boundaryKey = (importer, specifier) => JSON.stringify([importer, specifier]);
  let metafile;
  for (;;) {
    try {
      ({ metafile } = await build({
        absWorkingDir: root, entryPoints: sorted(exports.map(entry => entry.target)),
        bundle: true, write: false, outdir: '.workerd-probe', metafile: true,
        platform: 'neutral', conditions: ['workerd'], mainFields: ['module', 'main'],
        format: 'esm', treeShaking: false, logLevel: 'silent',
        external: [...builtinModules, 'node:*', 'cloudflare:*'],
        plugins: [{ name: 'workerd-boundaries', setup(builder) {
          builder.onResolve({ filter: /.*/ }, args => {
            const importer = posix(path.relative(root, args.importer));
            if (boundaries.has(boundaryKey(importer, args.path))) return { path: args.path, external: true };
          });
        } }],
      }));
      break;
    } catch (error) {
      // The full build diagnostics retain condition provenance; build.resolve
      // drops these notes. Retry only newly classified importer/specifier edges.
      const classified = (error.errors ?? []).map(diagnostic => {
        const conditions = diagnostic.notes.find(note => note.text.startsWith('None of the conditions in the package definition'));
        const specifier = diagnostic.text.match(/^Could not resolve (".*")$/)?.[1];
        const location = diagnostic.location;
        if (!location) return null;
        if (diagnostic.text.startsWith('No loader is configured for ".node" files:')) {
          const literal = location.lineText.slice(location.column, location.column + location.length);
          return { importer: location.file, specifier: scanModule(`import ${literal}`).imports[0].specifier, kind: 'native boundary' };
        }
        if (!conditions || !specifier) return null;
        return { importer: location.file, specifier: JSON.parse(specifier),
          kind: 'unmatched condition boundary',
          conditions: JSON.parse(`[${conditions.text.match(/package definition \(([^)]*)\)/)[1]}]`) };
      });
      if (!classified.length || classified.some(boundary => !boundary
        || boundaries.has(boundaryKey(boundary.importer, boundary.specifier)))) throw error;
      for (const boundary of classified) boundaries.set(boundaryKey(boundary.importer, boundary.specifier), boundary);
    }
  }
  // esbuild leaves unresolved guarded require() edges external. Only absent
  // bare packages are optional; relative, absolute and #imports targets belong
  // to the package's own graph and must resolve even inside try/catch.
  for (const [importer, input] of Object.entries(metafile.inputs)) {
    for (const edge of input.imports) {
      if (!edge.external || isBuiltin(edge.path) || edge.path.startsWith('cloudflare:')
        || boundaries.has(boundaryKey(importer, edge.path))) continue;
      if (edge.path.startsWith('.') || edge.path.startsWith('#') || path.isAbsolute(edge.path)) throw new Error(`${importer}: missing module ${edge.path}`);
      let directory = path.dirname(path.resolve(root, importer));
      for (;;) {
        if (existsSync(path.join(directory, 'node_modules', packageName(edge.path)))) {
          throw new Error(`${importer}: installed package has an unresolved target ${edge.path}`);
        }
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
      const boundary = { importer, specifier: edge.path, kind: 'optional package boundary' };
      boundaries.set(boundaryKey(importer, edge.path), boundary);
    }
  }
  const workspaces = globSync(readJson(path.join(root, 'package.json')).workspaces, { cwd: root })
    .filter(directory => existsSync(path.join(root, directory, 'package.json')))
    .map(directory => realpathSync(path.join(root, directory)));
  const thirdPartyCloudflare = new Map();
  for (const entry of exports) {
    const seen = new Set();
    function visit(file, trail = [entry.id]) {
      if (seen.has(file)) return;
      seen.add(file);
      for (const edge of metafile.inputs[file]?.imports ?? []) {
        if (edge.path.startsWith('cloudflare:')) {
          const location = realpathSync(path.resolve(root, file));
          const owned = workspaces.some(workspace => inside(workspace, location)
            && !path.relative(workspace, location).split(path.sep).includes('node_modules'));
          const via = [...trail, file, edge.path];
          if (owned) throw new Error(`${entry.id}: Cloudflare entry requires a reviewed runtime smoke; ${via.join(' -> ')}`);
          thirdPartyCloudflare.set(boundaryKey(file, edge.path), { importer: file, specifier: edge.path, via });
        }
        if (!edge.external) visit(edge.path, [...trail, file]);
      }
    }
    visit(posix(path.relative(root, realpathSync(entry.target))));
  }
  const workerdBoundaries = [...boundaries.values()].sort((a, b) => a.importer.localeCompare(b.importer) || a.specifier.localeCompare(b.specifier));
  for (const boundary of workerdBoundaries) console.log(`[runtime-smoke] ${boundary.kind}${boundary.conditions ? ` (declared conditions: ${boundary.conditions.join(', ')})` : ''}: ${boundary.importer} -> ${boundary.specifier}`);
  const thirdPartyCloudflareImports = [...thirdPartyCloudflare.values()];
  for (const reference of thirdPartyCloudflareImports) console.log(`[runtime-smoke] third-party Cloudflare reference: ${reference.via.join(' -> ')}`);
  return { node: sorted(imports), workerdBoundaries, thirdPartyCloudflareImports };
}

function selectTarget(value, conditions) {
  if (value === null) throw new Error('blocked export target');
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unsupported export target');
  for (const [condition, target] of Object.entries(value)) {
    if (condition === 'default' || conditions.has(condition)) {
      const selected = selectTarget(target, conditions);
      if (selected !== undefined) return selected;
    }
  }
  return undefined;
}

function mappedTarget(map, key, conditions) {
  if (typeof map === 'string') return key === '.' ? map : undefined;
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('unsupported exports/imports map');
  if (Object.keys(map).every(key => !key.startsWith('.') && !key.startsWith('#'))) return key === '.' ? selectTarget(map, conditions) : undefined;
  if (Object.hasOwn(map, key)) return selectTarget(map[key], conditions);
  const patterns = Object.keys(map).filter(pattern => pattern.includes('*')).sort((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length);
  for (const pattern of patterns) {
    const [prefix, suffix] = pattern.split('*');
    if (key.startsWith(prefix) && key.endsWith(suffix) && key.length >= prefix.length + suffix.length) {
      return selectTarget(map[pattern], conditions)?.replaceAll('*', key.slice(prefix.length, key.length - suffix.length));
    }
  }
  return undefined;
}

// The portable walker has a separate cache: a module visited via an ordinary
// Node entry must still be checked when reached via a portable entry.
export function createWalker(root, { portableQuickJS } = {}) {
  const workspace = new Map(publicPackages(root).map(pkg => [pkg.manifest.name, pkg]));
  const tokenCache = new Map(), packageCache = new Map(), closureCache = new Map();
  function installedPackage(from, name) {
    if (from.manifest.name === name) return from;
    let directory = from.directory;
    for (;;) {
      const candidate = path.join(directory, 'node_modules', name);
      if (existsSync(path.join(candidate, 'package.json'))) {
        const real = realpathSync(candidate);
        if (!packageCache.has(real)) packageCache.set(real, { directory: real, manifest: readJson(path.join(real, 'package.json')), workspace: false });
        return packageCache.get(real);
      }
      const parent = path.dirname(directory);
      if (parent === directory) {
        if (Object.hasOwn(from.manifest.optionalDependencies ?? {}, name) || from.manifest.peerDependenciesMeta?.[name]?.optional === true) return null;
        if (!from.workspace) return { unavailablePackage: name };
        throw new Error(`cannot resolve installed package ${name} from ${from.manifest.name}`);
      }
      directory = parent;
    }
  }
  function fileAt(base, pkg) {
    const file = [base, base + '.js', base + '.mjs', base + '.cjs', base + '.json', path.join(base, 'index.js')]
      .find(file => existsSync(file) && statSync(file).isFile());
    if (!file) throw new Error(`missing module ${posix(path.relative(root, base))}`);
    const real = realpathSync(file);
    const boundary = pkg.workspace && real !== realpathSync(path.join(pkg.directory, 'package.json')) ? path.join(pkg.directory, 'dist') : pkg.directory;
    if (!inside(realpathSync(boundary), real)) throw new Error(`${posix(path.relative(root, file))}: module leaves ${pkg.workspace ? 'dist' : 'package'}`);
    return real;
  }
  function resolve(fromFile, from, edge) {
    const specifier = edge.specifier;
    if (isBuiltin(specifier) || specifier === 'cloudflare:workers') return null;
    if (specifier.startsWith('.')) return { pkg: from, file: fileAt(path.resolve(path.dirname(fromFile), specifier), from) };
    const conditions = new Set(['node', edge.require ? 'require' : 'import']);
    if (specifier.startsWith('#')) {
      const target = mappedTarget(from.manifest.imports, specifier, conditions);
      if (target === undefined) throw new Error(`${from.manifest.name}: unresolvable imports entry ${specifier}`);
      return target.startsWith('./') ? { pkg: from, file: fileAt(path.resolve(from.directory, target), from) }
        : resolve(fromFile, from, { ...edge, specifier: target });
    }
    const name = packageName(specifier);
    if (from.workspace && name !== from.manifest.name && !runtimeFields.some(field => Object.hasOwn(from.manifest[field] ?? {}, name))) {
      throw new Error(`${from.manifest.name}: undeclared runtime dependency ${specifier}`);
    }
    const pkg = workspace.get(name) ?? installedPackage(from, name);
    // Optional absence is an explicit fact, never evidence of safety. Strict
    // policies below reject closures whose optional source cannot be examined.
    if (pkg === null) return { unavailableOptional: specifier };
    if (pkg.unavailablePackage) return { opaqueImport: specifier };
    const subpath = specifier === name ? '.' : '.' + specifier.slice(name.length);
    const target = pkg.manifest.exports !== undefined ? mappedTarget(pkg.manifest.exports, subpath, conditions)
      : subpath === '.' ? (pkg.manifest.main ?? './index.js') : subpath;
    if (target === undefined) throw new Error(`${from.manifest.name}: unexported specifier ${specifier}`);
    if (typeof target !== 'string' || path.isAbsolute(target) || (pkg.manifest.exports !== undefined && !target.startsWith('./'))) {
      throw new Error(`${specifier}: invalid package export target`);
    }
    return { pkg, file: fileAt(path.resolve(pkg.directory, target), pkg) };
  }
  return entry => {
    if (closureCache.has(entry.target)) return closureCache.get(entry.target);
    const seen = new Set(), bare = [], lazy = [], third = [], unavailableOptional = [], opaqueImports = [], builtins = { workspace: [], thirdParty: [] }, codegen = [];
    let rawBytes = 0, normalizedBytes = 0;
    function visit(file, pkg) {
      if (seen.has(file)) return;
      seen.add(file);
      if (pkg.workspace) rawBytes += statSync(file).size;
      else third.push(pkg.manifest.name);
      if (file.endsWith('.json')) {
        if (pkg.workspace) normalizedBytes += statSync(file).size;
        return;
      }
      if (path.extname(file) && !/\.(?:js|mjs|cjs)$/.test(file)) throw new Error(`unsupported runtime module ${file}`);
      if (!tokenCache.has(file)) {
        let type = pkg.manifest.type;
        for (let directory = path.dirname(file); directory !== pkg.directory && inside(pkg.directory, directory); directory = path.dirname(directory)) {
          const manifest = path.join(directory, 'package.json');
          if (existsSync(manifest)) { type = readJson(manifest).type; break; }
        }
        const sourceType = file.endsWith('.mjs') || type === 'module' ? 'module' : file.endsWith('.cjs') || type === 'commonjs' ? 'script' : 'auto';
        try {
          const source = readFileSync(file, 'utf8');
          const { program, ...scan } = scanModule(source, { sourceType });
          if (portableQuickJS && pkg.workspace) {
            // Lazy edges normally stop at the closure boundary. None of these
            // entries need them, so reject them rather than miss a Node module.
            if (scan.lazyImports.length || scan.codegen.some(hit => hit.rule.startsWith('opaque '))) {
              throw new Error('portable QuickJS imports must be static');
            }
            for (const { specifier } of scan.imports) {
              if (specifier.startsWith('@byok-sdk/') && !portableQuickJS[specifier]?.policy.portableQuickJS) {
                throw new Error(`not a portable QuickJS entry: ${specifier}`);
              }
            }
            // Acorn decodes escapes and ignores comments. Also cover bracket
            // access and process.getBuiltinModule('node:sqlite').
            for (const { type, value } of tokenizer(source, { ecmaVersion: 'latest', sourceType })) {
              if ((type.label === 'name' || type.label === 'string') &&
                  (value === 'Buffer' || value === 'structuredClone' || value.startsWith('node:'))) {
                throw new Error(`unsupported in portable QuickJS: ${value}`);
              }
            }
          }
          if (pkg.workspace) scan.normalizedBytes = normalizedModuleBytes(source, program);
          tokenCache.set(file, scan);
        } catch (error) { throw new Error(`${file}: ${error.message}`); }
      }
      const scan = tokenCache.get(file);
      if (pkg.workspace) normalizedBytes += scan.normalizedBytes;
      const display = pkg.workspace ? posix(path.relative(root, file)) : `${pkg.manifest.name}/${posix(path.relative(pkg.directory, file))}`;
      for (const hit of scan.codegen) codegen.push({ file: display, ...hit });
      for (const edge of scan.lazyImports) {
        if (pkg.workspace) lazy.push(edge.specifier);
        if (isBuiltin(edge.specifier)) builtins[pkg.workspace ? 'workspace' : 'thirdParty'].push(edge.specifier);
        // Validate literal workspace lazy edges without counting their bytes.
        if (pkg.workspace && (edge.specifier.startsWith('.') || edge.specifier.startsWith('#') || edge.specifier.startsWith('@byok-sdk/'))) {
          const target = resolve(file, pkg, edge);
          if (target?.unavailableOptional) unavailableOptional.push(target.unavailableOptional);
        }
      }
      for (const edge of scan.imports) {
        if (pkg.workspace && !edge.specifier.startsWith('.')) bare.push(edge.specifier);
        if (isBuiltin(edge.specifier)) builtins[pkg.workspace ? 'workspace' : 'thirdParty'].push(edge.specifier);
        const resolved = resolve(file, pkg, edge);
        if (resolved?.unavailableOptional) {
          unavailableOptional.push(resolved.unavailableOptional);
          third.push(packageName(resolved.unavailableOptional));
        } else if (resolved?.opaqueImport) {
          third.push(packageName(resolved.opaqueImport));
          opaqueImports.push(`${display}: ${resolved.opaqueImport}`);
          codegen.push({ file: display, line: 0, rule: `unresolved external dependency ${resolved.opaqueImport}` });
        }
        else if (resolved) visit(resolved.file, resolved.pkg);
      }
    }
    visit(fileAt(entry.target, entry.pkg), entry.pkg);
    const result = { rawBytes, normalizedBytes, bareImports: sorted(bare), lazyImports: sorted(lazy), thirdParty: sorted(third), unavailableOptional: sorted(unavailableOptional), opaqueImports: sorted(opaqueImports),
      nodeBuiltins: { workspace: sorted(builtins.workspace), thirdParty: sorted(builtins.thirdParty) }, codegen: codegen.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule)) };
    closureCache.set(entry.target, result);
    return result;
  };
}

export function renderEntryTable(contract) {
  const escape = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
  const rows = Object.entries(contract).map(([id, record]) => `| \`${escape(id)}\` | ${escape(record.policy.purpose)} | ${record.facts.thirdParty.map(name => `\`${name}\``).join(', ') || '—'} | ${record.policy.zod ? 'allowed' : 'forbidden'} | ${record.policy.budgetBytes} B |`);
  return `${START}\n\nWorkspace static closure budgets exclude third-party bytes, sourcemaps and literal lazy imports.\nBudgets use normalized bytes: private top-level binding decimal suffixes cost one byte; all other source bytes are preserved. The check also reports raw bytes.\nThird-party dependencies and code-generation evidence follow static dependency edges; these are build facts, not a CSP sandbox guarantee.\n\n| Import / command | Purpose | Third-party dependencies | Zod | Normalized budget |\n| --- | --- | --- | --- | ---: |\n${rows.join('\n')}\n\n${END}`;
}

// Authored policy for the device-side entry. The release checker writes its measured facts and the README table.
const marketDataPolicies = {
  '@byok-sdk/market-data': {
    purpose: 'Device-local market data tools and validated finance snapshots',
    budgetBytes: 32768, zod: true, codegen: true,
    nodeBuiltins: { workspace: false, thirdParty: false },
    thirdParty: ['@aimpact-inc/fin-ui-spec', 'stock-sdk', 'zod'],
  },
  '@byok-sdk/market-data/package.json': {
    purpose: 'Package version metadata', budgetBytes: 2048, zod: false, codegen: false,
    nodeBuiltins: { workspace: false, thirdParty: false },
    thirdParty: [],
  },
};

export function checkEntryClosure(root, { update = false, calibrateReleaseBudgets = false } = {}) {
  if (calibrateReleaseBudgets && !update) throw new Error('Release budget calibration requires update mode');
  const file = path.join(root, 'api-surface', 'entries.json');
  if (!existsSync(file)) throw new Error('api-surface/entries.json is missing; author entry policies before --update');
  const contract = readJson(file), entries = manifestEntries(root), walk = createWalker(root), failures = [], measured = [], updated = {};
  const walkPortable = createWalker(root, { portableQuickJS: contract });
  const ids = new Set(entries.map(entry => entry.id));
  for (const id of Object.keys(contract)) if (!ids.has(id)) failures.push(`${id}: orphan entry policy`);
  for (const entry of entries) {
    try {
      const record = contract[entry.id];
      const authoredPolicy = marketDataPolicies[entry.id];
      if (!record && !authoredPolicy) throw new Error('missing entry policy; --update cannot create or infer policy');
      const policy = authoredPolicy ?? record.policy;
      if (!policy || typeof policy.purpose !== 'string' || !policy.purpose.trim()
        || !Number.isSafeInteger(policy.budgetBytes) || policy.budgetBytes < 0
        || !Array.isArray(policy.thirdParty) || policy.thirdParty.some(name => typeof name !== 'string' || !exactPackageName.test(name))
        || new Set(policy.thirdParty).size !== policy.thirdParty.length
        || ['zod', 'codegen'].some(key => typeof policy[key] !== 'boolean')
        || !policy.nodeBuiltins || ['workspace', 'thirdParty'].some(key => typeof policy.nodeBuiltins[key] !== 'boolean')
        || (policy.nodeBuiltins.forbidden !== undefined && (!Array.isArray(policy.nodeBuiltins.forbidden)
          || policy.nodeBuiltins.forbidden.some(name => typeof name !== 'string' || !isBuiltin(name))))) throw new Error('invalid entry policy');
      for (const type of entry.types) {
        const target = path.resolve(root, type);
        if (!inside(path.join(entry.pkg.directory, 'dist'), target) || !existsSync(target)) throw new Error(`missing or escaped declaration target ${type}`);
      }
      if (policy.portableQuickJS !== undefined && (typeof policy.portableQuickJS !== 'boolean'
        || policy.portableQuickJS && (policy.nodeBuiltins.workspace || policy.nodeBuiltins.thirdParty))) {
        throw new Error('portable QuickJS entries must forbid Node builtins');
      }
      const result = policy.portableQuickJS ? walkPortable(entry) : walk(entry);
      const budgetBytes = calibrateReleaseBudgets && !authoredPolicy ? result.normalizedBytes + Math.ceil(result.normalizedBytes / 10) : policy.budgetBytes;
      measured.push({ id: entry.id, rawBytes: result.rawBytes, normalizedBytes: result.normalizedBytes, budgetBytes });
      const via = result.bareImports.join(', ');
      if (!policy.zod && [...result.thirdParty, ...result.unavailableOptional.map(packageName)].includes('zod')) throw new Error(`zod is forbidden; specifiers: ${via}`);
      if ((result.unavailableOptional.length || result.opaqueImports.length) && (!policy.codegen || !policy.nodeBuiltins.thirdParty)) throw new Error(`strict policy cannot prove optional dependency safety: ${[...result.unavailableOptional, ...result.opaqueImports].join(', ')}`);
      if (!policy.codegen && result.codegen.length) throw new Error(`code generation is forbidden: ${JSON.stringify(result.codegen.slice(0, 3))}; specifiers: ${via}`);
      for (const layer of ['workspace', 'thirdParty']) {
        if (!policy.nodeBuiltins[layer] && result.nodeBuiltins[layer].length) throw new Error(`Node builtins are forbidden in ${layer}: ${result.nodeBuiltins[layer].join(', ')}`);
        const forbidden = new Set((policy.nodeBuiltins.forbidden ?? []).map(name => name.replace(/^node:/, '')));
        const denied = result.nodeBuiltins[layer].filter(name => forbidden.has(name.replace(/^node:/, '')));
        if (denied.length) throw new Error(`Node builtins are forbidden in ${layer}: ${denied.join(', ')}`);
      }
      const unapproved = result.thirdParty.filter(name => !policy.thirdParty.includes(name));
      if (unapproved.length) throw new Error(`third-party packages absent from policy.thirdParty: ${unapproved.join(', ')}; specifiers: ${via}`);
      if (result.normalizedBytes > budgetBytes) throw new Error(`closure ${result.normalizedBytes} normalized bytes exceeds budget ${budgetBytes} (${result.rawBytes} raw bytes)`);
      const { rawBytes: _rawBytes, normalizedBytes: _normalizedBytes, ...facts } = result;
      const next = { kind: entry.kind, policy: { ...policy, budgetBytes }, facts: { target: posix(path.relative(root, entry.target)), conditions: entry.conditions, types: entry.types, ...facts } };
      updated[entry.id] = next;
      if (!update && JSON.stringify(record) !== JSON.stringify(next)) throw new Error('entry facts drifted; review then run check:api-surface -- --update');
    } catch (error) { failures.push(`${entry.id}: ${error.message}`); }
  }
  if (failures.length) return { failures, measured };
  const surfaceDocFile = path.join(root, 'docs', 'api-surface.md'), surfaceDoc = readFileSync(surfaceDocFile, 'utf8');
  const start = surfaceDoc.indexOf(START), end = surfaceDoc.indexOf(END);
  if (start < 0 || end < start || surfaceDoc.indexOf(START, start + START.length) >= 0 || surfaceDoc.indexOf(END, end + END.length) >= 0) {
    return { failures: ['docs/api-surface.md: exactly one generated entries table region is required'], measured };
  }
  const table = renderEntryTable(updated);
  const nextSurfaceDoc = surfaceDoc.slice(0, start) + table + surfaceDoc.slice(end + END.length);
  if (!update && nextSurfaceDoc !== surfaceDoc) failures.push('docs/api-surface.md: entry dependency table drifted from entries.json');
  if (update) {
    writeFileSync(file, JSON.stringify(updated, null, 2) + '\n');
    writeFileSync(surfaceDocFile, nextSurfaceDoc);
  }
  return { failures, measured };
}
