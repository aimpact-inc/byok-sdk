// The license gate of the packaged app (#1499 3.1): every third-party npm package the app
// ships declares a permissive license. What ships is every package esbuild
// bundled into the Host, every package already built into one of those inputs,
// and every package copied into resources/host/ (the Pi asset root). A copied
// file outside those packages fails the gate unless the caller names it as a
// reviewed file without a package manifest. A reviewed file that carries
// third-party code names the package it comes from, which joins the inventory;
// the others are first-party.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { REVIEWED_EMBEDDED_PACKAGES } from './embedded-packages.mjs';

// #1499 3.1's list, plus BlueOak-1.0.0 and Unlicense for the packages Pi ships (joint decision on #1916).
// A further permissive OSI-approved id enters by joint decision on the PR that needs it; anything else goes to the owner.
// Being an allowlist, the gate is also ADR-058 D9's license scan: a third-party GPL-family package fails the package build.
const PERMISSIVE = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'ISC', 'BlueOak-1.0.0', 'Unlicense']);
const OPERATORS = new Set(['AND', 'OR', 'WITH', ')']);

/** Whether an SPDX expression grants a permissive license: `OR` needs one permissive side, `AND` needs both. A malformed expression is not permissive. */
export function permissive(expression) {
  if (typeof expression !== 'string') return false;
  const tokens = expression.replaceAll('(', ' ( ').replaceAll(')', ' ) ').trim().split(/\s+/);
  let at = 0;
  const atom = () => {
    const token = tokens[at++];
    if (token === undefined || OPERATORS.has(token)) throw new SyntaxError(expression);
    if (token !== '(') return PERMISSIVE.has(token);
    const inner = either();
    if (tokens[at++] !== ')') throw new SyntaxError(expression);
    return inner;
  };
  const both = () => { let value = atom(); while (tokens[at] === 'AND') { at++; value = atom() && value; } return value; };
  const either = () => { let value = both(); while (tokens[at] === 'OR') { at++; value = both() || value; } return value; };
  try {
    const value = either();
    return at === tokens.length && value;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const RUST_PERMISSIVE = new Set([...PERMISSIVE, 'Unicode-3.0', 'Zlib']);
const RUST_EXCEPTION = 'Apache-2.0 WITH LLVM-exception';
const CARGO_SLASH_OR = /^[A-Za-z0-9.-]+(?: ?\/ ?[A-Za-z0-9.-]+)+$/;
const WEBPKI_ROOTS_VERSIONS = new Set(['0.26.11', '1.0.12']);
const WEBPKI_ROOTS_LICENSE_SHA256 = 'e271993808fec50ab29350b39539cdec611a9103f827e0aa26d61da70e2d33f8';
const SPDX_ID = /^[A-Za-z0-9.-]+\+?$/;

/** #2462's Rust-only SPDX policy. A malformed term invalidates the entire expression. */
export function rustPermissive(expression) {
  if (typeof expression !== 'string') return false;
  if (expression.includes('/') && !CARGO_SLASH_OR.test(expression)) return false;
  const tokens = expression.replaceAll('/', ' OR ').match(/[^\s()]+|[()]/g) ?? [];
  let at = 0;
  function atom() {
    const token = tokens[at++];
    if (token === '(') {
      const value = either();
      if (tokens[at++] !== ')') throw new SyntaxError(expression);
      return value;
    }
    if (!token || OPERATORS.has(token) || !SPDX_ID.test(token)) throw new SyntaxError(expression);
    if (tokens[at] === 'WITH') {
      at++;
      if (`${token} WITH ${tokens[at++]}` !== RUST_EXCEPTION) throw new SyntaxError(expression);
      return true;
    }
    return RUST_PERMISSIVE.has(token);
  }
  function both() {
    let value = atom();
    while (tokens[at] === 'AND') {
      at++;
      value = atom() && value;
    }
    return value;
  }
  function either() {
    let value = both();
    while (tokens[at] === 'OR') {
      at++;
      value = both() || value;
    }
    return value;
  }
  try {
    const value = either();
    return at === tokens.length && value;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** Join the actual Cargo build's package IDs to its locked source metadata. */
function originalRustPackage(pkg, runner, readOrigin) {
  const generated = path.join(path.dirname(path.dirname(runner)), 'app-crates', pkg.name, 'Cargo.toml');
  if (pkg.source !== null || realpathSync(pkg.manifest_path) !== generated) return pkg;

  // NSH retargets dependencies into generated manifests without their license metadata.
  const sourceDir = readFileSync(path.join(path.dirname(generated), 'nsh-source-dir'), 'utf8');
  const manifest = realpathSync(path.join(sourceDir, 'Cargo.toml'));
  const original = readOrigin(manifest).packages.find(candidate => candidate.manifest_path === manifest);
  if (original?.name !== pkg.name || original.version !== pkg.version
    || !pkg.targets.every(target => original.targets.some(source => source.src_path === target.src_path))) {
    throw new Error(`License gate: retargeted crate does not match its source package: ${generated}`);
  }
  return original;
}

export function rustLicenseInventory({ metadata, artifactIds, runnerManifest, localLicenses = new Map(), readOrigin }) {
  const runner = realpathSync(runnerManifest);
  const packages = new Map(metadata.packages.map(pkg => [pkg.id, pkg]));
  const built = [...new Set(artifactIds)].map(id => {
    const pkg = packages.get(id);
    if (!pkg) throw new Error(`License gate: Cargo artifact is absent from locked metadata: ${id}`);
    return pkg;
  });
  const generatedRunner = built.find(pkg => pkg.source === null && realpathSync(pkg.manifest_path) === runner);
  if (!generatedRunner || built.length < 2) throw new Error(`License gate: no Mixed release artifacts for ${runner}`);
  return built.filter(pkg => pkg !== generatedRunner).map(pkg => {
    const original = originalRustPackage(pkg, runner, readOrigin);
    return {
      name: pkg.name,
      version: pkg.version,
      license: original.license,
      where: path.dirname(original.manifest_path),
      source: pkg.source,
      repository: original.repository,
      licenseFile: original.source === null ? localLicenses.get(original.manifest_path) ?? original.license_file : original.license_file,
      authors: cargoAuthors(original, metadata.packages),
    };
  }).sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version) || compare(a.source ?? '', b.source ?? ''));
}

function cargoAuthors(pkg, packages) {
  if (pkg.authors.length > 0 || !['rust-i18n-macro', 'rust-i18n-support'].includes(pkg.name)) return pkg.authors;
  // These published subcrates omit the authors declared by their same-version workspace root crate.
  return packages.find(candidate => candidate.name === 'rust-i18n' && candidate.version === pkg.version
    && candidate.source === pkg.source && candidate.repository === pkg.repository)?.authors ?? [];
}

// Read metadata against the generated workspace's Cargo.lock. The runner build uses --locked too.
export function readCargoMetadata(manifestPath, { cargoBin, env, locked, noDeps }) {
  const args = ['metadata', '--format-version', '1', '--manifest-path', manifestPath];
  if (locked) args.push('--locked');
  if (noDeps) args.push('--no-deps');
  return JSON.parse(execFileSync(cargoBin, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, env }));
}

function approvedTrustAnchorLicense(crate) {
  if (crate.source !== 'registry+https://github.com/rust-lang/crates.io-index' || crate.name !== 'webpki-roots'
    || !WEBPKI_ROOTS_VERSIONS.has(crate.version) || crate.license !== 'CDLA-Permissive-2.0') return false;
  // #2462 approves the Mozilla trust-anchor data in these two locked crates and their exact LICENSE text.
  const file = path.join(crate.where, 'LICENSE');
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (actual !== WEBPKI_ROOTS_LICENSE_SHA256) throw new Error(`License gate: unverified CDLA-Permissive-2.0 text at ${file}`);
  return true;
}

const desktop = path.resolve(import.meta.dirname, '../..');
const repository = path.resolve(desktop, '../..');

function ownRustCode(crate) {
  // Only the two local manifests mapped by nsh.mjs get the repository license.
  return crate.source === null && crate.license === 'AGPL-3.0-only'
    && crate.licenseFile === path.join(repository, 'LICENSE')
    && ['byok-shell', 'byok-nsh-adapter'].includes(crate.name);
}

export function checkRustLicenses(crates) {
  const refused = crates.filter(crate => !ownRustCode(crate) && !rustPermissive(crate.license) && !approvedTrustAnchorLicense(crate));
  if (refused.length > 0) {
    throw new Error(`License gate: refused Rust crates: ${refused.map(crate => `${crate.name}@${crate.version} ${JSON.stringify(crate.license)}`).join(', ')}`);
  }
}

// Pure-TSX NSH packages may omit package.json, and the license of a crates.io Cargo.toml leaves out the
// embedded third-party parts. Bind reviewed SPDX expressions here so unreviewed or copyleft TSX dependencies fail closed.
const NSH_TSX_PACKAGE_LICENSES = new Map([
  // dev-ui is Apache-2.0 (its Cargo.toml and LICENSE); DesignMe inspired its interaction design and ships no code in it.
  ['dev-ui', 'Apache-2.0'],
  ['nsh-design', 'Apache-2.0 AND MIT AND ISC'],
]);

export function defaultNshmsRoot(env = process.env) {
  const home = env.NSH_HOME?.trim();
  return home ? path.join(home, 'nshms') : path.join(homedir(), '.nsh', 'nshms');
}

/** Inventory every pure-TSX package locked in `nsh.lock` (Rust nshms enter through `rustLicenseInventory`). */
export function nshTsxPackageInventory({ lockPath, nshmsRoot = defaultNshmsRoot() }) {
  const lock = readJson(lockPath);
  const packages = Array.isArray(lock?.packages) ? lock.packages : [];
  const lockDir = path.dirname(lockPath);
  return packages.filter(pkg => !pkg.module).map(pkg => {
    const where = pkg.path ? path.resolve(lockDir, pkg.path) : path.join(nshmsRoot, pkg.dir ?? '');
    if (!existsSync(where) || !statSync(where).isDirectory()) {
      throw new Error(`License gate: locked NSH TSX package ${pkg.name}@${pkg.version} is absent at ${where}`);
    }
    const pkgJsonPath = path.join(where, 'package.json');
    const manifestLicense = existsSync(pkgJsonPath) ? readJson(pkgJsonPath)?.license : undefined;
    const license = typeof manifestLicense === 'string' && manifestLicense.trim()
      ? manifestLicense.trim()
      : NSH_TSX_PACKAGE_LICENSES.get(pkg.name) ?? null;
    return {
      name: pkg.name,
      version: pkg.version,
      license,
      where,
      source: pkg.source ?? null,
      commit: pkg.commit ?? null,
    };
  }).sort((a, b) => compare(a.name, b.name) || compare(String(a.version), String(b.version)));
}

export function checkNshTsxLicenses(nshPackages) {
  const refused = nshPackages.filter(pkg => !permissive(pkg.license));
  if (refused.length > 0) {
    throw new Error(`License gate: refused NSH TSX packages: ${refused.map(pkg => `${pkg.name}@${pkg.version} ${JSON.stringify(pkg.license)}`).join(', ')}`);
  }
}

// Review source revisions and complete license texts together when changing the static runtime.
export const appImageRuntimeNotice = new URL('./appimage-runtime-notice.txt', import.meta.url);

export function checkAppImageRuntimeNotice(text) {
  const reviewed = readFileSync(appImageRuntimeNotice, 'utf8').trim();
  assert.ok(text === reviewed, 'License gate: AppImage runtime notice must match the reviewed sources and complete license texts');
}

/** The nearest package.json above `file` that names a package (a bare `{ "type": "module" }` marker belongs to its enclosing package). */
function owningPackage(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json');
    const pkg = (() => { try { return readJson(manifest); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } })();
    if (typeof pkg?.name === 'string') return { pkg, dir };
    if (path.dirname(dir) === dir) throw new Error(`No package owns the bundled file ${file}`);
  }
}

