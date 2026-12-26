import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  WHOLE_MODULE, SIDE_EFFECT, sourceFiles, parseSources, workspacePackages, resolveSpecifier, graphSourcePath,
  typeConditions, compareBaseline, compareBaselineWithBase, readBaseline,
  rustArchitecture, typescriptDirections, readArchitecture,
} from './dependency-graph.mjs';
import { homes as sourceHomes } from './package-homes.mjs';

export { rustArchitecture, readArchitecture };

/**
 * Homes that are no target package. They may import everything, and no target package may import them.
 * `entry` is a public entry that re-exports files of several packages: an import through it counts as one of
 * the file behind it. `product` holds the plugins and what leaves the SDK. `checks` is not published.
 */
const outside = ['entry', 'product', 'checks'];

export const baselineFile = 'scripts/architecture/package-directions-baseline.json';

/** The home of a path. The longest entry wins, so a file can differ from its directory. */
function readHomes(homes, directions) {
  const paths = new Map();
  for (const [pkg, groups] of Object.entries(homes)) for (const [home, entries] of Object.entries(groups)) for (const entry of entries) {
    const file = `packages/${pkg}/src/${entry}`;
    if (!directions.has(home) && !outside.includes(home)) throw new Error(`package-homes.mjs: ${file} has the unknown home ${home}`);
    if (paths.has(file)) throw new Error(`package-homes.mjs: ${file} has two homes`);
    paths.set(file, home);
  }
  const homeOf = file => {
    if (paths.has(file)) return paths.get(file);
    for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
      const home = paths.get(file.slice(0, end + 1));
      if (home) return home;
    }
    return undefined;
  };
  return { homeOf, paths };
}

// Tests may import everything, as the `[dev-dependencies]` of a crate may.
const isSource = file => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && !/\.(?:test|spec)\.[^.]+$/.test(file) && !file.split(path.sep).includes('fixtures');

const identity = ({ from, to, kind, symbol }) => `${from} -> ${to}: ${kind} ${symbol}`;

/** Every import against the target directions, one for each symbol, and the files without a home. */
export function inspectPackageDirections(root, homes = sourceHomes) {
  const directions = readArchitecture(readFileSync(path.join(root, rustArchitecture.file), 'utf8'));
  const { homeOf, paths } = readHomes(homes, directions);
  const packages = workspacePackages(root);
  const files = [...packages.values()].flatMap(pkg => sourceFiles(path.join(root, pkg.root, 'src'), isSource));
  const sources = new Map([...parseSources(root, files)].map(([file, parsed]) => [graphSourcePath(root, file), parsed]));

  const resolve = (from, specifier, kind) => {
    const target = resolveSpecifier(root, packages, from, specifier, file => sources.has(file), kind === 'type' ? typeConditions : undefined);
    // The types of a JavaScript file are in the declaration next to it.
    const declaration = target?.replace(/\.([cm]?)js$/, '.d.$1ts');
    return kind === 'type' && sources.has(declaration) ? declaration : target;
  };
  const provides = (file, name, kind, seen) => {
    const source = sources.get(file);
    const key = `${file}\0${name}`;
    if (!source || seen.has(key)) return false;
    seen.add(key);
    return source.declared.has(name) || source.forwards.has(name)
      || source.stars.some(star => provides(resolve(file, star, kind), name, kind, seen));
  };
  /** A module that only re-exports is no destination: this follows a symbol to the last module of the workspace behind it. */
  const origin = (file, name, kind, seen = new Set()) => {
    const source = sources.get(file);
    const key = `${file}\0${name}`;
    if (!source?.barrel || name === WHOLE_MODULE || name === SIDE_EFFECT || seen.has(key)) return { file, name };
    seen.add(key);
    const forward = source.forwards.get(name);
    if (forward) {
      const target = resolve(file, forward.specifier, kind);
      return target ? origin(target, forward.name, kind, seen) : { file, name };
    }
    const target = source.stars.map(star => resolve(file, star, kind)).find(star => provides(star, name, kind, new Set(seen)));
    if (!target) throw new Error(`${file}: does not export ${name}`);
    return origin(target, name, kind, seen);
  };
  const allowed = (from, to, symbol) => from === to || outside.includes(from) || directions.get(from).includes(to)
    || typescriptDirections.some(rule => rule.from === from && rule.to === to && (rule.symbols?.includes(symbol) ?? true));

  const violations = new Map();
  for (const [from, { edges }] of sources) for (const { specifier, symbols } of edges) for (const { name: symbol, kind } of symbols) {
    const target = resolve(from, specifier, kind);
    if (!target) continue;
    const { file: to, name: resolved } = origin(target, symbol, kind);
    const fromHome = homeOf(from), toHome = homeOf(to);
    if (fromHome === undefined || toHome === undefined || allowed(fromHome, toHome, resolved)) continue;
    const violation = { from, to, kind, symbol: resolved, fromHome, toHome };
    violations.set(identity(violation), violation);
  }
  const unused = [...paths.keys()].filter(entry => ![...sources.keys()].some(file => file === entry || (entry.endsWith('/') && file.startsWith(entry))));
  const homeless = [...sources.keys()].filter(file => homeOf(file) === undefined);
  return { homeless, violations: new Map([...violations].sort(([a], [b]) => a < b ? -1 : 1)), unused };
}

