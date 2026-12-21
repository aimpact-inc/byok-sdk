#!/usr/bin/env node
// Version-authority gate for the release train and OAR runtime minimums.
//
// `packages/core/package.json` is the release train version — the same
// authority `scripts/release/check-package-graph.mjs` already derives every
// manifest assertion from. Since 0.28.2 keys carries that version too.
// Manifest alignment stays owned by `check:release-graph`. This check proves
// that both READMEs and `docs/spec.md` advertise the release train version
// and that SDK runtime minimum versions meet the vendored OAR policy.
//
// A README train mention is `@byok-sdk/<name>@x.y.z` for any published
// (non-private) workspace package, keys included, so the set of names is
// read from the manifests too. Names outside the workspace — the external
// `@byok-sdk/pi-*` fork artifacts — are not train mentions. Since 0.21.0 the
// unscoped `byok-sdk` umbrella is retired (ADR-035), so any `byok-sdk@x.y.z`
// mention is an error rather than a train mention.
//
// Usage:
//   node scripts/api-surface/check-version-authority.mjs [--root <dir>]

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { compareCursorCalVer, parseCursorCalVer } from '../../packages/client/src/runtime-version-order.ts';
import { OAR_RUNTIME_IDS } from '../../packages/client/src/runtime/oar-runtime-ids.ts';
import { minimumVersions } from '../ci/runtime-contract-install.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, '..', '..');

const SEMVER = '\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?';
const SCOPED_MENTION = new RegExp(`@byok-sdk/([a-z0-9][a-z0-9-]*)@(${SEMVER})`, 'g');
// `byok-sdk@x.y.z`, but never the tail of `@byok-sdk/<name>@x.y.z`.
const RETIRED_UMBRELLA_MENTION = new RegExp(`(?<![\\w/-])byok-sdk@(${SEMVER})`, 'g');
const SPEC_RELEASE = /current\s+aligned\s+release\s+is\s+`([^`]+)`/;

export function parseArgs(argv) {
  const options = { root: defaultRoot };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      options.root = path.resolve(argv[index + 1] ?? '');
      index += 1;
    } else if (arg.startsWith('--root=')) {
      options.root = path.resolve(arg.slice('--root='.length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function readFile(root, relative) {
  const file = path.join(root, relative);
  if (!existsSync(file)) throw new Error(`${relative}: file not found`);
  return readFileSync(file, 'utf8');
}

function readJson(root, relative) {
  const source = readFile(root, relative);
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new Error(`${relative}: invalid JSON`, { cause: error });
  }
}

function readVersion(root, relative) {
  const manifest = readJson(root, relative);
  if (typeof manifest.version !== 'string' || manifest.version.length === 0) {
    throw new Error(`${relative}: version must be a non-empty string`);
  }
  return manifest.version;
}

const lineOf = (source, index) => source.slice(0, index).split('\n').length;

// Published train package names: every non-private manifest under packages/.
function readTrainNames(root) {
  const packagesDir = path.join(root, 'packages');
  const names = new Set();
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join('packages', entry.name, 'package.json');
    if (!existsSync(path.join(root, manifestPath))) continue;
    const manifest = readJson(root, manifestPath);
    if (manifest.private === true || typeof manifest.name !== 'string') continue;
    if (manifest.name.startsWith('@byok-sdk/')) names.add(manifest.name.slice('@byok-sdk/'.length));
  }
  return names;
}

function checkReadmeMentions(errors, relative, source, trainNames, releaseVersion) {
  let found = 0;
  SCOPED_MENTION.lastIndex = 0;
  let match;
  while ((match = SCOPED_MENTION.exec(source)) !== null) {
    const [, name, version] = match;
    if (!trainNames.has(name)) continue;
    found += 1;
    if (version !== releaseVersion) {
      errors.push(
        `${relative}:${lineOf(source, match.index)}: release train package @byok-sdk/${name} is advertised as ${version}, but the authority says ${releaseVersion}`,
      );
    }
  }
  RETIRED_UMBRELLA_MENTION.lastIndex = 0;
  while ((match = RETIRED_UMBRELLA_MENTION.exec(source)) !== null) {
    errors.push(
      `${relative}:${lineOf(source, match.index)}: advertises the retired byok-sdk umbrella (byok-sdk@${match[1]}); name the scoped @byok-sdk/* packages instead`,
    );
  }
  if (found === 0) {
    errors.push(`${relative}: no release train version string found; expected ${releaseVersion}`);
  }
}

function checkSpecPhrase(errors, relative, source, pattern, expected, label) {
  const match = pattern.exec(source);
  if (match === null) {
    errors.push(`${relative}: the phrase naming the ${label} (${expected}) is missing`);
    return;
  }
  if (match[1] !== expected) {
    errors.push(
      `${relative}:${lineOf(source, match.index)}: ${label} is stated as ${match[1]}, but the authority says ${expected}`,
    );
  }
}

const minimumPins = Object.fromEntries(
  [...OAR_RUNTIME_IDS.values()].flatMap(({ qualification }) =>
    Object.entries(qualification).map(([key, runtime]) => [key, { runtime, scheme: 'semver' }]),
  ),
);

/**
 * Research-backed version authorities for runtimes outside OAR (e.g. Cursor CalVer).
 * Empty while Cursor has no default minimum; adding a non-OAR minimum requires
 * a matching entry here backed by an existing `docs/researches/` report.
 */