// Resolve the source packages as the SDK does, including packages that do not export package.json.
export function manifestOf(from, name) {
  // Node gives no paths for the bare name of a builtin (`events`), which a package can have too.
  const found = createRequire(from).resolve.paths(`${name}/package.json`).map(dir => path.join(dir, name, 'package.json')).find(file => existsSync(file));
  if (!found) throw new Error(`License gate: ${name} is not resolvable from ${from}`);
  return realpathSync(found);
}

/**
 * The other packages built into a bundled file, by the `node_modules` sources of the source map beside it.
 * What a file without a source map embeds is known only from the review of its package (`reviewedEmbeddedPackages`).
 */
function embeddedPackages(file, owner) {
  const map = `${file}.map`;
  if (!existsSync(map)) return [];
  // An indexed map holds one map in each of its sections.
  const { sources, sections } = readJson(map);
  const listed = sources ?? sections?.flatMap(section => section.map?.sources);
  assert.ok(listed?.every(source => source === null || typeof source === 'string'), `License gate: ${map} lists no sources`);
  const names = listed.flatMap(source => {
    const parts = source?.split(/[\\/]/) ?? [];
    const at = parts.lastIndexOf('node_modules');
    if (at < 0) return [];
    const [scope, name] = parts.slice(at + 1);
    const embedded = scope?.startsWith('@') ? name && `${scope}/${name}` : scope;
    assert.ok(embedded, `License gate: ${map} names no package in ${JSON.stringify(source)}`);
    return [embedded];
  });
  return [...new Set(names)].filter(name => name !== owner);
}