/**
 * Files move and get new names while the packages are separated, and each such entry is a new one. So the
 * base commit limits how many there are, not which.
 */
function compareBaselineSize(baseline, previous) {
  if (baseline.length <= previous.length) return [];
  const known = new Set(previous);
  return [`${baselineFile}: grew from ${previous.length} to ${baseline.length} entries`,
    ...baseline.filter(entry => !known.has(entry)).map(entry => `not in the base commit: ${entry}`)];
}

const homelessError = file => `${file}: belongs to no target package; add it to scripts/architecture/package-homes.mjs`;

export function checkPackageDirections(root, homes) {
  // A checkout on Windows can give the file other line ends.
  const text = readFileSync(path.join(root, rustArchitecture.file), 'utf8').replaceAll('\r\n', '\n');
  const digest = createHash('sha256').update(text).digest('hex');
  if (digest !== rustArchitecture.sha256) return [`${rustArchitecture.file}: is not the file of byok-rust ${rustArchitecture.commit}`];
  const { homeless, violations } = inspectPackageDirections(root, homes);
  const baseline = readBaseline(root, baselineFile);
  return [
    ...homeless.map(homelessError),
    ...compareBaseline([...violations.keys()], baseline).map(error => {
      const violation = violations.get(error.replace(/^new /, ''));
      return violation ? `${violation.fromHome} must not import ${violation.toHome}: ${error}` : error;
    }),
    ...compareBaselineWithBase(root, baseline, baselineFile, 'scripts/architecture/package-directions.mjs', compareBaselineSize),
  ];
}

/** `--write` records the baseline again and prints what is left for each pair of packages. */
if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, '../..');
  if (process.argv.includes('--write')) {
    const { homeless, violations, unused } = inspectPackageDirections(root);
    if (homeless.length > 0) throw new Error(homeless.map(homelessError).join('\n'));
    writeFileSync(path.join(root, baselineFile), `${JSON.stringify([...violations.keys()], null, 2)}\n`);
    const pairs = Map.groupBy(violations.values(), ({ fromHome, toHome }) => `${fromHome} -> ${toHome}`);
    for (const [pair, entries] of [...pairs].sort((a, b) => b[1].length - a[1].length)) {
      console.log(`${pair}: ${new Set(entries.map(({ from, to }) => `${from} ${to}`)).size} pairs of files, ${entries.length} symbols`);
    }
    if (unused.length > 0) console.log(`package-homes.mjs has entries without a source: ${unused.join(', ')}`);
  } else {
    const errors = checkPackageDirections(root);
    for (const error of errors) console.error(error);
    if (errors.length > 0) process.exitCode = 1;
  }
}