export const NON_OAR_AUTHORITIES = Object.freeze({});

const NON_OAR_RUNTIME_SCHEMES = Object.freeze({
  cursor: 'calver',
});

function assertScheme(scheme, label) {
  if (scheme !== 'semver' && scheme !== 'calver') {
    throw new Error(`${label}: version scheme must be "semver" or "calver" (got ${JSON.stringify(scheme)})`);
  }
  return scheme;
}

function versionParts(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (match === null) throw new Error(`invalid runtime version ${JSON.stringify(version)}`);
  return { core: match.slice(1, 4).map(BigInt), prerelease: match[4]?.split('.') };
}

function isOlder(version, floor) {
  const a = versionParts(version);
  const b = versionParts(floor);
  for (let index = 0; index < a.core.length; index++) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index];
  }
  if (a.prerelease === undefined) return false;
  if (b.prerelease === undefined) return true;
  for (let index = 0; index < a.prerelease.length; index++) {
    const left = a.prerelease[index];
    const right = b.prerelease[index];
    if (right === undefined) return false;
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return BigInt(left) < BigInt(right);
    return leftNumeric !== rightNumeric ? leftNumeric : left < right;
  }
  return a.prerelease.length < b.prerelease.length;
}

export function compareAuthorityVersions(version, floor, scheme) {
  assertScheme(scheme, 'version comparison');
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error(`invalid ${scheme} runtime version ${JSON.stringify(version)}`);
  }
  if (typeof floor !== 'string' || floor.length === 0) {
    throw new Error(`invalid ${scheme} authority version ${JSON.stringify(floor)}`);
  }
  if (scheme === 'semver') {
    if (isOlder(version, floor)) return -1;
    if (isOlder(floor, version)) return 1;
    return 0;
  }
  if (parseCursorCalVer(version) === undefined) {
    throw new Error(`invalid calver runtime version ${JSON.stringify(version)}`);
  }
  if (parseCursorCalVer(floor) === undefined) {
    throw new Error(`invalid calver authority version ${JSON.stringify(floor)}`);
  }
  return compareCursorCalVer(version, floor);
}

function checkAuthorityFloor(errors, { runtime, version, authorityVersion, policy, scheme, authorityName, source }) {
  if (policy !== 'accepted' && policy !== 'minimum') return;
  let order;
  try {
    order = compareAuthorityVersions(version, authorityVersion, scheme);
  } catch (error) {
    errors.push(`${runtime}: ${error.message} (${source})`);
    return;
  }
  if (order === -1) {
    errors.push(`${runtime} SDK minimum version ${version} is below ${authorityName} ${policy} version ${authorityVersion} (${source})`);
  } else if (order === 'same-day-different-build') {
    errors.push(`${runtime} SDK minimum version ${version} shares date with ${authorityName} ${policy} version ${authorityVersion} but has a different build SHA (${source})`);
  }
}

function normalizeOarMappingEntry(key, target) {
  if (typeof target === 'string') return { runtime: target, scheme: 'semver' };
  if (target !== null && typeof target === 'object' && typeof target.runtime === 'string' && target.runtime.length > 0) {
    return { runtime: target.runtime, scheme: assertScheme(target.scheme, `OAR mapping ${key}`) };
  }
  throw new Error(`OAR mapping ${key}: expected runtime string or { runtime, scheme }`);
}

