#!/usr/bin/env node
// Version-authority gate for the release train and @botiverse/oar runtime minimums.
//
// `packages/core/package.json` is the release train version — the same
// authority `scripts/release/check-package-graph.mjs` already derives every
// manifest assertion from. Since 0.28.2 keys carries that version too.
// Manifest alignment stays owned by `check:release-graph`. This check proves
// that both READMEs and `docs/spec.md` advertise the release train version
// and that SDK runtime minimum versions meet the installed `@botiverse/oar`
// package's declared `minVersion` floors and valid `assets/suggested-versions.json`.
//
// A README train mention is `@byok-sdk/<name>@x.y.z` for any published
// (non-private) workspace package, keys included, so the set of names is
// read from the manifests too. Names outside the workspace — the external
// `@byok-sdk/pi-*` fork artifacts — are not train mentions. Since 0.21.0 the
// unscoped `byok-sdk` umbrella is retired (ADR-035), so any `byok-sdk@x.y.z`
// mention is an error rather than a train mention.
//
// Usage:
//   node scripts/api-surface/check-version-authority.mjs [--root <dir>] [--checkout-only]

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
  const options = { root: defaultRoot, checkoutOnly: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      options.root = path.resolve(argv[index + 1] ?? '');
      index += 1;
    } else if (arg.startsWith('--root=')) {
      options.root = path.resolve(arg.slice('--root='.length));
    } else if (arg === '--checkout-only') {
      options.checkoutOnly = true;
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

const runtimeMinimums = Object.fromEntries(
  [...OAR_RUNTIME_IDS.values()].flatMap(({ runtime, minimums }) => minimums.map(key => [key, runtime])),
);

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

function installedOarDir(root) {
  for (const relative of ['packages/client/node_modules/@botiverse/oar', 'node_modules/@botiverse/oar']) {
    const candidate = path.join(root, relative);
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
  }
  throw new Error('packages/client/node_modules/@botiverse/oar/package.json: file not found (install dependencies before running check:version-authority)');
}

async function checkSuggestedVersions(errors, oarDir) {
  const assetPath = path.join(oarDir, 'assets/suggested-versions.json');
  if (!existsSync(assetPath)) {
    errors.push('@botiverse/oar/assets/suggested-versions.json: file not found');
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(assetPath, 'utf8'));
  } catch (error) {
    errors.push(`@botiverse/oar/assets/suggested-versions.json: invalid JSON (${error.message})`);
    return;
  }
  if (manifest?.schemaVersion !== 1 || typeof manifest.updatedAt !== 'string' || manifest.updatedAt.length === 0
    || !manifest.runtimes || typeof manifest.runtimes !== 'object' || Array.isArray(manifest.runtimes)) {
    errors.push('@botiverse/oar/assets/suggested-versions.json: malformed manifest');
    return;
  }
  for (const [runtimeId, entry] of Object.entries(manifest.runtimes)) {
    if (typeof entry?.version !== 'string' || typeof entry?.reason !== 'string' || entry.reason.length === 0) {
      errors.push(`@botiverse/oar/assets/suggested-versions.json: malformed entry for ${runtimeId}`);
      continue;
    }
    try {
      versionParts(entry.version);
    } catch (error) {
      errors.push(`@botiverse/oar/assets/suggested-versions.json (${runtimeId}): ${error.message}`);
    }
  }
  const modulePath = path.join(oarDir, 'dist/suggested-versions.js');
  if (existsSync(modulePath)) {
    const mod = await import(pathToFileURL(modulePath).href);
    const bundled = mod?.suggestedVersions?.runtimes;
    if (!bundled || typeof bundled !== 'object') {
      errors.push('@botiverse/oar/suggested-versions: missing bundled suggestedVersions export');
      return;
    }
    const assetKeys = Object.keys(manifest.runtimes).sort();
    const bundledKeys = Object.keys(bundled).sort();
    if (assetKeys.join(',') !== bundledKeys.join(',')) {
      errors.push(`@botiverse/oar/suggested-versions: runtime keys (${bundledKeys.join(', ')}) disagree with assets/suggested-versions.json (${assetKeys.join(', ')})`);
      return;
    }
    for (const key of assetKeys) {
      if (bundled[key]?.version !== manifest.runtimes[key]?.version) {
        errors.push(`@botiverse/oar/suggested-versions (${key}): bundled version ${bundled[key]?.version} disagrees with assets/suggested-versions.json (${manifest.runtimes[key]?.version})`);
      }
    }
  }
}