/**
 * The entries of embedded-packages.mjs for a shipped package. A version without a review fails the gate, and so does
 * a package that only the source map `map` names, because its version is unknown, unless its review holds for every version.
 */
function reviewedEmbeddedPackages({ name, version, embeddedIn = `${name}@${version}`, where }, map) {
  const review = REVIEWED_EMBEDDED_PACKAGES.get(name);
  if (!review) return [];
  if (review.version !== undefined && review.version !== version) {
    throw new Error(map
      ? `License gate: ${map} names ${name} without its version, and embedded-packages.mjs has a review of ${name}@${review.version} only`
      : `License gate: what ${name}@${version} embeds is not reviewed (embedded-packages.mjs has ${name}@${review.version})`);
  }
  return review.packages.map(entry => ({ ...entry, embeddedIn, where }));
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
}

const slashed = file => file.split(path.sep).join('/');
// Code-point order, so the inventory and the notices read the same on every machine.
function compare(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

// The product vendors its Rust dependency inventory and full notices beside the binary.
// Run the shell's crate checks even when the package that owns the Wasm is first-party.
function rustWasmNotice(owner, file) {
  const dir = path.dirname(file);
  const crates = readJson(path.join(dir, 'crates.json'));
  assert.ok(Array.isArray(crates) && crates.length > 0, `License gate: no Rust crate inventory for ${file}`);
  checkRustLicenses(crates);
  const notice = 'THIRD_PARTY_NOTICES.txt';
  const text = readFileSync(path.join(dir, notice), 'utf8').replaceAll('\r\n', '\n').trim();
  for (const { name, version, license } of crates) {
    assert.ok(`\n${text}`.includes(`\nRust crate ${name} ${version}\nLicense: ${license}\n`), `License gate: no Wasm notice for ${name}@${version}`);
  }
  return { owner, component: `Rust crates in ${path.basename(file)}`, files: [{ file: notice, text }] };
}

/**
 * The shipped packages, by `name@version`: the owner of each input of the esbuild
 * metafiles (paths relative to `root`, the builds' working directory), each package
 * such an input embeds, each of `manifests`, each named package.json under `copiedRoots`, and
 * what embedded-packages.mjs lists for any of them. Every other file
 * under `copiedRoots` must lie in one of those copied packages or be a key of
 * `unpackaged` (`/`-separated, relative to `root`, mapped to `{ provenance, source? }`);
 * an `unpackaged` key wins over the package around it. `source`, the package.json
 * of the package a reviewed file comes from, adds that package to the inventory.
 * An embedded package has `embeddedIn` (the package that ships it). One that a source map names has no `version`: its
 * embedder chose the version. Its license and `where` are those of the installed package of that name; without one the
 * gate fails. A reviewed one has the version that its review established, if any, `where` is the folder of its
 * embedder, and `texts` and `licenseFiles` name its license texts.
 */
export function licenseInventory({ root, metafiles, manifests, copiedRoots, unpackaged, firstPartyPackages = {} }) {
  const firstParty = new Map();
  const wasmNotices = new Map();
  const inventory = new Map();
  const addEntry = (key, shipped, map) => {
    inventory.set(key, shipped);
    for (const entry of reviewedEmbeddedPackages(shipped, map)) inventory.set(`${entry.name}@${entry.version} in ${entry.embeddedIn}`, entry);
  };
  const add = (pkg, where) => addEntry(`${pkg.name}@${pkg.version}`, { name: pkg.name, version: pkg.version, license: pkg.license, where });
  for (const input of metafiles.flatMap(metafile => Object.keys(metafile.inputs))) {
    // esbuild lists a module that a package's `browser` field maps to false as `(disabled):<path>`; nothing of it ships.
    if (input.startsWith('(disabled):')) continue;
    const file = path.resolve(root, input);
    const { pkg, dir } = owningPackage(file);
    const where = slashed(path.relative(root, dir)) || '.';
    for (const name of embeddedPackages(file, pkg.name)) {
      const manifest = manifestOf(file, name);
      const embeddedIn = `${pkg.name}@${pkg.version}`;
      addEntry(`${name} in ${embeddedIn}`,
        { name, embeddedIn, license: readJson(manifest).license, where: slashed(path.relative(root, path.dirname(manifest))) }, `${file}.map`);
    }
    if (file.endsWith('.wasm')) wasmNotices.set(file, rustWasmNotice(pkg.name, file));
    // Match both the name and exact directory. A first-party package's dependencies still pass the gate.
    if (Object.hasOwn(firstPartyPackages, pkg.name) && firstPartyPackages[pkg.name] === where) {
      assert.ok(pkg.private === true && (pkg.license === undefined || pkg.license === 'UNLICENSED')
        && !where.split('/').includes('node_modules') && !realpathSync(dir).split(path.sep).includes('node_modules'),
        `License gate: expected a private workspace package without third-party licensing at ${where}`);
      firstParty.set(pkg.name, { name: pkg.name, where });
    } else add(pkg, where);
  }
  for (const manifest of manifests) add(readJson(manifest), slashed(path.relative(root, path.dirname(manifest))));
  const reviewed = [];
  for (const copied of copiedRoots) {
    const copiedFiles = files(copied).map(file => slashed(path.relative(root, file)));
    const packageDirs = copiedFiles.filter(file => file.endsWith('/package.json')).flatMap(file => {
      const pkg = readJson(path.join(root, file));
      if (typeof pkg.name !== 'string') return [];
      add(pkg, path.posix.dirname(file));
      return [`${path.posix.dirname(file)}/`];
    });
    for (const file of copiedFiles) {
      if (Object.hasOwn(unpackaged, file)) {
        const { provenance, source } = unpackaged[file];
        const pkg = source === undefined ? undefined : readJson(source);
        if (pkg) add(pkg, slashed(path.relative(root, path.dirname(source))));
        reviewed.push({ file, provenance, package: pkg && `${pkg.name}@${pkg.version}` });
      }
      else if (!packageDirs.some(dir => file.startsWith(dir))) throw new Error(`License gate: ${file} ships in no package and is not a reviewed file`);
    }
  }
  return { packages: [...inventory.values()].sort((a, b) => compare(a.name, b.name) || compare(String(a.version), String(b.version))
    || compare(a.embeddedIn ?? '', b.embeddedIn ?? '')), reviewed,
    firstPartyPackages: [...firstParty.values()].sort((a, b) => compare(a.name, b.name)), wasmNotices: [...wasmNotices.values()] };
}

function ownPackage(entry) {
  if (entry.license !== 'AGPL-3.0-only' || entry.embeddedIn) return false;
  const name = /^@byok-sdk\/([a-z0-9-]+)$/.exec(entry.name)?.[1];
  if (!name) return false;
  const expected = name === 'example-desktop-bot-app' ? desktop : path.join(repository, 'packages', name);
  return path.resolve(desktop, entry.where) === expected && realpathSync(expected) === expected;
}

/** Keep first-party license texts in the inventory alongside third-party notices. */
export function licenseReport({ packages, reviewed, firstPartyPackages = [] }) {
  const refused = packages.filter(entry => !ownPackage(entry) && !permissive(entry.license));
  const table = ['| Package | Version | License | Shipped from |', '| --- | --- | --- | --- |',
    ...firstPartyPackages.map(entry => `| ${entry.name} | workspace | first-party | ${entry.where} |`),
    ...packages.map(entry => `| ${entry.name} | ${entry.version ?? 'not stated'} | ${JSON.stringify(entry.license ?? null)}${refused.includes(entry) ? ' **refused**' : ''} | ${entry.embeddedIn ? `embedded in ${entry.embeddedIn}` : entry.where} |`),
    '', 'Shipped without a package manifest:', '', '| File | Provenance | Licensed as |', '| --- | --- | --- |',
    ...reviewed.map(entry => `| ${entry.file} | ${entry.provenance} | ${entry.package ?? 'first-party, not checked'} |`)].join('\n');
  return { table, refused };
}