export async function checkOarVersions(errors, root, mapping = minimumPins) {
  const relative = 'packages/client/vendor/oar/.github/runtime-versions.json';
  const { runtimes } = readJson(root, relative);
  const minimums = await minimumVersions(root);
  const normalized = [];
  for (const [key, target] of Object.entries(mapping)) {
    try {
      normalized.push([key, normalizeOarMappingEntry(key, target)]);
    } catch (error) {
      errors.push(error.message);
    }
  }
  const mapped = new Set(normalized.map(([, entry]) => entry.runtime));
  for (const runtime of Object.keys(minimums)) {
    if (!mapped.has(runtime)) errors.push(`${runtime}: SDK minimum version has no OAR runtime mapping`);
  }
  for (const [key, { runtime, scheme }] of normalized) {
    const entry = runtimes?.[key];
    if (typeof entry?.policy !== 'string') {
      errors.push(`${relative}: missing policy for mapped OAR runtime ${key} (${runtime})`);
      continue;
    }
    checkAuthorityFloor(errors, {
      runtime,
      version: minimums[runtime],
      authorityVersion: entry.version,
      policy: entry.policy,
      scheme,
      authorityName: 'OAR',
      source: `${relative}: ${key}`,
    });
  }
}

// The pin is read as source text: the adapter module may import SDK code that only the bundler resolves.
const CURSOR_PIN = /^export const MINIMUM_CURSOR_VERSION = (?:'([^'\n]*)'|"([^"\n]*)");$/m;

async function readNonOarPins(errors, root) {
  const pins = {};
  const cursorVersionFile = path.join(root, 'packages/client/src/adapters/cursor/cursor-version.ts');
  if (existsSync(cursorVersionFile)) {
    const source = readFileSync(cursorVersionFile, 'utf8');
    if (/\bMINIMUM_CURSOR_VERSION\b/.test(source)) {
      const match = CURSOR_PIN.exec(source);
      const pin = match?.[1] ?? match?.[2];
      if (pin === undefined || pin.length === 0) {
        errors.push('cursor: MINIMUM_CURSOR_VERSION must be a non-empty string literal');
      } else {
        pins.cursor = pin;
      }
    }
  }
  return pins;
}