export async function checkOarVersions(errors, root, mapping = runtimeMinimums, { checkoutOnly = false } = {}) {
  const minimums = await minimumVersions(root);
  for (const [runtime, minimum] of Object.entries(minimums)) {
    if (!Object.hasOwn(mapping, runtime)) errors.push(`${runtime}: SDK minimum version has no OAR runtime mapping`);
    try {
      versionParts(minimum);
    } catch (error) {
      errors.push(`${runtime}: ${error.message}`);
    }
  }
  if (checkoutOnly) return;

  const oarDir = installedOarDir(root);
  await checkSuggestedVersions(errors, oarDir);

  const loaded = new Map();
  for (const [sdkRuntime, oarRuntime] of Object.entries(mapping)) {
    if (!Object.hasOwn(minimums, sdkRuntime)) {
      errors.push(`${sdkRuntime}: mapped OAR runtime ${oarRuntime} has no SDK minimum version`);
      continue;
    }
    let exported = loaded.get(oarRuntime);
    if (!loaded.has(oarRuntime)) {
      const entry = path.join(oarDir, 'dist/runtimes', oarRuntime, 'index.js');
      if (!existsSync(entry)) {
        errors.push(`@botiverse/oar/runtimes/${oarRuntime}: runtime module not found (${sdkRuntime})`);
        loaded.set(oarRuntime, null);
        continue;
      }
      const mod = await import(pathToFileURL(entry).href);
      exported = Object.values(mod).find(value => value !== null && typeof value === 'object' && value.id === oarRuntime) ?? null;
      loaded.set(oarRuntime, exported);
      if (exported === null) {
        errors.push(`@botiverse/oar/runtimes/${oarRuntime}: missing runtime export with id ${JSON.stringify(oarRuntime)} (${sdkRuntime})`);
        continue;
      }
    }
    if (exported === null || exported.minVersion === undefined) continue;
    if (typeof exported.minVersion !== 'string') {
      errors.push(`@botiverse/oar/runtimes/${oarRuntime}: minVersion must be a string (${sdkRuntime})`);
      continue;
    }
    try {
      if (isOlder(minimums[sdkRuntime], exported.minVersion)) {
        errors.push(`${sdkRuntime} SDK minimum version ${minimums[sdkRuntime]} is below @botiverse/oar minVersion ${exported.minVersion} (${oarRuntime})`);
      }
    } catch (error) {
      errors.push(`${sdkRuntime}: ${error.message} (@botiverse/oar/runtimes/${oarRuntime})`);
    }
  }
}

export function checkOarVersionAlignment(errors, root, { checkoutOnly = false } = {}) {
  const pinned = readJson(root, 'packages/client/package.json').dependencies?.['@botiverse/oar'];
  if (typeof pinned !== 'string' || pinned.length === 0) {
    errors.push('packages/client/package.json: dependencies["@botiverse/oar"] must be an exact semver pin');
    return undefined;
  }
  try {
    versionParts(pinned);
  } catch (error) {
    errors.push(`packages/client/package.json: @botiverse/oar pin is not an exact semver (${error.message})`);
    return pinned;
  }
  if (checkoutOnly) return pinned;
  const oarDir = installedOarDir(root);
  const installed = JSON.parse(readFileSync(path.join(oarDir, 'package.json'), 'utf8'));
  if (installed.name !== '@botiverse/oar' || installed.version !== pinned) {
    errors.push(`OAR version mismatch: packages/client/package.json pins @botiverse/oar@${pinned}, but installed package is ${installed.name}@${installed.version}`);
  }
  return pinned;
}

export async function run(argv, out = console) {
  const { root, checkoutOnly } = parseArgs(argv);
  const releaseVersion = readVersion(root, 'packages/core/package.json');
  const errors = [];

  const trainNames = readTrainNames(root);
  checkReadmeMentions(errors, 'README.md', readFile(root, 'README.md'), trainNames, releaseVersion);
  checkReadmeMentions(errors, 'README.zh-CN.md', readFile(root, 'README.zh-CN.md'), trainNames, releaseVersion);

  const spec = readFile(root, 'docs/spec.md');
  checkSpecPhrase(errors, 'docs/spec.md', spec, SPEC_RELEASE, releaseVersion, 'current aligned release');
  const oarVersion = checkOarVersionAlignment(errors, root, { checkoutOnly });
  await checkOarVersions(errors, root, runtimeMinimums, { checkoutOnly });

  if (errors.length > 0) {
    for (const error of errors) out.error(error);
    out.error(`\nversion-authority: ${errors.length} mismatch(es)`);
    return 1;
  }
  out.log(
    `version-authority: README.md, README.zh-CN.md and docs/spec.md agree with the release train ${releaseVersion} (packages/core/package.json)`,
  );
  if (checkoutOnly) {
    out.log(`version-authority: packages/client/package.json pins @botiverse/oar@${oarVersion} (checkout-only mode)`);
  } else {
    out.log(`version-authority: packages/client/package.json and installed @botiverse/oar agree on ${oarVersion}`);
    out.log('version-authority: SDK minimum versions meet installed @botiverse/oar minVersion floors and assets/suggested-versions.json is valid');
  }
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