function resolveResearchFile(root, research) {
  if (typeof research !== 'string' || !research.startsWith('docs/researches/') || research.includes('\\')) {
    return null;
  }
  const researchRoot = path.resolve(root, 'docs', 'researches');
  const resolved = path.resolve(root, research);
  if (!resolved.startsWith(`${researchRoot}${path.sep}`) || !existsSync(researchRoot)) return null;
  try {
    const expectedResearchRoot = path.join(realpathSync(root), 'docs', 'researches');
    const docsStat = lstatSync(path.join(root, 'docs'));
    const rootStat = lstatSync(researchRoot);
    if (!docsStat.isDirectory() || docsStat.isSymbolicLink() || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      return null;
    }
    const realRoot = realpathSync(researchRoot);
    if (realRoot !== expectedResearchRoot) return null;
    const stat = lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const realTarget = realpathSync(resolved);
    if (!realTarget.startsWith(`${expectedResearchRoot}${path.sep}`)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function researchCitesVersion(researchText, version) {
  const tokenPattern = new RegExp(
    `(?<![0-9A-Za-z._+-])${escapeRegExp(version)}(?![0-9A-Za-z_+-]|\\.[0-9A-Za-z])`,
  );
  return tokenPattern.test(researchText);
}

export async function checkNonOarVersions(errors, root, authorities = NON_OAR_AUTHORITIES, pins = undefined) {
  const resolvedPins = pins ?? await readNonOarPins(errors, root);
  for (const runtime of Object.keys(resolvedPins)) {
    if (!Object.hasOwn(authorities, runtime)) {
      errors.push(`${runtime}: SDK minimum version has no non-OAR version authority mapping`);
    }
  }
  for (const [runtime, entry] of Object.entries(authorities)) {
    if (entry === null || typeof entry !== 'object') {
      errors.push(`${runtime}: non-OAR version authority entry must be an object`);
      continue;
    }
    let scheme;
    try {
      scheme = assertScheme(entry.scheme, `${runtime} non-OAR authority`);
    } catch (error) {
      errors.push(error.message);
      continue;
    }
    const requiredScheme = Object.hasOwn(NON_OAR_RUNTIME_SCHEMES, runtime)
      ? NON_OAR_RUNTIME_SCHEMES[runtime]
      : undefined;
    if (requiredScheme !== undefined && scheme !== requiredScheme) {
      errors.push(`${runtime}: non-OAR authority must use scheme "${requiredScheme}" (got "${scheme}")`);
      continue;
    }
    if (entry.policy !== 'accepted' && entry.policy !== 'minimum') {
      errors.push(`${runtime}: non-OAR authority policy must be "accepted" or "minimum" (got ${JSON.stringify(entry.policy)})`);
      continue;
    }
    if (typeof entry.version !== 'string' || entry.version.length === 0) {
      errors.push(`${runtime}: non-OAR authority version must be a non-empty string`);
      continue;
    }
    const researchFile = resolveResearchFile(root, entry.research);
    if (researchFile === null || !existsSync(researchFile)) {
      errors.push(`${runtime}: non-OAR authority research file not found: ${JSON.stringify(entry.research)}`);
      continue;
    }
    const researchText = readFileSync(researchFile, 'utf8');
    if (!researchCitesVersion(researchText, entry.version)) {
      errors.push(`${runtime}: non-OAR authority research file ${entry.research} does not cite version ${entry.version}`);
      continue;
    }
    const pin = resolvedPins[runtime];
    if (typeof pin !== 'string' || pin.length === 0) {
      errors.push(`${runtime}: non-OAR authority requires an SDK minimum version`);
      continue;
    }
    checkAuthorityFloor(errors, {
      runtime,
      version: pin,
      authorityVersion: entry.version,
      policy: entry.policy,
      scheme,
      authorityName: 'research',
      source: entry.research,
    });
  }
}

export function checkOarVersionAlignment(errors, root) {
  const manifestPath = 'packages/client/vendor/oar/source-manifest.json';
  const clientPkgPath = 'packages/client/package.json';
  const manifest = readJson(root, manifestPath);
  const clientPkg = readJson(root, clientPkgPath);
  const vendored = manifest?.release?.version;
  const npm = clientPkg?.dependencies?.['@botiverse/oar'];
  if (typeof vendored !== 'string' || vendored.length === 0) {
    errors.push(`${manifestPath}: release.version must be a non-empty string`);
    return null;
  }
  if (typeof npm !== 'string' || npm.length === 0) {
    errors.push(`${clientPkgPath}: dependencies["@botiverse/oar"] must be a non-empty string`);
    return null;
  }
  if (npm !== vendored) {
    errors.push(
      `OAR version mismatch: ${clientPkgPath} pins @botiverse/oar@${npm}, but ${manifestPath} release.version is ${vendored}`,
    );
    return null;
  }
  return vendored;
}

export async function run(argv, out = console) {
  const { root } = parseArgs(argv);
  const releaseVersion = readVersion(root, 'packages/core/package.json');
  const errors = [];

  const trainNames = readTrainNames(root);
  checkReadmeMentions(errors, 'README.md', readFile(root, 'README.md'), trainNames, releaseVersion);
  checkReadmeMentions(errors, 'README.zh-CN.md', readFile(root, 'README.zh-CN.md'), trainNames, releaseVersion);

  const spec = readFile(root, 'docs/spec.md');
  checkSpecPhrase(errors, 'docs/spec.md', spec, SPEC_RELEASE, releaseVersion, 'current aligned release');
  const oarVersion = checkOarVersionAlignment(errors, root);
  await checkOarVersions(errors, root);
  await checkNonOarVersions(errors, root);

  if (errors.length > 0) {
    for (const error of errors) out.error(error);
    out.error(`\nversion-authority: ${errors.length} mismatch(es)`);
    return 1;
  }
  out.log(
    `version-authority: README.md, README.zh-CN.md and docs/spec.md agree with the release train ${releaseVersion} (packages/core/package.json)`,
  );
  out.log(`version-authority: @botiverse/oar and vendored source-manifest.json agree on ${oarVersion}`);
  out.log('version-authority: SDK minimum versions meet the mapped OAR accepted and minimum versions');
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await run(process.argv.slice(2));
  } catch (error) {
    console.error(`version-authority: ${error.message}`);
    process.exitCode = 1;
  }
}
